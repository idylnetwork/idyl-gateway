// Word and PowerPoint, OpenDocument text and slides, and EPUB as text. Which element is a heading, a cell or a slide: ours; unpacking and
// XML: archive.js. Nothing is loaded that a file points to. What is not text (pictures) is counted and marked where it stands.
import { attr, contentsList, mainEntry, openArchive, relations } from './archive.js';
import { createWriter } from './blocks.js';

const oneLine = (s) => s.replace(/[\r\n\f\v]+/g, ' ').replace(/[ \t]+$/, '');

/** Takes paragraphs and table cells, nested as they come, and gives lines. */
function flow({ line, picture = () => {} }) {
  const stack = []; // open paragraphs: { text, … }
  const tables = []; // open tables: { rows of cells }
  const say = (text) => {
    const cell = tables.at(-1)?.cell;
    if (cell) { if (text.trim()) cell.push(text.trim()); } else line(text);
  };
  return {
    begin(o = {}) { stack.push({ text: '', prefix: '', ...o }); },
    get now() { return stack.at(-1); },
    write(s) { const p = stack.at(-1); if (p) p.text += s; },
    end() {
      const p = stack.pop();
      if (!p) return;
      const text = p.text.split('\n').map(oneLine).join('\n');
      if (p.level && text.trim()) line.heading?.(text, p.level);
      say(p.level && text.trim() && !tables.length ? `${'#'.repeat(Math.min(6, p.level))} ${oneLine(text)}` : p.prefix + text);
    },
    picture(alt) { picture(); const t = String(alt ?? '').replace(/\s+/g, ' ').trim().slice(0, 300); this.write(t ? `[picture: ${t}]` : '[picture]'); },
    table() { tables.push({ row: null, cell: null }); },
    row() { const t = tables.at(-1); if (t) t.row = []; },
    cell() { const t = tables.at(-1); if (t) t.cell = []; },
    cellEnd() { const t = tables.at(-1); if (t?.cell) { t.row?.push(t.cell.join(' ')); t.cell = null; } },
    rowEnd() { const t = tables.at(-1); if (t?.row) { const text = `| ${t.row.join(' | ')} |`; t.row = null; const outer = tables.at(-2)?.cell; if (outer) outer.push(text); else line(text); } },
    tableEnd() { tables.pop(); if (!tables.length) line(''); },
  };
}
/** Lines wait here until the piece of XML is done: a parser cannot wait, writing has to. */
function lineWriter(w) {
  let waiting = [];
  let n = 0;
  const contents = contentsList();
  const line = (text) => { waiting.push(`${text}\n`); n += text.split('\n').length; };
  line.heading = (text, level) => contents.add(text, n + 1, level);
  return { line, contents: contents.list, flush: async () => { const s = waiting.join(''); waiting = []; await w.add(s); }, get n() { return n; } };
}

export async function readWord(source, { emit, alive, most }) {
  const zip = await openArchive(source, { alive, most });
  const main = await mainEntry(zip, 'word/document.xml');
  const links = [...(await relations(zip, main)).values()];
  const linked = (type) => links.find((r) => r.type === type && zip.has(r.target))?.target;
  const levels = new Map(); // style id → heading level
  if (linked('styles')) {
    let id = null;
    await zip.xml(linked('styles'), {
      open: (n, a) => {
        if (n === 'style') id = attr(a, 'styleId');
        else if (id && n === 'name') { const m = /^heading (\d)$/i.exec(attr(a, 'val') ?? ''); if (m) levels.set(id, Number(m[1])); else if (/^title$/i.test(attr(a, 'val') ?? '')) levels.set(id, 1); }
        else if (id && n === 'outlineLvl' && !levels.has(id) && Number(attr(a, 'val')) < 9) levels.set(id, Number(attr(a, 'val')) + 1);
      },
      close: (n) => { if (n === 'style') id = null; },
    });
  }
  const w = createWriter({ what: 'line', emit });
  const lines = lineWriter(w);
  let pictures = 0;
  const part = (name, notes = null) => {
    const f = flow({ line: lines.line, picture: () => { pictures++; } });
    let skip = 0; // inside something that is not read
    let text = false;
    return zip.xml(name, {
      open: (n, a) => {
        if (skip || n === 'Fallback' || n === 'moveFrom' || (notes && n === notes.element && /separator/i.test(attr(a, 'type') ?? ''))) { skip++; return; }
        if (n === 'p') f.begin();
        else if (n === 't') text = true;
        else if (n === 'pStyle') { if (f.now) f.now.level = levels.get(attr(a, 'val')); }
        else if (n === 'outlineLvl') { if (f.now && Number(attr(a, 'val')) < 9) f.now.level = Number(attr(a, 'val')) + 1; }
        else if (n === 'ilvl') { if (f.now) f.now.prefix = `${'  '.repeat(Math.min(8, Number(attr(a, 'val')) || 0))}- `; }
        else if (n === 'numPr') { if (f.now) f.now.prefix ||= '- '; }
        else if (n === 'tab' && f.now && !('pos' in a) && attr(a, 'val') === undefined) f.write('\t');
        else if (n === 'br' || n === 'cr') f.write('\n');
        else if (n === 'noBreakHyphen') f.write('-');
        else if (n === 'docPr') f.picture(attr(a, 'descr'));
        else if (n === 'footnoteReference' || n === 'endnoteReference') f.write(`[^${n[0] === 'e' ? 'e' : ''}${attr(a, 'id')}]`);
        else if (n === 'tbl') f.table();
        else if (n === 'tr') f.row();
        else if (n === 'tc') f.cell();
        else if (notes && n === notes.element) lines.line(notes.title(attr(a, 'id'), attr(a, 'author')));
      },
      text: (s) => { if (text && !skip) f.write(s); },
      close: (n) => {
        if (skip) { skip--; return; }
        if (n === 't') text = false;
        else if (n === 'p') f.end();
        else if (n === 'tc') f.cellEnd();
        else if (n === 'tr') f.rowEnd();
        else if (n === 'tbl') f.tableEnd();
      },
      after: lines.flush,
    });
  };
  await part(main);
  for (const [type, element, title] of [['footnotes', 'footnote', (id) => `[^${id}]:`], ['endnotes', 'endnote', (id) => `[^e${id}]:`], ['comments', 'comment', (_id, by) => `[Comment${by ? ` by ${oneLine(by)}` : ''}:]`]]) if (linked(type)) await part(linked(type), { element, title });
  await zip.close();
  return { ...(await w.end()), contents: lines.contents, missing: { pictures } };
}

export async function readSlides(source, { emit, alive, progress, most }) {
  const zip = await openArchive(source, { alive, most });
  const main = await mainEntry(zip, 'ppt/presentation.xml');
  const links = await relations(zip, main);
  const order = [];
  await zip.xml(main, { open: (n, a) => { if (n === 'sldId') order.push(links.get(attr(a, 'r:id') ?? a['r:id'])?.target); } });
  const w = createWriter({ what: 'slide', emit });
  const contents = contentsList();
  let pictures = 0;
  const textOf = async (name, notes) => {
    const out = [];
    let title = null;
    let shape = null;
    const f = flow({ line: (s) => { if (shape === 'skip' || !s.trim()) return; out.push(s); if (shape === 'title') title ??= s; }, picture: () => { pictures++; } });
    let text = false;
    await zip.xml(name, {
      open: (n, a) => {
        if (n === 'sp') shape = 'text';
        else if (n === 'ph') { const t = attr(a, 'type'); shape = ['title', 'ctrTitle'].includes(t) ? 'title' : ['sldNum', 'dt', 'ftr', 'hdr'].includes(t) || (notes && t !== 'body') ? 'skip' : 'text'; }
        else if (n === 'pic') { f.begin(); f.picture(); f.end(); }
        else if (n === 'p') f.begin();
        else if (n === 't') text = true;
        else if (n === 'br') f.write('\n');
        else if (n === 'tbl') f.table();
        else if (n === 'tr') f.row();
        else if (n === 'tc') f.cell();
      },
      text: (s) => { if (text) f.write(s); },
      close: (n) => {
        if (n === 't') text = false;
        else if (n === 'p') f.end();
        else if (n === 'sp') shape = null;
        else if (n === 'tc') f.cellEnd();
        else if (n === 'tr') f.rowEnd();
        else if (n === 'tbl') f.tableEnd();
      },
    });
    return { text: out.join('\n'), title };
  };
  for (const [i, name] of order.entries()) {
    if (!name || !zip.has(name)) { await w.add('\f'); continue; }
    const { text, title } = await textOf(name, false);
    contents.add(title ?? text.split('\n')[0] ?? '', i + 1);
    const notes = [...(await relations(zip, name)).values()].find((r) => r.type === 'notesSlide' && zip.has(r.target));
    const said = notes ? (await textOf(notes.target, true)).text : '';
    await w.add(`${text}${said ? `\n[Speaker notes:]\n${said}` : ''}`.replaceAll('\f', ' ') + '\f');
    progress((i + 1) / order.length);
  }
  await zip.close();
  return { ...(await w.end()), contents: contents.list, missing: { pictures } };
}

/** OpenDocument text ('odt') and slides ('odp'). */
export async function readOpenDocument(source, { emit, alive, most, slides = false }) {
  const zip = await openArchive(source, { alive, most });
  await notLocked(zip);
  const w = createWriter({ what: slides ? 'slide' : 'line', emit });
  const contents = contentsList();
  let waiting = [];
  let n = 0;
  let slide = 0;
  let first = false;
  let pictures = 0;
  const line = (s) => {
    if (slides) { if (!slide || !s.trim()) return; if (first) { contents.add(s, slide); first = false; } waiting.push(`${s.replaceAll('\f', ' ')}\n`); } else { waiting.push(`${s}\n`); n += s.split('\n').length; }
  };
  line.heading = (s, level) => { if (!slides) contents.add(s, n + 1, level); };
  const f = flow({ line, picture: () => { pictures++; } });
  let lists = 0;
  let skip = 0;
  await zip.xml('content.xml', {
    open: (name, a) => {
      if (skip || name === 'tracked-changes' || name === 'annotation-end') { skip++; return; }
      if (name === 'p') f.begin({ prefix: lists ? `${'  '.repeat(lists - 1)}- ` : '' });
      else if (name === 'h') f.begin({ level: Number(attr(a, 'outline-level')) || 1 });
      else if (name === 's') f.write(' '.repeat(Math.min(1000, Number(attr(a, 'c')) || 1)));
      else if (name === 'tab') f.write('\t');
      else if (name === 'line-break') f.write('\n');
      else if (name === 'list') lists++;
      else if (name === 'image') { const own = !f.now; if (own) f.begin(); f.picture(); if (own) f.end(); }
      else if (name === 'table') f.table();
      else if (name === 'table-row') f.row();
      else if (name === 'table-cell') f.cell();
      else if (name === 'page' && slides) { slide++; first = true; } else if (name === 'notes' && slides) line('[Speaker notes:]');
    },
    text: (s) => { if (!skip) f.write(s); },
    close: (name) => {
      if (skip) { skip--; return; }
      if (name === 'p' || name === 'h') f.end();
      else if (name === 'list') lists--;
      else if (name === 'table-cell') f.cellEnd();
      else if (name === 'table-row') f.rowEnd();
      else if (name === 'table') f.tableEnd();
      else if (name === 'page' && slides) waiting.push('\f');
    },
    after: async () => { const s = waiting.join(''); waiting = []; await w.add(s); },
  });
  await zip.close();
  return { ...(await w.end()), contents: contents.list, missing: { pictures } };
}
/** OpenDocument says in its manifest that it is encrypted; the archive itself is not. */
export async function notLocked(zip) {
  let locked = false;
  if (zip.has('META-INF/manifest.xml')) await zip.xml('META-INF/manifest.xml', { open: (n) => { if (n === 'encryption-data') locked = true; } });
  if (locked) throw Object.assign(new Error('locked'), { code: 'locked' });
}

const BLOCKS = new Set(['p', 'div', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'pre', 'tr', 'dt', 'dd', 'figcaption', 'section', 'article', 'title']);
const HTML = Object.freeze({ nbsp: '\u00a0', mdash: '\u2014', ndash: '\u2013', hellip: '\u2026', lsquo: '\u2018', rsquo: '\u2019', ldquo: '\u201c', rdquo: '\u201d', laquo: '\u00ab', raquo: '\u00bb', copy: '\u00a9', reg: '\u00ae', trade: '\u2122', shy: '', middot: '\u00b7', bull: '\u2022', deg: '\u00b0', eacute: '\u00e9', times: '\u00d7' });
export async function readBook(source, { emit, alive, progress, most }) {
  const zip = await openArchive(source, { alive, most });
  let opf = null;
  await zip.xml('META-INF/container.xml', { open: (n, a) => { if (n === 'rootfile') opf ??= a['full-path']; } });
  const files = new Map();
  const spine = [];
  await zip.xml(opf, { open: (n, a) => { if (n === 'item') files.set(a.id, a.href); else if (n === 'itemref') spine.push(a.idref); } });
  const base = opf.slice(0, opf.lastIndexOf('/') + 1);
  const w = createWriter({ what: 'line', emit });
  const lines = lineWriter(w);
  let pictures = 0;
  let lost = 0;
  for (const [i, id] of spine.entries()) {
    const name = base + decodeURIComponent(String(files.get(id) ?? '').split('#')[0]);
    if (!zip.has(name)) { lost++; continue; }
    let text = '';
    let skip = 0;
    let level = 0;
    const put = () => { const t = text.replace(/\s+/g, ' ').trim(); text = ''; if (!t) return; if (level) lines.line.heading(t, level); lines.line(level ? `${'#'.repeat(level)} ${t}` : t); };
    try {
      await zip.xml(name, {
        entities: HTML,
        open: (n) => {
          if (skip || ['script', 'style', 'head'].includes(n)) { skip++; return; }
          if (BLOCKS.has(n) || n === 'br') put();
          if (/^h[1-6]$/.test(n)) level = Number(n[1]);
          if (n === 'td' || n === 'th') text += ' | ';
          if (n === 'img' || n === 'image') { pictures++; text += '[picture]'; }
        },
        text: (s) => { if (!skip) text += s; },
        close: (n) => { if (skip) { skip--; return; } if (BLOCKS.has(n)) { put(); if (/^h[1-6]$/.test(n)) level = 0; } },
        after: lines.flush,
      });
    } catch (e) {
      if (e.code !== 'broken') throw e;
      put();
      lost++;
    }
    lines.line('');
    progress((i + 1) / spine.length);
  }
  await lines.flush();
  await zip.close();
  return { ...(await w.end()), contents: lines.contents, missing: { pictures, ...(lost ? { chapters: lost } : {}) } };
}
