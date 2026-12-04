#!/usr/bin/env node
// Завантажує оцінки підкатегорій із leaf_scores.tsv у таблицю leaf_score бази prom.db.
// Формат рядка: cat_id, зберігання, митниця, повторна покупка, беруть по кілька, націнка (кожна 0–2), примітка.
// Оцінки можна правити руками в цьому файлі й запускати скрипт знову: node load-scores.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from './db.mjs';

const file = path.join(path.dirname(fileURLToPath(import.meta.url)), 'leaf_scores.tsv');
const db = openDb();
db.exec(`CREATE TABLE IF NOT EXISTS leaf_score (cat_id INTEGER PRIMARY KEY, shelf INTEGER, customs INTEGER, ltv INTEGER, multi INTEGER, markup INTEGER, note TEXT)`);
const put = db.prepare('INSERT OR REPLACE INTO leaf_score VALUES (?, ?, ?, ?, ?, ?, ?)');
let n = 0; const bad = [];
db.exec('BEGIN');
db.exec('DELETE FROM leaf_score');
for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
  if (!line.trim()) continue;
  const [id, s, c, l, m, p, note] = line.split('\t');
  const v = [s, c, l, m, p].map(Number);
  if (!/^\d+$/.test(id) || v.some(x => ![0, 1, 2].includes(x))) { bad.push(line); continue; }
  put.run(Number(id), ...v, note?.trim() || null);
  n++;
}
db.exec('COMMIT');
console.log(`Оцінено підкатегорій: ${n}${bad.length ? '; пропущено некоректних рядків: ' + bad.length : ''}`);
if (bad.length) console.log(bad.slice(0, 5).join('\n'));
db.close();
