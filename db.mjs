// Спільна база для збирача (crawl.mjs) і сторінки пошуку (server.mjs).
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DB_PATH = process.env.PROM_DB || path.join(path.dirname(fileURLToPath(import.meta.url)), 'prom.db');

export function openDb(file = DB_PATH) {
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 10000;
    PRAGMA synchronous = NORMAL;

    CREATE TABLE IF NOT EXISTS products (
      id             INTEGER PRIMARY KEY,
      name           TEXT NOT NULL,
      name_lc        TEXT NOT NULL,
      price          REAL NOT NULL,
      old_price      REAL,
      rating         REAL NOT NULL,
      reviews        INTEGER NOT NULL,
      seller         TEXT,
      seller_id      INTEGER,
      seller_pct     INTEGER,
      seller_reviews INTEGER,
      presence       TEXT,
      image          TEXT,
      url            TEXT NOT NULL,
      cat_id         INTEGER,
      cat1           TEXT,
      cat2           TEXT,
      leaf           TEXT,
      cat_path       TEXT,
      root           TEXT NOT NULL,
      updated_at     TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS p_cat     ON products (cat1, cat2, leaf);
    CREATE INDEX IF NOT EXISTS p_price   ON products (price);
    CREATE INDEX IF NOT EXISTS p_reviews ON products (reviews);
    CREATE INDEX IF NOT EXISTS p_rating  ON products (rating);

    -- Черга цінових відрізків: кожен рядок — «категорія + ціна від/до» (у копійках).
    CREATE TABLE IF NOT EXISTS queue (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      root        TEXT NOT NULL,
      alias       TEXT NOT NULL,
      lo          INTEGER NOT NULL,
      hi          INTEGER NOT NULL,
      state       TEXT NOT NULL DEFAULT 'pending',
      total       INTEGER,
      next_offset INTEGER NOT NULL DEFAULT 0,
      note        TEXT
    );
    CREATE INDEX IF NOT EXISTS q_state ON queue (state, root, lo);

    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
  `);
  return db;
}
