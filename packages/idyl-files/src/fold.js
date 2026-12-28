// An answer that looked into attached files, as a person sees it (R-F9): what it wrote between its looks stands folded with them, and the
// answer is what came after the last one. Only the view: the stored text, and what goes to the model, stay as they are.

/**
 * @param {{ content?: string, pending?: boolean, pictures?: { at?: number }[], looks?: string[], looksAt?: number[], looksTo?: number }} m
 *   looksAt: how long the text was at each look; looksTo: at the last one asked for, also when it was not given any more
 * @returns {{ inside: ({ said: string }|{ look: string })[], view: object }} view: m with what stands outside
 */
export function folded(m) {
  const all = m.content || '';
  const looks = m.looks ?? [];
  if (!looks.length || !m.looksAt) return { inside: looks.map((look) => ({ look })), view: m };
  const to = Math.min(m.looksTo ?? 0, all.length);
  const inside = [];
  let at = 0;
  let last = null; // the last words in it
  const words = (end) => {
    const said = all.slice(at, end).trim();
    if (said) { last = { from: at, i: inside.length }; inside.push({ said }); }
    at = Math.max(at, end);
  };
  looks.forEach((look, i) => { words(Math.min(m.looksAt[i] ?? at, to)); inside.push({ look }); });
  words(to);
  let from = to;
  if (!m.pending && last && !all.slice(to).trim()) { // it ends with a look: its last words are all the answer there is
    inside.splice(last.i, 1);
    from = last.from;
  }
  return { inside, view: { ...m, content: all.slice(from), ...(m.pictures ? { pictures: m.pictures.map((p) => ({ ...p, at: Math.max(0, (p.at ?? 0) - from) })) } : {}) } };
}
