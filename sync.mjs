// Підтягує бази розділів, зібрані на GitHub, і зводить їх в одну локальну prom.db.
// Працює лише коли поруч лежить cloud.json: { "repo": "власник/репозиторій" }.
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const CACHE = path.join(DIR, 'cloud-cache');
const STATE = path.join(CACHE, 'state.json');

function cloudConfig() {
  try { return JSON.parse(fs.readFileSync(path.join(DIR, 'cloud.json'), 'utf8')); } catch { return {}; }
}
export function cloudRepo() { return cloudConfig().repo || null; }

// Бази в релізі зашифровані (openssl enc -aes-256-cbc -pbkdf2); ключ лежить лише в cloud.json і в секретах репозиторію.
async function decryptFile(src, dst, pass) {
  const fd = fs.openSync(src, 'r');
  const head = Buffer.alloc(16);
  fs.readSync(fd, head, 0, 16, 0);
  fs.closeSync(fd);
  if (head.subarray(0, 8).toString('latin1') !== 'Salted__') throw new Error('файл не схожий на зашифровану базу');
  const kiv = crypto.pbkdf2Sync(pass, head.subarray(8, 16), 10000, 48, 'sha256');
  const decipher = crypto.createDecipheriv('aes-256-cbc', kiv.subarray(0, 32), kiv.subarray(32, 48));
  await pipeline(fs.createReadStream(src, { start: 16 }), decipher, fs.createWriteStream(dst));
}

export async function syncFromCloud(dbs, log = console.log) {
  const { repo, key } = cloudConfig();
  if (!repo || !key) return { skipped: true };
  fs.mkdirSync(CACHE, { recursive: true });
  let state = {};
  try { state = JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch { /* перший запуск */ }

  const r = await fetch(`https://api.github.com/repos/${repo}/releases/tags/data`, {
    headers: { 'User-Agent': 'prom-catalog', Accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(30000),
  });
  if (!r.ok) throw new Error('GitHub відповів ' + r.status);
  const assets = (await r.json()).assets ?? [];
  let merged = 0;

  for (const a of assets.filter(x => x.name.endsWith('.db.enc'))) {
    if (state[a.name] === a.updated_at) continue;
    // "Розділ.db.enc" — база 10–500 ₴; "Розділ.500-1200.db.enc" — окрема база 500–1200 ₴
    const stem = a.name.slice(0, -7);
    const dot = stem.indexOf('.');
    const root = dot < 0 ? stem : stem.slice(0, dot);
    const db = dbs[dot < 0 ? '10-500' : stem.slice(dot + 1)];
    if (!db) continue;
    const file = path.join(CACHE, stem + '.db');
    try {
      const d = await fetch(a.browser_download_url, { headers: { 'User-Agent': 'prom-catalog' }, signal: AbortSignal.timeout(600000) });
      if (!d.ok) throw new Error('HTTP ' + d.status);
      await pipeline(Readable.fromWeb(d.body), fs.createWriteStream(file + '.enc'));
      await decryptFile(file + '.enc', file + '.part', key);
      fs.rmSync(file + '.enc');
      fs.rmSync(file, { force: true });
      fs.renameSync(file + '.part', file);
      db.exec(`ATTACH DATABASE '${file.replace(/'/g, "''")}' AS src`);
      try {
        db.exec('BEGIN');
        db.exec('INSERT OR REPLACE INTO products SELECT * FROM src.products');
        db.prepare('DELETE FROM queue WHERE root = ?').run(root);
        db.exec('INSERT INTO queue (root, alias, lo, hi, state, total, next_offset, note) SELECT root, alias, lo, hi, state, total, next_offset, note FROM src.queue');
        db.exec(`INSERT OR REPLACE INTO meta SELECT key, value FROM src.meta WHERE key LIKE 'seen:%'`);
        db.exec('COMMIT');
      } catch (e) { try { db.exec('ROLLBACK'); } catch { /* нічого відкочувати */ } throw e; }
      finally { db.exec('DETACH DATABASE src'); }

      state[a.name] = a.updated_at;
      fs.writeFileSync(STATE, JSON.stringify(state, null, 1));
      merged++;
      log(`  оновлено з GitHub: ${stem} (${Math.round(a.size / 1048576)} МБ)`);
    } catch (e) {
      log(`  ${a.name}: не вдалось оновити (${e.message}) — спробую наступного разу`);
    }
  }
  return { merged, assets: assets.length };
}
