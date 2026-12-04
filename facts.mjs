#!/usr/bin/env node
// Дозбирає з Prom факти по кожному товару з «Розрахунку»: скільки разів замовляли, оптові ціни,
// мінімальну суму замовлення, країну, виробника, вагу з картки і вибірку відгуків.
//
//   node facts.mjs                       товари з балом від 8 і коефіцієнтом від 2,5 ₴/г
//   node facts.mjs --min-score 7 --min-coef 0     ширше коло
//   node facts.mjs --refresh             пройти заново й ті, що вже дозібрані
//
// Можна зупиняти (Ctrl+C) і запускати знову — продовжить із того місця.
import { openDb } from './db.mjs';
import { weightFromName } from './weight.mjs';

const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf('--' + name); return i >= 0 ? Number(args[i + 1]) : def; };
const MIN_SCORE = opt('min-score', 8);
const MIN_COEF = opt('min-coef', 2.5);
const WORKERS = opt('workers', 2);
const PAUSE_MS = opt('pause', 350);
const LIMIT = opt('limit', 0);
const REFRESH = args.includes('--refresh');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';
const QUERY = `query($id: Long!) {
  product(id: $id) {
    id ordersCount minOrderSum minimumOrderQuantity
    wholesalePrices { price minimumOrderQuantity }
    manufacturerInfo { name }
    attributes { name values { value } }
    company { deliveredOrdersCategoryText }
  }
  productOpinionOnProductCardListing(productId: $id) { opinions { dateCreated title text pros cons } }
}`;
// Слова у відгуках, що натякають на повторну покупку і на покупку кількох штук
const RE_REPEAT = /не\s+(?:вперше|в\s?перше|перший\s+раз|первый\s+раз|впервые)|вже\s+(?:вдруге|втретє|не\s+перш)|уже\s+(?:второй|третий|не\s+перв)|знову|повторно|постійн|постоянн|завжди\s+(?:беру|замовля|купу)|всегда\s+(?:беру|заказыва|покупа)|ще\s+(?:замовл|візьму|куплю|буду)|ещ[её]\s+(?:закаж|возьму|куплю|буду)|регулярно|черговий\s+раз|очередной\s+раз/i;
const RE_MULTI = /\d+\s*(?:шт|штук|упаков|пач[оке]|уп\b)|кілька|декілька|несколько|оптом|парті[юя]|партию|одразу\s+(?:дв|тр|кільк)|сразу\s+(?:дв|тр|нескольк)/i;

const sleep = ms => new Promise(r => setTimeout(r, ms));
let stopping = false;
process.on('SIGINT', () => { if (stopping) process.exit(1); stopping = true; console.log('\nЗупиняюсь… (зібране збережено)'); });

async function fetchFacts(id) {
  for (let attempt = 1; ; attempt++) {
    try {
      const r = await fetch('https://prom.ua/graphql', {
        method: 'POST',
        headers: { 'User-Agent': UA, 'Content-Type': 'application/json', 'Accept-Language': 'uk-UA,uk;q=0.9', 'x-language': 'uk' },
        body: JSON.stringify({ query: QUERY, variables: { id } }),
        signal: AbortSignal.timeout(30000),
      });
      if (r.status === 403 || r.status === 429) throw Object.assign(new Error('Prom просить пригальмувати (HTTP ' + r.status + ')'), { slow: true });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const j = await r.json();
      if (j.errors && !j.data) throw Object.assign(new Error('неочікувана відповідь: ' + JSON.stringify(j.errors).slice(0, 160)), { fatal: true });
      return j.data;
    } catch (e) {
      if (e.fatal && attempt >= 4) return null;
      if (stopping) return undefined;
      const wait = e.slow ? Math.min(60000 * attempt, 600000) : Math.min(4000 * attempt, 240000);
      console.log(`\n  ${new Date().toLocaleTimeString('uk-UA')} ${e.cause?.code ?? e.message}; спроба ${attempt}, чекаю ${Math.round(wait / 1000)} с`);
      await sleep(wait);
    }
  }
}

const db = openDb();
db.exec(`CREATE TABLE IF NOT EXISTS prod_facts (
  id INTEGER PRIMARY KEY, orders INTEGER, min_order_sum REAL, ws_price REAL, ws_qty INTEGER, wholesale TEXT,
  manufacturer TEXT, country TEXT, weight_attr TEXT, seller_orders TEXT,
  op_sample INTEGER, op_last TEXT, op_repeat INTEGER, op_multi INTEGER, gone INTEGER NOT NULL DEFAULT 0, fetched_at TEXT)`);
const now = () => new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 19).replace('T', ' ');

const todo = db.prepare(`
  SELECT p.id FROM products p
  JOIN leaf_score s ON s.cat_id = p.cat_id
  LEFT JOIN prod_extra e ON e.id = p.id
  LEFT JOIN prod_facts f ON f.id = p.id
  WHERE p.rating >= 4.8 AND p.reviews >= 5
    AND (CASE WHEN e.cls IS NOT NULL THEN e.cls = 'A' ELSE p.cat_id IN (SELECT cat_id FROM cat_class WHERE cls = 'A') END)
    AND s.shelf + s.customs + s.ltv + s.multi + s.markup >= ?
    AND (? <= 0 OR (e.weight_g > 0 AND p.price / e.weight_g >= ?))
    ${REFRESH ? '' : 'AND f.id IS NULL'}
  ORDER BY s.shelf + s.customs + s.ltv + s.multi + s.markup DESC, p.reviews DESC, p.id`).all(MIN_SCORE, MIN_COEF, MIN_COEF).map(r => r.id);
const queue = LIMIT ? todo.slice(0, LIMIT) : todo;
console.log(`До дозбору: ${queue.length} товарів (бал від ${MIN_SCORE}, коефіцієнт від ${MIN_COEF}).`);

const put = db.prepare(`INSERT OR REPLACE INTO prod_facts
  (id, orders, min_order_sum, ws_price, ws_qty, wholesale, manufacturer, country, weight_attr, seller_orders, op_sample, op_last, op_repeat, op_multi, gone, fetched_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
const getW = db.prepare('SELECT weight_g FROM prod_extra WHERE id = ?');
const setW = db.prepare(`UPDATE prod_extra SET weight_g = ?, weight_src = 'attr' WHERE id = ?`);

let done = 0, gone = 0, withOrders = 0;
const started = Date.now();
async function worker() {
  while (!stopping) {
    const id = queue.shift();
    if (id === undefined) return;
    const d = await fetchFacts(id);
    if (d === undefined) return; // зупинка під час очікування
    const p = d?.product;
    if (!p) { put.run(id, null, null, null, null, null, null, null, null, null, null, null, null, null, 1, now()); gone++; }
    else {
      const attrs = Object.fromEntries((p.attributes ?? []).map(a => [a.name.toLowerCase().replace(/[`'’]/g, "'"), a.values.map(v => v.value).join(' / ')]));
      const country = attrs['країна виробник'] ?? attrs['країна-виробник'] ?? attrs['країна виробництва'] ?? attrs['країна походження'] ?? null;
      const weightAttr = attrs['вага'] ?? attrs['вага товару'] ?? attrs['вага нетто'] ?? attrs['маса'] ?? null;
      const tiers = (p.wholesalePrices ?? []).map(w => ({ price: Number(w.price), qty: Number(w.minimumOrderQuantity) })).filter(w => w.price > 0);
      const ops = d.productOpinionOnProductCardListing?.opinions ?? [];
      const texts = ops.map(o => [o.title, o.text, o.pros, o.cons].filter(Boolean).join(' '));
      const last = ops.map(o => o.dateCreated).sort().at(-1)?.slice(0, 10) ?? null;
      put.run(id, p.ordersCount ?? null, p.minOrderSum ?? null, tiers[0]?.price ?? null, tiers[0]?.qty ?? null, tiers.length ? JSON.stringify(tiers) : null,
        p.manufacturerInfo?.name ?? null, country, weightAttr, p.company?.deliveredOrdersCategoryText ?? null,
        ops.length, last, texts.filter(t => RE_REPEAT.test(t)).length, texts.filter(t => RE_MULTI.test(t)).length, 0, now());
      if (p.ordersCount > 0) withOrders++;
      // Вага з картки товару точніша за оцінку моделі — беремо її, якщо вона з одиницями і не розходиться з оцінкою більш як утричі
      const g = weightAttr && weightFromName(weightAttr);
      const cur = g && getW.get(id)?.weight_g;
      if (g && cur && g / cur >= 1 / 3 && g / cur <= 3) setW.run(g, id);
    }
    done++;
    if (done % 10 === 0 || !queue.length) {
      const rate = done / ((Date.now() - started) / 60000);
      process.stdout.write(`\rдозібрано ${done}, лишилось ${queue.length} | із замовленнями ${withOrders}, зниклих ${gone} | ~${Math.round(rate)}/хв, ще ~${Math.round(queue.length / Math.max(rate, 1))} хв     `);
    }
    await sleep(PAUSE_MS);
  }
}
await Promise.all(Array.from({ length: WORKERS }, worker));
console.log(`\nГотово: дозібрано ${done}, лишилось ${queue.length}.`);
db.close();
