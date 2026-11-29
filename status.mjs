#!/usr/bin/env node
// Короткий стан бази одного розділу (для запусків на GitHub).
//   node status.mjs <розділ> [--before <файл попереднього стану>]  → друкує JSON
import fs from 'node:fs';
import { openDb } from './db.mjs';

const root = process.argv[2];
const beforeIdx = process.argv.indexOf('--before');
const db = openDb();
db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
const q = db.prepare(`SELECT coalesce(sum(state = 'pending'), 0) AS pending, coalesce(sum(state = 'done'), 0) AS done,
                             min(CASE WHEN state = 'pending' THEN lo END) AS at, count(*) AS bands FROM queue WHERE root = ?`).get(root);
const seen = Number(db.prepare('SELECT value FROM meta WHERE key = ?').get('seen:' + root)?.value ?? 0);
const products = db.prepare('SELECT count(*) AS n FROM products WHERE root = ?').get(root).n;
db.close();

let seenBefore = null;
if (beforeIdx >= 0) { try { seenBefore = JSON.parse(fs.readFileSync(process.argv[beforeIdx + 1], 'utf8')).seen; } catch { /* першого разу файла ще немає */ } }

console.log(JSON.stringify({
  root,
  pending: q.pending,
  done: q.done,
  finished: q.bands > 0 && q.pending === 0,
  atPrice: q.at == null ? null : q.at / 100,
  seen,
  products,
  progressed: seenBefore == null ? seen > 0 : seen > seenBefore,
  updated: new Date().toISOString(),
}));
