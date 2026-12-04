// Приблизна вага товару з назви: шукає «500 г», «1,5 кг», «250 мл», «1 л» (1 мл рахуємо як 1 г).
// Повертає грами або null, якщо в назві ваги чи об'єму немає.
const NUM = String.raw`(\d+(?:[.,]\d+)?)`;
const UNITS = [
  [new RegExp(NUM + String.raw`\s*(?:кг|kg)(?![a-zа-яіїє])`, 'i'), 1000],
  [new RegExp(NUM + String.raw`\s*(?:мл|ml)(?![a-zа-яіїє])`, 'i'), 1],
  [new RegExp(NUM + String.raw`\s*(?:грам(?:ів|м|а|мів)?|гр|г|g|gr)(?![a-zа-яіїє])\.?`, 'i'), 1],
  [new RegExp(NUM + String.raw`\s*(?:літр(?:ів|а|и)?|л|l)(?![a-zа-яіїє])`, 'i'), 1000],
];
// «10 шт», «уп. 20 шт», «х 5» перед/після ваги одиниці — множимо, якщо вага явно «за штуку» (напр. «5 г х 10 шт»)
const PACK = new RegExp(String.raw`(?:[xх×*]\s*)` + NUM + String.raw`\s*(?:шт|pcs)?|` + NUM + String.raw`\s*(?:шт|pcs)\.?\s*(?:по|[xх×*])`, 'i');

export function weightFromName(name) {
  const s = String(name || '').replace(/ /g, ' ');
  for (const [re, k] of UNITS) {
    const m = re.exec(s);
    if (!m) continue;
    let g = Number(m[1].replace(',', '.')) * k;
    if (!(g > 0)) continue;
    const after = s.slice(m.index + m[0].length, m.index + m[0].length + 4);
    if (/^\s*\/\s*(?:м|m)/i.test(after)) continue;                       // «80 г/м²» — щільність паперу, не вага
    if (k === 1 && /^(?:19|20)\d\d$/.test(m[1]) && /г/i.test(m[0])) continue; // «2024 г.» — рік
    const near = s.slice(Math.max(0, m.index - 14), m.index + m[0].length + 14);
    const p = PACK.exec(near);
    if (p) { const q = Number((p[1] || p[2] || '').replace(',', '.')); if (q >= 2 && q <= 500) g *= q; }
    if (g < 0.05 || g > 60000) continue;
    return Math.round(g * 100) / 100;
  }
  return null;
}
