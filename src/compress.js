// Shrinks a PDF: lowers image resolution and quality, repacks streams, merges duplicates, drops leftovers.
import { PDFDocument, PDFName, PDFDict, PDFArray, PDFRef, PDFNumber, PDFStream, PDFRawStream, ParseSpeeds, decodePDFRawStream } from '@cantoo/pdf-lib';
import { unzlibSync, zlibSync } from 'fflate';

const N = PDFName.of;
const pause = () => new Promise(r => setTimeout(r));
const num = o => (o instanceof PDFNumber ? o.asNumber() : undefined);

/** options: { quality: 0..1 or null to leave pictures alone, ppi: number or 0 to keep, gray: boolean } */
export async function compressPdf(bytes, password, options, onProgress = () => {}) {
  const doc = await PDFDocument.load(bytes, {
    password: password ?? '', parseSpeed: ParseSpeeds.Fastest, updateMetadata: false, preserveXFA: true,
  });
  const ctx = doc.context;
  delete ctx.trailerInfo.Encrypt;
  const signed = [...ctx.enumerateIndirectObjects()].some(([, o]) =>
    o instanceof PDFDict && o.has(N('ByteRange')) && o.has(N('Contents')));

  for (const page of doc.getPages()) for (const k of ['Thumb', 'PieceInfo']) page.node.delete(N(k));
  sweep(ctx);
  if (options.quality) await shrinkImages(doc, options, onProgress);
  await onProgress('Repacking');
  await repack(ctx);
  dedupe(ctx);
  sweep(ctx);
  const out = await doc.save({ updateFieldAppearances: false });
  return { bytes: out, signed };
}

/* ---------- pictures ---------- */

async function shrinkImages(doc, options, onProgress) {
  const ctx = doc.context, images = [], masks = new Set();
  for (const [ref, o] of ctx.enumerateIndirectObjects()) {
    if (!(o instanceof PDFRawStream) || o.dict.lookup(N('Subtype')) !== N('Image')) continue;
    images.push([ref, o]);
    for (const k of ['SMask', 'Mask']) if (o.dict.get(N(k)) instanceof PDFRef) masks.add(o.dict.get(N(k)).toString());
  }
  const shown = options.ppi && images.length ? measure(doc) : new Map();
  const maskDone = new Set();
  for (const [i, [ref, img]] of images.entries()) {
    if (masks.has(ref.toString())) continue;
    if (i % 5 === 0) await onProgress(`Picture ${i + 1} of ${images.length}`);
    const w = num(img.dict.lookup(N('Width'))), h = num(img.dict.lookup(N('Height')));
    const size = shown.get(ref.toString());
    // Small overshoots are not worth another round of quality loss.
    let scale = size ? Math.max((size.w / 72) * options.ppi / w, (size.h / 72) * options.ppi / h) : 1;
    if (!(scale < 0.85)) scale = 1;
    try {
      const next = await shrinkImage(ctx, img, w, h, scale, options);
      if (next) ctx.assign(ref, next);
      const mask = img.dict.get(N('SMask'));
      if (scale < 1 && mask instanceof PDFRef && !maskDone.has(mask.toString())) {
        maskDone.add(mask.toString());
        const small = shrinkMask(ctx, ctx.lookup(mask), size, options.ppi);
        if (small) ctx.assign(mask, small);
      }
    } catch (e) { console.warn('Picture left as is', e); }
  }
}

async function shrinkImage(ctx, img, w, h, scale, { quality, gray }) {
  const d = img.dict;
  if (d.has(N('ImageMask')) && d.lookup(N('ImageMask')).toString() === 'true') return;
  if (d.has(N('Decode')) || d.lookup(N('Mask')) instanceof PDFArray || d.lookup(N('SMaskInData'))) return;
  const smask = d.lookup(N('SMask'));
  if (smask?.dict?.has(N('Matte')) || num(d.lookup(N('BitsPerComponent'))) !== 8) return;
  const color = colorSpace(d.lookup(N('ColorSpace')));
  if (!color || !w || !h || w * h > 2e8) return;

  const raw = unpack(img);
  if (!raw) return;
  let picture, graphic = false;
  if (raw.jpeg) {
    if (![1, 3].includes(jpegChannels(raw.data)) || raw.params) return; // CMYK would shift colour
    picture = await createImageBitmap(new Blob([dropExif(raw.data)], { type: 'image/jpeg' }), { colorSpaceConversion: 'none' });
    if (picture.width !== w || picture.height !== h) return;
  } else {
    const px = color.palette ? 1 : color.n;
    if (raw.data.length < w * h * px) return;
    const { rgba, few } = toRgba(raw.data, w * h, color);
    graphic = few; // flat drawings and screenshots smear as JPEG, so keep them lossless
    if (graphic && !gray) return;
    picture = new ImageData(rgba, w, h);
    if (graphic) scale = 1;
  }

  const W = Math.max(1, Math.round(w * scale)), H = Math.max(1, Math.round(h * scale));
  const canvas = draw(picture, w, h, W, H, gray);
  let data, space, filter;
  if (graphic) {
    const px = canvas.getContext('2d').getImageData(0, 0, W, H).data, g = new Uint8Array(W * H);
    for (let i = 0; i < g.length; i++) g[i] = px[i * 4];
    [data, space, filter] = [zlibSync(g, { level: 9 }), 'DeviceGray', 'FlateDecode'];
  } else {
    const blob = await new Promise(r => canvas.toBlob(r, 'image/jpeg', quality));
    if (!blob || blob.type !== 'image/jpeg') return;
    [data, space, filter] = [new Uint8Array(await blob.arrayBuffer()), 'DeviceRGB', 'DCTDecode'];
  }
  picture.close?.();
  canvas.width = 0;
  // When only size matters, a tiny gain is not worth the loss.
  if (!gray && data.length > img.contents.length * 0.9) return;

  const next = d.clone(ctx);
  for (const k of ['DecodeParms', 'DP', 'Metadata', 'PieceInfo']) next.delete(N(k));
  next.set(N('Width'), PDFNumber.of(W));
  next.set(N('Height'), PDFNumber.of(H));
  next.set(N('Filter'), N(filter));
  // A calibrated RGB profile still describes these values, so keep it.
  if (color.n !== 3 || color.palette || gray) next.set(N('ColorSpace'), N(space));
  return PDFRawStream.of(next, data);
}

function draw(picture, w, h, W, H, gray) {
  const make = (a, b) => Object.assign(document.createElement('canvas'), { width: a, height: b });
  let from = picture;
  if (picture instanceof ImageData) {
    from = make(w, h);
    from.getContext('2d').putImageData(picture, 0, 0);
  }
  // Halve step by step, so fine text and lines are averaged, not skipped.
  while (w > W * 2 && h > H * 2) {
    const c = make(Math.ceil(w / 2), Math.ceil(h / 2));
    c.getContext('2d').drawImage(from, 0, 0, c.width, c.height);
    [from, w, h] = [c, c.width, c.height];
  }
  const out = make(W, H), g = out.getContext('2d', { willReadFrequently: gray });
  g.imageSmoothingQuality = 'high';
  g.drawImage(from, 0, 0, W, H);
  if (gray) {
    const px = g.getImageData(0, 0, W, H), v = px.data;
    for (let i = 0; i < v.length; i += 4) v[i] = v[i + 1] = v[i + 2] = v[i] * 0.299 + v[i + 1] * 0.587 + v[i + 2] * 0.114;
    g.putImageData(px, 0, 0);
  }
  return out;
}

function shrinkMask(ctx, mask, size, ppi) {
  if (!(mask instanceof PDFRawStream) || num(mask.dict.lookup(N('BitsPerComponent'))) !== 8 || mask.dict.has(N('Matte'))) return;
  const w = num(mask.dict.lookup(N('Width'))), h = num(mask.dict.lookup(N('Height')));
  const scale = Math.max((size.w / 72) * ppi / w, (size.h / 72) * ppi / h);
  const raw = unpack(mask);
  if (!(scale < 0.85) || !raw || raw.jpeg || raw.data.length < w * h) return;
  const { rgba } = toRgba(raw.data, w * h, { n: 1 });
  const W = Math.max(1, Math.round(w * scale)), H = Math.max(1, Math.round(h * scale));
  const px = draw(new ImageData(rgba, w, h), w, h, W, H, false).getContext('2d').getImageData(0, 0, W, H).data;
  const g = new Uint8Array(W * H);
  for (let i = 0; i < g.length; i++) g[i] = px[i * 4];
  const data = zlibSync(g, { level: 9 });
  if (data.length >= mask.contents.length) return;
  const next = mask.dict.clone(ctx);
  next.delete(N('DecodeParms'));
  next.set(N('Width'), PDFNumber.of(W));
  next.set(N('Height'), PDFNumber.of(H));
  next.set(N('Filter'), N('FlateDecode'));
  return PDFRawStream.of(next, data);
}

function colorSpace(cs) {
  if (cs instanceof PDFName) return { '/DeviceRGB': { n: 3 }, '/DeviceGray': { n: 1 } }[cs.toString()];
  if (!(cs instanceof PDFArray)) return;
  const kind = cs.lookup(0)?.toString();
  if (kind === '/CalRGB') return { n: 3 };
  if (kind === '/CalGray') return { n: 1 };
  if (kind === '/ICCBased') {
    const n = num(cs.lookup(1)?.dict?.lookup(N('N')));
    return n === 1 || n === 3 ? { n } : undefined;
  }
  if (kind === '/Indexed') {
    const base = colorSpace(cs.lookup(1)), table = cs.lookup(3);
    if (!base || base.palette) return;
    const palette = table instanceof PDFStream ? unpack(table)?.data : table?.asBytes?.();
    return palette && { n: base.n, palette };
  }
}

function toRgba(data, count, { n, palette }) {
  const rgba = new Uint8ClampedArray(count * 4), colors = new Set();
  for (let i = 0; i < count; i++) {
    const src = palette ?? data, p = (palette ? data[i] : i) * n;
    const r = src[p], g = n === 3 ? src[p + 1] : r, b = n === 3 ? src[p + 2] : r;
    rgba[i * 4] = r; rgba[i * 4 + 1] = g; rgba[i * 4 + 2] = b; rgba[i * 4 + 3] = 255;
    if (colors.size <= 256) colors.add((r << 16) | (g << 8) | b);
  }
  // Gray photos never pass 256 shades, so judge those by how many they use.
  return { rgba, few: colors.size <= (n === 1 && !palette ? 32 : palette ? 128 : 256) };
}

const LIGHT = new Set(['/ASCII85Decode', '/ASCIIHexDecode', '/LZWDecode', '/RunLengthDecode']);
function undo(stream, data, filter) {
  const dict = stream.dict.context.obj({});
  dict.set(N('Filter'), N(filter.slice(1)));
  return decodePDFRawStream(PDFRawStream.of(dict, data)).decode();
}
const list = v => (v instanceof PDFArray ? v.asArray().map((_, i) => v.lookup(i)) : v ? [v] : []);

// Undoes Flate (with predictors) and the simpler encodings. Returns the bytes, or the JPEG inside, or nothing for other formats.
function unpack(stream) {
  if (!(stream instanceof PDFRawStream)) return;
  const filters = list(stream.dict.lookup(N('Filter'))).map(String), parms = list(stream.dict.lookup(N('DecodeParms')));
  let data = stream.contents;
  for (const [i, f] of filters.entries()) {
    const p = parms[i] instanceof PDFDict ? parms[i] : null;
    if (f === '/DCTDecode' && i === filters.length - 1) return { data, jpeg: true, params: p?.has(N('ColorTransform')) };
    if (LIGHT.has(f)) {
      if (p?.has(N('EarlyChange'))) return;
      data = undo(stream, data, f);
    } else if (f === '/FlateDecode') data = unzlibSync(data);
    else return;
    if (p) data = unpredict(data, p);
    if (!data) return;
  }
  return { data };
}

function unpredict(data, p) {
  const get = (k, d) => num(p.lookup(N(k))) ?? d, kind = get('Predictor', 1);
  if (kind === 1) return data;
  if (get('BitsPerComponent', 8) !== 8) return;
  const bpp = get('Colors', 1), row = get('Columns', 1) * bpp;
  if (kind === 2) {
    const out = data.slice();
    for (let i = 0; i < out.length; i++) if (i % row >= bpp) out[i] += out[i - bpp];
    return out;
  }
  const rows = Math.floor(data.length / (row + 1)), out = new Uint8Array(rows * row);
  for (let y = 0; y < rows; y++) {
    const type = data[y * (row + 1)], from = y * (row + 1) + 1, to = y * row;
    for (let x = 0; x < row; x++) {
      const a = x >= bpp ? out[to + x - bpp] : 0, b = y ? out[to + x - row] : 0, c = x >= bpp && y ? out[to + x - row - bpp] : 0;
      let add = 0;
      if (type === 1) add = a;
      else if (type === 2) add = b;
      else if (type === 3) add = (a + b) >> 1;
      else if (type === 4) {
        const q = a + b - c, pa = Math.abs(q - a), pb = Math.abs(q - b), pc = Math.abs(q - c);
        add = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      out[to + x] = data[from + x] + add;
    }
  }
  return out;
}

function* jpegParts(b) {
  for (let p = 2; p + 4 < b.length && b[p] === 0xff && b[p + 1] !== 0xda;) {
    const size = (b[p + 2] << 8) | b[p + 3];
    yield { type: b[p + 1], start: p, end: p + 2 + size };
    p += 2 + size;
  }
}
function jpegChannels(b) {
  for (const { type, start } of jpegParts(b)) if (type >= 0xc0 && type <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(type)) return b[start + 9];
}
// PDF readers ignore camera rotation, but browsers apply it.
function dropExif(b) {
  const cuts = [...jpegParts(b)].filter(p => p.type === 0xe1);
  const parts = [];
  let at = 0;
  for (const c of cuts) { parts.push(b.subarray(at, c.start)); at = c.end; }
  parts.push(b.subarray(at));
  return new Blob(parts);
}

/* ---------- how large each picture is shown ---------- */

// Follows page drawing commands to find the largest printed size, in points, of every picture.
function measure(doc) {
  const shown = new Map(), forms = new Map(), unsure = new Set();
  const mul = (m, n) => [
    m[0] * n[0] + m[1] * n[2], m[0] * n[1] + m[1] * n[3], m[2] * n[0] + m[3] * n[2], m[2] * n[1] + m[3] * n[3],
    m[4] * n[0] + m[5] * n[2] + n[4], m[4] * n[1] + m[5] * n[3] + n[5]];

  const scan = (code, resources, depth) => {
    const found = [], xobjects = resources?.lookup(N('XObject'));
    if (!(xobjects instanceof PDFDict)) return found;
    let m = [1, 0, 0, 1, 0, 0], args = [];
    const stack = [];
    const token = /%[^\r\n]*|\((?:\\[\s\S]|[^\\()]|\((?:\\[\s\S]|[^\\()])*\))*\)|<<|>>|<[^>]*>|[[\]{}]|\/[^\s()<>[\]{}/%]*|[^\s()<>[\]{}/%]+/g;
    for (let t; (t = token.exec(code));) {
      const s = t[0], c = s.charCodeAt(0);
      if (c === 47 || (c >= 43 && c <= 57)) { args.push(s); continue; }
      if (s === 'q') stack.push(m);
      else if (s === 'Q') m = stack.pop() ?? m;
      else if (s === 'cm') m = mul(args.slice(-6).map(Number), m);
      else if (s === 'ID') { const end = /\sEI(?=\s|$)/g; end.lastIndex = token.lastIndex; if (!end.exec(code)) break; token.lastIndex = end.lastIndex; }
      else if (s === 'Do') {
        const name = N((args.at(-1) ?? '').slice(1)), ref = xobjects.get(name), x = xobjects.lookup(name);
        if (ref instanceof PDFRef && x instanceof PDFStream) {
          if (x.dict.lookup(N('Subtype')) === N('Image')) found.push([ref.toString(), m]);
          else if (depth < 12) {
            const key = ref.toString();
            if (!forms.has(key)) {
              forms.set(key, []);
              const fm = x.dict.lookup(N('Matrix')), res = x.dict.lookup(N('Resources'));
              const base = fm instanceof PDFArray ? fm.asArray().map((_, i) => num(fm.lookup(i))) : [1, 0, 0, 1, 0, 0];
              forms.set(key, scan(text(x), res instanceof PDFDict ? res : resources, depth + 1).map(([r, k]) => [r, mul(k, base)]));
            }
            for (const [r, k] of forms.get(key)) found.push([r, mul(k, m)]);
          }
        }
      }
      if (/[\w'"]/.test(s[0])) args = [];
    }
    return found;
  };
  const text = s => {
    const b = s instanceof PDFRawStream ? decodePDFRawStream(s).decode() : s.getContents();
    let out = '';
    for (let i = 0; i < b.length; i += 32768) out += String.fromCharCode.apply(null, b.subarray(i, i + 32768));
    return out;
  };

  for (const page of doc.getPages()) {
    const res = page.node.Resources();
    try {
      const c = page.node.Contents();
      const code = c instanceof PDFArray ? c.asArray().map((_, i) => text(c.lookup(i))).join('\n') : c ? text(c) : '';
      const unit = num(page.node.lookup(N('UserUnit'))) ?? 1;
      for (const [ref, m] of scan(code, res, 0)) {
        const w = Math.hypot(m[0], m[1]) * unit, h = Math.hypot(m[2], m[3]) * unit, old = shown.get(ref);
        if (!(w > 0 && h > 0)) continue;
        shown.set(ref, old ? { w: Math.max(w, old.w), h: Math.max(h, old.h) } : { w, h });
      }
    } catch (e) {
      // An unreadable page: never lower the resolution of anything it may use.
      console.warn(e);
      const x = res?.lookup(N('XObject'));
      if (x instanceof PDFDict) for (const v of x.values()) unsure.add(v.toString());
    }
  }
  for (const ref of unsure) shown.delete(ref);
  return shown;
}

/* ---------- lossless ---------- */

async function repack(ctx) {
  let work = 0;
  for (const [ref, o] of ctx.enumerateIndirectObjects()) {
    if (!(o instanceof PDFRawStream) || o.contents.length < 64) continue;
    if (o.dict.lookup(N('Type')) === N('Metadata')) continue;
    try {
      // Peel off text encodings, which only add size, then deflate again if nothing special is left.
      let filters = list(o.dict.lookup(N('Filter'))), parms = list(o.dict.lookup(N('DecodeParms'))), data = o.contents;
      while (filters.length && LIGHT.has(String(filters[0])) && !(parms[0] instanceof PDFDict)) {
        data = undo(o, data, String(filters[0]));
        filters = filters.slice(1);
        parms = parms.slice(1);
      }
      if (!filters.length || (filters.length === 1 && filters[0] === N('FlateDecode'))) {
        data = zlibSync(filters.length ? unzlibSync(data) : data, { level: 9 });
        filters = [N('FlateDecode')];
      }
      if (data.length < o.contents.length) {
        const dict = o.dict.clone(ctx);
        dict.delete(N('DecodeParms'));
        dict.set(N('Filter'), filters.length === 1 ? filters[0] : ctx.obj(filters));
        if (parms.some(p => p instanceof PDFDict)) dict.set(N('DecodeParms'), filters.length === 1 ? parms[0] : ctx.obj(parms));
        ctx.assign(ref, PDFRawStream.of(dict, data));
      }
    } catch { /* damaged stream: leave it */ }
    if ((work += o.contents.length) > 2e6) { work = 0; await pause(); }
  }
}

// The same font or logo often appears once per merged file. Keep one copy.
function dedupe(ctx) {
  for (let round = 0; round < 3; round++) {
    const seen = new Map(), swap = new Map();
    for (const [ref, o] of ctx.enumerateIndirectObjects()) {
      if (!(o instanceof PDFRawStream)) continue;
      let hash = 5381;
      for (const b of o.contents) hash = (hash * 33 + b) | 0;
      const dict = o.dict.clone(ctx);
      dict.delete(N('Length'));
      const key = `${o.contents.length}|${hash}|${dict}`, same = seen.get(key) ?? [];
      const twin = same.find(([, c]) => c.every((b, i) => b === o.contents[i]));
      if (twin) swap.set(ref.toString(), twin[0]);
      else seen.set(key, [...same, [ref, o.contents]]);
    }
    if (!swap.size) return;
    const fix = o => {
      if (o instanceof PDFStream) o = o.dict;
      if (o instanceof PDFDict) for (const [k, v] of o.entries()) v instanceof PDFRef ? swap.has(v.toString()) && o.set(k, swap.get(v.toString())) : fix(v);
      else if (o instanceof PDFArray) o.asArray().forEach((v, i) => (v instanceof PDFRef ? swap.has(v.toString()) && o.set(i, swap.get(v.toString())) : fix(v)));
    };
    for (const [, o] of ctx.enumerateIndirectObjects()) fix(o);
    sweep(ctx);
  }
}

// Drops objects nothing refers to, such as old versions left by editors.
function sweep(ctx) {
  const live = new Set(), todo = [ctx.trailerInfo.Root, ctx.trailerInfo.Info];
  while (todo.length) {
    let o = todo.pop();
    if (o instanceof PDFRef) {
      if (live.has(o.toString())) continue;
      live.add(o.toString());
      o = ctx.lookup(o);
    }
    if (o instanceof PDFStream) o = o.dict;
    if (o instanceof PDFDict) todo.push(...o.values());
    else if (o instanceof PDFArray) for (const v of o.asArray()) todo.push(v);
  }
  for (const [ref] of ctx.enumerateIndirectObjects()) if (!live.has(ref.toString())) ctx.delete(ref);
}
