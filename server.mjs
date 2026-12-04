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
};
const dbs = Object.fromEntries(Object.entries(BASES).map(([k, b]) => [k, openDb(b.file)]));
// Позначка підкатегорій: A — витратне, M — змішане, N — інше (заповнюється окремо, див. cat_class).
for (const d of Object.values(dbs)) d.exec('CREATE TABLE IF NOT EXISTS cat_class (cat_id INTEGER PRIMARY KEY, cls TEXT NOT NULL)');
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
  if (q.get('cls') === 'A') where.push(`cat_id IN (SELECT cat_id FROM cat_class WHERE cls = 'A')`);
  if (q.get('cls') === 'AM') where.push(`cat_id IN (SELECT cat_id FROM cat_class WHERE cls IN ('A', 'M'))`);
  if (q.get('cls') === 'M') where.push(`cat_id IN (SELECT cat_id FROM cat_class WHERE cls = 'M')`);
  if (q.get('avail') === '1') where.push(`presence IN ('В наявності', 'Готово до відправки')`);
  for (const word of (q.get('q') ?? '').toLowerCase().split(/\s+/).filter(Boolean).slice(0, 6)) add('name_lc LIKE ?', '%' + word + '%');
  return { sql: where.length ? 'WHERE ' + where.join(' AND ') : '', args };
}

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
      const order = SORTS[q.get('sort')] ?? SORTS.reviews;
      const total = db.prepare(`SELECT count(*) AS n FROM products ${w.sql}`).get(...w.args).n;
      const rows = db.prepare(`SELECT id, name, price, old_price, rating, reviews, seller, seller_pct, seller_reviews, presence, image, url, cat_path
                               FROM products ${w.sql} ORDER BY ${order} LIMIT ${PER_PAGE} OFFSET ?`).all(...w.args, (page - 1) * PER_PAGE);
      return json(res, { total, page, perPage: PER_PAGE, rows });
    }
    if (u.pathname === '/api/cats') {
      // Наступний рівень категорій з урахуванням решти фільтрів
      const level = q.get('cat2') ? 'leaf' : q.get('cat1') ? 'cat2' : 'cat1';
      const w = buildWhere(q, base);
      const rows = db.prepare(`SELECT ${level} AS name, count(*) AS n FROM products ${w.sql ? w.sql + ' AND' : 'WHERE'} ${level} IS NOT NULL
                               GROUP BY ${level} ORDER BY n DESC`).all(...w.args);
      return json(res, { level, rows });
    }
    if (u.pathname === '/api/stats') {
      const s = db.prepare('SELECT count(*) AS products, max(updated_at) AS updated FROM products').get();
      const queue = db.prepare(`SELECT root, sum(state = 'pending') AS pending, sum(state = 'done') AS done,
                                       min(CASE WHEN state = 'pending' THEN lo END) AS at FROM queue GROUP BY root`).all();
      const seen = db.prepare(`SELECT sum(CAST(value AS INTEGER)) AS n FROM meta WHERE key LIKE 'seen:%'`).get().n ?? 0;
      return json(res, { ...s, seen, queue, cloud: cloudRepo(), lastSync, syncing, base: baseKey, title: base.title, rmin: base.rmin, bases: Object.entries(BASES).map(([k, b]) => ({ key: k, title: b.title })) });
    }
    if (u.pathname === '/api/sync') {
      sync(); // у фоні; стан видно в /api/stats
      return json(res, { started: true });
    }
    if (u.pathname === '/api/export') {
      const w = buildWhere(q, base);
      const order = SORTS[q.get('sort')] ?? SORTS.reviews;
      const rows = db.prepare(`SELECT name, price, rating, reviews, seller, seller_pct, presence, cat_path, url
                               FROM products ${w.sql} ORDER BY ${order} LIMIT 200000`).all(...w.args);
      const cell = v => '"' + String(v ?? '').replace(/"/g, '""') + '"';
      const csv = ['Назва;Ціна, грн;Оцінка;Відгуків;Продавець;Позитивних у продавця, %;Наявність;Категорія;Посилання']
        .concat(rows.map(r => Object.values(r).map(cell).join(';'))).join('\r\n');
      res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="prom-${baseKey}.csv"` });
      return res.end('﻿' + csv);
    }
    res.writeHead(404).end('not found');
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' }).end(String(e.message));
  }
}).listen(PORT, '127.0.0.1', () => console.log(`Пошук відкрито: http://localhost:${PORT}  (закрити — Ctrl+C)`));
