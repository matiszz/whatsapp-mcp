// Shared SQLite store. The ingestor writes messages, the enricher adds
// transcripts and image descriptions, the MCP server only reads (plus the
// chat -> client tags).
import Database from 'better-sqlite3'
import fs from 'node:fs'
import path from 'node:path'

// Everything this project writes (database, media, QR codes) is private.
process.umask(0o077)

export const DATA_DIR = path.resolve(process.env.DATA_DIR || 'data')
export const MEDIA_DIR = path.join(DATA_DIR, 'media')
export const OWNER_NAME = process.env.OWNER_NAME || 'Me'

// Resolve a stored relative media path, refusing anything outside MEDIA_DIR.
export function mediaFile(rel) {
  if (!rel) return null
  const file = path.resolve(MEDIA_DIR, rel)
  return file.startsWith(MEDIA_DIR + path.sep) ? file : null
}

export function openDb({ readonly = false } = {}) {
  fs.mkdirSync(MEDIA_DIR, { recursive: true, mode: 0o700 })
  const db = new Database(path.join(DATA_DIR, 'wa.db'), { readonly })
  db.pragma('busy_timeout = 10000')
  if (readonly) return db
  db.pragma('journal_mode = WAL')
  db.pragma('synchronous = NORMAL')
  db.exec(`
    CREATE TABLE IF NOT EXISTS chats (
      jid TEXT PRIMARY KEY,
      name TEXT,
      is_group INTEGER NOT NULL DEFAULT 0,
      client TEXT,
      updated_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS contacts (
      jid TEXT PRIMARY KEY,
      name TEXT,
      notify TEXT,
      phone TEXT
    );
    CREATE TABLE IF NOT EXISTS lid_map (
      lid TEXT PRIMARY KEY,
      pn TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS messages (
      rowid INTEGER PRIMARY KEY,
      id TEXT NOT NULL,
      chat_jid TEXT NOT NULL,
      sender_jid TEXT,
      sender_name TEXT,
      from_me INTEGER NOT NULL DEFAULT 0,
      ts INTEGER NOT NULL,
      type TEXT NOT NULL,
      text TEXT,
      quoted_id TEXT,
      media_path TEXT,
      media_mime TEXT,
      media_status TEXT,          -- pending | saved | failed | skipped | deleted
      media_attempts INTEGER NOT NULL DEFAULT 0,
      media_retry_at INTEGER,
      enrich_status TEXT,         -- pending | done | failed | null (nothing to do)
      enrich_attempts INTEGER NOT NULL DEFAULT 0,
      enriched_text TEXT,         -- voice transcript or image description
      deleted INTEGER NOT NULL DEFAULT 0,
      raw TEXT,                   -- message JSON, kept only until the media is downloaded
      UNIQUE (chat_jid, id)
    );
  `)
  // migrations for databases created by earlier versions (before the indexes that use these columns)
  const cols = new Set(db.prepare('PRAGMA table_info(messages)').all().map((c) => c.name))
  if (!cols.has('media_attempts')) db.exec('ALTER TABLE messages ADD COLUMN media_attempts INTEGER NOT NULL DEFAULT 0')
  if (!cols.has('media_retry_at')) db.exec('ALTER TABLE messages ADD COLUMN media_retry_at INTEGER')
  db.exec(`
    CREATE INDEX IF NOT EXISTS messages_chat_ts ON messages (chat_jid, ts);
    CREATE INDEX IF NOT EXISTS messages_media ON messages (media_status);
    CREATE INDEX IF NOT EXISTS messages_enrich ON messages (enrich_status);
    CREATE INDEX IF NOT EXISTS messages_id ON messages (id);
    CREATE INDEX IF NOT EXISTS messages_sender ON messages (sender_jid);

    CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
      text, enriched_text, sender_name,
      content='messages', content_rowid='rowid', tokenize='unicode61 remove_diacritics 2'
    );
    CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
      INSERT INTO messages_fts(rowid, text, enriched_text, sender_name)
      VALUES (new.rowid, new.text, new.enriched_text, new.sender_name);
    END;
    CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
      INSERT INTO messages_fts(messages_fts, rowid, text, enriched_text, sender_name)
      VALUES ('delete', old.rowid, old.text, old.enriched_text, old.sender_name);
    END;
    CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE OF text, enriched_text, sender_name ON messages BEGIN
      INSERT INTO messages_fts(messages_fts, rowid, text, enriched_text, sender_name)
      VALUES ('delete', old.rowid, old.text, old.enriched_text, old.sender_name);
      INSERT INTO messages_fts(rowid, text, enriched_text, sender_name)
      VALUES (new.rowid, new.text, new.enriched_text, new.sender_name);
    END;

    CREATE TABLE IF NOT EXISTS kv (
      k TEXT PRIMARY KEY,
      v TEXT,
      updated_at INTEGER
    );
  `)
  return db
}

export function setKv(db, k, v) {
  db.prepare('INSERT INTO kv (k, v, updated_at) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, updated_at = excluded.updated_at')
    .run(k, typeof v === 'string' ? v : JSON.stringify(v), Date.now())
}

export function getKv(db, k) {
  return db.prepare('SELECT v, updated_at FROM kv WHERE k = ?').get(k)
}

export async function alert(text) {
  const url = process.env.ALERT_WEBHOOK_URL
  console.error(`[alert] ${text}`)
  if (!url) return
  try {
    await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: `[whatsapp-mcp] ${text}` }),
      signal: AbortSignal.timeout(10_000),
    })
  } catch (e) {
    console.error('alert webhook failed', e.message)
  }
}
