// Drawing new data over what is on screen, changing only what is different, so that nothing jumps: the scroll position,
// the focus, opened details and half-filled forms stay. `was` is what was drawn last (a copy nobody touches), `next` is
// drawn from the new data.

/** Replaced as a whole when different: what has handlers of its own or is one thing. */
const WHOLE = 'button, a, form, label, input, select, summary, svg, pre';
const sameSelf = (a, b) => a.cloneNode(false).isEqualNode(b.cloneNode(false));

/** Something a person is in the middle of: it waits for the next time. */
const held = (el) => el.nodeType === 1 && ([el, ...el.querySelectorAll('*')].some((x) => x.matches('[data-hold]') || (x.matches('input:not([type=checkbox]), textarea') && (x.value !== x.defaultValue || x === document.activeElement))));

/** → the element now on screen and the copy that belongs to it. */
function patch(live, was, next) {
  if (was.isEqualNode(next)) return [live, was];
  if (live.nodeType === 1 && !live.matches(WHOLE) && sameSelf(was, next) && live.childNodes.length === was.childNodes.length && was.childNodes.length === next.childNodes.length) {
    const [on, old, drawn] = [live, was, next].map((x) => [...x.childNodes]);
    on.forEach((x, i) => patch(x, old[i], drawn[i]));
    return [live, was];
  }
  if (held(live)) return [live, was];
  const copy = next.cloneNode(true);
  const focus = document.activeElement !== document.body && live.contains(document.activeElement) ? document.activeElement : null;
  if (live.nodeType === 1 && next.nodeType === 1) {
    const all = (el) => [el, ...el.querySelectorAll('details')].filter((x) => x.matches?.('details'));
    const [before, after] = [all(live), all(next)];
    if (before.length === after.length) before.forEach((d, i) => { after[i].open = d.open; });
  }
  live.replaceWith(next);
  was.replaceWith(copy);
  if (focus && next.nodeType === 1) {
    const name = focus.getAttribute('aria-label') ?? focus.textContent;
    [next, ...next.querySelectorAll('a, button, input, summary, [tabindex]')].find((x) => x.tagName === focus.tagName && (x.getAttribute('aria-label') ?? x.textContent) === name)?.focus({ preventScroll: true });
  }
  return [next, copy];
}

/** An element that can be drawn again: { el, update(next) }. */
export function redrawn(el) {
  let was = el.cloneNode(true);
  return { get el() { return el; }, update(next) { [el, was] = patch(el, was, next); } };
}

/** The same for the children of `box`: → update(nodes). */
export function redrawnIn(box, nodes) {
  let parts = [];
  const all = (list) => { parts = list.map(redrawn); box.replaceChildren(...list); };
  all(nodes);
  return (list) => {
    if (list.length === parts.length) return list.forEach((n, i) => parts[i].update(n));
    if (![...box.children].some(held)) all(list);
  };
}
