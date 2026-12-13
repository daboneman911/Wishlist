import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export function openDb(file) {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      url TEXT NOT NULL UNIQUE,
      title TEXT,
      image TEXT,
      site TEXT,
      notes TEXT,
      price REAL,
      currency TEXT,
      original_price REAL,
      lowest_price REAL,
      target_price REAL,
      available INTEGER,
      status TEXT NOT NULL DEFAULT 'pending',
      error TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      last_checked TEXT,
      last_changed TEXT
    );
    CREATE TABLE IF NOT EXISTS price_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
      price REAL NOT NULL,
      currency TEXT,
      checked_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_history_item ON price_history(item_id, checked_at);
  `);

  // Migrations for databases created by earlier versions.
  const cols = new Set(db.prepare('PRAGMA table_info(items)').all().map((c) => c.name));
  if (!cols.has('merchant')) db.exec('ALTER TABLE items ADD COLUMN merchant TEXT');
  if (!cols.has('merchant_locked')) db.exec('ALTER TABLE items ADD COLUMN merchant_locked INTEGER NOT NULL DEFAULT 0');
  if (!cols.has('brand')) db.exec('ALTER TABLE items ADD COLUMN brand TEXT');
  if (!cols.has('brand_locked')) db.exec('ALTER TABLE items ADD COLUMN brand_locked INTEGER NOT NULL DEFAULT 0');
  if (!cols.has('purchased_at')) db.exec('ALTER TABLE items ADD COLUMN purchased_at TEXT');

  const q = {
    all: db.prepare('SELECT * FROM items ORDER BY created_at DESC, id DESC'),
    get: db.prepare('SELECT * FROM items WHERE id = ?'),
    byUrl: db.prepare('SELECT * FROM items WHERE url = ?'),
    insert: db.prepare('INSERT INTO items (url, title, site, merchant, notes) VALUES (?, ?, ?, ?, ?)'),
    del: db.prepare('DELETE FROM items WHERE id = ?'),
    history: db.prepare('SELECT price, currency, checked_at FROM price_history WHERE item_id = ? ORDER BY checked_at, id'),
    addHistory: db.prepare('INSERT INTO price_history (item_id, price, currency) VALUES (?, ?, ?)'),
    stale: db.prepare(
      "SELECT * FROM items WHERE purchased_at IS NULL AND (last_checked IS NULL OR last_checked < datetime('now', ?)) ORDER BY last_checked"
    ),
  };

  return {
    raw: db,
    list: () => q.all.all(),
    get: (id) => q.get.get(id),
    byUrl: (url) => q.byUrl.get(url),
    insert(url, title, site, merchant, notes) {
      const r = q.insert.run(url, title ?? null, site ?? null, merchant ?? null, notes ?? null);
      return q.get.get(r.lastInsertRowid);
    },
    remove: (id) => q.del.run(id).changes > 0,
    history: (id) => q.history.all(id),
    addHistory: (id, price, currency) => q.addHistory.run(id, price, currency ?? null),
    stale: (hours) => q.stale.all(`-${hours} hours`),
    update(id, fields) {
      const keys = Object.keys(fields);
      if (!keys.length) return q.get.get(id);
      const sql = `UPDATE items SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`;
      db.prepare(sql).run(...keys.map((k) => fields[k]), id);
      return q.get.get(id);
    },
  };
}
