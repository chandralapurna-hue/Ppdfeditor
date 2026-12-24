# PDF merger and compressor

Open `pdf-merger.html` in a browser. That one file is the whole tool: it works offline and can be copied anywhere.

- **Files**: add PDFs and images, drag to reorder, rotate, and choose pages (`1-3, 7`, `10-`, `5-1` for reverse, `odd`, `even`).
- **Pages**: reorder, rotate or remove single pages across all files, and add blank pages.
- **Alternate pages**: interleaves files. Each file can be reversed and can give several pages per turn.
- **More options**: bookmarks, clickable table of contents, cover page, footer, page size, form fields, double-sided padding.

**Compress** makes PDFs smaller by lowering picture resolution and quality, repacking data and removing duplicates. "Leave pictures untouched" loses no quality. Several files come back as one zip. CMYK (print) pictures, JPEG 2000 and black-and-white scans are left as they are.

Limits: digital signatures do not survive a merge, and calculations inside forms may stop working.

## Changing it

Edit `src/`, then run `npm install && npm run build`.

Bundled libraries and fonts are listed in `THIRD-PARTY-LICENSES.txt`.
