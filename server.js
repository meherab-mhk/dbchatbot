import express from 'express';
import 'dotenv/config';
import path from 'path';
import { fileURLToPath } from 'url';
import { askDatabase } from './chatbot.js';
import { testConnection, getSchema, runWriteQuery, runCreateTable } from './db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// In-memory per-session conversation history (fine for a demo; use Redis/DB for production)
const sessions = new Map();
// In-memory pending writes awaiting user confirmation: id -> { sql, explanation, sessionId }
const pendingWrites = new Map();

app.post('/api/chat', async (req, res) => {
  try {
    const { message, sessionId = 'default' } = req.body;
    if (!message || typeof message !== 'string') {
      return res.status(400).json({ error: 'A "message" string is required.' });
    }

    const priorMessages = sessions.get(sessionId) || [];
    const { answer, sqlQueries, pendingWrite, messages } = await askDatabase(message, priorMessages);

    // Cap history length so the context window doesn't grow unbounded
    sessions.set(sessionId, messages.slice(-20));

    if (pendingWrite) {
      pendingWrites.set(pendingWrite.id, { ...pendingWrite, sessionId });
    }

    res.json({ answer, sqlQueries, pendingWrite: pendingWrite || null });
  } catch (err) {
    console.error('Chat error:', err);
    res.status(500).json({ error: err.message || 'Something went wrong.' });
  }
});

app.post('/api/reset', (req, res) => {
  const { sessionId = 'default' } = req.body;
  sessions.delete(sessionId);
  res.json({ ok: true });
});

app.post('/api/confirm-write', async (req, res) => {
  try {
    const { writeId } = req.body;
    const pending = pendingWrites.get(writeId);
    if (!pending) {
      return res.status(404).json({ error: 'No pending write found with that id (it may have already been run, rejected, or expired).' });
    }

    const result =
      pending.type === 'create_table'
        ? await runCreateTable(pending.sql)
        : await runWriteQuery(pending.sql);
    pendingWrites.delete(writeId);

    const message =
      pending.type === 'create_table'
        ? 'Table created successfully.'
        : `Done — ${result.command} affected ${result.rowCount} row(s).`;

    res.json({
      ok: true,
      message,
      rowCount: result.rowCount ?? null,
    });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.post('/api/reject-write', (req, res) => {
  const { writeId } = req.body;
  pendingWrites.delete(writeId);
  res.json({ ok: true });
});

app.get('/api/health', async (req, res) => {
  try {
    await testConnection();
    res.json({ ok: true, db: 'connected' });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/api/schema', async (req, res) => {
  try {
    const schema = await getSchema();
    res.json({ schema });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.listen(PORT, () => {
  console.log(`SQL chatbot running at http://localhost:${PORT}`);
});