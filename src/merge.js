import {
  PDFDocument, PDFName, PDFDict, PDFArray, PDFRef, PDFNumber, PDFNull, PDFString, PDFHexString,
  ParseSpeeds, degrees,
} from '@cantoo/pdf-lib';

import { FormMerger, dropFields } from './forms.js';
import { TextPen, drawFooter, drawToc, tocPages, tocRows } from './draw.js';

const N = PDFName.of;
const baseName = d => d.name.replace(/\.[a-z0-9]{2,5}$/i, '');

/**
 * plan:    [{ doc, page, rot } | { blank: true }] in output order
 * docs:    Map id -> { name, file, password, pdf }   (pdf = opened pdf.js document)
 * options: {
 *   bookmarks: 'both'|'files'|'keep'|'none',
 *   toc: 'none'|'names'|'titles',      tocAt: output index where the table of contents goes
 *   cover: doc id to leave out of the table of contents and footers, if any
 *   footer: boolean, pad: boolean,
 *   size: 'keep'|'width'|'orient',     forms: 'rename'|'merge'|'flatten'|'discard'
 *   font: Uint8Array (TrueType)
 * }
 */
export async function mergePdfs(plan, docs, options, onProgress = () => {}) {
  const out = await PDFDocument.create();
  const sources = new Map(); // id -> { links, firstAt: Map(source page -> output index) }
  const warnings = [];

  const ids = [...new Set(plan.filter(p => !p.blank).map(p => p.doc))];
  if (!ids.length) throw new Error('There are no pages to merge.');

  const pen = new TextPen(out, options.font);
  const forms = options.forms === 'rename' || options.forms === 'merge' ? new FormMerger(out, options.forms === 'merge') : null;

  // Reserve the table of contents first, so every later page number is final.
  const listed = ids.filter(id => id !== options.cover);
  let toc = null;
  if (options.toc !== 'none' && listed.length) {
    const lead = plan.find(p => p.doc === listed[0]);
    const view = (await docs.get(lead.doc).pdf.getPage(lead.page + 1)).getViewport({ scale: 1 });
    const size = lead.rot % 180 ? [view.height, view.width] : [view.width, view.height];
    toc = { size, count: tocPages(listed.length, size) };
    const extra = Array.from({ length: toc.count }, () => ({ blank: true, toc: true }));
    if (options.pad && toc.count % 2) extra.push({ blank: true });
    plan = plan.toSpliced(options.tocAt ?? 0, 0, ...extra);
  }
  const slots = new Array(plan.length);

  for (const [i, id] of ids.entries()) {
    const d = docs.get(id);
    await onProgress(`Merging ${i + 1} of ${ids.length}: ${d.name}`);
    try {
      const { src, links, formKept } = await openSource(d, options.forms);
      if (!formKept) warnings.push(`${d.name}: form fields could not be converted, so check that their values show.`);

      // Copy each page once in a single batch so shared fonts/images stay shared.
      // Repeats go in later batches, because they need their own page objects.
      const firstAt = new Map(), batches = [];
      let todo = plan.map((p, at) => ({ ...p, at })).filter(p => p.doc === id);
      for (const p of todo) if (!firstAt.has(p.page)) firstAt.set(p.page, p.at);
      while (todo.length) {
        const batch = new Map(), later = [];
        for (const p of todo) batch.has(p.page) ? later.push(p) : batch.set(p.page, p);
        const copied = await out.copyPages(src, [...batch.keys()]);
        [...batch.values()].forEach((p, k) => (slots[p.at] = copied[k]));
        batches.push(copied);
        todo = later;
      }
      forms?.add(src, batches);
      sources.set(id, { links, firstAt });
    } catch (e) {
      console.error(e);
      if (e?.name === 'NotReadableError' || e?.name === 'NotFoundError')
        throw new Error(`“${d.name}” was moved or changed since you added it. Remove it and add it again.`);
      throw new Error(`“${d.name}” could not be merged. The file may be damaged. (${e.message})`);
    }
  }

  await onProgress('Putting pages together');
  plan.forEach((p, at) => {
    if (p.rot && slots[at]) slots[at].setRotation(degrees((((slots[at].getRotation().angle + p.rot) % 360) + 360) % 360));
  });
  const first = slots.find(Boolean);
  const [firstW, firstH] = shownSize(first);
  const scales = [];
  plan.forEach((p, at) => {
    let page = slots[at];
    if (p.blank) {
      page = out.addPage(p.toc ? toc.size : shownSize(slots.slice(0, at).reverse().find(Boolean) ?? first));
      slots[at] = page;
    } else out.addPage(page);
    scales[at] = 1;
    if (options.size !== 'keep') {
      const [w, h] = shownSize(page);
      const turned = options.size === 'orient' && w !== h && firstW !== firstH && w > h !== firstW > firstH;
      const s = (turned ? firstH : firstW) / w;
      if (Math.abs(s - 1) > 0.001) scalePage(page, (scales[at] = s));
    }
  });

  const makeDest = (at, rest) => {
    const num = v => (typeof v === 'number' ? PDFNumber.of(v * scales[at]) : PDFNull);
    const arr = out.context.obj([]);
    arr.push(slots[at].ref);
    arr.push(N('XYZ'));
    for (const v of [rest?.x, rest?.y]) arr.push(num(v));
    arr.push(PDFNull);
    return arr;
  };

  // Point links inside each document at the merged copy of their target page.
  plan.forEach((p, at) => {
    if (p.blank) return;
    const { links, firstAt } = sources.get(p.doc);
    for (const l of links.get(p.page) ?? []) {
      const target = firstAt.get(l.page);
      const annot = slots[at].node.Annots()?.lookupMaybe(l.index, PDFDict);
      if (annot && target !== undefined) annot.set(N('Dest'), makeDest(target, l));
    }
  });

  if (options.bookmarks !== 'none') {
    const tree = [];
    for (const id of ids) {
      const { firstAt } = sources.get(id);
      const d = docs.get(id);
      const kept = options.bookmarks === 'files' ? [] : await readOutline(d.pdf, firstAt);
      if (options.bookmarks === 'keep') tree.push(...kept);
      else tree.push({ title: baseName(d), at: Math.min(...firstAt.values()), children: kept });
    }
    writeOutline(out, tree, makeDest);
  }

  if (toc) {
    const entries = [];
    for (const id of listed) {
      const d = docs.get(id);
      let title;
      if (options.toc === 'titles') try { title = (await d.pdf.getMetadata()).info?.Title?.trim(); } catch { /* use the name */ }
      entries.push({ title: !title || /^\(?(untitled|anonymous)\)?$/i.test(title) ? baseName(d) : title, at: Math.min(...sources.get(id).firstAt.values()) });
    }
    entries.sort((a, b) => a.at - b.at);
    const rows = tocRows(toc.size);
    await drawToc(slots.filter((_, at) => plan[at].toc), entries, rows, pen, makeDest);
  }
  if (options.footer)
    for (const [at, p] of plan.entries())
      if (!p.blank && p.doc !== options.cover) await drawFooter(slots[at], baseName(docs.get(p.doc)), at + 1, pen);

  try { await forms?.finish(() => pen.font()); }
  catch (e) { console.warn(e); warnings.push('Some joined form fields may show an old value until you click them.'); }

  await onProgress('Saving');
  return { bytes: await out.save(), pages: plan.length, warnings };
}

async function openSource(d, formMode) {
  const load = async () =>
    PDFDocument.load(new Uint8Array(await d.file.arrayBuffer()), {
      password: d.password ?? '', parseSpeed: ParseSpeeds.Fastest, updateMetadata: false,
    });

  let src = await load(), formKept = true;
  if (src.catalog.has(N('AcroForm'))) {
    if (formMode === 'discard') dropFields(src);
    else if (formMode === 'flatten') {
      formKept = false;
      for (const opts of [undefined, { updateFieldAppearances: false }]) {
        try { src.getForm().flatten(opts); formKept = true; break; }
        catch (e) { console.warn(d.name, e); src = await load(); }
      }
    }
  }
  // Boxes point back at their page, which would drag unwanted pages along.
  for (const [, o] of src.context.enumerateIndirectObjects())
    if (o instanceof PDFDict && o.get(N('Subtype')) === N('Widget')) o.delete(N('P'));

  return { src, links: await detachLinks(src, d.pdf), formKept };
}

// Page references inside annotations would drag unwanted pages into the output,
// so remove them and remember where each internal link pointed.
async function detachLinks(src, pdf) {
  const pages = src.getPages();
  const indexOf = new Map(pages.map((p, i) => [p.ref.toString(), i]));
  const links = new Map();
  for (const [i, page] of pages.entries()) {
    page.node.delete(N('B'));
    const annots = page.node.Annots();
    if (!annots) continue;
    for (let k = 0; k < annots.size(); k++) {
      const annot = annots.lookup(k);
      if (!(annot instanceof PDFDict)) continue;
      annot.delete(N('P'));
      const action = annot.lookup(N('A'));
      const goTo = action instanceof PDFDict && action.lookup(N('S')) === N('GoTo');
      const raw = annot.lookup(N('Dest')) ?? (goTo ? action.lookup(N('D')) : undefined);
      if (goTo) annot.delete(N('A'));
      annot.delete(N('Dest'));
      if (!raw) continue;

      let page, x, y;
      if (raw instanceof PDFArray) {
        const t = raw.get(0);
        page = t instanceof PDFRef ? indexOf.get(t.toString()) : t instanceof PDFNumber ? t.asNumber() : undefined;
        if (raw.lookup(1) === N('XYZ')) [x, y] = [2, 3].map(n => {
          const v = raw.size() > n ? raw.lookup(n) : null;
          return v instanceof PDFNumber ? v.asNumber() : null;
        });
      } else if (raw instanceof PDFName || raw instanceof PDFString || raw instanceof PDFHexString) {
        ({ page, x, y } = (await resolveDest(pdf, raw.decodeText())) ?? {});
      }
      if (page === undefined) continue;
      if (!links.has(i)) links.set(i, []);
      links.get(i).push({ index: k, page, x, y });
    }
  }
  return links;
}

async function resolveDest(pdf, dest) {
  try {
    if (typeof dest === 'string') dest = await pdf.getDestination(dest);
    if (!Array.isArray(dest)) return null;
    const page = typeof dest[0] === 'number' ? dest[0] : await pdf.getPageIndex(dest[0]);
    return dest[1]?.name === 'XYZ' ? { page, x: dest[2], y: dest[3] } : { page };
  } catch {
    return null;
  }
}

async function readOutline(pdf, firstAt) {
  const walk = async items => {
    const res = [];
    for (const it of items ?? []) {
      const children = await walk(it.items);
      const d = it.dest && (await resolveDest(pdf, it.dest));
      const at = d ? firstAt.get(d.page) : undefined;
      if (at !== undefined) res.push({ title: it.title, at, x: d.x, y: d.y, children });
      else if (children.length) res.push({ title: it.title, at: children[0].at, children });
    }
    return res;
  };
  try { return await walk(await pdf.getOutline()); } catch { return []; }
}

function writeOutline(out, tree, makeDest) {
  if (!tree.length) return;
  const ctx = out.context;
  const fill = (nodes, parentRef, parent) => {
    const refs = nodes.map(() => ctx.nextRef());
    nodes.forEach((n, i) => {
      const dict = ctx.obj({});
      dict.set(N('Title'), PDFHexString.fromText(n.title || 'Untitled'));
      dict.set(N('Parent'), parentRef);
      dict.set(N('Dest'), makeDest(n.at, n));
      if (i) dict.set(N('Prev'), refs[i - 1]);
      if (i < refs.length - 1) dict.set(N('Next'), refs[i + 1]);
      if (n.children?.length) {
        fill(n.children, refs[i], dict);
        dict.set(N('Count'), PDFNumber.of(-n.children.length)); // collapsed
      }
      ctx.assign(refs[i], dict);
    });
    parent.set(N('First'), refs[0]);
    parent.set(N('Last'), refs.at(-1));
  };
  const root = ctx.obj({ Type: 'Outlines' });
  const rootRef = ctx.register(root);
  fill(tree, rootRef, root);
  root.set(N('Count'), PDFNumber.of(tree.length));
  out.catalog.set(N('Outlines'), rootRef);
  out.catalog.set(N('PageMode'), N('UseOutlines'));
}

// Page size as the reader sees it: cropped and rotated.
function shownSize(page) {
  const { width, height } = page.getCropBox();
  return page.getRotation().angle % 180 ? [height, width] : [width, height];
}

function scalePage(page, s) {
  const boxes = ['MediaBox', 'CropBox', 'BleedBox', 'TrimBox', 'ArtBox']
    .map(k => [k, page.node.lookup(N(k))])
    .filter(([, b]) => b instanceof PDFArray)
    .map(([k, b]) => [k, b.asArray().map((_, i) => b.lookup(i, PDFNumber).asNumber() * s)]);
  page.scaleContent(s, s);
  page.getContentStream(false); // later drawing (footers) must not be scaled too
  page.scaleAnnotations(s, s);
  for (const [k, b] of boxes) page.node.set(N(k), page.doc.context.obj(b));
}
