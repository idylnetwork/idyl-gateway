// The words of a piece of Markdown, without its signs (tested in Node; R-MF): for cells of a table, and formulas as text that can be read.
import { toMath } from './math.js';

const UP = { 0: '⁰', 1: '¹', 2: '²', 3: '³', 4: '⁴', 5: '⁵', 6: '⁶', 7: '⁷', 8: '⁸', 9: '⁹', '+': '⁺', '−': '⁻', n: 'ⁿ', i: 'ⁱ', '′': '′' };
const DOWN = { 0: '₀', 1: '₁', 2: '₂', 3: '₃', 4: '₄', 5: '₅', 6: '₆', 7: '₇', 8: '₈', 9: '₉', '+': '₊', '−': '₋' };
const small = (v, of, sign) => ([...v].every((c) => of[c]) ? [...v].map((c) => of[c]).join('') : `${sign}${[...v].length > 1 ? `(${v})` : v}`);
const group = (v) => (/^[\p{L}\p{N}.]+$/u.test(v) ? v : `(${v})`);
const SPACED = new Set([...'=<>≤≥≠≈≡∼≃≅∝≪≫→←↔⇒⇐⇔⟹⟸⟺⟶↦∈∉⊂⊆⊃⊇∪∩∧∨±×÷⋅+−']);
function words(node) {
  if (typeof node === 'string') return node;
  const { tag, attrs, children } = node;
  const all = () => line(children);
  const at = (i) => words(children[i]);
  switch (tag) {
    case 'mspace': return Number.parseFloat(attrs?.width) > 0.2 ? ' ' : '';
    case 'mphantom': return '';
    case 'mfrac': return attrs?.linethickness === '0' ? `${at(0)}, ${at(1)}` : `${group(at(0))}/${group(at(1))}`;
    case 'msqrt': return `√${group(all())}`;
    case 'mroot': return `${small(at(1), UP, '^')}√${group(at(0))}`;
    case 'msup': return at(0) + small(at(1), UP, '^');
    case 'msub': return at(0) + small(at(1), DOWN, '_');
    case 'msubsup': case 'munderover': return at(0) + small(at(1), DOWN, '_') + small(at(2), UP, '^');
    case 'munder': return at(0) + small(at(1), DOWN, '_');
    case 'mover': return attrs?.accent ? at(0) + ({ '¯': '\u0304', '^': '\u0302', '→': '\u20d7', '˙': '\u0307', '¨': '\u0308', '~': '\u0303' }[at(1)] ?? '') : at(0) + small(at(1), UP, '^');
    case 'mtable': return children.map((r) => r.children.map(words).join(r.children.length > 2 ? ', ' : ' ').trim()).join('; ');
    default: return all();
  }
}
function line(nodes) {
  let out = '';
  nodes.forEach((n, i) => {
    const w = words(n);
    const sign = n.tag === 'mo' && SPACED.has(w) && i > 0 && n.attrs?.form !== 'prefix';
    if (sign) out = `${out.trimEnd()} ${w} `;
    else out += n.tag === 'mo' && n.fn && /[\p{L}\p{N})]$/u.test(out) ? ` ${w} ` : n.fn ? `${w} ` : w;
  });
  return out.trim();
}
/** A formula in LaTeX as a line of text: "(a + b)/c", "x²"; what is not understood stands as it was written. */
export function mathText(v, raw = v) {
  const nodes = v.length > 5000 ? null : toMath(v);
  return nodes ? line(nodes).replace(/\u00a0/g, ' ') : raw;
}
/** Nodes of markdown.js inline() → their words. */
export const plainText = (nodes) => nodes.map((n) => (n.t === 'br' ? '\n' : n.t === 'math' ? mathText(n.v, n.raw) : n.v ?? plainText(n.c ?? []))).join('');
