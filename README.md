# NeonDB SQL Chatbot

A natural-language-to-SQL chatbot: ask a question in plain English, an LLM on Groq
generates a SQL query, runs it against your Neon Postgres database, and explains
the results.

## Liveurl: https://dbchatbot-humj.onrender.com/

## Setup

1. Install dependencies:
   ```bash
   npm install
   ```

2. Copy the env template and fill in your credentials:
   ```bash
   cp .env.example .env
   ```
   - `DATABASE_URL`: your Neon connection string (Neon dashboard → Connection Details).
     Use the **pooled** connection string (hostname contains `-pooler`) if you expect
     concurrent traffic.
   - `GROQ_API_KEY`: your Groq API key from [console.groq.com](https://console.groq.com) → API Keys.
     Groq's free tier requires no credit card.

3. **Strongly recommended**: create a read-only Postgres role in Neon and use *its*
   connection string instead of your main app's role. Run this in the Neon SQL editor:
   ```sql
   CREATE ROLE chatbot_readonly WITH LOGIN PASSWORD 'choose-a-strong-password';
   GRANT CONNECT ON DATABASE your_db_name TO chatbot_readonly;
   GRANT USAGE ON SCHEMA public TO chatbot_readonly;
   GRANT SELECT ON ALL TABLES IN SCHEMA public TO chatbot_readonly;
   ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO chatbot_readonly;
   ```
   Then build your `DATABASE_URL` using `chatbot_readonly` as the user.

4. Start the server:
   ```bash
   npm start
   ```

5. Open **http://localhost:3000** and start asking questions, e.g.:
   - "How many rows are in the orders table?"
   - "Show me the 5 most recent customers"
   - "What's the total revenue this month?"

## How it works

```
Browser (chat UI)
   → POST /api/chat
      → chatbot.js: Groq agent loop with a query_database tool
         → db.js: executes SELECT-only SQL against Neon, enforces limits/timeouts
      ← model summarizes the result in plain English
   ← JSON { answer, sqlQueries }
```

- **Model**: uses `llama-3.3-70b-versatile` on Groq, which supports tool/function
  calling and is available on Groq's free tier. Swap the `MODEL` constant in
  `chatbot.js` if you want to try another Groq model — check
  [console.groq.com/docs/models](https://console.groq.com/docs/models) for which
  ones support tool calling.
- **Schema awareness**: `db.js` introspects `information_schema.columns` and caches
  the schema for 5 minutes, so the model always knows your current tables/columns.
- **Self-correction**: if generated SQL errors (typo'd column, bad syntax), the error
  is fed back to the model, which retries — up to 5 attempts per question.
- **Conversation memory**: each browser tab gets a `sessionId` and the server keeps
  the last ~20 messages of history in memory, so follow-up questions ("now filter to
  just this year") work. This is in-memory and resets on server restart — swap in
  Redis or a DB table for production.

## Making changes to data (UPDATE/INSERT/DELETE) or creating tables

By default the model can only read data. If you ask it to change something
(e.g. "make user 3 an admin") or create a new table (e.g. "create a products
table with name, price, and stock"), it will **propose** the SQL rather than run
it — you'll see a highlighted card in the chat UI with the exact SQL and a
plain-English explanation, with **Confirm & Run** / **Discard** buttons. Nothing
is executed until you click Confirm.

Guardrails on confirmed writes (enforced in `db.js`, not just the prompt):
- Data changes only accept `UPDATE`, `INSERT`, `DELETE` — no `DROP`/`ALTER`/`TRUNCATE`/etc.
- `UPDATE`/`DELETE` **must** include a `WHERE` clause — a table-wide wipe is blocked
  even if confirmed.
- Table creation only accepts `CREATE TABLE` — it cannot be used to run `ALTER`,
  `DROP`, create functions/triggers, or anything beyond a new table.
- No stacked statements (`; DROP TABLE ...` style injection is rejected) in either case.
- After a table is created, the schema cache is refreshed immediately so the model
  knows about the new table on your very next message.

This means your DB role needs the right grants for whichever of these you want to
allow:
```sql
-- For data changes:
GRANT INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO chatbot_readonly;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT INSERT, UPDATE, DELETE ON TABLES TO chatbot_readonly;

-- For table creation:
GRANT CREATE ON SCHEMA public TO chatbot_readonly;
```
If you'd rather keep one capability disabled entirely, just skip its grant — Postgres
will reject the confirmed action with a permissions error, which is a reasonable
fallback if you want SELECT + writes but not schema changes, or vice versa.

## Safety layers (defense in depth)

1. **Read-only DB role** — the real boundary. Even if every other check fails, the
   role physically cannot write data.
2. **Statement whitelist** — only `SELECT` / `WITH ... SELECT` allowed; a keyword
   blacklist blocks `INSERT`/`UPDATE`/`DELETE`/`DROP`/etc. as a second layer.
3. **No stacked statements** — queries containing a `;` followed by more SQL are
   rejected, preventing statement injection via the generated SQL.
4. **Row limit** — a `LIMIT 200` is appended automatically if the model didn't
   include one, so a broad query can't dump an entire huge table into the response.
5. **Statement timeout** — Postgres kills any query running longer than 5 seconds.

## Endpoints

| Method | Path | Purpose |
|---|---|---|
| POST | `/api/chat` | `{ message, sessionId }` → `{ answer, sqlQueries }` |
| POST | `/api/reset` | `{ sessionId }` → clears conversation history |
| POST | `/api/confirm-write` | `{ writeId }` → executes a previously proposed write |
| POST | `/api/reject-write` | `{ writeId }` → discards a previously proposed write |
| GET | `/api/health` | Checks DB connectivity |
| GET | `/api/schema` | Returns the introspected schema as text |

## Notes for production

- Add authentication in front of `/api/chat` (this demo has none).
- Move session history from the in-memory `Map` to Redis or a database table.
- Add rate limiting (e.g. `express-rate-limit`) to control API costs.
- Log every generated SQL query for auditing.
- If different users should see different tables, scope the schema per-user before
  passing it to Claude, rather than exposing the whole `public` schema to everyone.