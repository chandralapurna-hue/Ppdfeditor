// Table of contents and page footers.
import fontkit from '@cantoo/fontkit';
import { PDFName, degrees, rgb } from '@cantoo/pdf-lib';

const N = PDFName.of;
const INK = rgb(0.1, 0.1, 0.1), SOFT = rgb(0.6, 0.6, 0.6);

/** Draws text with an embedded font, or as a picture when the font lacks the script. */
export class TextPen {
  constructor(out, fontBytes) { this.out = out; this.fontBytes = fontBytes; this.images = new Map(); }

  async font() {
    if (!this._font) {
      this.out.registerFontkit(fontkit);
      this._font = await this.out.embedFont(this.fontBytes, { subset: true });
      this.glyphs = new Set(this._font.getCharacterSet());
    }
    return this._font;
  }

  async prepare(raw, size, maxWidth) {
    const font = await this.font();
    const chars = [...raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').normalize('NFC')];
    // Right-to-left scripts need shaping that only the browser does.
    const plain = chars.every(c => this.glyphs.has(c.codePointAt(0)) && !/[\u0590-\u08ff\ufb1d-\ufefc]/.test(c));
    let ctx;
    if (!plain) {
      ctx = document.createElement('canvas').getContext('2d');
      ctx.font = `${size * 4}px sans-serif`;
    }
    const measure = s => (plain ? font.widthOfTextAtSize(s, size) : ctx.measureText(s).width / 4);
    let text = chars.join('');
    if (measure(text) > maxWidth) {
      let lo = 0, hi = chars.length;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        measure(chars.slice(0, mid).join('') + '…') <= maxWidth ? (lo = mid) : (hi = mid - 1);
      }
      text = chars.slice(0, lo).join('').trimEnd() + '…';
    }
    const width = measure(text);
    if (plain) return { width, draw: (page, x, y, rotate = 0) => page.drawText(text, { x, y, size, font, color: INK, rotate: degrees(rotate) }) };

    const key = `${size}|${text}`;
    if (!this.images.has(key)) {
      const canvas = ctx.canvas;
      canvas.width = Math.ceil(width * 4) + 4;
      canvas.height = Math.ceil(size * 6);
      ctx.font = `${size * 4}px sans-serif`;
      ctx.fillStyle = '#1a1a1a';
      ctx.fillText(text, 0, size * 4.4);
      this.images.set(key, await this.out.embedPng(canvas.toDataURL('image/png')));
    }
    const image = this.images.get(key), down = size * 0.4;
    return {
      width,
      draw: (page, x, y, rotate = 0) => {
        const a = (rotate * Math.PI) / 180;
        page.drawImage(image, {
          x: x + down * Math.sin(a), y: y - down * Math.cos(a),
          width: image.width / 4, height: image.height / 4, rotate: degrees(rotate),
        });
      },
    };
  }
}

// All measures scale with the page, so a page count worked out early stays right.
function layout([w, h]) {
  const u = Math.max(w, h) / 842, margin = 64 * u, row = 26 * u, title = 52 * u;
  return { u, margin, row, title, rows: Math.max(1, Math.floor((h - 2 * margin - title) / row)) };
}
export const tocRows = size => layout(size).rows;
export const tocPages = (count, size) => Math.ceil(count / tocRows(size));

export async function drawToc(pages, entries, rows, pen, makeDest) {
  for (const [p, page] of pages.entries()) {
    const { width, height } = page.getSize();
    const { u, margin, row, title } = layout([width, height]);
    const right = width - margin, size = 12 * u;
    if (!p) (await pen.prepare('Table of contents', 22 * u, right - margin)).draw(page, margin, height - margin - 20 * u);
    for (const [i, e] of entries.slice(p * rows, (p + 1) * rows).entries()) {
      const y = height - margin - title - (i + 0.6) * row;
      const num = await pen.prepare(String(e.at + 1), size, width);
      const label = await pen.prepare(e.title, size, right - margin - num.width - 30 * u);
      label.draw(page, margin, y);
      num.draw(page, right - num.width, y);
      page.drawLine({
        start: { x: margin + label.width + 6 * u, y: y + u }, end: { x: right - num.width - 6 * u, y: y + u },
        thickness: 0.8 * u, color: SOFT, dashArray: [0.8 * u, 3 * u],
      });
      const link = page.doc.context.obj({
        Type: 'Annot', Subtype: 'Link', Border: [0, 0, 0], Rect: [margin, y - 7 * u, right, y + 17 * u],
      });
      link.set(N('Dest'), makeDest(e.at));
      page.node.addAnnot(page.doc.context.register(link));
    }
  }
}

/** File name bottom left and page number bottom right, as the reader sees the page. */
export async function drawFooter(page, name, number, pen) {
  const box = page.getCropBox(), turn = ((page.getRotation().angle % 360) + 360) % 360;
  const w = turn % 180 ? box.height : box.width;
  const spot = (u, v) => ({
    0: [box.x + u, box.y + v],
    90: [box.x + box.width - v, box.y + u],
    180: [box.x + box.width - u, box.y + box.height - v],
    270: [box.x + v, box.y + box.height - u],
  })[turn];
  const u = Math.min(1, w / 400), margin = 28 * u, size = 9 * u;
  const num = await pen.prepare(String(number), size, w);
  const label = await pen.prepare(name, size, Math.max(10, w - 2 * margin - num.width - 16 * u));
  label.draw(page, ...spot(margin, 16 * u), turn);
  num.draw(page, ...spot(w - margin - num.width, 16 * u), turn);
}
