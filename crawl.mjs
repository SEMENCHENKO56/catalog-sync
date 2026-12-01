#!/usr/bin/env node
// Збирач Prom.ua: проходить розділ від найдешевших до найдорожчих і зберігає в базу
// товари з відгуками.
//
//   node crawl.mjs Dom-i-sad                 один розділ (назва з адреси prom.ua/ua/<назва>)
//   node crawl.mjs Dom-i-sad Instrument      кілька розділів по черзі
//   node crawl.mjs                           продовжити все, що вже є в черзі
//
// Можна зупинити будь-коли (Ctrl+C) і запустити знову — продовжить з того ж місця.
// Щоб пройти розділ заново (оновити ціни й відгуки): node crawl.mjs Dom-i-sad --restart

import { openDb } from './db.mjs';

// ── Налаштування ────────────────────────────────────────────────────────────
const PRICE_FROM = Number(process.env.PROM_PRICE_FROM || 10);  // грн; для другої бази: PROM_PRICE_FROM=500
const PRICE_TO = Number(process.env.PROM_PRICE_TO || 500);     // грн;                   PROM_PRICE_TO=1200
const SAVE_MIN_RATING = 4.5;  // у базу потрапляє трохи ширше, ніж показує пошук,
const SAVE_MIN_REVIEWS = 3;   // щоб пороги можна було міняти без нового збору
const DELAY_MS = 700;         // пауза між запитами
const PAGE = 90;              // товарів за один запит (більше Prom не віддає)
const CAP = 5000;             // якщо у відрізку більше позицій — ділимо ціну навпіл
// ────────────────────────────────────────────────────────────────────────────

const args = process.argv.slice(2);
const restart = args.includes('--restart');
const maxMinIdx = args.indexOf('--max-minutes');
const deadline = maxMinIdx >= 0 ? Date.now() + Number(args[maxMinIdx + 1]) * 60000 : Infinity; // для запусків на GitHub
const roots = args.filter((a, i) => !a.startsWith('--') && !(maxMinIdx >= 0 && i === maxMinIdx + 1));

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';
const QUERY = `query L($alias: String!, $params: Any, $sort: String, $offset: Int, $limit: Int) {
  listing: categoryListing(alias: $alias, params: $params, sort: $sort, offset: $offset, limit: $limit) {
    categories { childCategoriesExtended { alias caption type } }
    page {
      total
      products {
        product {
          id name urlText price discountedPrice image(width: 200, height: 200)
          productOpinionCounters { rating count }
          catalogPresence { title }
          category { id caption path { id caption } }
          company { id name opinionStats { opinionPositivePercent opinionTotal } }
        }
      }
    }
  }
}`;

const sleep = ms => new Promise(r => setTimeout(r, ms));
const uah = k => (k / 100).toFixed(2);

let stopping = false;
process.on('SIGINT', () => {
  if (stopping) process.exit(1);
  stopping = true;
  console.log('\nЗупиняюсь після поточного запиту… (зібране збережено)');
});

async function fetchListing(alias, lo, hi, offset) {
  const params = { price_local__gte: uah(lo), price_local__lte: uah(hi), binary_filters: [], sort: 'price' };
  const body = JSON.stringify({ operationName: 'L', query: QUERY, variables: { alias, params, sort: 'price', offset, limit: PAGE } });
  for (let attempt = 1; ; attempt++) {
    try {
      const r = await fetch('https://prom.ua/graphql', {
        method: 'POST',
        headers: { 'User-Agent': UA, 'Content-Type': 'application/json', 'Accept-Language': 'uk-UA,uk;q=0.9', 'x-language': 'uk' },
        body,
        signal: AbortSignal.timeout(40000),
      });
      if (r.status === 403 || r.status === 429) throw Object.assign(new Error('Prom просить пригальмувати (HTTP ' + r.status + ')'), { slow: true });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const j = await r.json();
      if (j.errors || !j.data?.listing?.page) throw Object.assign(new Error('неочікувана відповідь: ' + JSON.stringify(j.errors ?? j).slice(0, 200)), { fatal: true });
      return j.data.listing;
    } catch (e) {
      // Немає інтернету, комп'ютер спав, Prom не відповідає — чекаємо скільки треба й пробуємо далі.
      // Здаємось лише тоді, коли Prom стабільно відповідає чимось незрозумілим.
      if (e.fatal && attempt >= 8) throw e;
      if (stopping || Date.now() > deadline) process.exit(0);
      const wait = e.slow ? Math.min(60000 * attempt, 600000) : Math.min(5000 * attempt, 300000);
      console.log(`\n  ${new Date().toLocaleTimeString('uk-UA')} ${e.cause?.code ?? e.message}; спроба ${attempt}, чекаю ${Math.round(wait / 1000)} с`);
      await sleep(wait);
    }
  }
}

const db = openDb();
const now = () => new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 19).replace('T', ' ');

const upsert = db.prepare(`
  INSERT INTO products (id, name, name_lc, price, old_price, rating, reviews, seller, seller_id, seller_pct, seller_reviews,
                        presence, image, url, cat_id, cat1, cat2, leaf, cat_path, root, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET
    name = excluded.name, name_lc = excluded.name_lc, price = excluded.price, old_price = excluded.old_price,
    rating = excluded.rating, reviews = excluded.reviews, seller = excluded.seller, seller_id = excluded.seller_id,
    seller_pct = excluded.seller_pct, seller_reviews = excluded.seller_reviews, presence = excluded.presence,
    image = excluded.image, url = excluded.url, cat_id = excluded.cat_id, cat1 = excluded.cat1, cat2 = excluded.cat2,
    leaf = excluded.leaf, cat_path = excluded.cat_path, root = excluded.root, updated_at = excluded.updated_at`);
const addBand = db.prepare('INSERT INTO queue (root, alias, lo, hi, note) VALUES (?, ?, ?, ?, ?)');
const bumpMeta = db.prepare(`INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + excluded.value`);
const setMeta = db.prepare(`INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`);

for (const root of roots) {
  const has = db.prepare('SELECT count(*) AS n FROM queue WHERE root = ?').get(root).n;
  if (restart && has) {
    db.prepare('DELETE FROM queue WHERE root = ?').run(root);
    db.prepare('DELETE FROM meta WHERE key = ?').run('seen:' + root);
  }
  if (restart || !has) addBand.run(root, root, PRICE_FROM * 100, PRICE_TO * 100, null);
}

const rootFilter = roots.length ? `AND root IN (${roots.map(() => '?').join(',')})` : '';
const nextBand = db.prepare(`SELECT * FROM queue WHERE state = 'pending' ${rootFilter} ORDER BY root, lo, id LIMIT 1`);

function saveProducts(root, products) {
  let saved = 0;
  for (const p of products) {
    const oc = p.productOpinionCounters ?? {};
    const price = Number(p.discountedPrice ?? p.price);
    if (!(price >= PRICE_FROM && price <= PRICE_TO)) continue; // рекламні вставки поза ціною
    if (!((oc.rating ?? 0) >= SAVE_MIN_RATING && (oc.count ?? 0) >= SAVE_MIN_REVIEWS)) continue;
    const pathNames = (p.category?.path ?? []).filter(c => c.id !== 0).map(c => c.caption);
    const full = Number(p.price);
    upsert.run(
      p.id, p.name, p.name.toLowerCase(), price, full > price ? full : null, oc.rating, oc.count,
      p.company?.name ?? null, p.company?.id ?? null,
      p.company?.opinionStats?.opinionPositivePercent ?? null, p.company?.opinionStats?.opinionTotal ?? null,
      p.catalogPresence?.title ?? null, p.image ?? null, `https://prom.ua/ua/p${p.id}-${p.urlText}.html`,
      p.category?.id ?? null, pathNames[0] ?? null, pathNames[1] ?? null, p.category?.caption ?? null,
      pathNames.join(' › '), root, now());
    saved++;
  }
  return saved;
}

let requests = 0;
const started = Date.now();
console.log(`Збір: ціна ${PRICE_FROM}–${PRICE_TO} ₴, від найдешевших. У базу: оцінка ≥ ${SAVE_MIN_RATING}, відгуків ≥ ${SAVE_MIN_REVIEWS}.`);

while (!stopping && Date.now() < deadline) {
  const band = roots.length ? nextBand.get(...roots) : nextBand.get();
  if (!band) { console.log('\nЧерга порожня — усе пройдено.'); break; }

  const listing = await fetchListing(band.alias, band.lo, band.hi, band.next_offset);
  requests++;
  const total = listing.page.total ?? 0;
  const products = (listing.page.products ?? []).map(x => x.product).filter(Boolean);

  // Забагато позицій для одного відрізка — Prom покаже лише частину. Ділимо.
  if (band.next_offset === 0 && total > CAP) {
    if (band.hi > band.lo) {
      const mid = Math.floor((band.lo + band.hi) / 2);
      db.exec('BEGIN');
      addBand.run(band.root, band.alias, band.lo, mid, null);
      addBand.run(band.root, band.alias, mid + 1, band.hi, null);
      db.prepare('DELETE FROM queue WHERE id = ?').run(band.id);
      db.exec('COMMIT');
      await sleep(DELAY_MS);
      continue;
    }
    // Одна-єдина ціна, а позицій усе одно забагато — спускаємось у підкатегорії.
    const kids = (listing.categories?.childCategoriesExtended ?? []).filter(c => c.type === 'category' && c.alias && c.alias !== band.alias);
    if (kids.length) {
      db.exec('BEGIN');
      for (const k of kids) addBand.run(band.root, k.alias, band.lo, band.hi, 'з ' + band.alias);
      db.prepare('DELETE FROM queue WHERE id = ?').run(band.id);
      db.exec('COMMIT');
      console.log(`\n  ${band.alias} за ${uah(band.lo)} ₴: ${total} позицій — розбиваю на ${kids.length} підкатегорій`);
      await sleep(DELAY_MS);
      continue;
    }
    db.prepare('UPDATE queue SET note = ? WHERE id = ?').run('понад межу Prom: зібрано не все', band.id);
  }

  db.exec('BEGIN');
  const saved = saveProducts(band.root, products);
  const nextOffset = band.next_offset + products.length;
  const done = products.length === 0 || nextOffset >= total;
  db.prepare('UPDATE queue SET state = ?, total = ?, next_offset = ? WHERE id = ?').run(done ? 'done' : 'pending', total, nextOffset, band.id);
  bumpMeta.run('seen:' + band.root, String(products.length));
  setMeta.run('last_run', now());
  db.exec('COMMIT');

  const seen = db.prepare('SELECT value FROM meta WHERE key = ?').get('seen:' + band.root)?.value ?? 0;
  const inDb = db.prepare('SELECT count(*) AS n FROM products WHERE root = ?').get(band.root).n;
  const perHour = Math.round(requests * PAGE / ((Date.now() - started) / 3600000));
  process.stdout.write(`\r${band.root} › ${band.alias === band.root ? '' : band.alias + ' '}${uah(band.lo)}–${uah(band.hi)} ₴  ${Math.min(nextOffset, total)}/${total}  | переглянуто ${seen}, у базі ${inDb} (+${saved}) | ~${perHour}/год     `);
  await sleep(DELAY_MS);
}

db.close();
