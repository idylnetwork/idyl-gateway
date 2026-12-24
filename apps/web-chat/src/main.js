// The page's entry. Order matters: Node's Buffer global first (protocol modules use it as they load), then the app.
import './node/buffer-global.js';
import * as config from '../config.js';
import { start } from './app.js';

globalThis.idylStarted = true; // for boot.js: every module arrived
start({ config }).catch(() => {
  const p = document.createElement('p');
  p.className = 'wc-fatal';
  p.textContent = 'The web chat could not start in this browser. Nothing was sent.';
  document.body.replaceChildren(p);
});
