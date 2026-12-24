// Turns a picture into a one-page PDF, so the rest of the tool can treat it like any other file.
import { PDFDocument, PageSizes } from '@cantoo/pdf-lib';

export const isImage = file => /^image\//.test(file.type) || /\.(jpe?g|png|webp|gif|bmp|avif|heic)$/i.test(file.name);

export async function imageToPdf(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const doc = await PDFDocument.create();
  let image;
  // JPEG and PNG go in untouched when possible; everything else is redrawn by the browser.
  try {
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && jpegOrientation(bytes) === 1) image = await doc.embedJpg(bytes);
    else if (bytes[0] === 0x89 && bytes[1] === 0x50) image = await doc.embedPng(bytes);
  } catch (e) { console.warn(file.name, e); }
  if (!image) {
    const bitmap = await createImageBitmap(file); // applies the camera's rotation
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    canvas.getContext('2d').drawImage(bitmap, 0, 0);
    const isJpeg = bytes[0] === 0xff;
    const url = canvas.toDataURL(isJpeg ? 'image/jpeg' : 'image/png', 0.95);
    image = isJpeg ? await doc.embedJpg(url) : await doc.embedPng(url);
  }
  const [a, b] = PageSizes.A4, wide = image.width > image.height;
  const page = doc.addPage(wide ? [b, a] : [a, b]);
  const { width, height } = image.scaleToFit(page.getWidth(), page.getHeight());
  page.drawImage(image, { x: (page.getWidth() - width) / 2, y: (page.getHeight() - height) / 2, width, height });
  return new Blob([await doc.save()], { type: 'application/pdf' });
}

// EXIF orientation, 1 (upright) when absent.
export function jpegOrientation(b) {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  try {
    for (let p = 2; v.getUint8(p) === 0xff && v.getUint8(p + 1) !== 0xda; p += 2 + v.getUint16(p + 2)) {
      if (v.getUint8(p + 1) !== 0xe1 || v.getUint32(p + 4) !== 0x45786966) continue;
      const t = p + 10, le = v.getUint16(t) === 0x4949, dir = t + v.getUint32(t + 4, le);
      for (let i = 0; i < v.getUint16(dir, le); i++)
        if (v.getUint16(dir + 2 + i * 12, le) === 0x112) return v.getUint16(dir + 10 + i * 12, le);
    }
  } catch { /* truncated header */ }
  return 1;
}
