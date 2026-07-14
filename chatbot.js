import Groq from 'groq-sdk';
import 'dotenv/config';
import { getSchema, runQuery } from './db.js';

const groq = new Groq({ apiKey: process.env.GROQ_API_KEY });

// llama-3.3-70b-versatile has solid tool-calling support and is free-tier eligible on Groq.
// See https://console.groq.com/docs/models for the current model list if you want to swap.
const MODEL = 'llama-3.3-70b-versatile';
const MAX_AGENT_STEPS = 5;
const MAX_TOOL_CALL_RETRIES = 2;

const tools = [
  {
    type: 'function',
    function: {
      name: 'query_database',
      description:
        'Run a read-only SQL SELECT query against the PostgreSQL database and return the results as columns and rows.',
      parameters: {
        type: 'object',
        properties: {
          sql: {
            type: 'string',
            description: 'A valid PostgreSQL SELECT statement. Do not include a trailing semicolon followed by more statements.',
          },
        },
        required: ['sql'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'propose_write_query',
      description:
        'Propose an UPDATE, INSERT, or DELETE statement when the user asks to change data. This does NOT execute the query — it only stages it for the user to review and confirm in the UI. Always include a WHERE clause for UPDATE/DELETE.',
      parameters: {
        type: 'object',
        properties: {
          sql: {
            type: 'string',
            description: 'A single UPDATE, INSERT, or DELETE statement. UPDATE/DELETE must include a WHERE clause.',
          },
          explanation: {
            type: 'string',
            description: 'A short plain-English description of what this query will do.',
          },
        },
        required: ['sql', 'explanation'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'propose_create_table',
      description:
        'Propose creating a new table when the user asks to create one. This does NOT execute the statement — it only stages it for the user to review and confirm in the UI. Choose sensible column types and an id primary key unless the user specifies otherwise.',
      parameters: {
        type: 'object',
        properties: {
          sql: {
            type: 'string',
            description: 'A single CREATE TABLE statement (PostgreSQL syntax).',
          },
          explanation: {
            type: 'string',
            description: 'A short plain-English description of the table being created and why.',
          },
        },
        required: ['sql', 'explanation'],
      },
    },
  },
];

function buildSystemPrompt(schema) {
  return `You are a database assistant for a PostgreSQL database hosted on Neon.

Schema (table: columns):
${schema}

Rules:
- For questions that only need reading data, use the query_database tool. Only ever generate SELECT (or WITH ... SELECT) statements there.
- If the user asks to change, update, insert, or delete data, use the propose_write_query tool instead. This does not execute anything — it stages the change for the user to confirm themselves. Never claim a write has happened; only say it's ready for their confirmation.
- If the user asks to create a new table, use the propose_create_table tool. This also does not execute anything — it stages the CREATE TABLE statement for confirmation. Design a reasonable schema (sensible column names/types, an id primary key) based on what the user describes, and ask a brief clarifying question only if the request is too vague to design at all.
- Always use tools to run or propose queries; never guess or fabricate results.
- If a read query errors, read the error message and try a corrected query (e.g. fix a column/table name typo).
- After getting results, summarize them in plain, friendly English for a non-technical user.
- If the result set is large, summarize key patterns rather than listing every row.
- If the user's question is ambiguous or could match multiple tables, make a reasonable assumption and say what you assumed.
- Keep queries simple. Prefer one query_database call per question over multiple parallel calls.`;
}

function isToolUseFailedError(err) {
  // groq-sdk throws an error object with a nested `error` payload on 4xx responses.
  const code = err?.error?.error?.code || err?.error?.code;
  return err?.status === 400 && code === 'tool_use_failed';
}

// Groq/Llama occasionally emits a malformed tool call (e.g. `<function=...>` text
// instead of structured JSON) and the API rejects it with a 400 tool_use_failed error.
// This is a model-side formatting slip, not a bug in our request, so the fix is to retry.
async function callGroqWithRetry(messages) {
  let lastErr;
  for (let attempt = 0; attempt <= MAX_TOOL_CALL_RETRIES; attempt++) {
    try {
      return await groq.chat.completions.create({
        model: MODEL,
        messages,
        tools,
        tool_choice: 'auto',
        temperature: 0, // deterministic output reduces malformed tool-call syntax
      });
    } catch (err) {
      lastErr = err;
      if (!isToolUseFailedError(err)) {
        throw err; // some other error (auth, rate limit, etc.) - don't retry, surface it
      }
      // otherwise loop and retry
    }
  }
  throw lastErr;
}

/**
 * Runs one user question through the agent loop.
 * @param {string} userQuestion
 * @param {Array} priorMessages - optional prior conversation turns (OpenAI/Groq message format)
 * @returns {Promise<{answer: string, sqlQueries: string[], messages: Array}>}
 */
export async function askDatabase(userQuestion, priorMessages = []) {
  const schema = await getSchema();
  const systemPrompt = buildSystemPrompt(schema);

  // Groq/OpenAI format keeps the system message as part of the messages array itself.
  const hasSystemMessage = priorMessages.length > 0 && priorMessages[0].role === 'system';
  const messages = hasSystemMessage
    ? [...priorMessages, { role: 'user', content: userQuestion }]
    : [{ role: 'system', content: systemPrompt }, ...priorMessages, { role: 'user', content: userQuestion }];

  const sqlQueries = [];
  let pendingWrite = null;

  for (let step = 0; step < MAX_AGENT_STEPS; step++) {
    let response;
    try {
      response = await callGroqWithRetry(messages);
    } catch (err) {
      if (isToolUseFailedError(err)) {
        return {
          answer:
            "I had trouble formatting a database query for that question after a few tries. Could you try rephrasing it more simply? (e.g. \"how many users are there\" instead of a more complex multi-part question)",
          sqlQueries,
          pendingWrite,
          messages,
        };
      }
      // Surface other errors (bad API key, rate limit, network issue) to the caller.
      throw err;
    }

    const choice = response.choices[0];
    const message = choice.message;

    messages.push(message);

    const toolCalls = message.tool_calls;

    if (!toolCalls || toolCalls.length === 0) {
      return {
        answer: message.content || '(no answer generated)',
        sqlQueries,
        pendingWrite,
        messages,
      };
    }

    // Execute each requested tool call and feed results back
    for (const toolCall of toolCalls) {
      let args;
      try {
        args = JSON.parse(toolCall.function.arguments);
      } catch {
        args = {};
      }

      let toolResultContent;
      if (toolCall.function.name === 'query_database') {
        sqlQueries.push(args.sql);
        try {
          const { columns, rows, rowCount } = await runQuery(args.sql);
          toolResultContent = JSON.stringify({ columns, rowCount, rows: rows.slice(0, 200) });
        } catch (err) {
          toolResultContent = JSON.stringify({ error: err.message });
        }
      } else if (toolCall.function.name === 'propose_write_query') {
        pendingWrite = {
          id: `write_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
          sql: args.sql,
          explanation: args.explanation || '',
          type: 'write',
        };
        toolResultContent = JSON.stringify({
          staged: true,
          message: 'This query has been staged for the user to review and confirm in the UI. It has NOT been executed.',
        });
      } else if (toolCall.function.name === 'propose_create_table') {
        pendingWrite = {
          id: `ddl_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
          sql: args.sql,
          explanation: args.explanation || '',
          type: 'create_table',
        };
        toolResultContent = JSON.stringify({
          staged: true,
          message: 'This CREATE TABLE statement has been staged for the user to review and confirm in the UI. It has NOT been executed.',
        });
      } else {
        toolResultContent = JSON.stringify({ error: `Unknown tool: ${toolCall.function.name}` });
      }

      messages.push({
        role: 'tool',
        tool_call_id: toolCall.id,
        content: toolResultContent,
      });
    }
  }

  return {
    answer: 'Sorry, I could not complete that request after several attempts.',
    sqlQueries,
    pendingWrite,
    messages,
  };
}