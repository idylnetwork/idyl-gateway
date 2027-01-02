// Markdown as a Word file, made in the browser (tested in Node; R-MF): headings, lists, tables, code, quotes, links and formulas are Word's own,
// so that they can be changed there. No macros, no fields, nothing that loads by itself: a link is only followed by a click (R-MF3).
import { inline, parse } from './markdown.js';
import { toMath } from './math.js';
import { HEAD, xml } from './make-sheet.js';
import { pictureIn, sizeOn } from './file-pictures.js';
import { plainText } from './plain-text.js';
import { zip } from './zip.js';

const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
/** The first letter tells the direction of a paragraph; digits, also Arabic ones, do not. */
const RTL = /^[^\p{L}]*(?=\p{L})[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefc]/u;
const MAX_FORMULA = 5000; // as in markdown.js

// ---- formulas: the nodes of math.js in Word's own form ------------------------------------------------------------

const BIG = new Set([...'∑∏∐⋃⋂⨁⨂⨀⋁⋀⨆⨄∫∬∭∮∯']);
const run = (v, { plain = false, bold = false } = {}) => (v ? `<m:r>${plain || bold ? `<m:rPr><m:sty m:val="${bold ? (plain ? 'b' : 'bi') : 'p'}"/></m:rPr>` : ''}<w:rPr><w:rFonts w:ascii="Cambria Math" w:hAnsi="Cambria Math"/></w:rPr><m:t xml:space="preserve">${xml(v)}</m:t></m:r>` : '');
const e = (v) => `<m:e>${v}</m:e>`;
const sub = (v) => `<m:sub>${v}</m:sub>`;
const sup = (v) => `<m:sup>${v}</m:sup>`;
const fence = (n, form) => (n?.tag === 'mo' && n.attrs?.fence === 'true' && n.attrs.form === form ? n.children[0] : null);
/** A large sign with its limits, which holds what follows it; null: this is none. */
function big(n) {
  const base = ['munderover', 'msubsup', 'munder', 'msub', 'mover', 'msup'].includes(n.tag) ? n.children[0] : n;
  if (base?.tag !== 'mo' || !BIG.has(base.children[0])) return null;
  const [under, over] = n === base ? [] : ['munder', 'msub'].includes(n.tag) ? [n.children[1]] : ['mover', 'msup'].includes(n.tag) ? [null, n.children[1]] : n.children.slice(1);
  return (rest) => `<m:nary><m:naryPr><m:chr m:val="${base.children[0]}"/><m:limLoc m:val="${n.tag.startsWith('mu') || n.tag === 'mover' ? 'undOvr' : 'subSup'}"/>${under ? '' : '<m:subHide m:val="1"/>'}${over ? '' : '<m:supHide m:val="1"/>'}</m:naryPr>${sub(under ? one(under) : '')}${sup(over ? one(over) : '')}${e(rest)}</m:nary>`;
}
function many(nodes) {
  let out = '';
  for (let i = 0; i < nodes.length; i++) {
    const large = big(nodes[i]);
    if (large) return out + large(many(nodes.slice(i + 1)) || run('\u200b'));
    out += one(nodes[i]);
  }
  return out;
}
function one(n) {
  if (typeof n === 'string') return run(n);
  const { tag, attrs, children } = n;
  const at = (i) => one(children[i]);
  const bold = / ?tex-b$/.test(attrs?.class ?? '');
  switch (tag) {
    case 'mi': return run(children[0], { plain: attrs?.mathvariant === 'normal' || children[0].length > 1, bold });
    case 'mn': return run(children[0], { bold });
    case 'mo': return n.fn ? run(`${children[0]}\u2009`, { plain: true }) : run(children[0]);
    case 'mtext': return run(children[0], { plain: true, bold });
    case 'mspace': return Number.parseFloat(attrs?.width) > 0.2 ? run(' ', { plain: true }) : '';
    case 'mphantom': return '';
    case 'mfrac': return `<m:f>${attrs?.linethickness === '0' ? '<m:fPr><m:type m:val="noBar"/></m:fPr>' : ''}<m:num>${at(0)}</m:num><m:den>${at(1)}</m:den></m:f>`;
    case 'msqrt': return `<m:rad><m:radPr><m:degHide m:val="1"/></m:radPr><m:deg/>${e(many(children))}</m:rad>`;
    case 'mroot': return `<m:rad><m:deg>${at(1)}</m:deg>${e(at(0))}</m:rad>`;
    case 'msup': return big(n)?.(run('\u200b')) ?? `<m:sSup>${e(at(0))}${sup(at(1))}</m:sSup>`;
    case 'msub': return big(n)?.(run('\u200b')) ?? `<m:sSub>${e(at(0))}${sub(at(1))}</m:sSub>`;
    case 'msubsup': return big(n)?.(run('\u200b')) ?? `<m:sSubSup>${e(at(0))}${sub(at(1))}${sup(at(2))}</m:sSubSup>`;
    case 'munder': return big(n)?.(run('\u200b')) ?? `<m:limLow>${e(at(0))}<m:lim>${at(1)}</m:lim></m:limLow>`;
    case 'mover': {
      const mark = attrs?.accent && { '^': '\u0302', '¯': '\u0305', '→': '\u20d7', '˙': '\u0307', '¨': '\u0308', '~': '\u0303' }[children[1].children?.[0]];
      return mark ? `<m:acc><m:accPr><m:chr m:val="${mark}"/></m:accPr>${e(at(0))}</m:acc>` : big(n)?.(run('\u200b')) ?? `<m:limUpp>${e(at(0))}<m:lim>${at(1)}</m:lim></m:limUpp>`;
    }
    case 'munderover': return big(n)?.(run('\u200b')) ?? `<m:limUpp>${e(`<m:limLow>${e(at(0))}<m:lim>${at(1)}</m:lim></m:limLow>`)}<m:lim>${at(2)}</m:lim></m:limUpp>`;
    case 'mtable': { const wide = Math.max(1, ...children.map((r) => r.children.length)); return `<m:m>${children.map((r) => `<m:mr>${Array.from({ length: wide }, (_, i) => e(r.children[i] ? many(r.children[i].children) : '')).join('')}</m:mr>`).join('')}</m:m>`; }
    default: {
      const [open, close] = [fence(children[0], 'prefix'), fence(children.at(-1), 'postfix')];
      if (open !== null || (close !== null && children.length > 1)) return `<m:d><m:dPr><m:begChr m:val="${xml(open ?? '')}"/><m:endChr m:val="${xml(close ?? '')}"/></m:dPr>${e(many(children.slice(open === null ? 0 : 1, close === null ? undefined : -1)))}</m:d>`;
      const kind = /tex-(over|under|box)$/.exec(attrs?.class ?? '')?.[1];
      if (kind === 'box') return `<m:borderBox>${e(many(children))}</m:borderBox>`;
      return kind ? `<m:bar><m:barPr><m:pos m:val="${kind === 'over' ? 'top' : 'bot'}"/></m:barPr>${e(many(children))}</m:bar>` : many(children);
    }
  }
}
/** LaTeX → Word's formula, or null: not understood. */
function formula(v) {
  const nodes = v.length > MAX_FORMULA ? null : toMath(v);
  return nodes && `<m:oMath>${many(nodes)}</m:oMath>`;
}

// ---- text -------------------------------------------------------------------------------------------------------

const text = (v, look = '') => (v ? `<w:r>${look ? `<w:rPr>${look}</w:rPr>` : ''}<w:t xml:space="preserve">${xml(v).replace(/\t/g, '</w:t><w:tab/><w:t xml:space="preserve">')}</w:t></w:r>` : '');
const LOOK = { strong: '<w:b/>', em: '<w:i/>', del: '<w:strike/>' };

/** letter: the paper of North America, else A4. @returns {Uint8Array} */
export function wordFile(markdown, { letter = false, at = new Date(), pictures = null } = {}) {
  const links = new Map(); // address → its number
  const media = new Map(); // name of a picture → { file, kind, bytes }
  let drawings = 0;
  const lists = []; // for each list: null, or the number at which it starts
  /** looks: in the order in which Word wants them: b, i, strike. */
  const runs = (nodes, looks = []) => nodes.map((n) => {
    const look = () => ['strong', 'em', 'del'].filter((x) => looks.includes(x)).map((x) => LOOK[x]).join('');
    if (n.t === 'br') return '<w:r><w:br/></w:r>';
    if (n.t === 'code') return text(n.v, `<w:rStyle w:val="CodeWord"/>${look()}`);
    if (n.t === 'math') return formula(n.v) ?? text(n.raw, look());
    if (n.t === 'link') {
      if (!links.has(n.url)) links.set(n.url, links.size + 10);
      return `<w:hyperlink r:id="rId${links.get(n.url)}">${n.c.map((c) => (c.t === 'text' ? text(c.v, `<w:rStyle w:val="Hyperlink"/>${look()}`) : runs([c], looks))).join('')}</w:hyperlink>`;
    }
    return n.c ? runs(n.c, [...looks, n.t]) : text(n.v, look());
  }).join('');
  /** One paragraph. in: { style, indent, list: { id, level } }, first: of its item. */
  const para = (content, { style = null, indent = 0, list = null, align = null, rtl = false, keep = false, more = '' } = {}) => {
    const about = [style && `<w:pStyle w:val="${style}"/>`, keep && '<w:keepNext/>', list && `<w:numPr><w:ilvl w:val="${list.level}"/><w:numId w:val="${list.id}"/></w:numPr>`, more, rtl && '<w:bidi/>', indent && !list && `<w:ind w:left="${indent}"/>`, align && `<w:jc w:val="${align}"/>`].filter(Boolean).join('');
    return `<w:p>${about ? `<w:pPr>${about}</w:pPr>` : ''}${content}</w:p>`;
  };
  const words = (v, look = []) => ({ content: runs(inline(v), look), rtl: RTL.test(v) });
  /** A picture in a paragraph of its own, and its description below it. All sizes in Word's own units: 635 to a twentieth of a point. */
  function picture(p, own) {
    if (!media.has(p.name)) media.set(p.name, { file: `image${media.size + 1}.${p.kind}`, kind: p.kind, bytes: p.bytes });
    const { file } = media.get(p.name);
    const [cx, cy] = sizeOn(p, 914400, ((letter ? 9360 : 9026) - own.indent) * 635, (letter ? 11400 : 12400) * 635).map(Math.round);
    const id = ++drawings;
    const about = xml(plainText(inline(p.about)));
    const size = `cx="${cx}" cy="${cy}"`;
    const drawing = `<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent ${size}/><wp:docPr id="${id}" name="Picture ${id}"${about ? ` descr="${about}"` : ''}/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="${id}" name="${file}"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="rIdPicture${[...media.keys()].indexOf(p.name) + 1}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext ${size}/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`;
    const { content, rtl } = words(p.about);
    return para(drawing, { ...own, keep: Boolean(p.about) }) + (p.about ? para(content, { indent: own.indent, style: 'Caption', rtl }) : '');
  }
  function blocks(all, at = {}) {
    return all.map((b, i) => {
      const { indent = 0, level = -1, quote = false } = at;
      const list = i === 0 ? at.list : null; // the first block of an item stands beside its sign
      const own = { indent, list, style: quote ? 'Quote' : list ? 'ListParagraph' : null };
      switch (b.type) {
        case 'heading': { const { content, rtl } = words(b.text); return para(content, { ...own, style: `Heading${b.level}`, rtl }); }
        case 'hr': return para('', { more: '<w:pBdr><w:bottom w:val="single" w:sz="6" w:space="1" w:color="BFBFBF"/></w:pBdr>' });
        case 'code': return para(b.text.split('\n').map((l) => text(l)).join('<w:r><w:br/></w:r>'), { ...own, style: 'Code' });
        case 'math': { const m = formula(b.v + b.after); return para(m ? `<m:oMathPara>${m}</m:oMathPara>` : text(b.raw), own); }
        case 'quote': return blocks(b.children, { indent: indent + 360, level, quote: true });
        case 'list': {
          const id = lists.push(b.ordered ? b.start ?? 1 : null) + 0;
          const deep = Math.min(8, level + 1);
          return (list ? para('', own) : '') + b.items.map((item) => blocks(item.length ? item : [{ type: 'para', text: '' }], { indent: 720 * (deep + 1), level: deep, quote, list: { id, level: deep } })).join('');
        }
        case 'table': {
          const wide = Math.floor((letter ? 9360 : 9026) / b.head.length);
          const row = (cells, head) => `<w:tr><w:trPr><w:cantSplit/>${head ? '<w:tblHeader/>' : ''}</w:trPr>${b.head.map((_, k) => {
            const { content, rtl } = words(cells[k] ?? '', head ? ['strong'] : []);
            return `<w:tc><w:tcPr><w:tcW w:w="${wide}" w:type="dxa"/>${head ? '<w:shd w:val="clear" w:color="auto" w:fill="F2F2F2"/>' : ''}</w:tcPr>${para(content, { style: 'Cell', align: { right: 'right', center: 'center' }[b.align[k]], rtl })}</w:tc>`;
          }).join('')}</w:tr>`;
          return `${list ? para('', own) : ''}<w:tbl><w:tblPr><w:tblStyle w:val="Table"/><w:tblW w:w="5000" w:type="pct"/>${indent ? `<w:tblInd w:w="${indent}" w:type="dxa"/>` : ''}</w:tblPr><w:tblGrid>${b.head.map(() => `<w:gridCol w:w="${wide}"/>`).join('')}</w:tblGrid>${row(b.head, true)}${b.rows.map((r) => row(r, false)).join('')}</w:tbl>${para('', { style: 'Cell' })}`;
        }
        default: {
          const pic = pictureIn(b.text, pictures);
          if (pic) return picture(pic, own);
          const { content, rtl } = words(b.text);
          return para(content, { ...own, rtl });
        }
      }
    }).join('');
  }
  const body = blocks(parse(markdown));
  const paper = letter ? '<w:pgSz w:w="12240" w:h="15840"/>' : '<w:pgSz w:w="11906" w:h="16838"/>';
  const space = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
  const parts = {
    '[Content_Types].xml': `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${[...new Set([...media.values()].map((m) => m.kind))].map((k) => `<Default Extension="${k}" ContentType="image/${k}"/>`).join('')}${[['document', 'document.main'], ['styles', 'styles'], ['numbering', 'numbering'], ['settings', 'settings']].map(([f, t]) => `<Override PartName="/word/${f}.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.${t}+xml"/>`).join('')}</Types>`,
    '_rels/.rels': `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="word/document.xml"/></Relationships>`,
    'word/document.xml': `<w:document ${space} xmlns:r="${REL}" xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"${media.size ? ' xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"' : ''}><w:body>${body || para('')}<w:sectPr>${paper}<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr></w:body></w:document>`,
    'word/_rels/document.xml.rels': `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${['styles', 'numbering', 'settings'].map((f, i) => `<Relationship Id="rId${i + 1}" Type="${REL}/${f}" Target="${f}.xml"/>`).join('')}${[...media.values()].map((m, i) => `<Relationship Id="rIdPicture${i + 1}" Type="${REL}/image" Target="media/${m.file}"/>`).join('')}${[...links].map(([url, id]) => `<Relationship Id="rId${id}" Type="${REL}/hyperlink" Target="${xml(url)}" TargetMode="External"/>`).join('')}</Relationships>`,
    'word/settings.xml': `<w:settings ${space}><w:compat><w:compatSetting w:name="compatibilityMode" w:uri="http://schemas.microsoft.com/office/word" w:val="15"/></w:compat></w:settings>`,
    'word/styles.xml': `<w:styles ${space}>${STYLES}</w:styles>`,
    'word/numbering.xml': `<w:numbering ${space}>${numbering(lists)}</w:numbering>`,
  };
  return zip([...Object.entries(parts).map(([name, s]) => ({ name, bytes: new TextEncoder().encode(HEAD + s) })), ...[...media.values()].map((m) => ({ name: `word/media/${m.file}`, bytes: m.bytes }))], at);
}

/** Two kinds of lists, and one of them for each list, so that every one counts from its own beginning. */
function numbering(lists) {
  const level = (i, format, sign, font = '') => `<w:lvl w:ilvl="${i}"><w:start w:val="1"/><w:numFmt w:val="${format}"/><w:lvlText w:val="${sign}"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="${720 * (i + 1)}" w:hanging="360"/></w:pPr>${font}</w:lvl>`;
  const nine = [...Array(9).keys()];
  return `<w:abstractNum w:abstractNumId="0"><w:multiLevelType w:val="hybridMultilevel"/>${nine.map((i) => level(i, 'bullet', '•◦▪'[i % 3])).join('')}</w:abstractNum><w:abstractNum w:abstractNumId="1"><w:multiLevelType w:val="hybridMultilevel"/>${nine.map((i) => level(i, ['decimal', 'lowerLetter', 'lowerRoman'][i % 3], `%${i + 1}.`)).join('')}</w:abstractNum>${lists.map((start, i) => `<w:num w:numId="${i + 1}"><w:abstractNumId w:val="${start === null ? 0 : 1}"/>${start === null ? '' : nine.map((k) => `<w:lvlOverride w:ilvl="${k}"><w:startOverride w:val="${start}"/></w:lvlOverride>`).join('')}</w:num>`).join('')}`;
}

const font = (name) => `<w:rFonts w:ascii="${name}" w:hAnsi="${name}" w:cs="${name}"/>`;
const style = (id, name, { type = 'paragraph', on = 'Normal', next = '', para = '', look = '', first = '' } = {}) => `<w:style w:type="${type}"${first} w:styleId="${id}"><w:name w:val="${name}"/>${on ? `<w:basedOn w:val="${on}"/>` : ''}${next ? `<w:next w:val="${next}"/>` : ''}<w:qFormat/>${para ? `<w:pPr>${para}</w:pPr>` : ''}${look ? `<w:rPr>${look}</w:rPr>` : ''}</w:style>`;
const side = (name, more) => `<w:${name} w:val="single" w:sz="4" w:space="0" w:color="${more}"/>`;
const STYLES = `<w:docDefaults><w:rPrDefault><w:rPr>${font('Calibri')}<w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="160" w:line="259" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>${
  style('Normal', 'Normal', { on: '', first: ' w:default="1"' })}${
  [36, 30, 26, 24, 22, 22].map((size, i) => style(`Heading${i + 1}`, `heading ${i + 1}`, { next: 'Normal', para: `<w:keepNext/><w:keepLines/><w:spacing w:before="${i ? 240 : 320}" w:after="80"/><w:outlineLvl w:val="${i}"/>`, look: `<w:b/>${i === 5 ? '<w:i/>' : ''}<w:sz w:val="${size}"/><w:szCs w:val="${size}"/>` })).join('')}${
  style('ListParagraph', 'List Paragraph', { para: '<w:spacing w:after="60"/>' })}${
  style('Quote', 'Quote', { para: '<w:pBdr><w:left w:val="single" w:sz="18" w:space="8" w:color="D0D0D0"/></w:pBdr>', look: '<w:color w:val="595959"/>' })}${
  style('Code', 'Code', { para: '<w:shd w:val="clear" w:color="auto" w:fill="F5F5F5"/><w:spacing w:after="160" w:line="240" w:lineRule="auto"/>', look: `${font('Consolas')}<w:noProof/><w:sz w:val="19"/><w:szCs w:val="19"/>` })}${
  style('Caption', 'caption', { look: '<w:color w:val="595959"/><w:sz w:val="18"/><w:szCs w:val="18"/>' })}${
  style('Cell', 'Cell', { para: '<w:spacing w:before="40" w:after="40" w:line="240" w:lineRule="auto"/>' })}${
  style('CodeWord', 'Code Word', { type: 'character', on: '', look: `${font('Consolas')}<w:noProof/><w:shd w:val="clear" w:color="auto" w:fill="F2F2F2"/>` })}${
  style('Hyperlink', 'Hyperlink', { type: 'character', on: '', look: '<w:color w:val="0563C1"/><w:u w:val="single"/>' })}<w:style w:type="table" w:styleId="Table"><w:name w:val="Table"/><w:tblPr><w:tblBorders>${['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map((s) => side(s, 'BFBFBF')).join('')}</w:tblBorders><w:tblCellMar><w:left w:w="100" w:type="dxa"/><w:right w:w="100" w:type="dxa"/></w:tblCellMar></w:tblPr></w:style>`;
