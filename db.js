import pg from 'pg';
import 'dotenv/config';

const { Pool } = pg;

if (!process.env.DATABASE_URL) {
  throw new Error('DATABASE_URL is not set. Copy .env.example to .env and fill it in.');
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }, // Neon requires SSL
  statement_timeout: 5000,            // kill slow/runaway queries after 5s
  max: 10,                            // max connections in the pool
});

// Cache the schema so we don't hit information_schema on every single message.
// Refreshes every 5 minutes; call getSchema(true) to force a refresh.
let cachedSchema = null;
let cachedAt = 0;
const SCHEMA_TTL_MS = 5 * 60 * 1000;

export async function getSchema(forceRefresh = false) {
  const isStale = Date.now() - cachedAt > SCHEMA_TTL_MS;
  if (cachedSchema && !forceRefresh && !isStale) {
    return cachedSchema;
  }

  const { rows } = await pool.query(`
    SELECT table_name, column_name, data_type,
           is_nullable, character_maximum_length
    FROM information_schema.columns
    WHERE table_schema = 'public'
    ORDER BY table_name, ordinal_position
  `);

  const schema = {};
  for (const r of rows) {
    schema[r.table_name] ??= [];
    schema[r.table_name].push(`${r.column_name} (${r.data_type})`);
  }

  cachedSchema = Object.entries(schema)
    .map(([table, cols]) => `${table}: ${cols.join(', ')}`)
    .join('\n');
  cachedAt = Date.now();

  return cachedSchema;
}

// Basic keyword blacklist as a defense-in-depth layer.
// The REAL safety boundary should be a read-only Postgres role (see README).
const FORBIDDEN_KEYWORDS = /\b(insert|update|delete|drop|alter|truncate|grant|revoke|create|copy|call|do|vacuum|reindex|lock)\b/i;

export async function runQuery(rawSql) {
  const trimmed = rawSql.trim();
  const lower = trimmed.toLowerCase();

  if (!lower.startsWith('select') && !lower.startsWith('with')) {
    throw new Error('Only SELECT (or WITH ... SELECT) queries are allowed.');
  }
  if (FORBIDDEN_KEYWORDS.test(trimmed)) {
    throw new Error('Query contains a forbidden keyword.');
  }
  // Block stacked queries (e.g. "SELECT 1; DROP TABLE users;")
  if (trimmed.replace(/;\s*$/, '').includes(';')) {
    throw new Error('Multiple statements are not allowed.');
  }

  let finalSql = trimmed;
  if (!/limit\s+\d+/i.test(finalSql)) {
    finalSql = finalSql.replace(/;?\s*$/, ' LIMIT 200;');
  }

  const result = await pool.query(finalSql);
  return {
    columns: result.fields.map((f) => f.name),
    rows: result.rows,
    rowCount: result.rowCount,
  };
}

export async function testConnection() {
  await pool.query('SELECT 1');
}

// --- Write queries (UPDATE/INSERT/DELETE) ---
// Used only via the propose -> confirm flow in chatbot.js/server.js.
// Never called directly from model output without explicit user confirmation.
const FORBIDDEN_WRITE_KEYWORDS = /\b(drop|alter|truncate|grant|revoke|create|copy|call|do|vacuum|reindex|lock|attach|detach)\b/i;

export async function runWriteQuery(rawSql) {
  const trimmed = rawSql.trim();
  const lower = trimmed.toLowerCase();

  const isUpdate = lower.startsWith('update');
  const isInsert = lower.startsWith('insert');
  const isDelete = lower.startsWith('delete');

  if (!isUpdate && !isInsert && !isDelete) {
    throw new Error('Only UPDATE, INSERT, or DELETE statements are allowed here.');
  }
  if (FORBIDDEN_WRITE_KEYWORDS.test(trimmed)) {
    throw new Error('Query contains a forbidden keyword.');
  }
  if (trimmed.replace(/;\s*$/, '').includes(';')) {
    throw new Error('Multiple statements are not allowed.');
  }
  // Guardrail: never allow a table-wide UPDATE/DELETE with no WHERE clause.
  if ((isUpdate || isDelete) && !/\bwhere\b/i.test(trimmed)) {
    throw new Error('UPDATE/DELETE without a WHERE clause is blocked (it would affect the whole table).');
  }

  const result = await pool.query(trimmed);
  return { rowCount: result.rowCount, command: result.command };
}

// --- Table creation (CREATE TABLE only) ---
// Used only via the propose -> confirm flow in chatbot.js/server.js.
// Deliberately does NOT allow DROP/ALTER/TRUNCATE or any other DDL — only new tables.
const FORBIDDEN_DDL_KEYWORDS = /\b(drop|alter|truncate|grant|revoke|delete|update|insert|copy|call|do|vacuum|reindex|lock|function|procedure|trigger|attach|detach)\b/i;

export async function runCreateTable(rawSql) {
  const trimmed = rawSql.trim();
  const lower = trimmed.toLowerCase();

  if (!/^create\s+table\b/.test(lower)) {
    throw new Error('Only CREATE TABLE statements are allowed here.');
  }
  if (FORBIDDEN_DDL_KEYWORDS.test(trimmed)) {
    throw new Error('Query contains a forbidden keyword.');
  }
  if (trimmed.replace(/;\s*$/, '').includes(';')) {
    throw new Error('Multiple statements are not allowed.');
  }

  const result = await pool.query(trimmed);
  await getSchema(true); // refresh the cached schema so the model immediately knows about the new table
  return { command: result.command };
}

export default pool;