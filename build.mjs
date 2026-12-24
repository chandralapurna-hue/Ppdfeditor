// Bundles everything (code, PDF engines, fonts) into one offline HTML file.
import { build } from 'esbuild';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';

const PDFJS = 'node_modules/pdfjs-dist';
const b64 = p => readFileSync(p).toString('base64');

const assets = {};
for (const dir of ['cmaps', 'standard_fonts', 'wasm'])
  for (const f of readdirSync(`${PDFJS}/${dir}`))
    if (/\.(bcmap|pfb|ttf)$/.test(f) || /^(jbig2|openjpeg|qcms_bg)\.wasm$/.test(f))
      assets[`${dir}/${f}`] = b64(`${PDFJS}/${dir}/${f}`);

// Browsers refuse module workers from blobs on file:// pages, so make a classic script.
const worker = (await build({
  entryPoints: [`${PDFJS}/legacy/build/pdf.worker.min.mjs`], bundle: true, minify: true, write: false,
  format: 'iife', target: 'es2022', legalComments: 'none', logLevel: 'error',
  define: { 'import.meta.url': '"file:///"' },
})).outputFiles[0].text;

const virtual = {
  name: 'virtual',
  setup(b) {
    b.onResolve({ filter: /^virtual:/ }, a => ({ path: a.path, namespace: 'v' }));
    b.onLoad({ filter: /assets/, namespace: 'v' }, () => ({ contents: JSON.stringify(assets), loader: 'json' }));
    b.onLoad({ filter: /worker/, namespace: 'v' }, () => ({ contents: worker, loader: 'text' }));
  },
};

const out = await build({
  entryPoints: ['src/app.js'], bundle: true, minify: true, write: false, format: 'iife',
  target: 'es2022', charset: 'utf8', legalComments: 'none', plugins: [virtual], logLevel: 'error',
  define: { 'import.meta.url': '""' },
});
// Keep the HTML parser from seeing a closing/opening tag inside the script.
const js = out.outputFiles[0].text.replace(/<\/script/gi, '<\\/script').replace(/<!--/g, '<\\!--');
const html = readFileSync('src/index.html', 'utf8')
  .replace('/*CSS*/', () => readFileSync('src/style.css', 'utf8'))
  .replace('/*JS*/', () => js);
writeFileSync('pdf-merger.html', html);
console.log(`pdf-merger.html  ${(Buffer.byteLength(html) / 1e6).toFixed(1)} MB`);
