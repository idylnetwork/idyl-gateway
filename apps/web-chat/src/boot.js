// A file of the page that does not arrive (the network changed in that second) would leave the first screen standing for
// ever: the page then loads itself again, once, and if that fails too it says so. A plain script beside the others: it
// must work when they do not, and they do not wait for it. It looks once, when everything asked for has arrived or
// failed, and only at whether the page's own entry ran: what other programs add to the page, and any error during use,
// is none of its business. Every load is a whole new one under the same rules (CSP); nothing is taken from elsewhere.
(() => {
  const AGAIN = 'loadedAgain'; // when, in the history entry: it outlives the reload, also where all site data is blocked
  const SOON = 60_000; // never two loads by itself within this time
  const again = () => location.reload();
  function tell() {
    const p = document.createElement('p');
    p.setAttribute('role', 'alert');
    p.textContent = 'The page did not load completely. Check your connection and try again. Nothing was sent.';
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'btn-ghost';
    b.textContent = 'Try again';
    b.addEventListener('click', again);
    const box = document.createElement('div');
    box.className = 'wc-fatal';
    box.append(p, b);
    document.body.replaceChildren(box);
  }
  function look() {
    // A lost stylesheet is asked for once more in its place: the page works meanwhile, and nothing typed is lost.
    for (const link of document.querySelectorAll('link[rel=stylesheet][href^="styles/"]')) if (!link.sheet) setTimeout(() => link.replaceWith(link.cloneNode()), 1000);
    if (globalThis.idylStarted) return; // main.js ran, so every module is here
    const last = history.state?.[AGAIN];
    if (Number.isFinite(last) && Math.abs(Date.now() - last) < SOON) return tell();
    history.replaceState({ ...history.state, [AGAIN]: Date.now() }, '');
    setTimeout(again, 1000); // the network settles first
  }
  // The first screen's own link, for a load that never ends: with this script it keeps the #section.
  addEventListener('click', (ev) => { if (ev.target instanceof Element && ev.target.closest('.wc-late a')) { ev.preventDefault(); again(); } });
  if (document.readyState === 'complete') look();
  else addEventListener('load', look, { once: true });
})();
