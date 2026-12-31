// Formulas in model answers: LaTeX to MathML, which browsers draw themselves. A small converter of our own, no dependency, for what models
// usually write; the same file in the web chat and in Desktop (markdown.js calls it).
//   - Only elements of the fixed names below, made with createElementNS; text of the model becomes text nodes. No address, no style, no HTML.
//   - What it does not know it does not guess: toMath gives null, and the formula stands there as the model wrote it.
//   - One pass over the text and a fixed nesting limit, so any input takes linear time.

const NS = 'http://www.w3.org/1998/Math/MathML';
const MAX_DEPTH = 40;
const THIN = '0.1667em';

const table = (text, of) => { const w = text.trim().split(/\s+/); for (let i = 0; i < w.length; i += 2) NAMES.set(w[i], of(w[i + 1])); };
const NAMES = new Map(); // command → a node, or a function of the parser
const el = (tag, attrs, ...children) => ({ tag, attrs, children });
const mo = (text, attrs = null) => el('mo', attrs, text);
const mi = (text, attrs = null) => el('mi', attrs, text);
const row = (nodes) => (nodes.length === 1 ? nodes[0] : el('mrow', null, ...nodes));
const space = (width) => el('mspace', { width });
const FIXED = { stretchy: 'false' };
const BAR = { stretchy: 'false', lspace: '0', rspace: '0' };

// Letters and signs that stand for themselves
table(`alpha α beta β gamma γ delta δ epsilon ϵ varepsilon ε zeta ζ eta η theta θ vartheta ϑ iota ι kappa κ varkappa ϰ lambda λ mu μ nu ν xi ξ
  omicron ο pi π varpi ϖ rho ρ varrho ϱ sigma σ varsigma ς tau τ upsilon υ phi ϕ varphi φ chi χ psi ψ omega ω partial ∂ ell ℓ imath ı jmath ȷ`, (c) => mi(c));
table(`Gamma Γ Delta Δ Theta Θ Lambda Λ Xi Ξ Pi Π Sigma Σ Upsilon Υ Phi Φ Psi Ψ Omega Ω infty ∞ nabla ∇ hbar ℏ hslash ℏ Re ℜ Im ℑ aleph ℵ beth ℶ
  emptyset ∅ varnothing ∅ forall ∀ exists ∃ nexists ∄ neg ¬ lnot ¬ top ⊤ bot ⊥ angle ∠ measuredangle ∡ triangle △ square □ Box □ blacksquare ■
  degree ° wp ℘ checkmark ✓ prime ′ backprime ‵ complement ∁ S § P ¶ pounds £ copyright © clubsuit ♣ diamondsuit ♢ heartsuit ♡ spadesuit ♠
  flat ♭ natural ♮ sharp ♯ eth ð mho ℧ dots … ldots … dotsc … dotso … cdots ⋯ dotsb ⋯ dotsm ⋯ dotsi ⋯ vdots ⋮ ddots ⋱ % % # # & & _ _ $ $`, (c) => mi(c, { mathvariant: 'normal' }));
// Operators and relations
table(`times × cdot ⋅ div ÷ pm ± mp ∓ ast ∗ star ⋆ circ ∘ bullet ∙ oplus ⊕ ominus ⊖ otimes ⊗ oslash ⊘ odot ⊙ cup ∪ cap ∩ uplus ⊎ setminus ∖
  smallsetminus ∖ wedge ∧ land ∧ vee ∨ lor ∨ sqcup ⊔ sqcap ⊓ amalg ⨿ dagger † ddagger ‡ wr ≀ diamond ⋄ ltimes ⋉ rtimes ⋊ barwedge ⊼
  le ≤ leq ≤ leqslant ⩽ leqq ≦ ge ≥ geq ≥ geqslant ⩾ geqq ≧ ne ≠ neq ≠ lt < gt > approx ≈ approxeq ≊ equiv ≡ sim ∼ simeq ≃ cong ≅ ncong ≇ propto ∝ varpropto ∝
  ll ≪ gg ≫ lll ⋘ ggg ⋙ lesssim ≲ gtrsim ≳ nless ≮ ngtr ≯ nleq ≰ ngeq ≱ subset ⊂ supset ⊃ subseteq ⊆ supseteq ⊇ subsetneq ⊊ supsetneq ⊋ nsubseteq ⊈ nsupseteq ⊉
  sqsubseteq ⊑ sqsupseteq ⊒ in ∈ notin ∉ ni ∋ nmid ∤ parallel ∥ nparallel ∦ perp ⊥ prec ≺ succ ≻ preceq ⪯ succeq ⪰ vdash ⊢ dashv ⊣ models ⊨ vDash ⊨ Vdash ⊩
  doteq ≐ triangleq ≜ coloneqq ≔ eqqcolon ≕ asymp ≍ bowtie ⋈ therefore ∴ because ∵ between ≬ trianglelefteq ⊴ trianglerighteq ⊵ triangleleft ◁ triangleright ▷`, (c) => mo(c));
table(`to → rightarrow → gets ← leftarrow ← leftrightarrow ↔ Rightarrow ⇒ Leftarrow ⇐ Leftrightarrow ⇔ iff ⟺ implies ⟹ impliedby ⟸ mapsto ↦ longmapsto ⟼
  longrightarrow ⟶ longleftarrow ⟵ longleftrightarrow ⟷ Longrightarrow ⟹ Longleftarrow ⟸ Longleftrightarrow ⟺ uparrow ↑ downarrow ↓ updownarrow ↕ Uparrow ⇑
  Downarrow ⇓ nearrow ↗ searrow ↘ swarrow ↙ nwarrow ↖ hookrightarrow ↪ hookleftarrow ↩ rightharpoonup ⇀ rightharpoondown ⇁ leftharpoonup ↼ leftharpoondown ↽
  rightleftharpoons ⇌ leftrightharpoons ⇋ leadsto ⇝ rightsquigarrow ⇝ nrightarrow ↛ nleftarrow ↚ nRightarrow ⇏ nLeftrightarrow ⇎ rightrightarrows ⇉
  twoheadrightarrow ↠ circlearrowleft ↺ circlearrowright ↻ upharpoonright ↾`, (c) => mo(c, FIXED));
const DELIMS = new Map(Object.entries({ '(': '(', ')': ')', '[': '[', ']': ']', '|': '|', '/': '/', '<': '⟨', '>': '⟩', '.': '' }));
{
  const w = `\\{ { \\} } lbrace { rbrace } lbrack [ rbrack ] langle ⟨ rangle ⟩ vert | lvert | rvert | | ‖ Vert ‖ lVert ‖ rVert ‖ lceil ⌈ rceil ⌉ lfloor ⌊ rfloor ⌋
    lgroup ⟮ rgroup ⟯ ulcorner ⌜ urcorner ⌝ llcorner ⌞ lrcorner ⌟ backslash \\ uparrow ↑ downarrow ↓ updownarrow ↕ Uparrow ⇑ Downarrow ⇓`.trim().split(/\s+/);
  for (let i = 0; i < w.length; i += 2) {
    const name = w[i].replace(/^\\/, '');
    DELIMS.set(`\\${name}`, w[i + 1]);
    if (!NAMES.has(name)) NAMES.set(name, mo(w[i + 1], '|‖\\'.includes(w[i + 1]) ? BAR : FIXED));
  }
}
NAMES.set('mid', mo('∣', { stretchy: 'false', lspace: '0.2778em', rspace: '0.2778em' }));
NAMES.set('colon', mo(':', { lspace: '0', rspace: THIN }));
// Large ones: their limits stand above and below where there is room for it, beside them in a line of text; those of an integral always beside it.
table('sum ∑ prod ∏ coprod ∐ bigcup ⋃ bigcap ⋂ bigoplus ⨁ bigotimes ⨂ bigodot ⨀ bigvee ⋁ bigwedge ⋀ bigsqcup ⨆ biguplus ⨄', (c) => ({ ...mo(c), limits: true }));
table('int ∫ iint ∬ iiint ∭ oint ∮ oiint ∯ smallint ∫', (c) => mo(c));
const named = (name, limits) => ({ ...mo(name, limits ? { movablelimits: 'true' } : {}), limits, fn: true });
for (const n of 'sin cos tan cot sec csc sinh cosh tanh coth arcsin arccos arctan arccot arg deg dim exp hom ker lg ln log sgn tr rank'.split(' ')) NAMES.set(n, named(n, false));
for (const n of 'lim max min sup inf det gcd Pr limsup liminf argmax argmin'.split(' ')) NAMES.set(n, named({ limsup: 'lim sup', liminf: 'lim inf', argmax: 'arg max', argmin: 'arg min' }[n] ?? n, true));
for (const [n, w] of Object.entries({ ',': THIN, thinspace: THIN, ':': '0.2222em', '>': '0.2222em', medspace: '0.2222em', ';': '0.2778em', thickspace: '0.2778em', '!': '-0.1667em', negthinspace: '-0.1667em', ' ': '0.25em', '\n': '0.25em', enspace: '0.5em', quad: '1em', qquad: '2em' })) NAMES.set(n, space(w));

// ---------------------------------------------------------------------------------------------------------------
// Commands with arguments

const ACCENTS = { hat: '^', bar: '¯', vec: '→', dot: '˙', ddot: '¨', dddot: '⃛', tilde: '~', check: 'ˇ', breve: '˘', acute: '´', grave: '`', mathring: '˚' };
for (const [n, c] of Object.entries(ACCENTS)) NAMES.set(n, (p) => el('mover', { accent: 'true' }, p.arg(), mo(c, FIXED)));
for (const [n, c] of Object.entries({ widehat: '^', widetilde: '~', overrightarrow: '→', overleftarrow: '←', overleftrightarrow: '↔' })) NAMES.set(n, (p) => el('mover', { accent: 'true' }, p.arg(), mo(c, { stretchy: 'true' })));
for (const [n, tag, c] of [['overbrace', 'mover', '⏞'], ['underbrace', 'munder', '⏟']]) NAMES.set(n, (p) => ({ ...el(tag, null, p.arg(), mo(c, { stretchy: 'true' })), limits: true }));
for (const [n, c] of Object.entries({ overline: 'over', underline: 'under', boxed: 'box', fbox: 'box', cancel: 'cancel', bcancel: 'cancel', xcancel: 'cancel' })) NAMES.set(n, (p) => el('mrow', { class: `tex-${c}` }, p.arg()));
const frac = (attrs) => (p) => { const over = p.arg(); return el('mfrac', attrs, over, p.arg()); };
NAMES.set('frac', frac(null));
NAMES.set('dfrac', frac({ displaystyle: 'true' }));
NAMES.set('tfrac', frac({ displaystyle: 'false' }));
NAMES.set('cfrac', (p) => { p.option(); const over = p.arg(); return el('mfrac', { displaystyle: 'true' }, el('mrow', { displaystyle: 'true' }, over), el('mrow', { displaystyle: 'true' }, p.arg())); });
const binom = (attrs) => (p) => { const over = p.arg(); return el('mrow', null, mo('('), el('mfrac', { linethickness: '0', ...attrs }, over, p.arg()), mo(')')); };
NAMES.set('binom', binom(null));
NAMES.set('dbinom', binom({ displaystyle: 'true' }));
NAMES.set('tbinom', binom({ displaystyle: 'false' }));
NAMES.set('sqrt', (p) => { const n = p.option(); const x = p.arg(); return n ? el('mroot', null, x, n) : el('msqrt', null, x); });
for (const n of ['overset', 'stackrel']) NAMES.set(n, (p) => { const over = p.arg(); return el('mover', null, p.arg(), over); });
NAMES.set('underset', (p) => { const under = p.arg(); return el('munder', null, p.arg(), under); });
for (const [n, c] of Object.entries({ xrightarrow: '→', xleftarrow: '←', xRightarrow: '⇒', xLeftarrow: '⇐', xleftrightarrow: '↔', xrightleftharpoons: '⇌', xmapsto: '↦' })) {
  NAMES.set(n, (p) => {
    const under = p.option();
    const wide = (x) => el('mrow', { class: 'tex-wide' }, x);
    const over = wide(p.arg());
    const arrow = mo(c, { stretchy: 'true' });
    return under ? el('munderover', null, arrow, wide(under), over) : el('mover', null, arrow, over);
  });
}
NAMES.set('phantom', (p) => el('mphantom', null, p.arg()));
for (const n of ['mathop', 'mathbin', 'mathrel', 'mathord', 'mathopen', 'mathclose', 'mathinner', 'mathpunct', 'smash', 'ensuremath']) NAMES.set(n, (p) => p.arg());
for (const n of ['displaystyle', 'textstyle', 'scriptstyle', 'nonumber', 'notag', 'hline', 'hfill', 'relax', 'allowbreak', 'nobreak', 'centering', 'normalsize', 'large', 'Large']) NAMES.set(n, () => null);
for (const n of ['label', 'vspace', 'color', 'cline']) NAMES.set(n, (p) => { p.raw(); return null; });
NAMES.set('textcolor', (p) => { p.raw(); return p.arg(); });
NAMES.set('tag', (p) => row([space('2em'), mo('(', FIXED), el('mtext', null, p.words()), mo(')', FIXED)]));
NAMES.set('hspace', (p) => { p.star(); const m = /^\s*(-?\d*\.?\d+)\s*(em|ex|pt|px|cm|mm|mu)\s*$/.exec(p.raw()); return space(!m ? '1em' : m[2] === 'mu' ? `${m[1] / 18}em` : m[1] + m[2]); });
NAMES.set('bmod', mo('mod', { lspace: '0.2222em', rspace: '0.2222em' }));
NAMES.set('mod', (p) => row([space('1em'), mo('mod', { lspace: '0', rspace: '0.3333em' }), p.arg()]));
NAMES.set('pmod', (p) => row([space('1em'), mo('(', FIXED), mo('mod', { lspace: '0', rspace: '0.3333em' }), p.arg(), mo(')', FIXED)]));
NAMES.set('substack', (p) => { p.open(); return p.rows('substack', '}'); });
NAMES.set('not', (p) => { const x = p.atom(); if (typeof x?.children[0] !== 'string') throw new Error('not'); return { ...x, children: [`${x.children[0]}\u0338`] }; });
NAMES.set('operatorname', (p) => { const limits = p.star(); return named(p.words(), limits); });
for (const n of ['text', 'textrm', 'textnormal', 'mbox', 'hbox']) NAMES.set(n, (p) => p.text(null));
for (const [n, c] of Object.entries({ textbf: 'b', textit: 'i', emph: 'i', textsf: 'sf', texttt: 'tt' })) NAMES.set(n, (p) => p.text({ class: `tex-${c}` }));
for (const [n, style] of Object.entries({ mathrm: 'rm', rm: 'rm', mathbf: 'b', bf: 'b', mathit: 'i', mathsf: 'sf', mathtt: 'tt', mathnormal: null, boldsymbol: 'bi', bm: 'bi', pmb: 'bi', mathbb: 'bb', mathds: 'bb', mathcal: 'cal', mathscr: 'cal', mathfrak: 'frak', frak: 'frak' })) {
  NAMES.set(n, (p) => { const was = p.style; p.style = style; const x = p.arg(); p.style = was; return x; });
}
for (const [n, size] of Object.entries({ big: '1.2em', Big: '1.6em', bigg: '2.1em', Bigg: '2.6em' })) {
  for (const side of ['', 'l', 'r', 'm']) NAMES.set(n + side, (p) => { const d = p.delim(); return d ? mo(d, { stretchy: 'true', symmetric: 'true', minsize: size, maxsize: size, ...(side === 'm' ? {} : { lspace: '0', rspace: '0' }) }) : null; });
}
NAMES.set('left', (p) => {
  const fence = (d, form) => (d ? [mo(d, { stretchy: 'true', fence: 'true', form, lspace: '0', rspace: '0' })] : []);
  const before = fence(p.delim(), 'prefix');
  const inner = p.row('\\right');
  return el('mrow', null, ...before, ...inner, ...fence(p.delim(), 'postfix'));
});
NAMES.set('middle', (p) => mo(p.delim(), { stretchy: 'true', lspace: '0.2222em', rspace: '0.2222em' }));

// Letters in a hand of their own have code points of their own; the first ones of some were there before (Letterlike Symbols).
const HANDS = {
  bb: [0x1d538, 0x1d552, 0x1d7d8, { C: 'ℂ', H: 'ℍ', N: 'ℕ', P: 'ℙ', Q: 'ℚ', R: 'ℝ', Z: 'ℤ' }],
  cal: [0x1d49c, 0x1d4b6, 0, { B: 'ℬ', E: 'ℰ', F: 'ℱ', H: 'ℋ', I: 'ℐ', L: 'ℒ', M: 'ℳ', R: 'ℛ', e: 'ℯ', g: 'ℊ', o: 'ℴ' }],
  frak: [0x1d504, 0x1d51e, 0, { C: 'ℭ', H: 'ℌ', I: 'ℑ', R: 'ℜ', Z: 'ℨ' }],
};
function inHand([upper, lower, digit, early], c) {
  if (early[c]) return early[c];
  const n = c.codePointAt(0);
  if (n >= 65 && n <= 90) return String.fromCodePoint(upper + n - 65);
  if (n >= 97 && n <= 122) return String.fromCodePoint(lower + n - 97);
  return digit && n >= 48 && n <= 57 ? String.fromCodePoint(digit + n - 48) : c;
}

const MATRIX = { matrix: ['', ''], smallmatrix: ['', ''], pmatrix: ['(', ')'], bmatrix: ['[', ']'], Bmatrix: ['{', '}'], vmatrix: ['|', '|'], Vmatrix: ['‖', '‖'], cases: ['{', ''], dcases: ['{', ''], rcases: ['', '}'], array: ['', ''] };
const LINES = new Set(['aligned', 'align', 'alignat', 'alignedat', 'split', 'eqnarray', 'gather', 'gathered', 'multline', 'equation', 'displaymath', 'math', 'flalign']);

// ---------------------------------------------------------------------------------------------------------------

const LETTER = /[A-Za-z]/;
const isSpace = (c) => c === ' ' || c === '\n' || c === '\t';
/** A relation: a long formula in a line of text may break after it. */
const RELATIONS = new Set([...'=<>≤≥≠≈≡∼≃≅∝≪≫→←↔⇒⇐⇔⟹⟸⟺⟶↦∈∉⊂⊆⊃⊇,;']);

/** "= −2": a sign of the number, not between two; after these a sign stands between two again. */
const OF_A_NUMBER = new Set([...'+−±∓']);
const ENDS = new Set([...')]}|!⟩‖⌉⌋′']);

class Parser {
  constructor(text) { this.s = text; this.i = 0; this.depth = 0; this.style = null; }
  skip() {
    for (;;) {
      while (isSpace(this.s[this.i])) this.i++;
      if (this.s[this.i] !== '%') return this.s[this.i];
      while (this.i < this.s.length && this.s[this.i] !== '\n') this.i++; // a comment
    }
  }
  /** Reads a command's name after its backslash. */
  name() {
    let k = this.i + 1;
    if (!LETTER.test(this.s[k] ?? '')) k++;
    else while (LETTER.test(this.s[k] ?? '')) k++;
    const v = this.s.slice(this.i + 1, k);
    this.i = k;
    return v;
  }
  at(command) { return this.s.startsWith(command, this.i) && !(LETTER.test(command.at(-1)) && LETTER.test(this.s[this.i + command.length] ?? '')); }
  open() { if (this.skip() !== '{') throw new Error('{'); this.i++; }
  star() { if (this.s[this.i] !== '*') return false; this.i++; return true; }
  /** The text of a {group} as it is, inner braces matched. */
  raw() {
    this.open();
    const from = this.i;
    for (let deep = 1; this.i < this.s.length; this.i++) {
      const c = this.s[this.i];
      if (c === '\\') this.i++;
      else if (c === '{') deep++;
      else if (c === '}' && --deep === 0) return this.s.slice(from, this.i++);
    }
    throw new Error('}');
  }
  /** Words: spaces at both ends count. */
  words() { return plain(this.raw()); }
  text(attrs) {
    const parts = this.raw().split(/(?<!\\)\$/);
    if (parts.length % 2 === 0) throw new Error('$');
    return row(parts.flatMap((t, i) => (i % 2 ? this.inner(t) : t || parts.length === 1 ? [el('mtext', attrs, plain(t))] : [])));
  }
  inner(text) {
    const p = new Parser(text);
    p.depth = this.depth + 1;
    if (p.depth > MAX_DEPTH) throw new Error('deep');
    return p.row(null);
  }
  /** [option] of a command, null: none. */
  option() {
    if (this.skip() !== '[') return null;
    this.i++;
    return row(this.row(']'));
  }
  delim() {
    const c = this.skip();
    let d = c;
    if (c === '\\') d = `\\${this.name()}`; else this.i++;
    if (!DELIMS.has(d)) throw new Error(`delimiter ${d}`);
    return DELIMS.get(d);
  }
  /** One argument: a {group} or the next sign alone. */
  arg() {
    const c = this.skip();
    if (c === '{') { this.i++; return row(this.row('}')); }
    if (c === undefined || c === '}' || c === '&') throw new Error('argument');
    if (/\d/.test(c)) { this.i++; return this.digits(c); }
    const x = this.atom();
    if (!x) throw new Error('argument');
    return x;
  }
  digits(v) {
    if (this.style === 'bb') return mi([...v].map((c) => inHand(HANDS.bb, c)).join(''), { mathvariant: 'normal' });
    return el('mn', this.style === 'b' || this.style === 'bi' ? { class: 'tex-b' } : null, v);
  }
  letters(c) {
    const { style } = this;
    if (HANDS[style]) return mi(inHand(HANDS[style], c), { mathvariant: 'normal' });
    if (style === null) return mi(c);
    if (style === 'bi') return mi(c, { class: 'tex-b' });
    let v = c;
    while (LETTER.test(this.s[this.i] ?? '')) v += this.s[this.i++]; // a word in one piece
    return mi(v, { ...(style === 'i' ? {} : { mathvariant: 'normal' }), ...(style === 'rm' ? {} : { class: `tex-${style}` }) });
  }
  /** The next sign or command with its arguments, without what stands above or below it; null: it only sets something. */
  atom() {
    const c = this.skip();
    if (c === '\\') {
      const name = this.name();
      if (name === 'begin') return this.environment();
      const it = NAMES.get(name);
      if (!it) throw new Error(`\\${name}`);
      if (typeof it !== 'function') return this.style?.startsWith('b') && it.tag === 'mi' ? { ...it, attrs: { ...it.attrs, class: 'tex-b' } } : { ...it, attrs: { ...it.attrs } };
      if (++this.depth > MAX_DEPTH) throw new Error('deep');
      const x = it(this);
      this.depth--;
      return x;
    }
    this.i++;
    if (c === '{') return row(this.row('}'));
    if (/\d/.test(c) || (c === '.' && /\d/.test(this.s[this.i] ?? ''))) {
      let v = c;
      while (/\d/.test(this.s[this.i] ?? '') || (this.s[this.i] === '.' && !v.includes('.') && /\d/.test(this.s[this.i + 1] ?? ''))) v += this.s[this.i++];
      return this.digits(v);
    }
    if (LETTER.test(c)) return this.letters(c);
    if (c === '-') return mo('−');
    if (c === '*') return mo('∗');
    if (c === '|') return mo('|', BAR);
    if (c === '/') return mo('/', { lspace: '0', rspace: '0', stretchy: 'false' });
    if ('()[]'.includes(c)) return mo(c, FIXED);
    if (c === '~') return space('0.25em');
    if ('+=<>,;:!?.@"`'.includes(c)) return mo(c);
    if (c === undefined || c.charCodeAt(0) < 128) throw new Error(`sign ${c}`); // } & # $ ^ _ where none belongs
    let v = c;
    if (/[\ud800-\udbff]/.test(c)) v += this.s[this.i++] ?? '';
    if (/\p{L}/u.test(v)) {
      while (/[\p{L}\p{M}]/u.test(this.s[this.i] ?? '') && !LETTER.test(this.s[this.i])) v += this.s[this.i++]; // a word in another script
      return mi(v);
    }
    return /\p{Sm}|\p{P}/u.test(v) ? mo(v, FIXED) : mi(v, { mathvariant: 'normal' });
  }
  /** A sign with what stands above and below it. */
  scripts(base) {
    let sub = null;
    let sup = null;
    let primes = '';
    let { limits } = base ?? {};
    for (;;) {
      const c = this.skip();
      if (c === "'") { this.i++; primes += '′'; } else if (c === '^' && !sup) { this.i++; sup = this.arg(); } else if (c === '_' && !sub) { this.i++; sub = this.arg(); } else if (c === '\\' && base && this.at('\\limits')) { this.i += 7; limits = 'always'; } else if (c === '\\' && base && this.at('\\nolimits')) { this.i += 9; limits = false; } else break;
    }
    if (primes) sup = row([mo(primes, { lspace: '0', rspace: '0' }), ...(sup ? [sup] : [])]);
    if (!sub && !sup) return base;
    const on = base ?? el('mrow', null);
    if (limits === 'always') on.attrs = { ...on.attrs, movablelimits: 'false' };
    if (limits) return sub && sup ? el('munderover', null, on, sub, sup) : sub ? el('munder', null, on, sub) : el('mover', null, on, sup);
    return sub && sup ? el('msubsup', null, on, sub, sup) : sub ? el('msub', null, on, sub) : el('msup', null, on, sup);
  }
  /** Signs up to `stop`, which is read too: '}', ']', '\\right', a function (it reads nothing), or null: the end of the text. */
  row(stop) {
    if (++this.depth > MAX_DEPTH) throw new Error('deep');
    const out = [];
    let over = null;
    for (;;) {
      const c = this.skip();
      if (c === undefined) { if (stop !== null) throw new Error('no end'); break; }
      if (typeof stop === 'function' ? stop(c) : stop !== null && (stop.length > 1 ? c === '\\' && this.at(stop) : c === stop)) {
        if (typeof stop !== 'function') this.i += stop.length;
        break;
      }
      if (c === '\\' && this.at('\\over')) { if (over) throw new Error('over'); this.i += 5; over = out.splice(0); continue; }
      const before = out.at(-1);
      const base = '^_\''.includes(c) ? null : this.atom();
      const x = base === null && !'^_\''.includes(c) ? null : this.scripts(base);
      if (!x) continue;
      if (base?.fn) { // sin x, but sin(x); 2 sin x
        const next = this.skip();
        base.attrs = { ...base.attrs, lspace: before && before.tag !== 'mo' && before.tag !== 'mspace' ? THIN : '0', rspace: next === undefined || '()[]{}|,'.includes(next) && next !== '{' || (next === '\\' && this.at('\\left')) ? '0' : THIN };
      }
      if (x === base && x.tag === 'mo' && OF_A_NUMBER.has(x.children[0]) && (!before || (before.tag === 'mo' && !before.fn && !ENDS.has(before.children[0])))) base.attrs = { ...base.attrs, form: 'prefix', lspace: '0', rspace: '0' };
      out.push(x);
    }
    this.depth--;
    return over ? [el('mfrac', null, row(over), row(out))] : out;
  }
  environment() {
    const full = this.raw();
    const name = full.replace(/\*$/, '');
    const isMatrix = Object.hasOwn(MATRIX, name);
    if (!isMatrix && !LINES.has(name)) throw new Error(`environment ${name}`);
    let columns = null;
    if (name === 'array') { if (this.skip() === '[') this.option(); columns = this.raw(); } else if (name.startsWith('alignat') || name === 'alignedat') this.raw();
    else if (isMatrix && this.skip() === '[' && full !== name) this.option();
    const body = this.rows(name, `\\end{${full}}`, columns);
    if (!isMatrix) return body;
    const [open, close] = MATRIX[name];
    const fence = (d, form) => (d ? [mo(d, { stretchy: 'true', symmetric: 'true', fence: 'true', form, lspace: '0', rspace: '0' })] : []);
    return el('mrow', null, ...fence(open, 'prefix'), body, ...fence(close, 'postfix'));
  }
  /** Rows of cells up to `end`, which is read too. */
  rows(name, end, columns = null) {
    const rows = [[]];
    const stop = (c) => c === '&' || c === end || (c === '\\' && (this.at('\\\\') || this.at('\\cr') || (end.length > 1 && this.s.startsWith(end, this.i))));
    for (;;) {
      rows.at(-1).push(this.row(stop));
      const c = this.skip();
      if (c === '&') { this.i++; continue; }
      if (this.s.startsWith(end, this.i)) { this.i += end.length; break; }
      this.i += this.at('\\cr') ? 3 : 2;
      this.star();
      const gap = /^\s*\[\s*-?[\d.]+\s*[a-z]{2}\s*\]/.exec(this.s.slice(this.i, this.i + 40)); // \\[4pt]
      if (gap) this.i += gap[0].length;
      rows.push([]);
    }
    if (rows.length > 1 && rows.at(-1).every((cell) => !cell.length)) rows.pop(); // \\ at the end
    const spec = columns === null ? null : [...columns.replace(/[@!>]\{[^{}]*\}|[pm]\{[^{}]*\}/g, (x) => ('pm'.includes(x[0]) ? 'l' : '')).replace(/[^clr|]/g, '')];
    const cols = [];
    for (const c of spec ?? []) if (c === '|') { if (cols.length) cols.at(-1).line = true; } else cols.push({ side: c });
    const sideOf = (i) => (spec ? cols[i]?.side ?? 'c' : ['cases', 'dcases', 'rcases'].includes(name) ? 'l' : /^(?:align|split|eqnarray|flalign)/.test(name) ? (i % 2 ? 'l' : 'r') : 'c');
    const kind = Object.hasOwn(MATRIX, name) ? (/cases/.test(name) ? 'cases' : name === 'smallmatrix' ? 'small' : 'matrix') : name === 'substack' ? 'small' : 'lines';
    return el('mtable', { class: `tex-${kind}`, ...(kind === 'lines' || name === 'dcases' ? { displaystyle: 'true' } : {}) }, ...rows.map((cells) => el('mtr', null, ...cells.map((cell, i) => el('mtd', { class: `tex-${sideOf(i)}${cols[i]?.line ? ' tex-line' : ''}` }, ...cell)))));
  }
}
const plain = (t) => t.replace(/\\([%&_$#{} ])/g, '$1').replace(/\s/g, '\u00a0');

/** LaTeX → the nodes of a formula, or null: not understood. Lines with \\ and no environment stand below each other. */
export function toMath(text) {
  try {
    const p = new Parser(text);
    const out = p.row(null);
    return out.length ? out : null;
  } catch { /* maybe lines */ }
  if (!text.includes('\\\\')) return null;
  try {
    const p = new Parser(`${text}\\end{x}`);
    return [p.rows(/(?<!\\)&/.test(text) ? 'aligned' : 'gathered', '\\end{x}')];
  } catch { return null; }
}

const ON_A_BASE = new Set(['msub', 'msup', 'msubsup', 'munder', 'mover', 'munderover']);
/** small: above or below another sign, where signs stand close together. */
function dom(doc, node, small = false) {
  if (typeof node === 'string') return doc.createTextNode(node);
  const e = doc.createElementNS(NS, node.tag);
  for (const [k, v] of Object.entries({ ...(small && node.tag === 'mo' ? { lspace: '0', rspace: '0' } : {}), ...node.attrs })) e.setAttribute(k, v);
  node.children.forEach((c, i) => e.append(dom(doc, c, small || (i > 0 && ON_A_BASE.has(node.tag)))));
  return e;
}

/** The elements of a formula, one after the other: a long one in a line of text is cut after its relations, so that the line can break there. */
export function mathDom(doc, nodes, { display = false } = {}) {
  const parts = [[]];
  for (const n of nodes) {
    parts.at(-1).push(n);
    if (!display && nodes.length > 12 && n !== nodes.at(-1) && n.tag === 'mo' && RELATIONS.has(n.children[0])) parts.push([]);
  }
  return parts.flatMap((part, i) => {
    const math = doc.createElementNS(NS, 'math');
    if (display) math.setAttribute('display', 'block');
    for (const n of part) math.append(dom(doc, n));
    return i ? [doc.createElement('wbr'), math] : [math];
  });
}
