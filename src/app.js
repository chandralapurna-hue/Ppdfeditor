import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.min.mjs';
import Sortable from 'sortablejs';
import assets from 'virtual:assets';
import workerSource from 'virtual:worker';
import { mergePdfs } from './merge.js';
import { parseRange } from './ranges.js';
import { imageToPdf, isImage } from './images.js';
import { compressPdf } from './compress.js';
import { zipSync } from 'fflate';

const $ = id => document.getElementById(id);
const plural = (n, w) => `${n.toLocaleString()} ${w}${n === 1 ? '' : 's'}`;
const fmtSize = b => (b < 1e6 ? `${Math.max(1, Math.round(b / 1e3))} KB` : `${(b / 1e6).toFixed(1)} MB`);

/* ---------- pdf.js, fed from data embedded in this file ---------- */

pdfjs.GlobalWorkerOptions.workerPort = new Worker(
  URL.createObjectURL(new Blob([workerSource], { type: 'text/javascript' })));

const asset = path => {
  if (!assets[path]) throw new Error(`Missing ${path}`);
  return Uint8Array.from(atob(assets[path]), c => c.charCodeAt(0));
};
class EmbeddedData {
  async fetch({ kind, filename }) {
    const dir = { cMapUrl: 'cmaps', standardFontDataUrl: 'standard_fonts', wasmUrl: 'wasm' }[kind];
    return asset(`${dir}/${filename}`);
  }
}

const openPdf = (data, password) => pdfjs.getDocument({
  data, password, BinaryDataFactory: EmbeddedData, useWorkerFetch: false,
  cMapUrl: 'cmaps/', cMapPacked: true, standardFontDataUrl: 'standard_fonts/', wasmUrl: 'wasm/',
  useSystemFonts: false, // use the embedded fonts, not a font file URL
}).promise;

/* ---------- state ---------- */

const docs = new Map(); // id -> { name, file, password, pdf, count }
const results = new Map(); // doc id -> size after compressing
let state = fresh();
let history = [];
let nextId = 1;
let busy = false;

function fresh() {
  // stale: file settings changed since the page list was built. edited: the user changed the page list.
  return { mode: 'files', files: [], pages: [], compress: [], stale: true, edited: false };
}
function change(fn, note) {
  const before = structuredClone(state);
  fn(state);
  history.push(before);
  if (history.length > 100) history.shift();
  render();
  if (note) toast(note, { undo: true });
}
function undo() {
  if (busy || !history.length) return;
  state = history.pop();
  hideToast();
  render();
}
const items = () => state[state.mode];
const touch = s => { if (s.mode === 'files') s.stale = true; else if (s.mode === 'pages') s.edited = true; };

function rangeOf(f) {
  try { return { list: parseRange(f.range, docs.get(f.doc).count) }; }
  catch (e) { return { list: [], error: e.message }; }
}
const pagesOf = f => rangeOf(f).list.map(page => ({ id: nextId++, doc: f.doc, page, rot: f.rot }));

function setMode(mode) {
  if (mode === state.mode) return;
  if (mode === 'pages') {
    const bad = state.files.find(f => rangeOf(f).error);
    if (bad) return badRange(bad);
    if (state.stale) {
      const lost = state.edited;
      return change(s => {
        s.pages = s.files.flatMap(pagesOf);
        Object.assign(s, { mode, stale: false, edited: false });
      }, lost && 'The page list was rebuilt from your file changes. Earlier page edits were dropped.');
    }
  }
  state.mode = mode;
  render();
}
function badRange(f) {
  toast(`Fix the page range for “${docs.get(f.doc).name}” first.`);
  cards.get(f.id)?.querySelector('input').focus();
}

/* ---------- adding files ---------- */

let queue = Promise.resolve();
const addFiles = list => (queue = queue.then(() => addNow(list)));

async function addNow(list) {
  const added = [], failed = [], { mode } = state;
  for (const [i, file] of list.entries()) {
    if (list.length > 1 || file.size > 5e6) toast(`Opening ${i + 1} of ${list.length}: ${file.name}`, { sticky: true });
    try {
      const doc = await openWithPassword(file);
      if (!doc) continue;
      const id = nextId++;
      docs.set(id, doc);
      added.push({ id: nextId++, doc: id, range: '', rot: 0, step: 1, reverse: false });
    } catch (e) {
      console.warn(file.name, e);
      failed.push(file.name);
    }
  }
  hideToast();
  if (added.length) change(s => {
    if (mode === 'compress') return s.compress.push(...added);
    s.files.push(...added);
    // Extend an up-to-date page list, so its edits survive.
    if (!s.stale) s.pages.push(...added.flatMap(pagesOf));
  });
  if (failed.length) toast(`Could not open ${failed.map(n => `“${n}”`).join(', ')}. Not a PDF${mode === 'compress' ? '' : ' or image'}, or the file is damaged.`, { sticky: true });
}

async function openWithPassword(file) {
  let password, wrong = false;
  const { name, size } = file;
  if (isImage(file) && state.mode === 'compress') throw new Error('Pictures cannot be compressed here');
  if (isImage(file)) file = await imageToPdf(file);
  for (;;) {
    try {
      const pdf = await openPdf(new Uint8Array(await file.arrayBuffer()), password);
      return { name, size, file, password, pdf, count: pdf.numPages };
    } catch (e) {
      if (e?.name !== 'PasswordException') throw e;
      password = await askPassword(name, wrong);
      if (password === null) return null;
      wrong = true;
    }
  }
}

function askPassword(name, wrong) {
  hideToast();
  $('ask-text').textContent = wrong ? `That password did not open “${name}”. Try again.` : `“${name}” is locked. Enter its password to add it.`;
  $('ask-pw').value = '';
  $('ask').returnValue = 'skip';
  $('ask').showModal();
  return new Promise(res => {
    const done = v => { $('ask').onclose = null; $('ask').close(); res(v); };
    $('ask').querySelector('form').onsubmit = e => { e.preventDefault(); done($('ask-pw').value); };
    $('ask-skip').onclick = () => done(null);
    $('ask').onclose = () => done(null); // Esc
  });
}

/* ---------- thumbnails: drawn only when scrolled into view, two at a time ---------- */

const waiting = [];
let drawing = 0;
const seen = new IntersectionObserver(entries => {
  for (const e of entries) if (e.isIntersecting) { seen.unobserve(e.target); waiting.push(e.target); }
  pump();
}, { rootMargin: '300px' });

async function pump() {
  while (drawing < 2 && waiting.length) {
    const box = waiting.shift();
    if (!box.isConnected) { seen.observe(box); continue; }
    drawing++;
    drawThumb(box).catch(e => {
      console.warn(e);
      box.replaceChildren(sheet('No preview'));
    }).finally(() => { drawing--; pump(); });
  }
}
async function drawThumb(box) {
  const page = await docs.get(+box.dataset.doc).pdf.getPage(+box.dataset.page + 1);
  const base = page.getViewport({ scale: 1 });
  const viewport = page.getViewport({ scale: (220 * Math.min(devicePixelRatio, 2)) / Math.max(base.width, base.height) });
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, viewport.width);
  canvas.height = Math.max(1, viewport.height);
  await page.render({ canvas, viewport }).promise;
  page.cleanup();
  box.replaceChildren(canvas);
}
function sheet(text) {
  const s = document.createElement('div');
  s.className = 'sheet';
  s.textContent = text;
  return s;
}

/* ---------- cards ---------- */

const cards = new Map(); // item id -> element
const ICON = {
  rotate: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 5v5h-5M19.5 10A8 8 0 1 0 20 14"/></svg>',
  remove: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>',
};

function makeCard(it, isFile) {
  const el = document.createElement('div');
  el.className = 'card';
  el.tabIndex = 0;
  el.dataset.id = it.id;
  el.setAttribute('role', 'listitem');
  el.innerHTML = `<div class="thumb"></div>${isFile ? '' : '<div class="num"></div>'}<div class="title"></div>
    ${isFile ? `<div class="meta"></div><div class="result"></div><input type="text" placeholder="All pages, or 1-3, 7" aria-label="Pages to include" autocomplete="off" class="range"><div class="err" role="alert"></div>
      <div class="mix"><label>Pages per turn <input type="number" min="1" step="1" class="step"></label><label><input type="checkbox" class="rev"> Reverse</label></div>` : ''}
    <div class="acts">${it.blank ? '' : `<button type="button" data-act="rotate" title="Rotate" aria-label="Rotate">${ICON.rotate}</button>`}
    <button type="button" data-act="remove" title="Remove" aria-label="Remove">${ICON.remove}</button></div>`;
  const box = el.querySelector('.thumb');
  if (it.blank) box.append(sheet('Blank'));
  else {
    const d = docs.get(it.doc);
    box.dataset.doc = it.doc;
    box.dataset.page = isFile ? 0 : it.page;
    seen.observe(box);
    el.querySelector('.title').textContent = isFile ? d.name : `p. ${it.page + 1}, ${d.name}`;
    el.querySelector('.title').title = d.name;
  }
  if (it.blank) el.querySelector('.title').textContent = 'Blank page';
  return el;
}

function updateCard(el, it, i) {
  if (state.mode === 'pages') el.querySelector('.num').textContent = i + 1;
  const box = el.querySelector('.thumb');
  box.style.rotate = `${it.rot || 0}deg`;
  if (state.mode === 'pages') return 1;

  if (state.mode === 'compress') {
    const d = docs.get(it.doc), size = results.get(it.doc);
    el.querySelector('.meta').textContent = `${plural(d.count, 'page')}, ${fmtSize(d.size)}`;
    el.querySelector('.result').textContent = !size ? '' : size >= d.size ? 'Already as small as it gets'
      : `Now ${fmtSize(size)}, ${Math.max(1, Math.round(100 - (size / d.size) * 100))}% smaller`;
    return d.count;
  }
  const d = docs.get(it.doc), { list, error } = rangeOf(it), input = el.querySelector('.range');
  if (input.value !== it.range) input.value = it.range;
  const step = el.querySelector('.step');
  if (document.activeElement !== step) step.value = it.step;
  el.querySelector('.rev').checked = it.reverse;
  input.setAttribute('aria-invalid', !!error);
  el.querySelector('.err').textContent = error ?? '';
  el.querySelector('.meta').textContent =
    `${it.range.trim() && !error ? `${list.length} of ` : ''}${plural(d.count, 'page')}, ${fmtSize(d.size)}`;
  return list.length;
}

function render() {
  const { mode } = state, list = items(), grid = $(mode);
  const squeeze = mode === 'compress';
  document.body.classList.toggle('empty', squeeze ? !list.length : !state.files.length && !state.pages.length);
  document.body.dataset.mode = mode;
  for (const m of ['files', 'pages']) $(`tab-${m}`).setAttribute('aria-pressed', m === mode);
  $('tool-merge').setAttribute('aria-pressed', !squeeze);
  $('tool-compress').setAttribute('aria-pressed', squeeze);
  document.title = squeeze ? 'Compress PDF' : 'Merge PDF';
  $('heading').textContent = squeeze ? 'Compress PDF files' : 'Merge PDF files';
  $('what').textContent = squeeze ? 'Make PDFs smaller.' : 'Combine PDFs and images in the order you want.';
  $('drop').lastElementChild.textContent = `or drop PDFs${squeeze ? '' : ' and images'} anywhere on this page`;
  $('pick').accept = `application/pdf,.pdf${squeeze ? '' : ',image/*'}`;

  let total = 0;
  const els = list.map((it, i) => {
    let el = cards.get(it.id);
    if (!el) cards.set(it.id, (el = makeCard(it, mode !== 'pages')));
    total += updateCard(el, it, i);
    return el;
  });
  const keep = new Set(els);
  for (const el of [...grid.children]) if (!keep.has(el)) el.remove();
  els.forEach((el, i) => { if (grid.children[i] !== el) grid.insertBefore(el, grid.children[i] ?? null); });

  $('hint').textContent = squeeze ? `${plural(list.length, 'file')}, ${fmtSize(list.reduce((n, f) => n + docs.get(f.doc).size, 0))}. Your original files are not changed.` : mode === 'files'
    ? `${plural(list.length, 'file')}, ${plural(total, 'page')}. Drag to reorder, or select a card and use the arrow keys.`
    : `${plural(total, 'page')}. Drag to reorder. With a page selected: arrow keys move it, R rotates, Delete removes.`;
  $('undo').disabled = !history.length;
  document.body.classList.toggle('mixing', $('order').value === 'mix');
  $('odd').disabled = $('order').value === 'mix';
  const on = OPTIONS.filter(id => (mode === 'files' || !['odd', 'cover'].includes(id)) && !$(id).disabled && read(id) !== DEFAULTS[id]).length;
  $('more-btn').textContent = on ? `More options (${on} on)` : 'More options';
  $('merge').disabled = $('go').disabled = busy || !total;
  for (const id of ['ppi', 'gray']) $(id).disabled = read('quality') === 'none';
}

for (const mode of ['files', 'pages', 'compress']) {
  const grid = $(mode);
  const find = el => state[mode].findIndex(x => x.id === +el.closest('.card')?.dataset.id);

  new Sortable(grid, {
    animation: 150, ghostClass: 'ghost', filter: 'input,button', preventOnFilter: false,
    delay: 180, delayOnTouchOnly: true, scrollSensitivity: 80, scrollSpeed: 16,
    onEnd(e) {
      if (e.oldIndex === e.newIndex) return;
      change(s => { s[mode].splice(e.newIndex, 0, ...s[mode].splice(e.oldIndex, 1)); touch(s); });
    },
  });

  const rotate = i => { if (mode !== 'compress' && !state[mode][i].blank) change(s => { s[mode][i].rot += 90; touch(s); }); };
  const remove = i => {
    change(s => { s[mode].splice(i, 1); touch(s); }, mode === 'pages' ? 'Page removed.' : 'File removed.');
    cards.get(state[mode][Math.min(i, state[mode].length - 1)]?.id)?.focus();
  };

  grid.addEventListener('click', e => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act && !busy) (act === 'rotate' ? rotate : remove)(find(e.target));
  });
  grid.addEventListener('keydown', e => {
    if (!e.target.classList.contains('card') || busy || e.ctrlKey || e.metaKey || e.altKey) return;
    const i = find(e.target), step = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[e.key];
    if (step) {
      e.preventDefault();
      const to = i + step;
      if (to < 0 || to >= state[mode].length) return;
      change(s => { s[mode].splice(to, 0, ...s[mode].splice(i, 1)); touch(s); });
      e.target.focus();
      e.target.scrollIntoView({ block: 'nearest' });
      $('sr').textContent = `Moved to position ${to + 1} of ${state[mode].length}`;
    } else if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); remove(i); }
    else if (e.key.toLowerCase() === 'r') rotate(i);
  });
}
$('files').addEventListener('input', e => {
  const f = state.files.find(x => x.id === +e.target.closest('.card').dataset.id);
  if (e.target.matches('.step')) f.step = Math.max(1, Math.floor(+e.target.value) || 1);
  else if (e.target.matches('.rev')) f.reverse = e.target.checked;
  else f.range = e.target.value; // typing has the browser's own undo
  state.stale = true;
  render();
});

/* ---------- toolbar ---------- */

let mergeView = 'files';
$('tool-merge').onclick = () => { if (!busy && state.mode === 'compress') setMode(mergeView); };
$('tool-compress').onclick = () => { if (!busy && state.mode !== 'compress') { mergeView = state.mode; hideToast(); setMode('compress'); } };
$('tab-files').onclick = () => setMode('files');
$('tab-pages').onclick = () => setMode('pages');
$('add').onclick = () => $('pick').click();
$('pick').onchange = e => { const l = [...e.target.files]; e.target.value = ''; if (l.length) addFiles(l); };
const natural = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
$('sort').onclick = () => change(s => {
  s.files.sort((a, b) => natural.compare(docs.get(a.doc).name, docs.get(b.doc).name));
  touch(s);
});
$('reverse').onclick = () => change(s => { s[s.mode].reverse(); touch(s); });
$('blank').onclick = () => {
  change(s => { s.pages.push({ id: nextId++, blank: true, rot: 0 }); touch(s); });
  $('pages').lastElementChild.scrollIntoView({ block: 'nearest' });
  $('pages').lastElementChild.focus();
};
$('undo').onclick = undo;
$('clear').onclick = () => change(s => {
  if (s.mode === 'compress') s.compress = [];
  else Object.assign(s, fresh(), { compress: s.compress });
}, 'Everything was cleared.');

/* ---------- options, remembered between visits ---------- */

const OPTIONS = ['bookmarks', 'toc', 'size', 'forms', 'footer', 'odd', 'cover', 'shrink'];
const SQUEEZE = ['quality', 'ppi', 'gray'];
const read = id => ($(id).type === 'checkbox' ? $(id).checked : $(id).value);
const DEFAULTS = Object.fromEntries([...OPTIONS, ...SQUEEZE].map(id => [id, read(id)]));
try {
  const saved = JSON.parse(localStorage.getItem('pdf-merger') ?? '{}');
  for (const id of [...OPTIONS, ...SQUEEZE]) if (id !== 'cover' && typeof saved[id] === typeof DEFAULTS[id]) {
    if (typeof saved[id] === 'boolean') $(id).checked = saved[id];
    else if ([...$(id).options].some(o => o.value === saved[id])) $(id).value = saved[id];
  }
} catch { /* storage is off */ }
for (const id of [...OPTIONS, ...SQUEEZE, 'order']) $(id).onchange = () => {
  try { localStorage.setItem('pdf-merger', JSON.stringify(Object.fromEntries([...OPTIONS, ...SQUEEZE].map(o => [o, read(o)])))); } catch { /* storage is off */ }
  render();
};
$('more-btn').onclick = () => {
  $('more').hidden = !$('more').hidden;
  $('more-btn').setAttribute('aria-expanded', !$('more').hidden);
};

document.addEventListener('keydown', e => {
  if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'z' && !e.target.matches('input') && !$('ask').open) {
    e.preventDefault();
    undo();
  }
});

let depth = 0;
const hasFiles = e => e.dataTransfer?.types.includes('Files');
const over = on => { $('over').hidden = !on; };
addEventListener('dragenter', e => { if (hasFiles(e)) { depth++; over(true); } });
addEventListener('dragleave', e => { if (hasFiles(e) && --depth <= 0) { depth = 0; over(false); } });
addEventListener('dragover', e => { if (hasFiles(e)) e.preventDefault(); });
addEventListener('drop', e => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  depth = 0;
  over(false);
  if (!busy && e.dataTransfer.files.length) addFiles([...e.dataTransfer.files]);
});

/* ---------- merge ---------- */

// Returns the page order, where a table of contents would go, and which file is the cover.
function buildPlan() {
  if (state.mode === 'pages') return { plan: state.pages, tocAt: 0 };
  const lists = state.files.map(pagesOf);
  const mix = $('order').value === 'mix';
  const hasCover = $('cover').checked && lists.length > 1;
  const pad = l => { if (l.length % 2) l.push({ blank: true }); };
  const cover = hasCover ? lists.shift() : [];
  const files = hasCover ? state.files.slice(1) : state.files;
  if ($('odd').checked && !mix) { pad(cover); lists.slice(0, -1).forEach(pad); }

  let body = lists.flat();
  if (mix) {
    body = [];
    lists.forEach((l, i) => { if (files[i].reverse) l.reverse(); });
    while (lists.some(l => l.length)) lists.forEach((l, i) => body.push(...l.splice(0, files[i].step)));
  }
  return { plan: [...cover, ...body], tocAt: cover.length, cover: hasCover ? state.files[0].doc : undefined };
}

const progress = msg => {
  toast(msg, { sticky: true });
  return new Promise(r => setTimeout(r, 20)); // let the message paint
};
function download(bytes, name, type) {
  const url = URL.createObjectURL(new Blob([bytes], { type }));
  Object.assign(document.createElement('a'), { href: url, download: name }).click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

$('bar').onsubmit = async e => {
  e.preventDefault();
  if (busy) return;
  const bad = state.mode === 'files' && state.files.find(f => rangeOf(f).error);
  if (bad) return badRange(bad);
  busy = true;
  document.querySelector('main').inert = true;
  render();
  try {
    const { plan, ...place } = buildPlan();
    const options = {
      ...place, bookmarks: read('bookmarks'), toc: read('toc'), size: read('size'), forms: read('forms'), footer: read('footer'),
      pad: state.mode === 'files' && !$('odd').disabled && read('odd'),
      font: asset('standard_fonts/LiberationSans-Regular.ttf'),
    };
    let { bytes, pages, warnings } = await mergePdfs(plan, docs, options, progress);
    if (read('shrink')) {
      const small = await compressPdf(bytes, undefined, squeezeOptions(), msg => progress(`Compressing: ${msg}`));
      if (small.bytes.length < bytes.length) bytes = small.bytes;
    }
    const name = ($('outname').value.trim() || 'merged').replace(/\.pdf$/i, '').replace(/[\\/:*?"<>|]/g, '_') + '.pdf';
    download(bytes, name, 'application/pdf');
    toast([`${name} is ready: ${plural(pages, 'page')}, ${fmtSize(bytes.length)}.`, ...warnings].join('\n'), { sticky: true });
  } catch (err) {
    console.error(err);
    toast(err.message, { sticky: true });
  } finally {
    busy = false;
    document.querySelector('main').inert = false;
    render();
  }
};

/* ---------- compress ---------- */

const squeezeOptions = () => ({
  quality: { none: null, low: 0.45, good: 0.65, best: 0.85 }[read('quality')], ppi: +read('ppi'), gray: read('gray'),
});

$('squeeze').onsubmit = async e => {
  e.preventDefault();
  if (busy) return;
  busy = true;
  document.querySelector('main').inert = true;
  results.clear();
  render();
  const done = {}, notes = [], list = [...state.compress];
  let before = 0, after = 0, last;
  try {
    for (const [i, f] of list.entries()) {
      const d = docs.get(f.doc), lead = list.length > 1 ? `${i + 1} of ${list.length}, ` : '';
      const say = msg => progress(`${lead}${d.name}: ${msg}`);
      await say('opening');
      try {
        const original = new Uint8Array(await d.file.arrayBuffer());
        const { bytes, signed } = await compressPdf(original, d.password, squeezeOptions(), say);
        // Never hand back something larger. The untouched original also keeps its password and signature.
        const smaller = bytes.length < original.length;
        const base = d.name.replace(/\.pdf$/i, '');
        last = `${base}-compressed.pdf`;
        for (let n = 2; last in done; n++) last = `${base}-compressed-${n}.pdf`;
        done[last] = smaller ? bytes : original;
        before += original.length;
        after += done[last].length;
        results.set(f.doc, done[last].length);
        if (!smaller) notes.push(`${d.name} was already small, so it is unchanged.`);
        else {
          if (signed) notes.push(`${d.name}: its digital signature is no longer valid in the new copy.`);
          if (d.password) notes.push(`${d.name}: the new copy has no password.`);
        }
      } catch (err) {
        console.error(err);
        notes.push(`${d.name} could not be compressed. It may be damaged, or was moved since you added it.`);
      }
    }
    const names = Object.keys(done);
    if (names.length === 1) download(done[last], last, 'application/pdf');
    else if (names.length) download(zipSync(done, { level: 0 }), 'compressed.zip', 'application/zip');
    const summary = !names.length ? [] : after < before
      ? [`${names.length === 1 ? last : `compressed.zip (${names.length} files)`} is ready: ${fmtSize(before)} is now ${fmtSize(after)}.`] : [];
    toast([...summary, ...notes].join('\n'), { sticky: true });
  } catch (err) {
    console.error(err);
    toast(err.message, { sticky: true });
  } finally {
    busy = false;
    document.querySelector('main').inert = false;
    render();
  }
};

/* ---------- messages ---------- */

let timer;
function toast(text, { undo: canUndo = false, sticky = false } = {}) {
  clearTimeout(timer);
  const [span, undoBtn] = $('toast').children;
  span.textContent = text;
  undoBtn.hidden = !canUndo;
  $('toast').hidden = false;
  if (!sticky) timer = setTimeout(hideToast, 7000);
}
function hideToast() { clearTimeout(timer); $('toast').hidden = true; }
$('toast').children[1].onclick = undo;
$('toast').children[2].onclick = hideToast;

render();
