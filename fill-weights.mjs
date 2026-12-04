#!/usr/bin/env node
// Заповнює приблизну вагу товарів із назви (де вона вказана) у таблицю prod_extra бази prom.db.
// Вагу, яку вже поставила модель (weight_src = 'model'), не чіпає. Запуск: node fill-weights.mjs
import { openDb } from './db.mjs';
import { weightFromName } from './weight.mjs';

const db = openDb();
db.exec('CREATE TABLE IF NOT EXISTS prod_extra (id INTEGER PRIMARY KEY, weight_g REAL, weight_src TEXT, cls TEXT)');
const put = db.prepare(`INSERT INTO prod_extra (id, weight_g, weight_src) VALUES (?, ?, 'name')
  ON CONFLICT(id) DO UPDATE SET weight_g = excluded.weight_g, weight_src = 'name' WHERE prod_extra.weight_src IS NULL OR prod_extra.weight_src = 'name'`);
const rows = db.prepare('SELECT id, name FROM products').all();
let n = 0;
db.exec('BEGIN');
for (const r of rows) { const g = weightFromName(r.name); if (g) { put.run(r.id, g); n++; } }
db.exec('COMMIT');
console.log(`Товарів: ${rows.length}, вага знайдена в назві: ${n}`);
db.close();
