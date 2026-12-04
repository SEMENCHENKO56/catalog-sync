#!/usr/bin/env node
// Записує в базу оцінки моделі (вага в грамах і позначка «витратне / ні») з файлів out*.tsv.
//   node apply-estimates.mjs <тека з результатами> [ще тека …]
// Правило ваги: якщо вага з назви та оцінка моделі сходяться (не більш як утричі) — беремо точну з назви,
// інакше вірю моделі: число в назві часто означає місткість чи навантаження, а не вагу.
import fs from 'node:fs';
import path from 'node:path';
import { openDb } from './db.mjs';
import { weightFromName } from './weight.mjs';

const dirs = process.argv.slice(2);
if (!dirs.length) { console.error('Вкажіть теку з файлами out*.tsv'); process.exit(1); }

const est = new Map();
for (const dir of dirs)
  for (const f of fs.readdirSync(dir).filter(x => /^out\d+.*\.tsv$/.test(x)))
    for (const l of fs.readFileSync(path.join(dir, f), 'utf8').split(/\r?\n/)) {
      const m = /^\s*(\d+)\s*[|\t]\s*([AN])\s*[|\t]\s*(\d+(?:[.,]\d+)?)/.exec(l);
      if (!m) continue;
      const g = Number(m[3].replace(',', '.'));
      if (g > 0 && g < 100000) est.set(Number(m[1]), { cls: m[2], g });
    }

const db = openDb();
db.exec('CREATE TABLE IF NOT EXISTS prod_extra (id INTEGER PRIMARY KEY, weight_g REAL, weight_src TEXT, cls TEXT)');
const prods = new Map(db.prepare('SELECT id, name, name_lc, cat_id FROM products').all().map(r => [r.id, r]));

// Однакові товари мають отримати однакову позначку: у межах підкатегорії групуємо за першими двома словами назви
// і, якщо більшість переконлива (від 70%), вирівнюємо решту під неї.
const groups = new Map();
for (const [id, e] of est) {
  const p = prods.get(id); if (!p) continue;
  const key = p.cat_id + '|' + p.name_lc.split(/\s+/).slice(0, 2).join(' ');
  (groups.get(key) ?? groups.set(key, []).get(key)).push(e);
}
let smoothed = 0;
for (const list of groups.values()) {
  if (list.length < 8) continue;
  const a = list.filter(e => e.cls === 'A').length;
  const major = a / list.length >= 0.7 ? 'A' : a / list.length <= 0.3 ? 'N' : null;
  if (major) for (const e of list) if (e.cls !== major) { e.cls = major; smoothed++; }
}

const put = db.prepare(`INSERT INTO prod_extra (id, weight_g, weight_src, cls) VALUES (?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET weight_g = excluded.weight_g, weight_src = excluded.weight_src, cls = excluded.cls`);
let n = 0, fromName = 0, fromModel = 0, overruled = 0;
db.exec('BEGIN');
for (const [id, e] of est) {
  const p = prods.get(id); if (!p) continue;
  if (/обманк/.test(p.name_lc)) e.cls = 'N'; // «обманки» лямбда-зонда — деталь тюнінгу, не витратне
  const nameW = weightFromName(p.name);
  let g = e.g, src = 'model';
  if (nameW) { const r = e.g / nameW; if (r >= 1 / 3 && r <= 3) { g = nameW; src = 'name'; } else overruled++; }
  put.run(id, g, src, e.cls);
  n++; src === 'name' ? fromName++ : fromModel++;
}
db.exec('COMMIT');
console.log(`Записано: ${n}. Вага з назви (підтверджена моделлю): ${fromName}, оцінка моделі: ${fromModel}.`);
console.log(`Число з назви відхилено як «не вага»: ${overruled}. Позначок вирівняно за групою: ${smoothed}.`);
db.close();
