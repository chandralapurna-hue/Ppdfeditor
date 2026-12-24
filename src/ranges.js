// "1-3, 7, 10-" -> zero-based page indices. Blank means every page; "5-1" runs backwards.
export function parseRange(text, count) {
  const all = Array.from({ length: count }, (_, i) => i);
  if (!text.trim()) return all;
  const out = [];
  for (const raw of text.split(/[,;]/)) {
    const part = raw.trim().toLowerCase();
    if (!part) continue;
    if (part === 'odd' || part === 'even') {
      out.push(...all.filter(i => i % 2 === (part === 'odd' ? 0 : 1)));
      continue;
    }
    const m = part.match(/^(\d*)\s*([-–])?\s*(\d*)$/);
    if (!m || (!m[1] && !m[3])) throw new Error(`Can’t read “${raw.trim()}”`);
    const from = m[1] ? +m[1] : 1;
    const to = m[2] ? (m[3] ? +m[3] : count) : from;
    for (const n of [from, to])
      if (n < 1 || n > count) throw new Error(count === 1 ? 'This file has only 1 page' : `Pages go from 1 to ${count}`);
    const step = from <= to ? 1 : -1;
    for (let n = from; n !== to + step; n += step) out.push(n - 1);
  }
  if (!out.length) throw new Error('No pages selected');
  return out;
}
