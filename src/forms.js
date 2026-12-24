// Carries fillable form fields into the merged file.
import { PDFName, PDFDict, PDFArray, PDFRef, PDFString, PDFHexString, PDFObjectCopier } from '@cantoo/pdf-lib';

const N = PDFName.of;
const WIDGET = N('Widget');
const FIELD_ONLY = ['FT', 'T', 'TU', 'TM', 'Ff', 'V', 'DV', 'Opt', 'MaxLen', 'DS', 'RV', 'I', 'TI', 'Q'].map(N);

const text = o => (o instanceof PDFString || o instanceof PDFHexString ? o.decodeText() : undefined);

export function dropFields(src) {
  for (const page of src.getPages()) {
    const annots = page.node.Annots();
    for (let k = (annots?.size() ?? 0) - 1; k >= 0; k--) {
      const a = annots.lookup(k);
      if (a instanceof PDFDict && a.lookup(N('Subtype')) === WIDGET) annots.remove(k);
    }
  }
  src.catalog.delete(N('AcroForm'));
}

export class FormMerger {
  constructor(out, joinSameNames) {
    this.out = out;
    this.ctx = out.context;
    this.join = joinSameNames;
    this.fields = this.ctx.obj([]);
    this.fonts = this.ctx.obj({});
    this.joined = [];
    this.needAppearances = false;
  }

  dict(ref) { return this.ctx.lookupMaybe(ref, PDFDict); }
  kids(d) { const k = d.lookup(N('Kids')); return k instanceof PDFArray ? k : undefined; }
  name(ref) { return text(this.dict(ref)?.lookup(N('T'))); }
  // A field whose children are only its on-page boxes, not further named fields.
  isLeaf(d) { return !this.kids(d)?.asArray().some(k => this.dict(k)?.has(N('T'))); }
  inherited(d, key) {
    for (let i = 0; d && i < 50; i++) {
      const v = d.lookup(N(key));
      if (v) return v;
      d = d.lookup(N('Parent'));
    }
  }

  /** src: the loaded source; batches: arrays of copied pages, each made by one copyPages call. */
  add(src, batches) {
    const form = src.catalog.lookup(N('AcroForm'));
    if (!(form instanceof PDFDict)) return;
    if (form.lookup(N('NeedAppearances'))?.toString() === 'true') this.needAppearances = true;
    const renames = this.addFonts(src, form);
    const defaultLook = text(form.lookup(N('DA'))), align = form.lookup(N('Q'));

    for (const pages of batches) {
      const onPage = new Set(), roots = new Map();
      for (const page of pages) {
        const annots = page.node.Annots();
        for (let k = 0; k < (annots?.size() ?? 0); k++) {
          let ref = annots.get(k), d = annots.lookup(k);
          if (!(d instanceof PDFDict) || d.lookup(N('Subtype')) !== WIDGET) continue;
          if (!(ref instanceof PDFRef)) annots.set(k, (ref = this.ctx.register(d)));
          onPage.add(ref.toString());
          for (let i = 0; i < 50 && d.get(N('Parent')) instanceof PDFRef; i++) {
            ref = d.get(N('Parent'));
            d = this.dict(ref);
            if (!d) break;
          }
          if (d) roots.set(ref.toString(), ref);
        }
      }
      for (const ref of roots.values()) {
        const d = this.dict(ref);
        if (!d.has(N('T')) || !this.prune(ref, onPage)) continue;
        if (defaultLook && !d.has(N('DA'))) d.set(N('DA'), PDFString.of(defaultLook));
        if (align && !d.has(N('Q'))) d.set(N('Q'), align);
        this.fix(ref, renames);
        this.place(this.fields, ref);
      }
    }
  }

  // Forget boxes that sit on pages which were left out.
  prune(ref, onPage) {
    const d = this.dict(ref), kids = d && this.kids(d);
    if (!kids) return onPage.has(ref.toString());
    const keep = kids.asArray().filter(k => k instanceof PDFRef && this.prune(k, onPage));
    d.set(N('Kids'), this.ctx.obj(keep));
    return keep.length > 0;
  }

  addFonts(src, form) {
    const renames = new Map();
    const dr = form.lookup(N('DR')), fonts = dr instanceof PDFDict && dr.lookup(N('Font'));
    if (!(fonts instanceof PDFDict)) return renames;
    for (const [key, value] of PDFObjectCopier.for(src.context, this.ctx).copy(fonts).entries()) {
      let name = key;
      for (let i = 2; this.fonts.has(name); i++) name = N(`${key.decodeText()}_${i}`);
      if (name !== key) renames.set(key.toString(), name.toString());
      this.fonts.set(name, value);
    }
    return renames;
  }

  fix(ref, renames) {
    const d = this.dict(ref);
    if (!d) return;
    const look = text(d.lookup(N('DA')));
    if (look && renames.size)
      d.set(N('DA'), PDFString.of(look.replace(/\/[^\s/<>()[\]]+(?=\s+[\d.+-]+\s+Tf)/g, f => renames.get(f) ?? f)));
    // A signature is only valid for the file it was made on.
    if (this.inherited(d, 'FT') === N('Sig')) d.delete(N('V'));
    for (const k of this.kids(d)?.asArray() ?? []) this.fix(k, renames);
  }

  // Put a field in a list, sorting out a clash with one of the same name.
  place(list, ref, parent) {
    const name = this.name(ref), d = this.dict(ref);
    const at = list.asArray().findIndex(r => this.name(r) === name);
    if (at >= 0 && !(this.join && this.joinFields(list, at, ref))) {
      const taken = new Set(list.asArray().map(r => this.name(r)));
      let i = 2;
      while (taken.has(`${name}_${i}`)) i++;
      d.set(N('T'), PDFHexString.fromText(`${name}_${i}`));
    } else if (at >= 0) return;
    if (parent) d.set(N('Parent'), parent);
    list.push(ref);
  }

  joinFields(list, at, ref) {
    let into = list.get(at), a = this.dict(into);
    const b = this.dict(ref);
    if (this.isLeaf(a) !== this.isLeaf(b)) return false;
    if (!this.isLeaf(a)) {
      for (const k of this.kids(b).asArray()) this.place(this.kids(a), k, into);
      return true;
    }
    const type = this.inherited(a, 'FT');
    if (type !== this.inherited(b, 'FT') || type === N('Sig')) return false;

    if (!this.kids(a)) {
      // Field and box share one object: split them, so the field can own several boxes.
      const field = this.ctx.obj({}), fieldRef = this.ctx.register(field);
      for (const k of FIELD_ONLY) if (a.has(k)) { field.set(k, a.get(k)); a.delete(k); }
      if (a.has(N('DA'))) field.set(N('DA'), a.get(N('DA')));
      if (a.has(N('Parent'))) field.set(N('Parent'), a.get(N('Parent')));
      a.set(N('Parent'), fieldRef);
      field.set(N('Kids'), this.ctx.obj([into]));
      list.set(at, fieldRef);
      into = fieldRef;
      a = field;
    }
    for (const box of this.kids(b)?.asArray() ?? [ref]) {
      this.dict(box).set(N('Parent'), into);
      this.kids(a).push(box);
    }
    const empty = v => !v || text(v) === '' || v === N('Off');
    if (empty(a.lookup(N('V'))) && b.get(N('V'))) a.set(N('V'), b.get(N('V')));
    if (!this.kids(b)) for (const k of FIELD_ONLY) b.delete(k);
    this.joined.push(into);
    return true;
  }

  /** Writes the form; font is used to redraw joined text fields, which now share one value. */
  async finish(getFont) {
    if (!this.fields.size()) return;
    const form = this.ctx.obj({});
    form.set(N('Fields'), this.fields);
    const dr = this.ctx.obj({});
    dr.set(N('Font'), this.fonts);
    form.set(N('DR'), dr);
    if (this.needAppearances) form.set(N('NeedAppearances'), this.ctx.obj(true));
    this.out.catalog.set(N('AcroForm'), this.ctx.register(form));
    if (!this.joined.length) return;

    const refs = new Set(this.joined.map(String));
    for (const ref of this.joined) {
      const d = this.dict(ref);
      if (this.inherited(d, 'FT') !== N('Btn')) continue;
      const value = d.lookup(N('V')) ?? N('Off');
      for (const box of this.kids(d).asArray().map(k => this.dict(k))) {
        const states = box.lookup(N('AP'))?.lookup(N('N'));
        if (states instanceof PDFDict) box.set(N('AS'), states.has(value) ? value : N('Off'));
      }
    }
    for (const f of this.out.getForm().getFields()) {
      if (!refs.has(f.ref.toString()) || !f.defaultUpdateAppearances) continue;
      if (this.inherited(this.dict(f.ref), 'FT') !== N('Btn'))
        f.defaultUpdateAppearances(await getFont());
    }
  }
}
