// SPDX-License-Identifier: GPL-3.0-only
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';

const plain = (row) => (row ? { ...row } : row);
const plainAll = (rows) => rows.map((row) => ({ ...row }));

function hydrateMessage(row) {
  if (!row) return row;
  const message = { ...row };
  if (typeof message.attachments === 'string') {
    try {
      message.attachments = JSON.parse(message.attachments);
    } catch {
      message.attachments = [];
    }
  }
  if (!Array.isArray(message.attachments)) message.attachments = [];
  return message;
}

function ensureColumn(db, table, column, definition) {
  const columns = db
    .prepare(`PRAGMA table_info(${table})`)
    .all()
    .map((row) => row.name);
  if (!columns.includes(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

function hydrateEntry(row) {
  if (!row) return row;
  const entry = { ...row };
  if (typeof entry.data === 'string') {
    try {
      entry.data = JSON.parse(entry.data);
    } catch {
      entry.data = null;
    }
  }
  return entry;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  character TEXT NOT NULL DEFAULT 'capri',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_session ON messages(session_id, id);
CREATE TABLE IF NOT EXISTS facts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  text TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'fact',
  created_at INTEGER NOT NULL,
  last_used INTEGER NOT NULL
);
CREATE VIRTUAL TABLE IF NOT EXISTS facts_fts USING fts5(text, content='facts', content_rowid='id');
CREATE TRIGGER IF NOT EXISTS facts_ai AFTER INSERT ON facts BEGIN
  INSERT INTO facts_fts(rowid, text) VALUES (new.id, new.text);
END;
CREATE TRIGGER IF NOT EXISTS facts_ad AFTER DELETE ON facts BEGIN
  INSERT INTO facts_fts(facts_fts, rowid, text) VALUES('delete', old.id, old.text);
END;
CREATE TRIGGER IF NOT EXISTS facts_au AFTER UPDATE ON facts BEGIN
  INSERT INTO facts_fts(facts_fts, rowid, text) VALUES('delete', old.id, old.text);
  INSERT INTO facts_fts(rowid, text) VALUES (new.id, new.text);
END;
CREATE TABLE IF NOT EXISTS session_summaries (
  session_id TEXT PRIMARY KEY,
  content TEXT NOT NULL,
  upto_id INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS memory_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  action TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  before TEXT,
  after TEXT,
  undone INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT
);
CREATE TABLE IF NOT EXISTS session_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  parent_id INTEGER,
  kind TEXT NOT NULL,
  role TEXT,
  content TEXT NOT NULL DEFAULT '',
  data TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS session_entries_session ON session_entries(session_id, id);
`;

function parseLogRow(row) {
  if (!row) return row;
  const entry = { ...row, undone: Boolean(row.undone) };
  try {
    entry.before = row.before ? JSON.parse(row.before) : [];
  } catch {
    entry.before = [];
  }
  try {
    entry.after = row.after ? JSON.parse(row.after) : [];
  } catch {
    entry.after = [];
  }
  return entry;
}

function ftsQuery(text) {
  const tokens = String(text ?? '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter((token) => token.length >= 2)
    .slice(0, 12);
  if (!tokens.length) return null;
  return tokens.map((token) => `"${token}"*`).join(' OR ');
}

export class Store {
  constructor(dataDir) {
    mkdirSync(dataDir, { recursive: true });
    this.file = path.join(dataDir, 'capri.sqlite');
    this.db = new DatabaseSync(this.file);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec(SCHEMA);
    ensureColumn(this.db, 'facts', 'embedding', 'BLOB');
    ensureColumn(this.db, 'facts', 'value', 'INTEGER NOT NULL DEFAULT 50');
    ensureColumn(this.db, 'facts', 'pinned', 'INTEGER NOT NULL DEFAULT 0');
    ensureColumn(this.db, 'messages', 'attachments', 'TEXT');
    // Curator rules: only person / preference / fact categories are allowed.
    this.db.exec(
      "UPDATE facts SET kind = 'fact' WHERE kind NOT IN ('person', 'preference', 'fact')",
    );
  }

  close() {
    this.db.close();
  }

  // ---- sessions ----
  ensureSession({ id = 'default', title = 'Capri', character = 'capri' } = {}) {
    const existing = this.session(id);
    if (existing) return existing;
    const now = Date.now();
    this.db
      .prepare(
        'INSERT INTO sessions (id, title, character, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
      )
      .run(id, title, character, now, now);
    return this.session(id);
  }

  session(id) {
    return plain(this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id));
  }

  listSessions() {
    return plainAll(this.db.prepare('SELECT * FROM sessions ORDER BY updated_at DESC').all());
  }

  createSession({ id = randomUUID(), title = 'New chat', character = 'capri' } = {}) {
    const now = Date.now();
    this.db
      .prepare(
        'INSERT INTO sessions (id, title, character, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
      )
      .run(id, title, character, now, now);
    return this.session(id);
  }

  renameSession(id, title) {
    this.db
      .prepare('UPDATE sessions SET title = ?, updated_at = ? WHERE id = ?')
      .run(title, Date.now(), id);
    return this.session(id);
  }

  deleteSession(id) {
    this.db.prepare('DELETE FROM messages WHERE session_id = ?').run(id);
    this.db.prepare('DELETE FROM session_summaries WHERE session_id = ?').run(id);
    this.db.prepare('DELETE FROM session_entries WHERE session_id = ?').run(id);
    this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
  }

  touchSession(id) {
    this.db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(Date.now(), id);
  }

  messages(sessionId, limit = 200) {
    const rows = this.db
      .prepare(
        'SELECT id, role, content, attachments, created_at FROM messages WHERE session_id = ? ORDER BY id DESC LIMIT ?',
      )
      .all(sessionId, limit);
    return rows.map(hydrateMessage).reverse();
  }

  addMessage(sessionId, role, content, attachments = null) {
    const now = Date.now();
    const serialized =
      Array.isArray(attachments) && attachments.length ? JSON.stringify(attachments) : null;
    const result = this.db
      .prepare(
        'INSERT INTO messages (session_id, role, content, attachments, created_at) VALUES (?, ?, ?, ?, ?)',
      )
      .run(sessionId, role, content, serialized, now);
    this.touchSession(sessionId);
    return hydrateMessage(
      this.db
        .prepare('SELECT id, role, content, attachments, created_at FROM messages WHERE id = ?')
        .get(result.lastInsertRowid),
    );
  }

  resetSession(id) {
    this.db.prepare('DELETE FROM messages WHERE session_id = ?').run(id);
    this.db.prepare('DELETE FROM session_summaries WHERE session_id = ?').run(id);
    this.db.prepare('DELETE FROM session_entries WHERE session_id = ?').run(id);
    this.touchSession(id);
  }

  // ---- conversation summary (rolling compaction) ----
  getSummary(sessionId) {
    return plain(
      this.db.prepare('SELECT * FROM session_summaries WHERE session_id = ?').get(sessionId),
    );
  }

  setSummary(sessionId, content, uptoId) {
    this.db
      .prepare(
        'INSERT INTO session_summaries (session_id, content, upto_id, updated_at) VALUES (?, ?, ?, ?) ' +
          'ON CONFLICT(session_id) DO UPDATE SET content = excluded.content, upto_id = excluded.upto_id, updated_at = excluded.updated_at',
      )
      .run(sessionId, content, Number(uptoId), Date.now());
    return this.getSummary(sessionId);
  }

  // ---- memory (facts) ----
  addFact(text, kind = 'fact', { value = 50, pinned = false } = {}) {
    const now = Date.now();
    const result = this.db
      .prepare(
        'INSERT INTO facts (text, kind, created_at, last_used, value, pinned) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(text, kind, now, now, value, pinned ? 1 : 0);
    return this.getFact(result.lastInsertRowid);
  }

  getFact(id) {
    return plain(
      this.db
        .prepare(
          'SELECT id, text, kind, created_at, last_used, value, pinned FROM facts WHERE id = ?',
        )
        .get(Number(id)),
    );
  }

  listFacts(limit = 200) {
    return plainAll(
      this.db
        .prepare(
          'SELECT id, text, kind, created_at, last_used, value, pinned FROM facts ORDER BY created_at DESC LIMIT ?',
        )
        .all(limit),
    );
  }

  countFacts() {
    return this.db.prepare('SELECT COUNT(*) AS n FROM facts').get().n;
  }

  evictionCandidate() {
    return plain(
      this.db
        .prepare(
          'SELECT * FROM facts WHERE pinned = 0 ORDER BY value ASC, last_used ASC, created_at ASC LIMIT 1',
        )
        .get(),
    );
  }

  restoreFact(snapshot) {
    if (!snapshot || !Number.isInteger(Number(snapshot.id))) return null;
    const id = Number(snapshot.id);
    const existing = this.db.prepare('SELECT id FROM facts WHERE id = ?').get(id);
    const createdAt = snapshot.created_at ?? Date.now();
    const lastUsed = snapshot.last_used ?? Date.now();
    if (existing) {
      this.db
        .prepare(
          'UPDATE facts SET text = ?, kind = ?, value = ?, pinned = ?, created_at = ?, last_used = ?, embedding = NULL WHERE id = ?',
        )
        .run(
          snapshot.text,
          snapshot.kind ?? 'fact',
          snapshot.value ?? 50,
          snapshot.pinned ? 1 : 0,
          createdAt,
          lastUsed,
          id,
        );
    } else {
      this.db
        .prepare(
          'INSERT INTO facts (id, text, kind, created_at, last_used, value, pinned) VALUES (?, ?, ?, ?, ?, ?, ?)',
        )
        .run(
          id,
          snapshot.text,
          snapshot.kind ?? 'fact',
          createdAt,
          lastUsed,
          snapshot.value ?? 50,
          snapshot.pinned ? 1 : 0,
        );
    }
    return this.getFact(id);
  }

  deleteFact(id) {
    const result = this.db.prepare('DELETE FROM facts WHERE id = ?').run(Number(id));
    return result.changes > 0;
  }

  updateFact(id, text, kind, { value, pinned } = {}) {
    const clean = String(text ?? '').trim();
    if (!clean) throw new Error('Fact text is required.');
    const existing = this.db.prepare('SELECT * FROM facts WHERE id = ?').get(Number(id));
    if (!existing) return null;
    this.db
      .prepare('UPDATE facts SET text = ?, kind = ?, value = ?, pinned = ? WHERE id = ?')
      .run(
        clean.slice(0, 500),
        String(kind || existing.kind).slice(0, 24),
        value === undefined ? existing.value : value,
        pinned === undefined ? existing.pinned : pinned ? 1 : 0,
        Number(id),
      );
    return this.getFact(id);
  }

  // ---- memory audit log + meta ----
  addLog({ action, reason = '', before = null, after = null }) {
    const result = this.db
      .prepare(
        'INSERT INTO memory_log (action, reason, before, after, created_at) VALUES (?, ?, ?, ?, ?)',
      )
      .run(
        action,
        reason,
        before ? JSON.stringify(before) : null,
        after ? JSON.stringify(after) : null,
        Date.now(),
      );
    return this.getLog(result.lastInsertRowid);
  }

  getLog(id) {
    return parseLogRow(this.db.prepare('SELECT * FROM memory_log WHERE id = ?').get(Number(id)));
  }

  listLog(limit = 100) {
    return this.db
      .prepare('SELECT * FROM memory_log ORDER BY id DESC LIMIT ?')
      .all(limit)
      .map(parseLogRow);
  }

  markLogUndone(id) {
    this.db.prepare('UPDATE memory_log SET undone = 1 WHERE id = ?').run(Number(id));
  }

  getMeta(key) {
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key);
    return row ? row.value : null;
  }

  setMeta(key, value) {
    this.db
      .prepare(
        'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      )
      .run(key, String(value));
  }

  factExists(text) {
    return Boolean(this.db.prepare('SELECT 1 AS x FROM facts WHERE text = ? LIMIT 1').get(text));
  }

  setFactEmbedding(id, buffer) {
    this.db.prepare('UPDATE facts SET embedding = ? WHERE id = ?').run(buffer, Number(id));
  }

  factsWithEmbeddings() {
    return plainAll(this.db.prepare('SELECT * FROM facts WHERE embedding IS NOT NULL').all());
  }

  factsMissingEmbeddings(limit = 100) {
    return plainAll(
      this.db.prepare('SELECT * FROM facts WHERE embedding IS NULL ORDER BY id LIMIT ?').all(limit),
    );
  }

  // ---- message actions ----
  deleteMessage(sessionId, messageId) {
    const result = this.db
      .prepare('DELETE FROM messages WHERE id = ? AND session_id = ?')
      .run(Number(messageId), sessionId);
    if (result.changes) {
      this._trimEntriesForDeletedMessage(sessionId, messageId);
      this.touchSession(sessionId);
    }
    return result.changes > 0;
  }

  truncateMessages(sessionId, fromId) {
    const result = this.db
      .prepare('DELETE FROM messages WHERE session_id = ? AND id >= ?')
      .run(sessionId, Number(fromId));
    if (result.changes) {
      const entry = this._findMessageEntry(sessionId, fromId);
      if (entry)
        this.db
          .prepare('DELETE FROM session_entries WHERE session_id = ? AND id >= ?')
          .run(sessionId, entry.id);
      this.touchSession(sessionId);
    }
    return result.changes;
  }

  deleteTrailingAssistant(sessionId) {
    const row = this.db
      .prepare(
        "SELECT COALESCE(MAX(id), 0) AS id FROM messages WHERE session_id = ? AND role = 'user'",
      )
      .get(sessionId);
    const lastUserId = row?.id ?? 0;
    this.db
      .prepare(
        "DELETE FROM session_entries WHERE session_id = ? AND id > COALESCE((SELECT MAX(id) FROM session_entries WHERE session_id = ? AND kind = 'message' AND role = 'user'), 0) AND kind != 'compaction'",
      )
      .run(sessionId, sessionId);
    const result = this.db
      .prepare("DELETE FROM messages WHERE session_id = ? AND role = 'assistant' AND id > ?")
      .run(sessionId, lastUserId);
    return result.changes;
  }

  _findMessageEntry(sessionId, messageId) {
    const target = Number(messageId);
    const rows = this.db
      .prepare(
        "SELECT id, data FROM session_entries WHERE session_id = ? AND kind = 'message' ORDER BY id DESC",
      )
      .all(sessionId);
    for (const row of rows) {
      let data = null;
      try {
        data = row.data ? JSON.parse(row.data) : null;
      } catch {
        data = null;
      }
      if (Number(data?.messageId) === target) return { id: row.id };
    }
    return null;
  }

  _trimEntriesForDeletedMessage(sessionId, messageId) {
    const entry = this._findMessageEntry(sessionId, messageId);
    if (!entry) return;
    const rows = this.db
      .prepare(
        "SELECT id FROM session_entries WHERE session_id = ? AND kind = 'message' ORDER BY id ASC",
      )
      .all(sessionId);
    let previousId = 0;
    for (const row of rows) {
      if (row.id >= entry.id) break;
      previousId = row.id;
    }
    this.db
      .prepare('DELETE FROM session_entries WHERE session_id = ? AND id > ? AND id <= ?')
      .run(sessionId, previousId, entry.id);
  }

  // ---- session entries (event log: messages, tool calls/results, commentary, compaction) ----
  entries(sessionId, { afterId = 0, limit = 4000 } = {}) {
    return this.db
      .prepare(
        'SELECT id, session_id, parent_id, kind, role, content, data, created_at FROM session_entries WHERE session_id = ? AND id > ? ORDER BY id ASC LIMIT ?',
      )
      .all(sessionId, Number(afterId) || 0, Math.min(20000, Math.max(1, Number(limit) || 4000)))
      .map(hydrateEntry);
  }

  lastEntry(sessionId) {
    return hydrateEntry(
      this.db
        .prepare(
          'SELECT id, session_id, parent_id, kind, role, content, data, created_at FROM session_entries WHERE session_id = ? ORDER BY id DESC LIMIT 1',
        )
        .get(sessionId),
    );
  }

  addEntry(sessionId, { kind, role = null, content = '', data = null, parentId } = {}) {
    if (!kind) throw new Error('Entry kind is required.');
    const parent = parentId === undefined ? (this.lastEntry(sessionId)?.id ?? null) : parentId;
    const now = Date.now();
    const result = this.db
      .prepare(
        'INSERT INTO session_entries (session_id, parent_id, kind, role, content, data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        sessionId,
        parent,
        kind,
        role,
        String(content ?? ''),
        data ? JSON.stringify(data) : null,
        now,
      );
    this.touchSession(sessionId);
    return hydrateEntry(
      this.db
        .prepare(
          'SELECT id, session_id, parent_id, kind, role, content, data, created_at FROM session_entries WHERE id = ?',
        )
        .get(result.lastInsertRowid),
    );
  }

  /** Ensures legacy message-only sessions get entries before new event-log writes. */
  backfillEntries(sessionId) {
    const existing = this.db
      .prepare('SELECT COUNT(*) AS n FROM session_entries WHERE session_id = ?')
      .get(sessionId).n;
    if (existing > 0) return 0;
    const messages = this.messages(sessionId);
    if (!messages.length) return 0;
    let parent = null;
    const insert = this.db.prepare(
      'INSERT INTO session_entries (session_id, parent_id, kind, role, content, data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    for (const message of messages) {
      const result = insert.run(
        sessionId,
        parent,
        'message',
        message.role,
        message.content,
        JSON.stringify({ messageId: message.id }),
        message.created_at ?? Date.now(),
      );
      parent = result.lastInsertRowid;
    }
    return messages.length;
  }

  lastUserMessage(sessionId) {
    return hydrateMessage(
      this.db
        .prepare(
          "SELECT * FROM messages WHERE session_id = ? AND role = 'user' ORDER BY id DESC LIMIT 1",
        )
        .get(sessionId),
    );
  }

  recallFacts(query, limit = 8) {
    const match = ftsQuery(query);
    let rows = [];
    if (match) {
      try {
        rows = this.db
          .prepare(
            `SELECT f.id, f.text, f.kind, f.created_at, f.last_used, f.value, f.pinned, bm25(facts_fts) AS score FROM facts_fts
             JOIN facts f ON f.id = facts_fts.rowid
             WHERE facts_fts MATCH ? ORDER BY score LIMIT ?`,
          )
          .all(match, limit);
      } catch {
        rows = [];
      }
    }
    if (!rows.length && query?.trim()) {
      rows = this.db
        .prepare(
          'SELECT id, text, kind, created_at, last_used, value, pinned, 0 AS score FROM facts WHERE text LIKE ? ORDER BY created_at DESC LIMIT ?',
        )
        .all(`%${query.trim().slice(0, 80)}%`, limit);
    }
    const result = plainAll(rows);
    const now = Date.now();
    for (const row of result) {
      this.db.prepare('UPDATE facts SET last_used = ? WHERE id = ?').run(now, row.id);
    }
    return result;
  }
}
