#!/usr/bin/env node
// Сторінка пошуку по зібраній базі. Запуск: node server.mjs → http://localhost:4780
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from './db.mjs';
import { syncFromCloud, cloudRepo } from './sync.mjs';

const PORT = Number(process.env.PORT ?? 4780);
const DIR = path.dirname(fileURLToPath(import.meta.url));
// Дві окремі бази: кожна — свій файл, свій діапазон цін і свій типовий поріг оцінки.
const BASES = {
  '10-500': { file: path.join(DIR, 'prom.db'), title: '10–500 ₴', rmin: 4.8 },
  '500-1200': { file: path.join(DIR, 'prom-500-1200.db'), title: '500–1200 ₴', rmin: 4.7 },
  // Третя вкладка — не окремий збір, а вибірка з бази 10–500: лише витратні матеріали, з вагою й коефіцієнтом.
  consumables: { file: path.join(DIR, 'prom.db'), title: 'Витратні', rmin: 4.8, onlyConsumables: true },
  // Четверта вкладка — розрахунок: ті самі витратні, але лише з оціненими підкатегоріями (зберігання, митниця, повтор, по кілька, націнка).
  calc: { file: path.join(DIR, 'prom.db'), title: 'Розрахунок', rmin: 4.8, onlyConsumables: true, scored: true },
};
const DELIVERY_PER_KG = 200; // грн за кілограм
// Одне з'єднання на файл (вкладки «10–500» і «Витратні» читають ту саму базу).
const byFile = new Map();
const dbs = Object.fromEntries(Object.entries(BASES).map(([k, b]) => {
  if (!byFile.has(b.file)) {
    const d = openDb(b.file);
    // База читається з пам'яті, а не з диска щоразу — пошук відповідає в кілька разів швидше.
    d.exec('PRAGMA mmap_size = 1073741824; PRAGMA cache_size = -64000;');
    byFile.set(b.file, d);
  }
  return [k, byFile.get(b.file)];
}));
// cat_class: позначка підкатегорій (A — витратне, M — змішане, N — інше).
// prod_extra: дані по окремому товару — приблизна вага в грамах, звідки вона (name/model) і позначка для товарів зі змішаних підкатегорій.
for (const d of byFile.values()) d.exec(`
  CREATE TABLE IF NOT EXISTS cat_class (cat_id INTEGER PRIMARY KEY, cls TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS prod_extra (id INTEGER PRIMARY KEY, weight_g REAL, weight_src TEXT, cls TEXT);
  CREATE TABLE IF NOT EXISTS stars (id INTEGER PRIMARY KEY, added TEXT);
  CREATE TABLE IF NOT EXISTS leaf_score (cat_id INTEGER PRIMARY KEY, shelf INTEGER, customs INTEGER, ltv INTEGER, multi INTEGER, markup INTEGER, note TEXT);
  CREATE TABLE IF NOT EXISTS prod_facts (id INTEGER PRIMARY KEY, orders INTEGER, min_order_sum REAL, ws_price REAL, ws_qty INTEGER, wholesale TEXT,
    manufacturer TEXT, country TEXT, weight_attr TEXT, seller_orders TEXT, op_sample INTEGER, op_last TEXT, op_repeat INTEGER, op_multi INTEGER,
    gone INTEGER NOT NULL DEFAULT 0, fetched_at TEXT);`); // prod_facts: дозібрані з картки товару факти (facts.mjs) // stars: товари, які користувач позначив зірочкою
// Товари разом із вагою, доставкою і коефіцієнтом (ціна за грам)
const SRC = `(SELECT p.*, e.weight_g, e.weight_src, e.cls AS pcls,
                     EXISTS (SELECT 1 FROM stars s WHERE s.id = p.id) AS starred,
                     CASE WHEN e.weight_g > 0 THEN round(p.price / e.weight_g, 2) END AS coef,
                     CASE WHEN e.weight_g > 0 THEN round(e.weight_g / 1000.0 * ${DELIVERY_PER_KG}, 2) END AS delivery,
                     ls.shelf, ls.customs, ls.ltv, ls.multi, ls.markup, ls.note AS score_note,
                     ls.shelf + ls.customs + ls.ltv + ls.multi + ls.markup AS score,
                     f.orders, f.min_order_sum, f.ws_price, f.ws_qty, f.manufacturer, f.country, f.seller_orders,
                     f.op_repeat, f.op_multi, f.gone, round(f.orders * p.price) AS turnover
              FROM products p LEFT JOIN prod_extra e ON e.id = p.id LEFT JOIN leaf_score ls ON ls.cat_id = p.cat_id
                   LEFT JOIN prod_facts f ON f.id = p.id)`;
// Якщо товар оцінювала модель — вірю її позначці; інакше — позначці підкатегорії.
const IS_CONSUMABLE = `(CASE WHEN pcls IS NOT NULL THEN pcls = 'A' ELSE cat_id IN (SELECT cat_id FROM cat_class WHERE cls = 'A') END)`;
const PER_PAGE = 60;

// Якщо збір іде на GitHub (є cloud.json) — підтягуємо свіжі бази при запуску й далі кожні 20 хвилин.
let lastSync = null, syncing = false;
async function sync() {
  if (!cloudRepo() || syncing) return;
  syncing = true;
  try { await syncFromCloud(dbs); lastSync = new Date().toLocaleString('uk-UA'); }
  catch (e) { console.log('  GitHub: ' + e.message); }
  finally { syncing = false; }
}
sync(); setInterval(sync, 20 * 60000);

const SORTS = {
  reviews: 'reviews DESC, rating DESC, id',
  rating: 'rating DESC, reviews DESC, id',
  price_asc: 'price ASC, id',
  price_desc: 'price DESC, id',
  name: 'name_lc ASC, id',
  coef: 'coef IS NULL, coef DESC, reviews DESC, id',
  weight: 'weight_g IS NULL, weight_g ASC, id',
  score: 'score IS NULL, score DESC, reviews DESC, coef DESC, id',
  orders: 'orders IS NULL, orders DESC, reviews DESC, id',
  turnover: 'turnover IS NULL, turnover DESC, reviews DESC, id',
};

function buildWhere(q, base) {
  const where = [], args = [];
  const num = k => (q.get(k) !== null && q.get(k) !== '' && !Number.isNaN(Number(q.get(k))) ? Number(q.get(k)) : null);
  const add = (sql, v) => { where.push(sql); args.push(v); };
  if (num('pmin') !== null) add('price >= ?', num('pmin'));
  if (num('pmax') !== null) add('price <= ?', num('pmax'));
  add('rating >= ?', num('rmin') ?? base.rmin);
  add('reviews >= ?', num('cmin') ?? 5);
  if (num('spct') !== null) add('seller_pct >= ?', num('spct'));
  for (const k of ['cat1', 'cat2', 'leaf']) if (q.get(k)) add(`${k} = ?`, q.get(k));
  if (q.get('seller')) add('lower(seller) LIKE ?', '%' + q.get('seller').toLowerCase() + '%');
  if (base.onlyConsumables) where.push(IS_CONSUMABLE);
  if (base.scored) where.push('score IS NOT NULL', 'coalesce(gone, 0) = 0'); // зниклі з Prom товари в розрахунку не показуємо
  if (num('omin') !== null) add('orders >= ?', num('omin'));
  if (q.get('ws') === '1') where.push('ws_price IS NOT NULL');
  if (q.get('country')) add('country LIKE ?', '%' + q.get('country') + '%');
  if (num('smin') !== null) add('score >= ?', num('smin'));
  if (num('customs') !== null) add('customs >= ?', num('customs'));
  if (q.get('shelf2') === '1') where.push('shelf = 2');
  if (q.get('ltv2') === '1') where.push('ltv = 2');
  if (q.get('multi2') === '1') where.push('multi = 2');
  if (num('kmin') !== null) add('coef >= ?', num('kmin'));
  if (num('wmax') !== null) add('weight_g <= ?', num('wmax'));
  if (q.get('wknown') === '1') where.push('weight_g > 0');
  if (q.get('star') === '1') where.push('starred = 1');
  if (q.get('cls') === 'A') where.push(IS_CONSUMABLE);
  if (q.get('cls') === 'AM') where.push(`cat_id IN (SELECT cat_id FROM cat_class WHERE cls IN ('A', 'M'))`);
  if (q.get('cls') === 'M') where.push(`cat_id IN (SELECT cat_id FROM cat_class WHERE cls = 'M')`);
  if (q.get('avail') === '1') where.push(`presence IN ('В наявності', 'Готово до відправки')`);
  for (const word of (q.get('q') ?? '').toLowerCase().split(/\s+/).filter(Boolean).slice(0, 6)) add('name_lc LIKE ?', '%' + word + '%');
  return { sql: where.length ? 'WHERE ' + where.join(' AND ') : '', args };
}

// Один товар у десяти кольорах — це десять рядків. «Без дублів» лишає один: групуємо за продавцем, підкатегорією,
// кількістю відгуків (у варіантів вона спільна) і початком назви.
function fromClause(q, w) {
  if (q.get('dedupe') !== '1') return `${SRC} ${w.sql}`;
  return `(SELECT *, row_number() OVER (PARTITION BY seller_id, cat_id, reviews, substr(name_lc, 1, 18) ORDER BY orders DESC, coef DESC, id) AS rn
           FROM ${SRC} ${w.sql}) WHERE rn = 1`;
}
const defaultSort = base => SORTS[base.scored ? 'score' : base.onlyConsumables ? 'coef' : 'reviews'];

function json(res, data) {
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

http.createServer((req, res) => {
  const u = new URL(req.url, 'http://localhost');
  const q = u.searchParams;
  const baseKey = BASES[q.get('base')] ? q.get('base') : '10-500';
  const base = BASES[baseKey], db = dbs[baseKey];
  try {
    if (u.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(fs.readFileSync(path.join(DIR, 'index.html')));
    }
    if (u.pathname === '/api/search') {
      const w = buildWhere(q, base);
      const page = Math.max(1, Number(q.get('page')) || 1);
      const order = SORTS[q.get('sort')] ?? defaultSort(base);
      const from = fromClause(q, w);
      const total = db.prepare(`SELECT count(*) AS n FROM ${from}`).get(...w.args).n;
      const rows = db.prepare(`SELECT id, name, price, old_price, rating, reviews, seller, seller_pct, seller_reviews, presence, image, url, cat_path,
                                      weight_g, weight_src, coef, delivery, starred, score, shelf, customs, ltv, multi, markup, score_note,
                                      orders, min_order_sum, ws_price, ws_qty, manufacturer, country, seller_orders, op_repeat, op_multi, turnover
                               FROM ${from} ORDER BY ${order} LIMIT ${PER_PAGE} OFFSET ?`).all(...w.args, (page - 1) * PER_PAGE);
      return json(res, { total, page, perPage: PER_PAGE, rows });
    }
    if (u.pathname === '/api/cats') {
      // Наступний рівень категорій з урахуванням решти фільтрів
      const level = q.get('cat2') ? 'leaf' : q.get('cat1') ? 'cat2' : 'cat1';
      const w = buildWhere(q, base);
      const rows = db.prepare(`SELECT ${level} AS name, count(*) AS n FROM ${SRC} ${w.sql ? w.sql + ' AND' : 'WHERE'} ${level} IS NOT NULL
                               GROUP BY ${level} ORDER BY n DESC`).all(...w.args);
      return json(res, { level, rows });
    }
    if (u.pathname === '/api/leafs') {
      // Підкатегорії за балом — з урахуванням усіх фільтрів, крім самого вибору розділу/категорії.
      const q2 = new URLSearchParams(q); for (const k of ['cat1', 'cat2', 'leaf']) q2.delete(k);
      const w = buildWhere(q2, base);
      const rows = db.prepare(`SELECT cat1, cat2, leaf, score, shelf, customs, ltv, multi, markup, score_note, count(*) AS n,
                                      round(avg(coef), 1) AS coef, sum(reviews) AS reviews, sum(orders) AS orders, sum(orders IS NOT NULL) AS known
                               FROM ${fromClause(q2, w)} ${q2.get('dedupe') === '1' ? 'AND' : (w.sql ? 'AND' : 'WHERE')} score IS NOT NULL
                               GROUP BY cat_id ORDER BY score DESC, n DESC LIMIT 400`).all(...w.args);
      return json(res, { rows });
    }
    if (u.pathname === '/api/stats') {
      const s = db.prepare(`SELECT count(*) AS products, max(updated_at) AS updated FROM ${SRC} ${base.onlyConsumables ? 'WHERE ' + IS_CONSUMABLE : ''}`).get();
      const withWeight = db.prepare(`SELECT count(*) AS n FROM ${SRC} WHERE weight_g > 0 ${base.onlyConsumables ? 'AND ' + IS_CONSUMABLE : ''}`).get().n;
      const queue = db.prepare(`SELECT root, sum(state = 'pending') AS pending, sum(state = 'done') AS done,
                                       min(CASE WHEN state = 'pending' THEN lo END) AS at FROM queue GROUP BY root`).all();
      const seen = db.prepare(`SELECT sum(CAST(value AS INTEGER)) AS n FROM meta WHERE key LIKE 'seen:%'`).get().n ?? 0;
      const facts = db.prepare('SELECT count(*) AS n FROM prod_facts').get().n;
      return json(res, { ...s, seen, queue, facts, cloud: cloudRepo(), lastSync, syncing, withWeight, consumables: !!base.onlyConsumables, base: baseKey, title: base.title, rmin: base.rmin, bases: Object.entries(BASES).map(([k, b]) => ({ key: k, title: b.title })) });
    }
    if (u.pathname === '/api/star') {
      const id = Number(q.get('id'));
      if (!Number.isInteger(id) || id <= 0) return json(res, { ok: false });
      if (q.get('on') === '1') db.prepare("INSERT OR IGNORE INTO stars (id, added) VALUES (?, datetime('now', 'localtime'))").run(id);
      else db.prepare('DELETE FROM stars WHERE id = ?').run(id);
      return json(res, { ok: true, starred: q.get('on') === '1', total: db.prepare('SELECT count(*) AS n FROM stars').get().n });
    }
    if (u.pathname === '/api/sync') {
      sync(); // у фоні; стан видно в /api/stats
      return json(res, { started: true });
    }
    if (u.pathname === '/api/export') {
      const w = buildWhere(q, base);
      const order = SORTS[q.get('sort')] ?? defaultSort(base);
      const rows = db.prepare(`SELECT name, price, weight_g, delivery, coef, score, shelf, customs, ltv, multi, markup, score_note, orders, turnover, ws_price, ws_qty, min_order_sum, country, manufacturer, rating, reviews, seller, seller_pct, presence, cat_path, url
                               FROM ${fromClause(q, w)} ORDER BY ${order} LIMIT 200000`).all(...w.args);
      const cell = v => '"' + String(v ?? '').replace(/"/g, '""') + '"';
      const csv = ['Назва;Ціна, грн;Вага, г;Доставка, грн;Коефіцієнт (грн/г);Бал (0-10);Зберігання;Митниця;Повторна покупка;Беруть по кілька;Націнка;Примітка до митниці;Замовлень;Виторг (замовлення × ціна), грн;Оптова ціна, грн;Опт від, шт;Мін. сума замовлення, грн;Країна;Виробник;Оцінка;Відгуків;Продавець;Позитивних у продавця, %;Наявність;Категорія;Посилання']
        .concat(rows.map(r => Object.values(r).map(cell).join(';'))).join('\r\n');
      res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="prom-${baseKey}.csv"` });
      return res.end('﻿' + csv);
    }
    res.writeHead(404).end('not found');
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' }).end(String(e.message));
  }
}).listen(PORT, '127.0.0.1', () => console.log(`Пошук відкрито: http://localhost:${PORT}  (закрити — Ctrl+C)`));
