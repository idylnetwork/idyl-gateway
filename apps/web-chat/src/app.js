// The page's window: sign-in, the sections (account-view.js), conversations, the composer, answers with their label and evidence, and the
// "Verify this page" panel. DOM nodes only (no innerHTML anywhere; the page's CSP has Trusted Types with no policy, so
// a string can never become HTML). Answers render with Desktop's Markdown renderer (markdown.js, a byte-identical
// copy). The sign-in stays in this browser until the gateway ends it, or in this tab only (session.js); never a cookie.
import { createWebGateway } from './gateway.js';
import { createChat, CAP_CHOICES, DEFAULT_CAP, NO_LIMIT, effortsOf, priceNow, acceptedPrice, askedAgain, dearerThan, askedPrice, nothingCame, kindAgreed, canContinue, newDay, turns } from './chat.js';
import { openHistory, memoryHistory, titleOf } from './history.js';
import { everyMessage, mergeWays, nothingIn, setAside, showMessage, showWay, takeOut, versionsAt } from './versions.js';
import { findIn, small } from './find.js';
import { conversationFile, fileTitle } from './export.js';
import { madeFile, madeFiles } from './made.js';
import { fileEl, menuButton } from './made-view.js';
import { pdfOf } from './pdf-page.js';
import { csvText, tableRows, workbook } from './make-sheet.js';
import { plainText } from './plain-text.js';
import { createTemporary } from './temporary.js';
import { loadInstructions, saveInstructions } from './instructions.js';
import { againButton, editButton, editorEl, waysEl } from './versions-view.js';
import { openPictures, memoryPictures } from './picture-store.js';
import { pictureMode, pictureModel, pieces, tailOf, fileName, shapeOf, PROMPT_MAX } from './pictures.js';
import { viewOf } from './steps.js';
import { wallets, walletSignIn } from './wallet.js';
import { chartEl } from './chart.js';
import { inline, markdownEl, parse, streamInto } from './markdown.js';
import { h, copyAnswer, mark, $, fmtMicro, fmtBalance, scoreBadge, partHead, installTips, installInputMark, focusAfterMouse } from './dom.js';
import { createStage, stageOf } from './picture-motion.js';
import { keepLarge, opens, saveButton, viewIcons } from './picture-view.js';
import { askPictureChoice, loadExamples } from './picture-choice.js';
import { answered, bestForMine, bestOf, laterOf, setTo, settingOf, typedKind, wayOf } from './picture-way.js';
import { loadPerson, savePerson } from './picture-way-store.js';
import { groupModels, isOpen, modelName, scoreOf, SECTIONS as PARTS, OPEN_WARNING, OPEN_WARNING_VERSION, OPEN_TAG } from './model-info.js';
import { SIMPLE_HINT, simpleTierHint, simpleName, initialModel, loadView, saveView, loadPick, savePick } from './picker.js';
import { modelList } from './model-list.js';
import { trialModel, trialRefused, trialStatus, trialCard, trialHas, trialMore, needsBalance, plainHistory } from './trial.js';
import { createAccountApi, headerAccount } from './account-api.js';
import { codeLabel, createAccountView, SECTIONS, isSection, sectionOf } from './account-view.js';
import { goToGoogle, googleOffered, takeAnswer } from './google.js';
import { recordSignIn, signedInUnderTerms, signInTerms } from './legal.js';
import { saveSession, loadSession, dropSession, bindToTab, stillKept, canKeep, keepSignIn, setKeepSignIn, followTabs } from './session.js';
import { createDictation, dictationState } from './dictation.js';
import { LIMITS, going, kept as keptPicture, onlyPicture, seesNow, shownIn } from './sight.js';
import { attachButton, createDraft, isPictureFile, pastedFiles, shownEl } from './sight-view.js';
import { prepareSight } from './sight-prepare.js';
import { createFiles, filesIn } from './files.js';
import { searchFor } from './search.js';
import { readFor, siteOf } from './read.js';
import { readEl, reading, searchEl, searching } from './search-view.js';
import { memoryFiles, openFiles } from './file-store.js';
import { createFileDraft, filesEl, looksEl, setPartly, signsOf } from './file-view.js';
import { typedRoom } from '../../../packages/idyl-files/src/bytes.js';
import { firstNotes, NOT, readingEnd } from '../../../packages/idyl-files/src/say.js';
import { dictationView, micButton } from './dictation-view.js';
import * as T from './text.js';

const short = (v, n = 10) => (typeof v === 'string' && v.length > n * 2 ? `${v.slice(0, n)}…${v.slice(-6)}` : String(v ?? '—'));
const capText = (c) => (c === NO_LIMIT ? 'No limit' : `${fmtMicro(c)} cap`);

// Desktop's Markdown renderer reaches these through globalThis.idyl: a link opens only after the user saw the full
// address, in a new tab with no opener; copy goes to the clipboard.
globalThis.idyl = Object.freeze({
  pilotOpenUrl: (url) => { if (globalThis.confirm(`Open this link in a new tab?\n\n${url}`)) globalThis.open(url, '_blank', 'noopener,noreferrer'); },
  copy: (text) => globalThis.navigator.clipboard?.writeText(String(text)),
  chart: chartEl,
  tableCorner: (b) => menuButton(T.SAVE, (button, holder) => openMenu(button, T.SAVE, T.SAVE_TABLE.map(([ending, name]) => [null, null, name, () => saveTable(b, ending)]), holder), ' is-table'),
});

// ---- state ------------------------------------------------------------------------------------------------------
const state = {
  gateway: null, gw: { state: 'checking', code: null, record: null },
  session: null, account: null, topup: null /* balance can be added now; null = not known yet */, offerings: [], methods: ['wallet'],
  googleId: null, // Google's name for IDYL, from login.methods
  terms: undefined, // the version of the Terms in force, null = none, undefined = the gateway has not said yet
  trialRefused: null, modelView: 'simple', supportsSimple: false, catalogRead: false, // the gateway has said (or failed to say) which models there are
  sendLater: null, // { conv, open, draft }: Enter was pressed before the gateway was checked, in this conversation (its id), with a model of this kind
  signing: false, // a sign-in of this tab is under way
  stay: false, // signed out in this tab: another tab's sign-in is offered, never taken unasked
  balanceAt: null, balanceOld: false, balanceAsked: 0, // when the balance was read last; the last try failed; when that was
  unsaid: null, // why it did not say: the code of the last read of login.methods that failed
  history: null, files: null /* createFiles() */, storedFiles: null, fileDraft: null /* the files of the message being written */, gone: new Set() /* ids of files of the open conversation that are not kept any more */, pictures: null /* where they are kept */, seen: new Map() /* picture id → { bytes, type, src } of the open conversation */,
  shown: new Map() /* the pictures a person sent in it: id → sight.js kept(), null = gone */, draft: null /* those of the message being written */, saw: new Set() /* the models that took pictures at some time since this page is open */, sawLast: null /* the last of them that was picked */, kept: new Set(), wrote: new Set() /* ids of the messages written in this tab */, dropped: new Set() /* and taken back */, elsewhere: new Set() /* answers another tab is writing */, convs: [], conv: null, pref: noPick(), abort: null,
  asks: null, // { id, price, sent, at, moved, again, box }: the message in the box (again: or what was asked for anew, as send() takes it; box: boxNow() then), sent with `sent`, waits for the yes to this price of this model (R-P7, askedAgain)
  editing: null, // { id, text, was }: a message of one's own that is being changed
  unsent: new Map(), // id of such a message → the words in its editor when something else was opened: they wait there, as a draft waits in the box
  temporary: createTemporary(), newTemporary: false, // whether the next new conversation is a temporary one
  renaming: null, // { id, el }: the conversation that is getting another name, and the field for it
  turned: 0, // how often another version was put on the shown line: what was read before is older
};
/** What is picked: a model (open: it is not private, R-O1), its settings; pickedIn: the id of the conversation a person picked it in; own: the pick of a new chat while the open conversation has a model of the other kind. */
function noPick() { return { offering: null, open: false, pickedIn: null, last: null /* the model the person picked last, for a new conversation */, effort: null, cap: DEFAULT_CAP }; }

let acts = 0;
/**
 * A person did something: picked a model, sent a message, opened a conversation or a section, signed out. Whatever still waited for an answer
 * before it is over: no model is set and no message is sent by something older than what was done last (R-O3). → the count, to compare after a wait
 */
function act() {
  $('#open-warning')?.close();
  return ++acts;
}

const credential = () => (state.session && state.session.expires_at > Date.now() ? { kind: 'session', value: state.session.session } : null);

const BALANCE_EVERY = 30_000; // in Chat; the sections read it with their own data
const PAYMENT_EVERY = 10_000; // while a payment is expected
const CATALOG_EVERY = 30_000; // prices follow the route in use, and a model that cannot be used now turns grey

// ---- boot -------------------------------------------------------------------------------------------------------
const orbit = (root) => root.querySelector('.wc-connect .dot')?.getAnimations?.()[0] ?? null;

/** Leaves only a section in the address: any other #part (a link can carry one here) goes, also from the history. */
function clearStrangeHash() {
  const { href, hash, pathname, search } = globalThis.location;
  if (href.includes('#') && !isSection(hash)) globalThis.history.replaceState(globalThis.history.state, '', pathname + search);
}

export async function start({ config, root = document.body }) {
  clearStrangeHash();
  installTips();
  installInputMark();
  state.config = config;
  state.gateway = createWebGateway({ config });
  state.stored = await openHistory();
  state.history = state.temporary.history(keepHistory() ? state.stored : memoryHistory());
  state.storedPictures = await openPictures();
  state.pictures = state.temporary.pictures(keepHistory() ? state.storedPictures : memoryPictures());
  state.storedFiles = await openFiles();
  state.files = createFiles({ store: state.temporary.files(keepHistory() ? state.storedFiles : memoryFiles(), isTemporary), accountId: () => state.session?.account_id ?? null });
  if (state.stored.persistent) for (const s of [state.storedPictures, state.storedFiles]) s.sweep(async (id) => (await state.stored.get(id)) !== null).catch(() => { /* the next start */ });
  state.session = loadSession();
  if (!state.session && wasUnsure()) state.leftText = T.SIGN_OUT_UNSURE; // reloaded before the gateway answered
  tellTabs = followTabs({
    onChange: followSignIn,
    onEnded: ({ account_id, expires_at }) => {
      const s = state.session;
      if (s?.account_id === account_id && (expires_at === null || s.expires_at === expires_at)) leaveAccount(T.SIGNED_OUT_ELSEWHERE, { told: true });
    },
  });
  state.api = createAccountApi({ gateway: state.gateway, credential, ready: () => verified.promise, onBalance: balanceRead });
  state.view = createAccountView({
    api: state.api,
    actions: {
      signOut, signedOut: (text = T.refusalText('auth_failed'), everywhere = false) => leaveAccount(text, { everywhere }), signInKept: () => !state.session?.tab, openVerify, deleteAllConversations: deleteAll, setKeepHistory, keepHistory, wantPictures, setWantPictures, wantSearch, setWantSearch, instructions, setInstructions: (text) => saveInstructions(state.session.account_id, text),
      setAccount,
      pictureWay: { now: () => settingOf(person()), set: setPictureWay, price: () => { const [x] = state.api.imagesOpen(); return bestPrice() ?? priceWords({ micro: x.price_image, about: x.price_most > x.price_image }); } },
      setTopup: (on) => { state.topup = on; }, // drawn with the account, which comes right after
      setOfferings: (list) => {
        state.catalogText = null; // no longer what this page read last
        state.asks = askedAgain(state.asks, list.find((o) => o.id === state.asks?.id));
        takeOfferings(list);
        renderComposer();
      },
      offerings: () => state.offerings,
      simpleModels,
      showPro: () => { switchView('pro'); showSection(); },
      useModel,
      openTaken: () => { if (state.account) state.account = { ...state.account, open_consent: { ...state.account.open_consent, since: null } }; },
    },
    gatewayState: () => state.gw,
  });
  globalThis.addEventListener('hashchange', () => { act(); clearStrangeHash(); if (!$('#app')?.hidden) showSection(); });
  state.chat = createChat({ gateway: state.gateway, credential, files: state.files });
  // The page's own first screen gives way to the same one; the animation goes on where it was.
  const began = orbit(root)?.startTime ?? null;
  root.replaceChildren(shell(config));
  watchThread();
  startAttaching();
  startDictation();
  const now = orbit(root);
  if (now && began !== null) now.startTime = began;
  if (await removeServiceWorkers()) return; // reloading without the worker
  setInterval(() => { followSignIn(); if (!document.hidden) refreshCatalog(); }, CATALOG_EVERY);
  setInterval(watchBalance, PAYMENT_EVERY);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { followSignIn(); refreshCatalog(); if (state.account && !$('#view-chat').hidden) refreshAccount(); } }); // a sleeping tab may have missed a sign-out
  // Back from Google with the browser's button, to this page as it was left
  globalThis.addEventListener('pageshow', (ev) => {
    if (ev.persisted) followSignIn();
    const google = ev.persisted && !credential() && state.gw.state === 'verified' ? takeAnswer() : null;
    if (google) renderSignIn(T.GOOGLE_TEXT[google.why ?? 'unfinished'], true);
  });
  if (credential()) await openApp(); // signed in: the console at once, its answers as soon as the gateway is checked
  await verifyGateway();
}

// This page never registers a service worker (its CSP allows one address for workers, the reader of attached files). One found here was registered by other code
// served on this address (a swapped page could install one to outlive the swap): remove it, say so, and reload when
// it served this very load.
async function removeServiceWorkers() {
  let regs = [];
  let controlled = false;
  try {
    const sw = globalThis.navigator?.serviceWorker;
    if (!sw) return false;
    controlled = !!sw.controller;
    regs = await sw.getRegistrations();
  } catch { return false; }
  const FLAG = 'idyl.web.sw-removed';
  let removedBefore = null;
  try { removedBefore = globalThis.sessionStorage.getItem(FLAG); } catch { /* none */ }
  const show = () => { const el = $('#sw-alert'); el.textContent = T.SW_WARNING; el.hidden = false; };
  if (!regs.length && !controlled) {
    if (removedBefore) show(); // removed just before the reload below
    return false;
  }
  await Promise.all(regs.map((r) => r.unregister().catch(() => false)));
  show();
  if (controlled && removedBefore !== 'reloaded') {
    try { globalThis.sessionStorage.setItem(FLAG, 'reloaded'); } catch { return false; } // no flag: never loop
    globalThis.location.reload();
    return true;
  }
  return false;
}

// ---- history setting --------------------------------------------------------------------------------------------
const KEEP_KEY = 'idyl.web.keep-history';
/** Whether what is written now goes into a temporary conversation. */
const isTemporary = () => (state.conv ? Boolean(state.conv.temporary) : state.newTemporary);
function keepHistory() {
  try { return globalThis.localStorage.getItem(KEEP_KEY) !== 'off'; } catch { return true; }
}
/** Files are kept in another place from now on. One that is being read just now is given up, and says so. */
async function moveFiles(to, convs) {
  const given = state.fileDraft.giveUp();
  if (given.length) sayAttach(T.FILES_GIVEN_UP(given));
  await state.files.use(state.temporary.files(to, isTemporary), convs.map((c) => c.id));
}
async function setKeepHistory(on, box) {
  if (on === keepHistory()) return;
  const id = state.session?.account_id;
  if (!on) {
    if (!globalThis.confirm('Stop keeping conversations in this browser? Every conversation kept here is deleted now; new ones last until you close this tab.')) { box.checked = true; return; }
    const mem = memoryHistory();
    const memPictures = memoryPictures();
    for (const c of id ? await state.stored.list(id) : []) {
      await mem.put(c);
      for (const p of await state.storedPictures.of(c.id)) await memPictures.put(p);
    }
    await moveFiles(memoryFiles(), id ? await mem.list(id) : []);
    await state.stored.clear();
    await state.storedPictures.clear();
    await state.storedFiles.clear();
    state.history = state.temporary.history(mem);
    state.pictures = state.temporary.pictures(memPictures);
    state.newTemporary = false; // now every one is
    try { globalThis.localStorage.setItem(KEEP_KEY, 'off'); } catch { /* this tab only */ }
  } else {
    const all = (id ? await state.history.list(id) : []).filter((c) => !c.temporary);
    for (const c of all) {
      await state.stored.put(c);
      for (const p of await state.pictures.of(c.id)) await state.storedPictures.put(p).catch(() => { /* no room: the conversation without it */ });
    }
    await moveFiles(state.storedFiles, all);
    state.history = state.temporary.history(state.stored);
    state.pictures = state.temporary.pictures(state.storedPictures);
    try { globalThis.localStorage.removeItem(KEEP_KEY); } catch { /* this tab only */ }
  }
  const convs = id ? await state.history.list(id) : [];
  if (state.session?.account_id !== id) return; // signed out meanwhile
  state.convs = convs;
  renderSide();
}

/** The person's instructions for every answer, as they are kept now. */
const instructions = () => (state.session ? loadInstructions(state.session.account_id) : '');

/** A switch of this browser that is on until the person turns it off. */
function onUntilOff(key) {
  let here = null; // this tab's own word, only when the browser would not keep it
  return [
    /** Read each time: another tab may have turned it off. */
    () => {
      if (here !== null) return here;
      try { return globalThis.localStorage.getItem(key) !== 'off'; } catch { return true; }
    },
    (on) => {
      here = null;
      try { if (on) globalThis.localStorage.removeItem(key); else globalThis.localStorage.setItem(key, 'off'); } catch { here = on; }
      renderComposer();
    },
  ];
}
const [wantPictures, setWantPictures] = onUntilOff('idyl.web.pictures');
const [wantSearch, setWantSearch] = onUntilOff('idyl.web.search'); // R-WS1

// R-P7: the prices this account agreed to for another provider of a model: once for each model, kept in this browser.
const AGREED_KEY = 'idyl.web.agreed-prices';
let agreedHere = {}; // this tab's, when the browser keeps nothing
const agreedOf = (id) => `${state.session?.account_id} ${id}`;
/** Read each time: another tab may have asked. */
function agreedPrices() {
  try { return { ...JSON.parse(globalThis.localStorage.getItem(AGREED_KEY)), ...agreedHere }; } catch { return agreedHere; }
}
function agreedPrice(id) {
  const p = agreedPrices()[agreedOf(id)];
  return ['price_in', 'price_out', 'price_cached'].every((k) => Number.isSafeInteger(p?.[k])) ? p : null;
}
function agreeToPrice(id, price) {
  const all = { ...agreedPrices(), [agreedOf(id)]: price };
  try { globalThis.localStorage.setItem(AGREED_KEY, JSON.stringify(all)); agreedHere = {}; } catch { agreedHere = all; }
}

/**
 * R-FC1: a catalog update must not move a draft to a different model. Retain the id even if
 * the choice disappears so it can return. Legacy catalogs keep their same-privacy fallback.
 */
function takeOfferings(list) {
  state.supportsSimple ||= list.some(simpleName);
  state.offerings = list;
  for (const o of list) if (seesNow(o)) state.saw.add(o.id);
  if (!state.conv && !state.catalogRead) return void Object.assign(state.pref, freshModel()); // the first list, and nothing is open
  state.pref.offering = goesOnAs(state.pref.offering);
  if (state.supportsSimple && state.pref.offering) return;
  const keep = state.pref.chosen || state.conv;
  if (keep && isPictureModel(state.pref.offering)) return;
  if (!list.some((o) => o.id === state.pref.offering && isOpen(o) === state.pref.open && (keep || o.available))) {
    state.pref.offering = !keep && !state.pref.open ? initialModel(list) ?? firstOf(false) : firstOf(state.pref.open);
  }
}
/** Gone since release 26: its conversations go on with the newer one of the same group, which never costs more, instead of the first of the list. */
const GONE = { 'deepseek-v4.1-flash-1017-standard': 'deepseek-v4.1-flash-1214-standard' };
const goesOnAs = (id) => (GONE[id] && !state.offerings.some((o) => o.id === id) && state.offerings.some((o) => o.id === GONE[id]) ? GONE[id] : id);
const firstOf = (open) => state.offerings.find((o) => o.available && isOpen(o) === open)?.id ?? null;
/** The picture model is in the list while the operator has pictures switched on; grey while they are not available. */
const isPictureModel = (id) => id === state.api.images()?.offering;
const picked = () => state.offerings.find((o) => o.id === state.pref.offering && isOpen(o) === state.pref.open) ?? (state.catalogRead && isPictureModel(state.pref.offering) ? drawer() : undefined);
/** The picture model as the list has it: with two ways to draw it has no model's name (R-PQ1a). */
const drawer = () => (state.api.imagesOpen() ? pictureModel(imagesNow(), T.PICTURES_NAME) : pictureModel(state.api.images()));
const direct = () => picked()?.kind === 'picture';

/** The catalog; signed in, with the prices of the routes this account may use. */
const readCatalog = async () => ({ offerings: await state.api.catalog() });

/** Reads the catalog again (prices follow the route in use) and shows it where it changed. Quiet: a failed read keeps the last one. */
async function refreshCatalog() {
  if (state.gw.state !== 'verified') return;
  const { session } = state;
  while (state.refreshing) {
    if (state.refreshing.session === session) return state.refreshing.done;
    await state.refreshing.done; // somebody else's prices: ours are read after them
  }
  const read = (state.refreshing = { session, done: null });
  read.done = readCatalog().then(({ offerings }) => {
    const text = JSON.stringify([state.api.images(), state.api.imagesOpen(), state.api.dictation(), state.api.search(), state.api.pages(), ...offerings.map((o) => ({ ...o, routes: undefined }))]); // not the measured speeds
    if (state.session !== session) return;
    const { asks } = state;
    state.asks = askedAgain(asks, offerings.find((o) => o.id === asks?.id));
    if (text === state.catalogText) return state.asks === asks ? undefined : renderComposer();
    state.catalogText = text;
    takeOfferings(offerings);
    state.view.setCatalog(offerings);
    renderComposer();
  }).catch(() => { /* the next one */ }).finally(() => {
    state.refreshing = null;
    if (state.session === session) examplesEarly();
    if (state.session !== session || state.catalogRead) return;
    state.catalogRead = true;
    renderComposer();
  });
  return read.done;
}

/** The ways to sign in and the Terms in force; never throws, one read at a time. */
let signInRead = null;
/** Why a sign-in op was refused, in words; a request out of its time names the clock. */
const signInProblem = (code) => (code === 'envelope_expired' && T.clockText(state.gateway.clockOff())) || T.signInText(code);
const readSignIn = () => (signInRead ??= state.gateway.op('login.methods', {})
  .then((r) => { state.methods = r.methods; state.googleId = r.google_client_id ?? null; state.terms = r.terms_version ?? null; state.unsaid = null; }, (e) => { state.unsaid = e?.code || 'unknown'; })
  .finally(() => { signInRead = null; }));

/** Resolves once the gateway is verified: nothing is asked before. */
const verified = Promise.withResolvers ? Promise.withResolvers() : (() => { const d = {}; d.promise = new Promise((resolve) => { d.resolve = resolve; }); return d; })();

let tellTabs = () => {};
/** What another tab did with the browser's sign-in, and the end of this one's time. */
function followSignIn() {
  const s = state.session;
  if (s && s.expires_at <= Date.now()) return leaveAccount(T.refusalText('auth_failed'));
  if (s && !s.tab) {
    const kept = stillKept(s);
    if (kept === 'no') leaveAccount(T.SIGNED_OUT_ELSEWHERE, { told: true });
    else if (kept === 'other') bindToTab(s); // another account now: this tab stays with its own, and the two never mix
  } else if (!s && !state.signing && state.gw.state === 'verified') {
    if (state.stay) return offerOther();
    state.session = loadSession();
    if (state.session) afterSignIn();
  }
}
/** On the card after a sign-out in this tab: the sign-in another tab has kept, taken only by a click. */
function offerOther() {
  const box = $('#other-sign-in');
  if (!box) return;
  const there = state.stay && loadSession() !== null;
  if (there === !box.hidden) return;
  box.hidden = !there;
  box.replaceChildren(...(there ? [T.OTHER_SIGN_IN, ' ', h('button', { type: 'button', class: 'wc-link', onclick: () => { state.stay = false; followSignIn(); }, text: T.OPEN_OTHER })] : []));
}

async function verifyGateway() {
  setGw({ state: 'checking' });
  try {
    const record = await state.gateway.verify();
    setGw({ state: 'verified', record });
    verified.resolve();
  } catch (e) {
    state.sendLater = null;
    setGw({ state: 'failed', code: e?.code || 'unknown' });
    return;
  }
  const google = takeAnswer();
  if (!state.session && !state.stay) state.session = loadSession(); // signed in in another tab meanwhile
  if (credential()) {
    readSignIn(); // for the card after a sign-out
    return afterSignIn();
  }
  refreshCatalog();
  await readSignIn();
  if (credential()) return; // meanwhile, in another tab
  if (google?.token) await signInGoogle(google);
  else renderSignIn(google && T.GOOGLE_TEXT[google.why], Boolean(google));
}

// An early Enter can only queue a paid message in a tab that already saw a paid balance.
// A fresh tab, a trial, or unavailable storage requires another explicit Send.
function paidInTab(account) {
  const id = state.session?.account_id;
  if (!id) return false;
  try {
    const key = 'idyl.web.paid.' + id;
    if (account !== undefined) {
      if (!account || account.trial || !(account.balance_usd_micro > 0)) sessionStorage.removeItem(key);
      else sessionStorage.setItem(key, '1');
    }
    return sessionStorage.getItem(key) === '1';
  } catch { return false; }
}

function setAccount(account) {
  const first = !state.account;
  const previous = state.account?.trial;
  const empty = (a) => a?.balance_usd_micro === 0; // which models are grey hangs on it (needsBalance)
  const other = empty(state.account) !== empty(account);
  state.account = account;
  paidInTab(account);
  const trial = account.trial;
  if (!trial) state.trialRefused = null;
  renderTop();
  if (first || other || previous?.state !== trial?.state) renderComposer();
}

/** The balance in the top line, read anew; null: no answer (told: and that is said), or signed out (a refused sign-in is over). */
async function refreshAccount({ sending = false, told = false } = {}) {
  const { session, account: before } = state;
  const r = await state.api.getAccount();
  if (r.data?.balance_micro === 0 && state.session === session) { // what "Top up" can promise now
    const t = await state.api.getTopup();
    if (t.state === 'ok' && state.session === session) state.topup = t.data;
  }
  if (state.session !== session) return null;
  if (r.state === 'refused' && r.code === 'auth_failed') { leaveAccount(T.refusalText('auth_failed')); return null; }
  if (!r.data && told) notice(r.message);
  if (r.data && state.account === before && (sending || !state.abort)) { // an answer being written says the newer balance itself
    const now = headerAccount(r.data);
    const by = before ? signed(now) - signed(before) : 0;
    setAccount(now);
    if (by > 0) state.api.paymentArrived();
    if (by) state.view.changed(r.data.balance_micro, r.data.owed_micro);
  }
  return r.data ?? null;
}
/** Every read of the account, whoever asked: an answer (ok), or none, and then what is on screen is marked as old. */
function balanceRead(ok) {
  const was = state.balanceOld;
  state.balanceAsked = Date.now();
  state.balanceOld = !ok;
  if (ok) state.balanceAt = state.balanceAsked;
  if (was !== state.balanceOld) renderTop();
}
/** In Chat no section reads the balance: a payment, or a charge from elsewhere, has to show up there too. */
function watchBalance() {
  if (document.hidden || !credential() || state.gw.state !== 'verified' || state.abort || $('#app').hidden) return;
  const expected = state.api.paymentExpected() || state.account?.trial?.state === 'busy';
  const account = $('#view-account');
  if (!account.hidden && (!expected || account.dataset.section === 'billing')) return; // Billing follows the payments itself
  if (Date.now() - state.balanceAsked > (expected ? PAYMENT_EVERY : BALANCE_EVERY) - 1000) refreshAccount();
}

async function afterSignIn(created = false) {
  const { session } = state;
  state.stay = false;
  const firstVisit = created && !isSection(globalThis.location.hash);
  const catalog = refreshCatalog();
  const reading = refreshAccount();
  if (firstVisit) {
    const first = await reading;
    if (state.session !== session) return;
    if (!isSection(globalThis.location.hash)) globalThis.history.replaceState(null, '', first?.trial ? '#chat' : '#billing');
  }
  const opening = $('#app').hidden ? openApp() : null;
  if (created) notice(T.RECOVERY_NOTICE);
  const account = await reading;
  await opening;
  if (state.session !== session) return; // signed out meanwhile
  recordSignIn(session.account_id, account?.terms, state.api.acceptTerms); // never holds up the sign-in
  renderTop();
  await catalog;
  if (!state.sendLater || state.session !== session) return;
  const same = state.sendLater.conv === state.conv?.id && state.sendLater.open === state.pref.open && state.sendLater.draft === $('#prompt').value;
  state.sendLater = null;
  notice(null);
  if (same && account && !account.trial) send(); // else the text stays in the box: it was written for another conversation, or another kind of model
}

/** The console with what this browser has: the account's own conversations. Everything else comes from the verified gateway. */
async function openApp() {
  const { session } = state;
  state.modelView = loadView(session.account_id);
  state.pref.last = loadPick(session.account_id);
  state.leftText = null;
  if (!state.leaving) signOutUnsure(false);
  const convs = await state.history.list(session.account_id);
  if (state.session !== session) return;
  state.convs = convs;
  $('#signin').hidden = true;
  $('#app').hidden = false;
  renderTop();
  renderSide();
  openConv(convs.reduce((a, c) => (a && a.updatedAt >= c.updatedAt ? a : c), null)?.id ?? null); // the latest, not the first pinned
  showSection();
}

// ---- sections -------------------------------------------------------------------------------------------------
// The address's #part names the section (so a link can open one); after sign-in with none: Home.
function showSection() {
  closeMenu();
  const id = sectionOf(globalThis.location.hash);
  for (const a of document.querySelectorAll('#sections a')) {
    if (a.dataset.section === id) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
  const chat = id === 'chat';
  $('#view-chat').hidden = !chat;
  $('#side-chat').hidden = !chat;
  $('#app').classList.toggle('is-chat', chat); // the layout's switch: a class, since older browsers have no :has()
  $('#view-account').hidden = chat;
  document.title = `${SECTIONS.find((s) => s.id === id).name} · IDYL`;
  if (!chat) state.voice.leave();
  if (chat) state.view.leave();
  else state.view.show(id, $('#view-account'));
}

// ---- shell ------------------------------------------------------------------------------------------------------
function shell(config) {
  const sim = state.gateway.simulated || config.SIMULATED === true;
  // Each glyph has one detached sun, like the dot above the opening in the IDYL ring.
  // The last pair of coordinates places the sun on the shared 24-unit grid.
  const glyphs = {
    home: ['M2 15h20M5 19h14M5 12a7 7 0 0 1 14 0', 12, 11],
    chat: ['M16 4C9 1 2 6 2 12c0 3 1.5 5 4 6l-1 4 6-2c7 .5 12-5 10-11M7 11h7M7 14h4', 20, 5],
    models: ['M4 4a11.31 5.3 45 1 0 16 16A11.31 5.3 45 1 0 4 4ZM20 4a11.31 5.3 -45 1 0-16 16A11.31 5.3 -45 1 0 20 4Z', 12, 12],
    keys: ['M10 10.7a6.1 6.1 0 1 1 3.3 3.3L11 16.3H8.2V19H5.6v2.5H2.5v-3.3Z', 16.5, 7.5],
    limits: ['M5 3h14M5 21h14M6 6c0 5 12 7 12 12M18 6c0 5-12 7-12 12', 12, 17],
    billing: ['M17 4H6a2 2 0 0 0-2 2v15l4-2 4 2 4-2 4 2V8M8 10h8M8 14h5', 20, 4],
    activity: ['M3 10v4M7.5 7v10M12 3v18M16.5 12v5M21 10v4', 16.5, 7],
    settings: [
      'M10.4 2h3.2l.7 2.5 1.4.6 2.3-1.3 2.2 2.2-1.3 2.3.6 1.4 2.5.7v3.2l-2.5.7-.6 1.4 1.3 2.3-2.2 2.2-2.3-1.3-1.4.6-.7 2.5h-3.2l-.7-2.5-1.4-.6L6 20.2 3.8 18l1.3-2.3-.6-1.4-2.5-.7v-3.2l2.5-.7.6-1.4L3.8 6 6 3.8l2.3 1.3 1.4-.6Z',
      12, 12,
    ],
    docs: ['M14 3H7a3 3 0 0 0-3 3v12a3 3 0 0 1 3-3h12V8M4 18a3 3 0 0 0 3 3h12M9 8h5M9 11h3', 19, 3],
    desktop: ['M8 4H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2h-4M12 8v5m-3-3 3 3 3-3M7 21h10', 12, 4],
    new: ['M12 4H7a4 4 0 0 0-4 4v9a4 4 0 0 0 4 4h9a4 4 0 0 0 4-4v-5M17 7l-7 7-2 1 1-2 7-7', 20, 3],
    expand: ['m6 9 6 6 6-6'],
    kept: ['M6 11h12v9H6ZM8.5 11V7.5a3.5 3.5 0 0 1 7 0V11', 12, 15.5],
    pin: ['M9 3h6l-1 7 4 4H6l4-4ZM12 14v7'],
    more: ['M5 12h.01M12 12h.01M19 12h.01'],
    rename: ['M5 19l.9-4L16.2 4.7a1.6 1.6 0 0 1 2.3 0l.8.8a1.6 1.6 0 0 1 0 2.3L9 18.1z'],
    temporary: ['M7.5 4.6A9 9 0 0 1 12 3.4M15.4 4.1a9 9 0 0 1 4 3.2M20.9 11a9 9 0 0 1-1.1 5M17 19.4a9 9 0 0 1-4.6 1.4M9 20.4l-5.4 1 1.2-4.6M3.4 13.6a9 9 0 0 1 .9-5.4'],
    download: ['M12 4v11M8 11l4 4 4-4M5 20h14'],
    page: ['M6 3.5h7.5L18.5 8.5V20.5H6ZM13.5 3.5v5h5M9.5 12.5h5.5M9.5 16h4'],
    trash: ['M4 7h16M9 7V4h6v3M6 7l1 14h10l1-14M10 11v6M14 11v6'],
  };
  const icon = (id) => {
    const [outline, x, y] = glyphs[id];
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('class', 'wc-icon');
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', outline);
    svg.append(path);
    if (x != null) {
      const sun = document.createElementNS(ns, 'circle');
      sun.setAttribute('cx', x);
      sun.setAttribute('cy', y);
      sun.setAttribute('r', '2.1');
      svg.append(sun);
    }
    return svg;
  };
  state.icon = icon;
  viewIcons(icon);
  const link = (id, name, href) => h('a', {
    href, title: name, 'aria-label': name,
    ...(href.startsWith('#') ? { dataset: { section: id } } : { target: '_blank', rel: 'noopener noreferrer' }),
  }, icon(id), h('span', { text: name }));
  const sections = h('nav', { id: 'sections', class: 'ac-nav', 'aria-label': 'Sections' },
    SECTIONS.flatMap(({ id, name, detail }) => [
      link(id, name, '#' + id),
      detail && link(detail.id, detail.name, '#' + id + '/' + detail.id),
    ]),
    h('div', { class: 'wc-resources' },
      link('docs', 'Documentation', 'https://idylnetwork.com/docs.html'),
      link('desktop', 'IDYL Desktop', T.DESKTOP_URL)));
  const toggle = h('button', {
    type: 'button', class: 'wc-expand', 'aria-controls': 'sections', 'aria-expanded': 'false', 'aria-label': 'All sections',
    onclick: () => toggle.setAttribute('aria-expanded', String(toggle.getAttribute('aria-expanded') !== 'true')),
  }, icon('expand'));
  sections.addEventListener('click', (event) => {
    if (event.target.closest('a')) toggle.setAttribute('aria-expanded', 'false');
  });
  // Direct links, history navigation and the model picker also change the active tab.
  const revealCurrent = () => {
    if (sections.scrollWidth > sections.clientWidth) {
      sections.querySelector('[aria-current]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  };
  new MutationObserver(revealCurrent).observe(sections, { subtree: true, attributes: true, attributeFilter: ['aria-current'] });
  new ResizeObserver(revealCurrent).observe(sections);
  sections.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && toggle.getAttribute('aria-expanded') === 'true') {
      toggle.setAttribute('aria-expanded', 'false');
      toggle.focus();
    }
  });
  // Keep the native controls and their change handlers. The composer rebuilds both
  // option lists on catalog, conversation and model changes, including after a reload.
  const form = composer();
  const model = form.querySelector('#model');
  const effort = form.querySelector('#effort');
  const effortWrap = form.querySelector('#effort-wrap');
  const labels = { none: 'Off', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max' };
  const order = Object.keys(labels);
  const presentChoices = () => {
    if (effortWrap.classList.contains('is-size')) { // the picture model: the shapes as they are
      effortWrap.hidden = !effort.options.length;
      effort.disabled = false;
      effortWrap.title = 'Shape of the picture';
      return;
    }
    const levels = Array.from(effort.options, (o) => o.value).filter(Boolean);
    effortWrap.hidden = !model.value;
    effort.disabled = !levels.length;
    effortWrap.title = effort.disabled ? 'This model uses its own default reasoning effort.' : 'Reasoning effort';
    const toggleOnly = levels.length === 2 && levels.includes('none');
    for (const option of effort.options) {
      const v = option.value;
      if (!v) option.textContent = effort.disabled ? 'Default' : 'Auto';
      else option.textContent = toggleOnly && v !== 'none' ? 'On' : labels[v] ?? v;
    }
    // Match chat.js when the preferred level is absent on the newly selected model.
    const at = order.indexOf(state.pref.effort);
    effort.value = at < 0 ? '' : levels.find((v) => order.indexOf(v) >= at) ?? levels.at(-1) ?? '';
  };
  new MutationObserver(presentChoices).observe(effort, { childList: true });
  return h('div', { class: 'wc' },
    sim ? h('div', { class: 'wc-sim', role: 'alert', text: T.SIMULATED_BADGE }) : null,
    h('div', { id: 'sw-alert', class: 'wc-sim', role: 'alert', hidden: true }),
    h('div', { id: 'signin', class: 'wc-signin' },
      h('div', { class: 'wc-connect' },
        h('div', { dataset: { gw: '' }, 'aria-live': 'polite' }, gwChip()),
        h('p', { class: 'wc-si-label', text: T.WEB_LABEL }))),
    h('div', { id: 'app', class: 'wc-app', hidden: true },
      h('aside', { class: 'wc-side' },
        h('a', { class: 'wc-brand', href: '#home', 'aria-label': 'IDYL home' }, mark(32),
          h('span', { class: 'wc-word', text: 'idyl' })),
        toggle, sections, h('a', { id: 'side-balance', class: 'wc-side-balance', href: '#billing' }),
        h('div', { id: 'side-chat', class: 'wc-side-chat', hidden: true },
          h('div', { class: 'wc-news' },
            h('button', { class: 'wc-new', type: 'button', onclick: () => { openConv(null); $('#prompt').focus(); } }, icon('new'), 'New chat'),
            h('button', { id: 'new-temporary', class: 'wc-new', type: 'button', title: T.TEMPORARY.title, 'aria-label': T.TEMPORARY.title, 'aria-pressed': 'false', onclick: () => { openConv(null, null, { temporary: state.conv || !state.newTemporary }); $('#prompt').focus(); } }, icon('temporary'))),
          h('div', { class: 'wc-history-title', text: 'Conversations' }),
          h('input', { id: 'find', class: 'wc-find', type: 'search', placeholder: 'Search', 'aria-label': 'Search conversations', autocomplete: 'off', spellcheck: 'false', hidden: true, oninput: renderConvs, onkeydown: findKeys, onfocus: () => $('#side-chat').classList.add('is-finding'), onblur: () => setTimeout(foundOut, 250) }),
          h('nav', { id: 'convs', class: 'wc-convs', 'aria-label': 'Conversations' }),
          h('div', { id: 'convs-foot', class: 'wc-kept' }))),
      h('main', { class: 'wc-main' },
        h('header', { id: 'top', class: 'wc-top' },
          h('div', { dataset: { gw: '' } }, gwChip()),
          h('div', { class: 'wc-top-right' })),
        h('div', { id: 'notice', class: 'wc-notice', hidden: true, role: 'status' }),
        h('section', { id: 'view-account', class: 'ac-view', hidden: true }),
        h('section', { id: 'view-chat', class: 'wc-chat', hidden: true, 'aria-label': 'Chat' },
          h('div', { id: 'balance-old', class: 'wc-notice', hidden: true, role: 'status' }),
          h('div', { id: 'dearer', class: 'wc-notice', hidden: true, role: 'status' }),
          h('div', { id: 'thread', class: 'wc-thread', 'aria-live': 'polite' }),
          form))),
    verifyDialog(), warningDialog());
}

function gwChip() {
  const g = state.gw;
  const text = g.state === 'verified' ? 'Gateway verified' : g.state === 'checking' ? 'Checking IDYL’s gateway…' : 'Gateway not verified';
  return h('button', { type: 'button', class: `wc-gw is-${g.state}`, onclick: openVerify, title: 'What this page checks' }, h('span', { class: 'dot' + (g.state === 'verified' ? '' : g.state === 'checking' ? ' warn' : ' off') }), text);
}

function setGw(g) {
  const same = g.state === 'checking' && state.gw.state === 'checking'; // keep the running animation
  state.gw = { state: g.state, code: g.code ?? null, record: g.record ?? state.gw.record };
  if (!same) for (const el of document.querySelectorAll('[data-gw]')) el.replaceChildren(gwChip());
  // A new check takes the old failure off the card at once.
  if (g.state === 'failed' || (g.state === 'checking' && document.querySelector('#signin .wc-err'))) renderSignIn();
  renderVerifyBody();
}

/** With its sign: the gateway sends 0 and, apart from it, what is owed (a payment credited early was taken back). */
const signed = (a) => (a.owed_micro ? -a.owed_micro : a.balance_usd_micro);
function renderTop() {
  const a = state.account;
  const amount = a ? fmtBalance(signed(a)) : '—';
  const old = state.balanceOld ? T.balanceOldText(state.balanceAt && new Date(state.balanceAt).toLocaleTimeString('en-US', { timeStyle: 'short' })) : null;
  $('#top .wc-top-right').replaceChildren(
    h('a', { class: 'wc-balance', href: '#billing', title: old ?? 'Billing' },
      a?.trial ? h('strong', { class: 'wc-trial-status', text: trialStatus(a.trial) }) : ['Balance ', h('strong', { class: 'tnum', text: amount })],
      old ? h('small', { class: 'wc-old', text: 'not updated' }) : null),
    ...(a && a.balance_usd_micro === 0 && !old && state.topup !== false && state.topup !== 'paused' ? [h('a', { class: 'btn-gold btn-sm wc-add', href: '#billing', text: 'Top up' })] : []));
  renderTrial();
  const side = $('#side-balance');
  side.title = old ?? 'Billing';
  side.replaceChildren(h('span', { text: 'Balance ' }), h('strong', { class: 'tnum', text: amount }), ...(old ? [h('small', { class: 'wc-old', text: 'not updated' })] : []));
  headsUp('balance-old', old && String(state.balanceAt), old, h('button', { type: 'button', class: 'wc-link', onclick: (ev) => { ev.target.disabled = true; refreshAccount().then(() => { ev.target.disabled = false; renderTop(); }); }, text: 'Try again' }));
  const empty = $('#no-funds'); // said before the first message is written, not after it was refused
  empty.hidden = Boolean(old || a?.trial) || a?.balance_usd_micro !== 0;
  empty.replaceChildren(...(empty.hidden ? [] : [`Your balance is ${amount}. `, ...(state.topup === 'paused' ? ['Crediting is paused. ', topUpLink('Billing')] : state.topup === false ? ['Top-ups are not available now.'] : [topUpLink('Top up'), ' to send your message.'])]));
}
const topUpLink = (text) => h('a', { class: 'wc-link', href: '#billing', text });

/** The Sign out button: forget the sign-in here at once, then have the gateway end it and say if that is not sure. */
async function signOut() {
  const mine = (state.leaving = {});
  signOutUnsure(true);
  const ending = state.api.signOut(); // takes the sign-in before it is forgotten
  leaveAccount(T.SIGNING_OUT);
  const r = await ending;
  if (mine !== state.leaving) return;
  state.leaving = null;
  if (r.data?.ended) signOutUnsure(false);
  const text = r.data?.ended ? T.SIGNED_OUT : T.SIGN_OUT_UNSURE;
  if ($('#app').hidden) {
    const line = $('#signed-out');
    if (line) line.textContent = text;
    state.leftText = text;
  } else if (!r.data?.ended) notice(text); // signed in again meanwhile
}

/** Kept over a reload, without the token: a sign-out the gateway has not confirmed. */
const UNSURE_KEY = 'idyl.web.sign-out-unsure';
function signOutUnsure(on) {
  try { if (on) globalThis.sessionStorage.setItem(UNSURE_KEY, '1'); else globalThis.sessionStorage.removeItem(UNSURE_KEY); } catch { /* this load only */ }
}
function wasUnsure() {
  try { return globalThis.sessionStorage.getItem(UNSURE_KEY) !== null; } catch { return false; }
}

/** The sign-in is over: this tab forgets it and all it showed, and the other tabs hear of it. `everywhere`: every sign-in of the account. */
function leaveAccount(text = null, { told = false, everywhere = false } = {}) {
  closeMenu();
  keepLarge(() => false);
  models?.close(false);
  state.leftText = text;
  state.abort?.abort(); // an answer still coming in belongs to the account that leaves
  state.voice?.cancel(); // and so does a recording
  const { session } = state;
  if (session) paidInTab(null);
  state.session = null;
  state.stay = !told;
  state.balanceOld = false;
  state.balanceAt = null;
  dropSession(session);
  if (session && !told) tellTabs(session, everywhere);
  state.account = null;
  state.trialRefused = null;
  state.topup = null;
  state.unsaid = null; // the card asks again
  state.asks = null;
  state.editing = null;
  state.unsent.clear();
  state.renaming = null;
  state.conv = null;
  state.seen.clear();
  state.shown = new Map();
  state.draft?.clear();
  state.fileDraft?.clear();
  state.files?.signedOut().catch(() => { /* swept later */ });
  state.temporary.forget();
  state.newTemporary = false;
  state.gone.clear();
  sayAttach(null);
  state.convs = [];
  state.view.forget();
  state.supportsSimple = false;
  state.offerings = []; // the prices are this account's
  state.catalogText = null;
  state.catalogRead = false;
  state.sendLater = null;
  state.pref = noPick();
  act();
  for (const part of ['#top .wc-top-right', '#convs', '#thread']) $(part).replaceChildren(); // nothing of the account stays in the page
  $('#prompt').value = '';
  $('#find').value = '';
  $('#app').hidden = true;
  renderSignIn();
}

// ---- sign-in ----------------------------------------------------------------------------------------------------
function renderSignIn(status = null, isError = false) {
  const box = $('#signin');
  if (!box) return;
  const left = state.leftText ? h('p', { id: 'signed-out', class: 'muted', role: 'status', text: state.leftText }) : null;
  $('#app').hidden = true;
  box.hidden = false;
  const g = state.gw;
  const head = h('div', { class: 'wc-si-head' }, mark(40), h('h1', { class: 'wc-si-title' }, 'IDYL ', h('em', { text: 'web chat' })));
  if (g.state !== 'verified') {
    const clock = g.state === 'failed' ? T.clockText(state.gateway.clockOff()) : null;
    box.replaceChildren(h('div', { class: 'wc-si-card card' }, head,
      h('div', { dataset: { gw: '' } }, gwChip()),
      clock ? h('p', { class: 'wc-err', role: 'alert', text: clock }) : null,
      g.state === 'failed' ? h('p', clock ? { class: 'muted' } : { class: 'wc-err', role: 'alert' }, T.gatewayCheckText(g.code), ' Nothing was sent.') : h('p', { class: 'muted', text: 'Checking the gateway’s hardware proof before anything is sent…' }),
      g.state === 'failed' ? h('button', { type: 'button', class: 'btn-ghost', onclick: verifyGateway, text: 'Check again' }) : null,
      left,
      h('p', { class: 'wc-si-label', text: T.WEB_LABEL })));
    return;
  }
  if (state.terms === undefined && !state.unsaid) { // not read yet, or it failed while somebody was signed in
    box.replaceChildren(h('div', { class: 'wc-si-card card' }, head,
      h('div', { dataset: { gw: '' } }, gwChip()),
      left,
      h('p', { class: 'muted', text: 'Getting the ways to sign in…' }),
      h('p', { class: 'wc-si-label', text: T.WEB_LABEL })));
    readSignIn().then(() => { if (!credential() && state.gw.state === 'verified') renderSignIn(status, isError); });
    return;
  }
  if (state.terms === undefined) { // nobody signs in without the sentence that may belong above the buttons
    box.replaceChildren(h('div', { class: 'wc-si-card card' }, head,
      h('div', { dataset: { gw: '' } }, gwChip()),
      left,
      h('p', { class: 'wc-err', role: 'alert', text: ['rate_limited', 'envelope_expired'].includes(state.unsaid) ? signInProblem(state.unsaid) : 'IDYL’s gateway did not answer. Try again in a moment.' }),
      h('button', { type: 'button', class: 'btn-ghost', onclick: verifyGateway, text: 'Try again' }),
      h('p', { class: 'wc-si-label', text: T.WEB_LABEL })));
    return;
  }
  const list = wallets();
  const google = googleOffered(state.config, state.methods, state.googleId);
  const email = state.methods.includes('email');
  const body = [];
  if (google) body.push(h('button', { type: 'button', id: 'google', class: 'wc-google', onclick: (ev) => leaveForGoogle(ev.currentTarget) }, googleMark(), 'Continue with Google'));
  if (email && !list.length) body.push(emailForm(google));
  if (state.methods.includes('wallet') && !list.length && (google || email)) body.push(h('p', { class: 'wc-fine', text: T.WALLET_ELSEWHERE }));
  else if (state.methods.includes('wallet')) {
    body.push(h('h2', { class: 'wc-si-h', text: google ? 'Or with a Solana wallet' : 'Sign in with a Solana wallet' }));
    if (list.length) body.push(h('div', { class: 'wc-si-wallets' }, list.map((w) => h('button', { type: 'button', class: 'btn-gold', onclick: (ev) => signInWallet(w, ev.currentTarget), text: `Sign in with ${w.name}` }))));
    else body.push(h('p', { class: 'muted', text: 'No Solana wallet was found in this browser. Open this page in the browser that has your wallet’s extension.' }));
    body.push(h('p', { class: 'wc-fine', text: T.WALLET_NOTE }));
  }
  if (email && list.length) body.push(emailForm(true));
  if (google && email) body.push(h('p', { class: 'wc-fine', text: T.GOOGLE_AND_EMAIL }));
  box.replaceChildren(h('div', { class: 'wc-si-card card' }, head,
    h('div', { dataset: { gw: '' } }, gwChip()),
    left,
    h('p', { class: 'wc-si-lede', text: 'Same account and balance as IDYL Desktop. Your messages are encrypted in this browser to IDYL’s verified gateway.' }),
    body.length ? signInTerms(state.terms) : null,
    h('p', { id: 'other-sign-in', class: 'muted', role: 'status', hidden: true }),
    ...body,
    body.length ? h('div', {}, h('label', { class: 'wc-keep' }, h('input', { type: 'checkbox', id: 'keep-signin', checked: keepSignIn(), disabled: !canKeep(), 'aria-describedby': 'keep-signin-note', onchange: (ev) => setKeepSignIn(ev.target.checked) }), ` ${T.KEEP_SIGNED_IN}`), h('p', { class: 'wc-fine', id: 'keep-signin-note', text: T.KEEP_SIGNED_IN_NOTE })) : null,
    status ? h('p', { class: isError ? 'wc-err' : 'muted', role: isError ? 'alert' : 'status', text: status }) : null,
    h('p', { class: 'wc-si-label' }, T.WEB_LABEL, ' ', h('button', { type: 'button', class: 'wc-link', onclick: openVerify, text: 'What this page checks' }))));
  offerOther();
}

async function signInWallet(w, btn) {
  if (btn) btn.disabled = true;
  state.signing = true;
  try {
    const s = await walletSignIn(state.gateway, w.wallet);
    state.session = saveSession(s);
    signedInUnderTerms(s.account_id, state.terms);
    await afterSignIn(s.created === true);
  } catch (e) {
    renderSignIn(e?.code ? signInProblem(e.code) : e?.message && !/^[a-z_]+$/.test(e.message) ? e.message : 'The wallet did not sign. Try again.', true);
  } finally { signedOrNot(); }
}
/** The way to sign in is over; another tab may have signed in meanwhile. */
function signedOrNot() {
  state.signing = false;
  followSignIn();
}

/** To Google's page; this one is left. */
async function leaveForGoogle(btn) {
  btn.disabled = true;
  try {
    await goToGoogle({ gateway: state.gateway, config: state.config, clientId: state.googleId, terms: state.terms });
  } catch (e) {
    renderSignIn(e?.google ? T.GOOGLE_TEXT[e.google] : signInProblem(e?.code), true);
  }
}

/** Back from Google with its answer for this tab. */
async function signInGoogle({ token, k, terms }) {
  state.signing = true;
  $('#signin').replaceChildren(h('div', { class: 'wc-si-card card' }, h('div', { dataset: { gw: '' } }, gwChip()), h('p', { class: 'muted', role: 'status', text: 'Signing you in with Google…' })));
  try {
    const s = await state.gateway.op('login.google.verify', { id_token: token, k });
    state.session = saveSession(s);
    signedInUnderTerms(s.account_id, terms);
    await afterSignIn(s.created === true);
  } catch (e) {
    renderSignIn(e?.code === 'auth_failed' ? T.GOOGLE_TEXT.refused : e?.code === 'internal' ? T.GOOGLE_TEXT.away : signInProblem(e?.code), true);
  } finally { signedOrNot(); }
}

/** Google's own mark, as its rules for sign-in buttons ask. */
function googleMark() {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 48 48');
  svg.setAttribute('aria-hidden', 'true');
  for (const [fill, d] of [
    ['#EA4335', 'M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z'],
    ['#4285F4', 'M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z'],
    ['#FBBC05', 'M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z'],
    ['#34A853', 'M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z'],
  ]) {
    const p = document.createElementNS(ns, 'path');
    p.setAttribute('fill', fill);
    p.setAttribute('d', d);
    svg.append(p);
  }
  return svg;
}

function emailForm(second) {
  const email = h('input', { type: 'email', required: true, autocomplete: 'email', placeholder: 'you@example.com', 'aria-label': 'Email address' });
  const code = h('input', { type: 'text', inputmode: 'numeric', autocomplete: 'one-time-code', placeholder: 'Code', 'aria-label': 'Code from the email', hidden: true });
  const go = h('button', { type: 'submit', class: 'btn-ghost', text: 'Email me a code' });
  let sent = false;
  return h('form', { class: 'wc-si-email', onsubmit: async (ev) => {
    ev.preventDefault();
    go.disabled = true;
    try {
      if (!sent) {
        await state.gateway.op('login.email.start', { email: email.value.trim() });
        sent = true;
        code.hidden = false;
        email.readOnly = true;
        go.textContent = 'Sign in';
        code.focus();
      } else {
        state.signing = true;
        const s = await state.gateway.op('login.email.verify', { email: email.value.trim(), code: code.value.trim() });
        state.session = saveSession(s);
        signedInUnderTerms(s.account_id, state.terms);
        await afterSignIn(s.created === true);
      }
    } catch (e) {
      renderSignIn(signInProblem(e?.code), true);
    } finally { go.disabled = false; if (state.signing) signedOrNot(); }
  } }, h('h2', { class: 'wc-si-h', text: second ? 'Or with email' : 'Sign in with email' }), email, code, go);
}

// ---- conversations ----------------------------------------------------------------------------------------------
function renderSide() {
  if (!state.convs.length) $('#find').value = ''; // also after signing out
  $('#find').hidden = !state.convs.length;
  $('#new-temporary').hidden = !state.history.persistent; // without a history every one is
  $('#new-temporary').setAttribute('aria-pressed', String(isTemporary()));
  renderConvs();
  const kept = state.history.persistent;
  $('#convs-foot').replaceChildren(
    h('span', { title: kept ? T.HISTORY_NOTE : null, text: kept ? T.KEPT_HERE : T.NOT_KEPT }),
    state.convs.length ? h('button', { type: 'button', id: 'delete-all', title: 'Delete every conversation kept in this browser', onclick: deleteAll }, state.icon('trash'), 'Delete all') : '');
}

/** The list: every conversation, or those in which every word of the search stands. */
function renderConvs() {
  const at = menu?.el.contains(document.activeElement) ? menu.opener : document.activeElement;
  const { renaming } = state;
  const { selectionStart: a, selectionEnd: b } = renaming?.el ?? {};
  const typing = renaming && at === renaming.el;
  const focused = !typing && at?.closest('.wc-row')?.dataset.conv;
  const button = at?.classList.contains('wc-more') ? '.wc-more' : '.wc-conv';
  closeMenu();
  const rows = findIn(state.convs, $('#find').value);
  state.renaming = null; // the field leaves the page for a moment: that does not end it
  $('#convs').replaceChildren(...rows.map((x) => rowEl(x, renaming)), ...(rows.length || !state.convs.length ? [] : [h('p', { class: 'wc-none', text: 'Nothing found' })]));
  if (renaming?.el.isConnected) state.renaming = renaming;
  if (typing && state.renaming) { renaming.el.focus({ preventScroll: true }); renaming.el.setSelectionRange(a, b); }
  if (focused) document.querySelector(`.wc-row[data-conv="${focused}"] ${button}`)?.focus();
}
function rowEl({ conv: c, at }, renaming) {
  const on = state.conv?.id === c.id;
  const cls = `wc-row${on ? ' is-on' : ''}${c.pinnedAt ? ' is-pinned' : ''}${c.temporary ? ' is-temporary' : ''}`;
  if (renaming?.id === c.id) return h('div', { class: `${cls} is-renaming`, dataset: { conv: c.id } }, renaming.el);
  return h('div', { class: cls, dataset: { conv: c.id } },
    h('button', { type: 'button', class: 'wc-conv', onclick: () => openFound(c.id, at), title: c.temporary ? `${c.title}\n${T.TEMPORARY.text}` : c.title, 'aria-current': on ? 'true' : null }, c.pinnedAt ? [state.icon('pin'), h('span', { class: 'sr', text: 'Pinned: ' })] : null, c.temporary ? h('span', { class: 'sr', text: 'Temporary: ' }) : null, c.title,
      at && h('small', { class: 'wc-hit' }, at.before, h('mark', { text: at.hit }), at.after)),
    h('button', { type: 'button', class: 'wc-more', title: 'More', 'aria-label': `More: ${c.title}`, 'aria-haspopup': 'menu', 'aria-expanded': 'false', onclick: (ev) => convMenu(c, ev.currentTarget) }, state.icon('more')));
}

/** Enter opens the first one that was found; Escape empties the field. */
function findKeys(ev) {
  if (ev.isComposing) return;
  if (ev.key === 'Enter') document.querySelector('#convs .wc-conv')?.click();
  else if (ev.key === 'Escape' && ev.target.value) { ev.preventDefault(); ev.target.value = ''; renderConvs(); }
}
// On a phone the list lies above the conversation, in one row; while someone searches it is open. Not closed at once: a tap on a row must still meet it.
function foundOut() { if (document.activeElement !== $('#find') && !$('#find').value) $('#side-chat').classList.remove('is-finding'); }
/** at: where the words of the search stand (find.js), null: only the conversation. */
async function openFound(id, at) {
  if (!await openConv(id, at?.id)) return;
  if (globalThis.matchMedia('(max-width: 760px)').matches && $('#side-chat').classList.contains('is-finding')) { $('#find').value = ''; $('#find').blur(); foundOut(); renderConvs(); }
  const el = at && document.querySelector(`#thread [data-id="${at.id}"]`);
  if (!el) return;
  const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  let place = el;
  while (walk.nextNode()) {
    const i = small(walk.currentNode.data).indexOf(at.word);
    if (i < 0 || !walk.currentNode.parentElement.checkVisibility?.()) continue;
    place = document.createRange();
    place.setStart(walk.currentNode, i);
    place.setEnd(walk.currentNode, i + at.word.length);
    break;
  }
  const t = $('#thread');
  following = false;
  t.scrollTop += place.getBoundingClientRect().top - t.getBoundingClientRect().top - t.clientHeight / 3;
}

/** Another name for a conversation, written in its row. Enter or a click elsewhere keeps it, Escape does not; an empty one changes nothing. */
function renameConv(c) {
  let up = null; // resolves when the click that takes the focus away is over: until then the rows stay the same, or it would meet none
  const off = new AbortController();
  globalThis.addEventListener('pointerdown', (ev) => {
    if (ev.target !== el) up = new Promise((over) => { for (const type of ['pointerup', 'pointercancel']) globalThis.addEventListener(type, () => { up = null; setTimeout(over); }, { capture: true, once: true, signal: off.signal }); });
  }, { capture: true, signal: off.signal });
  const end = (yes) => renamed(c, el, yes, up).finally(() => off.abort());
  const el = h('input', { class: 'wc-rename', type: 'text', value: c.title, 'aria-label': 'Name of the conversation', autocomplete: 'off', onblur: () => end(true), onkeydown: (ev) => {
    if (ev.isComposing || (ev.key !== 'Enter' && ev.key !== 'Escape')) return;
    ev.preventDefault();
    end(ev.key === 'Enter');
  } });
  state.renaming = { id: c.id, el };
  renderConvs();
  el.focus();
  el.select();
}
async function renamed(c, el, yes, up) {
  if (state.renaming?.el !== el) return; // over already
  const { session } = state;
  const byKey = document.activeElement === el;
  state.renaming = null;
  const title = el.value.replace(/\s+/g, ' ').trim();
  if (yes && title && title !== c.title) {
    try {
      // only the name changes: another tab may have kept newer messages
      if (await state.history.update(c.id, (old) => ({ ...old, title }))) { if (state.conv?.id === c.id) state.conv.title = title; } else notice(T.DELETED_ELSEWHERE);
      const convs = await state.history.list(session.account_id);
      if (state.session !== session) return; // signed out meanwhile
      state.convs = convs;
    } catch { notice(T.NOT_SAVED); }
  }
  await up;
  if (state.session !== session) return;
  renderSide();
  if (byKey) document.querySelector(`.wc-row[data-conv="${c.id}"] .wc-conv`)?.focus();
}

// The menu of one conversation: rename, pin, download or delete. Closed by a choice, a click elsewhere, Escape, Tab, scrolling the list, a new width or leaving the chat.
let menu = null;
function closeMenu(refocus = false) {
  if (!menu) return;
  const { el, opener, off } = menu;
  menu = null;
  off.abort();
  el.remove();
  opener.setAttribute('aria-expanded', 'false');
  if (refocus) opener.focus();
}

const convMenu = (c, opener) => openMenu(opener, c.title, [['rename-conv', 'rename', 'Rename', renameConv], ['pin-conv', 'pin', c.pinnedAt ? 'Unpin' : 'Pin', togglePin], ['download-conv', 'download', 'Download', downloadConv], ['delete-conv', 'trash', 'Delete', deleteConv]].map(([id, icon, name, fn]) => [id, icon, name, () => fn(c)]));

/** items: [id, icon, name, fn], id and icon may be null. holder: what the menu hangs on, in a list that scrolls; without it the menu stands still, and scrolling closes it. */
function openMenu(opener, label, items, holder = null) {
  const again = menu?.opener === opener;
  closeMenu();
  if (again) return;
  const el = h('div', { class: `wc-menu${holder ? ' is-in' : ''}`, role: 'menu', 'aria-label': label }, items.map(([id, icon, name, fn]) => h('button', { type: 'button', role: 'menuitem', id, onclick: () => { closeMenu(true); fn(); } }, icon ? state.icon(icon) : null, name)));
  (holder ?? $('#side-chat')).append(el);
  const at = opener.getBoundingClientRect();
  const { innerWidth: w, innerHeight: hh } = globalThis;
  const { left: x, top: y } = holder?.getBoundingClientRect() ?? { left: 0, top: 0 };
  const above = holder ? at.top - 4 - el.offsetHeight > $('#thread').getBoundingClientRect().top : at.bottom + 4 + el.offsetHeight > hh - 8;
  el.style.left = `${Math.max(8, Math.min(at.left, w - el.offsetWidth - 8)) - x}px`;
  el.style.top = `${(above ? at.top - 4 - el.offsetHeight : at.bottom + 4) - y}px`;
  opener.setAttribute('aria-expanded', 'true');
  const off = new AbortController();
  const on = (type, fn) => globalThis.addEventListener(type, fn, { capture: true, signal: off.signal });
  menu = { el, opener, off };
  on('pointerdown', (ev) => { if (!el.contains(ev.target) && !opener.contains(ev.target)) closeMenu(); });
  if (!holder) on('scroll', (ev) => { if (ev.target.contains(opener)) closeMenu(); }); // not the thread, which scrolls by itself while an answer comes in
  on('resize', () => { if (globalThis.innerWidth !== w) closeMenu(); }); // a phone's keyboard going away changes only the height
  on('keydown', (ev) => {
    if (!el.isConnected) return closeMenu(); // the answer was drawn anew
    const items = [...el.children];
    const i = items.indexOf(document.activeElement);
    if (ev.key === 'Escape' || ev.key === 'Tab') { ev.preventDefault(); closeMenu(true); } else if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') { ev.preventDefault(); items[(i + 1) % items.length].focus(); }
  });
  el.firstChild.focus({ preventScroll: true });
}

async function togglePin(conv) {
  const { session } = state;
  const pinnedAt = conv.pinnedAt ? undefined : Date.now();
  let convs;
  try {
    // only the pin changes: another tab may have kept newer messages
    if (await state.history.update(conv.id, (old) => ({ ...old, pinnedAt }))) { if (state.conv?.id === conv.id) state.conv.pinnedAt = pinnedAt; } else notice(T.DELETED_ELSEWHERE);
    convs = await state.history.list(session.account_id);
  } catch { return notice(T.NOT_SAVED); }
  if (state.session !== session) return; // signed out meanwhile
  state.convs = convs;
  renderSide();
}

/** The conversation as one file, made here (export.js). The open one as it stands on the screen. */
async function downloadConv({ id }) {
  const { session } = state;
  const open = state.conv?.id === id ? state.conv : null;
  let conv;
  let pictures;
  try {
    conv = open ?? await state.history.get(id);
    pictures = new Map([...(open ? state.seen : []), ...(await state.pictures.of(id)).map((p) => [p.id, p])]);
  } catch { return notice(T.NOT_READ_HERE); }
  if (state.session !== session) return; // signed out meanwhile
  if (!conv) return notice(T.DELETED_ELSEWHERE);
  const nameOf = (m) => { const o = simpleModels() ? null : state.offerings.find((x) => x.id === m.offering); return o ? modelName(o) : null; };
  const files = new Map();
  for (const f of conv.messages.flatMap(madeFiles)) try { files.set(f.id, await madeFile(f, { letter: letter(), pdf: pdfOf })); } catch { /* its name stands there */ }
  if (state.session !== session) return;
  const { name, type, data } = conversationFile(conv, { pictures, files, nameOf });
  downloadFile(name, data, type);
}

/** The paper where this browser is at home. */
const letter = () => /-(?:US|CA|MX)$/i.test(globalThis.navigator.language);
/** R-MF2: made from what the model wrote, at each download. */
async function saveFile(file) {
  try {
    const { name, type, data } = await madeFile(file, { letter: letter(), pdf: pdfOf });
    downloadFile(name, data, type);
  } catch { notice(T.FILE_FAILED); }
}
/** R-MF6: what an answer says, named after its heading or the conversation. */
const saveAnswer = (text, ending) => saveFile({ name: `${fileTitle(titleIn(text) ?? state.conv?.title ?? '')}.${ending}`, content: text });
const titleIn = (text) => { const b = parse(text).find((x) => x.type === 'heading'); return b ? plainText(inline(b.text)) : null; };
/** R-MF5: a table of an answer, as it is parsed (markdown.js). */
function saveTable(b, ending) {
  const rows = tableRows(b);
  const name = `${fileTitle(rows[0].filter(Boolean).slice(0, 3).join(' ') || state.conv?.title || '')}.${ending}`;
  if (ending === 'csv') downloadFile(name, csvText(rows), 'text/csv;charset=utf-8');
  else downloadFile(name, workbook([{ name: null, rows }]), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
}

async function deleteConv(conv) {
  const { session } = state;
  const open = () => state.conv?.id === conv.id;
  if (state.abort && open()) return notice(T.STILL_ANSWERING); // it would be saved again when it ends
  if (!globalThis.confirm(`Delete “${conv.title}” from this browser? This cannot be undone.`)) return;
  let convs;
  try {
    await state.history.remove(conv.id);
    await state.pictures.removeOf(conv.id);
    await state.files.removeOf(conv.id);
    convs = await state.history.list(session.account_id);
  } catch { return notice(T.NOT_SAVED); }
  if (state.session !== session) return; // signed out meanwhile
  state.convs = convs;
  if (!open()) return renderSide();
  await openConv(null);
  $('#prompt').focus();
}

let opening = 0; // the click (its number in `acts`) whose conversation is still being read: until it is there, nothing is sent, since the one before it is still in place (R-O3)
/** to: a message that must be on the shown line; temporary: a new one is not kept. → true: it is open */
async function openConv(id, to = null, { temporary = false } = {}) {
  if (state.abort) return notice(T.STILL_ANSWERING);
  const { session } = state;
  const at = act();
  // Before the conversation is read: an answer that ends in between is then in it. A new chat waits for nothing: what is sent at once goes into it.
  let held = null;
  let conv = null;
  let shown = new Map();
  let gone = new Set();
  opening = id ? at : 0;
  try {
    if (id) [held, conv] = [await answersHeld(), await state.history.get(id)];
    if (conv && to) showMessage(conv, to);
    if (conv) [shown, gone] = [await readShown(conv.messages, shown), await goneOf(conv.messages)];
  } finally { if (opening === at) opening = 0; }
  if (state.session !== session || state.abort || at !== acts) return; // signed out, something was sent, or another one opened meanwhile
  act();
  if (state.conv?.id !== id) state.seen.clear();
  state.conv = conv;
  state.newTemporary = !conv && Boolean(temporary);
  leaveEditor();
  const left = conv?.messages.filter((m) => state.unsent.has(m.id)).at(-1);
  if (left) openEditor(left);
  if (state.asks?.again) state.asks = null; // it was about a message of the other one
  state.trialRefused = null;
  state.shown = shown;
  state.gone = gone;
  if (conv) state.kept.add(conv.id);
  if (conv) othersAnswers(conv, conv.messages, held);
  if (state.conv) {
    takeConvModel(state.conv);
    state.pref.effort = state.conv.effort ?? null; // null = Auto: never the last conversation's effort
  } else Object.assign(state.pref, freshModel(), { pickedIn: null });
  following = true;
  renderSide();
  renderThread();
  renderComposer();
  return true;
}
/**
 * What a new conversation begins with (R-FC1): the model the person picked last, else the first choice, which is private. Never the model of the
 * conversation that was open, one that is no longer sold, or one that Simple does not show.
 */
function freshModel() {
  const { last } = state.pref;
  if (!state.catalogRead && !state.offerings.length) return last ?? { offering: null, open: false };
  const simple = state.supportsSimple && state.modelView === 'simple';
  const offering = goesOnAs(last?.offering);
  const sold = state.offerings.some((o) => o.id === offering && isOpen(o) === last.open && (!simple || simpleName(o))) || (offering && !simple && isPictureModel(offering));
  return sold ? { offering, open: last.open } : { offering: initialModel(state.offerings) ?? firstOf(false), open: false };
}
/** The conversation's model; gone from the list: the one picked now, or the first one, of the same kind (R-O3). It is not a pick: a new chat does not take it over. */
function takeConvModel(conv) {
  const { pref } = state;
  const open = conv.open === true;
  const id = goesOnAs(conv.offering);
  if (state.supportsSimple || !state.catalogRead || isPictureModel(id) || state.offerings.some((o) => o.id === id && isOpen(o) === open)) pref.offering = id;
  else if (pref.open !== open) pref.offering = firstOf(open);
  pref.open = open;
  pref.pickedIn = null;
}

/** Reads the pictures a person sent in these messages into `have`, those that are not in it yet; null: not kept here any more (R-V10). → have */
async function readShown(messages, have) {
  for (const p of shownIn(messages)) {
    if (have.has(p.id)) continue;
    const r = await state.pictures.get(p.id).catch(() => null);
    have.set(p.id, r ? keptPicture(r.type, r.bytes) : null);
  }
  return have;
}

/** The files of these messages that are not kept here any more. */
const goneOf = async (messages) => new Set((await state.files.missing(filesIn(messages))).map((f) => f.id));
/** For the open conversation; another may be opened meanwhile. */
async function readGone(conv) {
  const gone = await goneOf(conv.messages);
  if (state.conv === conv) state.gone = gone;
}

function newConv(text) {
  const now = Date.now();
  const id = globalThis.crypto.randomUUID();
  if (state.newTemporary) state.temporary.add(id);
  return { id, ...(state.newTemporary ? { temporary: true } : {}), accountId: state.session.account_id, title: titleOf(text), createdAt: now, updatedAt: now, offering: state.pref.offering, effort: state.pref.effort, capMicro: state.pref.cap, messages: [], ...(state.pref.textOnly ? { textOnly: state.pref.textOnly } : {}) };
}

// An answer kept while it is still coming in: the tab that writes it holds a lock of its name until it is kept whole. A closed page lets go of it.
const LOCK = 'idyl-answer-';
const holding = new Map(); // message id → { there, letGo }
/** Resolves when the lock is there (or the browser has none). */
function holdAnswer(id) {
  if (!globalThis.navigator.locks) return Promise.resolve();
  if (!holding.has(id)) {
    const h = {};
    const done = new Promise((resolve) => { h.letGo = resolve; });
    h.there = new Promise((there) => { globalThis.navigator.locks.request(LOCK + id, () => { there(); return done; }).catch(there); });
    holding.set(id, h);
  }
  return holding.get(id).there;
}
function releaseAnswer(id) { holding.get(id)?.letGo(); holding.delete(id); }
/** (message) → whether a tab is writing it now. Without locks: whether it is recent. */
async function answersHeld() {
  const all = await globalThis.navigator.locks?.query().catch(() => null);
  const names = all && new Set(all.held.map((l) => l.name));
  return (m) => (names ? names.has(LOCK + m.id) : Date.now() - m.at < 10 * 60_000);
}
let elsewhereTimer = null;
/** Answers among these that this tab is not writing: another tab does (looked at again until it is done), or the page was closed and it was cut off. */
function othersAnswers(conv, messages, isHeld) {
  clearTimeout(elsewhereTimer);
  state.elsewhere.clear();
  for (const m of messages) {
    if (!m.pending) continue;
    if (isHeld(m)) { state.elsewhere.add(m.id); continue; }
    Object.assign(m, { pending: false, error: 'cut', label: 'cut' });
    for (const p of m.pictures ?? []) if (p.state === 'making') Object.assign(p, { state: 'failed', unsure: true });
    for (const s of m.searches ?? []) if (s.state === 'searching') Object.assign(s, { state: 'failed', error: 'lost', unsure: true });
    for (const r of m.reads ?? []) if (r.state === 'reading') Object.assign(r, { state: 'failed', error: 'lost' });
  }
  if (state.elsewhere.size) elsewhereTimer = setTimeout(() => readOthers(conv).catch(() => { /* the next opening */ }), 1000);
}
async function readOthers(conv) {
  const isHeld = await answersHeld();
  const kept = await state.history.get(conv.id);
  if (state.conv !== conv) return;
  if (state.abort) { elsewhereTimer = setTimeout(() => readOthers(conv).catch(() => {}), 1000); return; } // merged when this tab's answer is kept
  const before = state.elsewhere.size;
  if (kept) Object.assign(conv, merged(kept, conv));
  else { // taken back or deleted there
    conv.messages = conv.messages.filter((m) => !m.pending);
    notice(T.DELETED_ELSEWHERE);
  }
  othersAnswers(conv, conv.messages, isHeld);
  if (kept) { await readShown(conv.messages, state.shown); await readGone(conv); } // what the other tab sent
  if (state.conv === conv && state.elsewhere.size !== before) renderThread();
}
/** The conversation as this tab has it, with what another tab wrote. */
function merged(kept, conv) {
  const spent = kept.taskId === conv.taskId ? { taskSpent: Math.max(kept.taskSpent || 0, conv.taskSpent || 0) } : {};
  return { ...conv, ...spent, drawn: laterOf(kept.drawn, conv.drawn), title: kept.title, pinnedAt: kept.pinnedAt, ...mergeWays(kept, conv, state) };
}

/** Keeps the conversation. One that was kept before is only changed, never brought back after a delete in another tab. */
async function keep(conv) {
  conv.updatedAt = Date.now();
  if (!state.kept.has(conv.id)) {
    await state.history.put(conv);
    state.kept.add(conv.id);
    return true;
  }
  const isHeld = await answersHeld();
  let next = null;
  let { turned } = state;
  if (await state.history.update(conv.id, (old) => { ({ turned } = state); return (next = merged(old, conv)); }) === null) return false;
  conv.title = next.title;
  conv.pinnedAt = next.pinnedAt;
  conv.drawn = laterOf(next.drawn, conv.drawn);
  if (conv.taskId === next.taskId) conv.taskSpent = Math.max(conv.taskSpent || 0, next.taskSpent || 0);
  if (turned !== state.turned) return true; // another version was put in place meanwhile: the next keeping brings what the other tab wrote
  // What came from the other tab is shown and sent along from here on. Messages this tab added while it was being kept stay.
  const here = new Set(everyMessage(next).map((m) => m.id));
  conv.messages = [...next.messages, ...conv.messages.filter((m) => state.wrote.has(m.id) && !state.dropped.has(m.id) && !here.has(m.id))];
  conv.aside = next.aside;
  if (state.conv === conv) othersAnswers(conv, conv.messages.filter((m) => !state.wrote.has(m.id)), isHeld);
  return true;
}

/** quiet: there is something else to say already. A browser that takes nothing any more never holds up the page. */
async function save(conv, { quiet = false } = {}) {
  const { session } = state;
  let convs = null;
  try {
    if (!await keep(conv)) {
      notice(T.DELETED_ELSEWHERE);
      if (shownIn(conv.messages).length) await state.pictures.removeOf(conv.id).catch(() => { /* the next start */ });
      if (filesIn(conv.messages).length) await state.files.removeOf(conv.id).catch(() => { /* the next start */ });
    }
    convs = await state.history.list(session.account_id);
  } catch { if (!quiet && state.session === session) notice(T.NOT_SAVED); }
  if (state.session !== session) return; // signed out meanwhile
  if (convs) state.convs = convs;
  renderSide();
}

/** Shows another version of a message or an answer, with what came after it. The place on the screen stays. */
async function turnTo(from, id, way) {
  if (state.abort) return notice(T.STILL_ANSWERING);
  const { conv, session } = state;
  const elOf = (m) => document.querySelector(`#thread [data-id="${m}"]`);
  const top = elOf(from).getBoundingClientRect().top;
  if (!showWay(conv, id)) return;
  state.turned++;
  act();
  if (state.asks?.again) state.asks = null;
  const [isHeld] = [await answersHeld(), await readShown(conv.messages, state.shown), await readGone(conv)];
  if (state.conv !== conv || state.abort) return;
  othersAnswers(conv, conv.messages.filter((m) => !state.wrote.has(m.id)), isHeld);
  following = false;
  renderThread();
  renderComposer();
  const el = elOf(id);
  if (el) {
    $('#thread').scrollTop += el.getBoundingClientRect().top - top;
    el.querySelector(`.wc-ways [data-act=${way}]:not(:disabled), .wc-ways .wc-act:not(:disabled)`)?.focus({ preventScroll: true });
  }
  // Only the place among the versions changes: the conversation does not move up in the list.
  try {
    if (await state.history.update(conv.id, (old) => ({ ...merged(old, conv), updatedAt: old.updatedAt })) === null) notice(T.DELETED_ELSEWHERE);
    const convs = await state.history.list(session.account_id);
    if (state.session === session) state.convs = convs;
  } catch { notice(T.NOT_SAVED); }
}

/** The same message once more, with the model chosen now. */
function answerAgain(asked) {
  if (state.abort) return notice(T.STILL_ANSWERING);
  send({ from: asked.id });
}
function openEditor(m) {
  const was = onlyPicture(m) ? '' : m.content;
  state.editing = { id: m.id, was, text: state.unsent.get(m.id) ?? was };
}
/** Something else is opened: the words in the editor wait. */
function leaveEditor() {
  const { editing } = state;
  if (editing && editing.text !== editing.was) state.unsent.set(editing.id, editing.text); else state.unsent.delete(editing?.id);
  state.editing = null;
}
/** null: no change after all. */
function editMessage(m) {
  if (state.abort) return notice(T.STILL_ANSWERING);
  touched();
  const was = state.editing?.id ?? null;
  leaveEditor();
  if (m) openEditor(m); else state.unsent.delete(was);
  if (state.asks?.again) state.asks = null; // the price was asked for a change that is given up, or for another place
  renderThread();
  renderComposer();
  if (m) return document.querySelector('.wc-edit textarea').focus();
  document.querySelector(`#thread [data-id="${was}"] [data-act=edit]`)?.focus({ preventScroll: true });
}

async function deleteAll() {
  if (state.abort) return notice(T.STILL_ANSWERING); // it would be saved again when it ends
  if (!globalThis.confirm('Delete every conversation kept in this browser? This cannot be undone.')) return;
  try { await state.history.clear(); await state.pictures.clear(); await state.files.clear(); } catch { return notice(T.NOT_SAVED); }
  state.convs = [];
  await openConv(null);
  state.unsent.clear();
  if (!$('#view-chat').hidden) $('#prompt').focus();
}

// ---- thread -----------------------------------------------------------------------------------------------------
// R-FC5. The card belongs to the conversation. Balance refreshes never rebuild a streaming answer.
function renderTrial() {
  const thread = $('#thread');
  const old = $('#trial-card');
  const off = picked();
  const trial = state.account?.trial;
  const card = trialCard(trial, {
    refused: state.trialRefused === off?.id,
    eligible: !off || trialModel(off, trial),
    picture: off?.kind === 'picture',
  });
  if (!card || state.abort) { old?.remove(); return; }
  const [title, detail] = card;
  const topup = state.topup !== false && state.topup !== 'paused';
  const key = title + detail + topup;
  if (old?.dataset.key === key) return;
  old?.remove();
  const empty = thread.querySelector('.wc-empty');
  const next = h('section', { id: 'trial-card', class: 'wc-trial-card', role: 'status', dataset: { key } },
    h('div', {}, h('strong', { text: title }), h('p', { text: detail })),
    trial.state === 'busy' ? h('button', { class: 'btn-ghost btn-sm', type: 'button', onclick: () => refreshAccount({ told: true }), text: 'Refresh' })
      : h('a', { class: 'btn-gold btn-sm', href: '#billing', text: topup ? 'Top up' : 'Billing' }));
  if (empty) thread.prepend(next);
  else thread.append(next);
  if (following && state.conv?.messages.length) toEnd();
}

function renderThread() {
  const t = $('#thread');
  const conv = state.conv;
  keepLarge((id) => conv?.messages.some((m) => [...(m.pictures ?? []), ...(m.shown ?? [])].some((p) => p.id === id)));
  if (!conv || !conv.messages.length) {
    const { open } = state.pref;
    t.replaceChildren(h('div', { class: 'wc-empty', dataset: { open } },
      state.newTemporary ? h('p', { id: 'temporary', class: 'wc-temporary' }, h('strong', { text: T.TEMPORARY.title }), T.TEMPORARY.text) : null,
      open ? h('h2', { class: 'wc-empty-title', text: T.OPEN_EMPTY.title }) : h('h2', { class: 'wc-empty-title' }, 'Private chat, ', h('em', { text: 'sealed' }), ' to a verified gateway.'),
      h('p', { class: 'muted', text: open ? T.OPEN_EMPTY.text : T.EMPTY_TEXT }),
      direct() ? h('p', { class: 'muted', id: 'picture-empty', text: T.PICTURE_EMPTY }) : h('div', { class: 'wc-examples' }, T.EXAMPLE_PROMPTS.map((p) => h('button', { type: 'button', class: 'wc-example', onclick: () => { const ta = $('#prompt'); ta.value = p; ta.focus(); }, text: p })))));
    renderTrial();
    return;
  }
  const open = new Set([...t.querySelectorAll('.wc-think[open]')].map((el) => el.closest('[data-id]').dataset.id)); // stays as the reader left it
  const at = t.scrollTop;
  const editor = document.activeElement?.closest('.wc-edit') ? document.activeElement : null;
  const { selectionStart: a, selectionEnd: b } = editor ?? {};
  t.replaceChildren(...conv.messages.map((m) => messageEl(m, open.has(m.id))));
  const now = editor && t.querySelector('.wc-edit textarea');
  if (now) { now.focus({ preventScroll: true }); if (a !== undefined) now.setSelectionRange(a, b); }
  renderTrial();
  if (following) toEnd(true); else t.scrollTop = at;
}

// The list stays at its end, also when it gets smaller (keyboard, a longer text in the box), until the person scrolls up in it.
let following = true;
/** all: on a very low window the page around the list scrolls too (web-chat.css). */
function toEnd(all = false) {
  if ($('#view-chat').hidden) return;
  for (const s of all ? ['#thread', '.wc-main', '.wc-app'] : ['#thread']) { const el = $(s); if (el) el.scrollTop = el.scrollHeight; }
}
function watchThread() {
  const t = $('#thread');
  t.addEventListener('scroll', () => { following = t.scrollHeight - t.scrollTop - t.clientHeight < 40; }, { passive: true });
  new ResizeObserver(() => {
    if (!t.clientHeight) return; // another section is open
    t.style.setProperty('--thread-h', `${t.clientHeight}px`); // a picture and the row below it fit into the list
    if (following && state.conv) toEnd(true);
  }).observe(t);
}

const seconds = (ms) => { const s = Math.max(0, Math.round(ms / 1000)); return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`; };
/** What a pending answer is doing now, with the time it has taken. */
const making = (m) => m.pictures?.find((p) => p.state === 'making');
const pendingWord = (m) => (m.choosing ? T.CHOOSING : searching(m) ? T.SEARCHING(searching(m).query) : reading(m).length ? T.READING_PAGES(reading(m).map((r) => siteOf(r.url))) : m.looking ? m.looking : m.writing ? T.WRITING_FILE(m.writing.name) : m.content.trim() ? 'Answering' : m.thinking ? 'Thinking' : 'Waiting for the model');
const pendingTime = (m) => (m.choosing ? '' : searching(m) || reading(m).length || m.looking || m.writing ? ` ${seconds(Date.now() - ((searching(m) ?? reading(m)[0])?.startedAt ?? m.lookingFrom ?? m.writing.from))}` : m.content.trim() ? '' : ` ${seconds(Date.now() - (m.thinkingFrom ?? m.at))}`);
const pendingEl = (m) => h('span', { class: 'wc-pending', 'aria-live': 'off' }, h('span', {}, h('span', { class: 'wc-doing', text: pendingWord(m) }), h('span', { class: 'wc-dots', text: '...' }), h('span', { class: 'wc-time tnum', text: pendingTime(m) })));
const thoughtText = (m) => (m.pending && !m.content.trim() ? 'Thinking' : m.thinkingMs >= 1000 ? `Thought for ${seconds(m.thinkingMs)}` : 'Thinking');

/** The model's thinking: open while it thinks, closed once the answer starts. */
function thinkingEl(m, open) {
  return h('details', { class: 'wc-think', open, 'aria-live': 'off' }, h('summary', { text: thoughtText(m) }), h('div', { class: 'wc-think-text', tabindex: '0', role: 'group', 'aria-label': 'The model’s thinking', text: m.thinking }));
}

function messageEl(m, open = false) {
  const versions = versionsAt(state.conv, m);
  const ways = versions && !m.pending ? waysEl(versions, (id, way) => turnTo(m.id, id, way)) : null;
  if (m.role === 'user') {
    const editing = state.editing?.id === m.id ? state.editing : null;
    return h('div', { class: `chat-msg is-user${editing ? ' is-editing' : ''}`, dataset: { id: m.id } }, m.shown?.length ? large(shownEl(m, state.shown, goingOn())) : null, m.files?.length ? filesEl(m, state.gone) : null,
      editing ? editorEl(editing, { alone: Boolean(m.shown?.length || m.files?.length), typed: touched, cancel: () => editMessage(null), send: () => (state.abort ? notice(T.STILL_ANSWERING) : send({ from: m.id, text: editing.text })) })
        : [onlyPicture(m) || !m.content ? null : h('div', { class: 'chat-text', text: m.content }), h('div', { class: 'wc-own' }, ways, editButton(() => editMessage(m)))]);
  }
  const cls = ['chat-msg', 'is-assistant', m.pending ? 'is-pending' : '', m.label ? `is-${m.label}` : '', m.error ? 'is-error' : ''].join(' ');
  // The last piece is always there: the answer goes on in it.
  const view = viewOf(m); // what it wrote between its looks into files stands folded with them
  const body = pieces(view).map(({ text, picture, search, read, made }, i, all) => [text.trim() ? markdownEl(document, text, { writing: m.pending && i === all.length - 1 }) : picture || search || read || made ? null : h('div', { class: 'chat-text' }), picture ? pictureEl(picture, m.direct) : search ? searchEl(search) : read ? readEl(read) : made ? fileEl(made, state.icon, saveFile) : null]);
  const foot = [];
  if (!m.pending && view.content.trim()) foot.push(copyAnswer(view.content), menuButton(T.SAVE, (button, holder) => openMenu(button, T.SAVE, T.SAVE_ANSWER.map(([ending, name]) => [null, null, name, () => saveAnswer(view.content, ending)]), holder)));
  const asked = m === state.conv?.messages.at(-1) ? state.conv.messages.at(-2) : null;
  // Under a picture stands "Again". While the message above is being changed the screen shows words that it would not ask: then it is not there.
  if (!m.pending && asked?.role === 'user' && state.editing?.id !== asked.id && !(m.direct && m.pictures?.some((p) => p.state === 'done'))) foot.push(againButton(() => answerAgain(asked)));
  if (ways) foot.push(ways);
  if (m.pending && state.elsewhere.has(m.id)) foot.push(h('span', { class: 'muted', text: T.OTHER_TAB }));
  else if (m.pending && !making(m)) foot.push(pendingEl(view)); // a picture's own row says it
  if (m.label === 'open' && !m.pending) foot.push(h('span', { class: 'wc-badge is-open', dataset: { tip: T.LABEL_TITLE.open }, text: T.LABEL_TEXT.open }));
  else if (m.label && !m.pending) foot.push(h('span', { class: `wc-badge is-${m.label}`, title: [T.LABEL_TITLE[m.label], T.PROOF_TEXT[m.proof]].filter(Boolean).join(' '), text: T.LABEL_TEXT[m.label] }));
  if (Number.isSafeInteger(m.charge) && !m.pending && !m.direct) foot.push(h('span', { class: 'wc-charge tnum', text: `Charged ${fmtMicro(m.charge)}` }));
  if (m.evidence && !m.pending) foot.push(evidenceEl(m)); // of an answer that takes several requests: when all are there
  const err = m.error && m.error !== 'stopped' ? h('p', { class: 'wc-err', role: 'alert' }, T.whyNoAnswer(m), m.error === 'no_funds' ? [' ', state.topup === 'paused' ? `${T.CREDIT_PAUSED} ` : null, topUpLink(state.topup === 'paused' || state.topup === false ? 'Billing →' : 'Top up →')] : null) : m.error === 'stopped' ? h('p', { class: 'muted', text: T.stoppedText(m) }) : null;
  const silent = !m.pending && !m.error && (m.thinking || m.searches?.length || m.reads?.length) && !m.content.trim() && !m.pictures?.length && !m.made?.length ? h('p', { class: 'muted', text: T.NO_ANSWER_TEXT }) : null;
  const early = earlyEl(m);
  return h('div', { class: cls, dataset: { id: m.id } }, m.thinking ? thinkingEl(m, open) : null, looksEl(m, (t) => markdownEl(document, t)), body, silent, early, err, foot.length ? h('div', { class: 'wc-foot' }, foot) : null);
}

/** The pictures of a sent message open large, too. */
function large(el) {
  for (const img of el.querySelectorAll('figure > img')) img.after(opens(img, img.parentElement.dataset.shown, () => ({ src: img.src, alt: img.alt })));
  return el;
}

/** A picture in an answer: while it is made, when it is there, or why it is not. The one being made keeps its element (picture-motion.js). */
function pictureEl(p, again = false) {
  let stage = stageOf(p.id);
  if (p.state === 'making') {
    if (stage) return stage.el;
    const [w, high] = p.size.split('x').map(Number);
    const place = picturePlace(w, high);
    const row = h('figcaption', { class: 'wc-foot' });
    const el = h('figure', { class: 'wc-pic', dataset: { picture: p.id } }, place, row);
    return createStage(p.id, { el, place, row, startedAt: p.startedAt, words: T.PICTURE_MAKING, price: p.trial ? '' : priceWords({ micro: p.price, about: p.about }), from: again ? $('#send') : null }).el;
  }
  if (stage && !stage.watched) { stage.drop(); stage = null; }
  if (p.state !== 'done') {
    const why = h('p', { class: 'wc-pic-none muted', dataset: { picture: p.id } }, T.noPictureText(p), p.charge > 0 && p.error !== 'no_picture' ? ` Charged ${fmtMicro(p.charge)}.` : null);
    return stage ? stage.gone(why) : why;
  }
  const img = h('img', { alt: p.prompt, width: p.width, height: p.height });
  const keep = () => { const has = state.seen.get(p.id); if (has) downloadFile(fileName(p), has.bytes, p.type); };
  const save = saveButton(keep, true);
  const acts = [opens(img, p.id, () => { const has = state.seen.get(p.id); return has ? { src: has.src, alt: p.prompt, save: keep } : null; }), save];
  const row = [
    again ? h('button', { type: 'button', class: 'wc-link', title: 'Makes a new picture from the same description', onclick: () => drawAgain(p), text: 'Again' }) : null,
    Number.isSafeInteger(p.charge) ? h('span', { class: 'wc-charge tnum', text: `Picture ${fmtMicro(p.charge)}` }) : p.unsure ? h('span', { class: 'wc-charge', title: T.PICTURE_CHARGE_LATE.title, text: T.PICTURE_CHARGE_LATE.text }) : null,
    p.label && p.way === 'best' ? h('span', { class: 'wc-badge is-open', dataset: { tip: T.PICTURE_OPEN.tip }, text: T.PICTURE_OPEN.text }) : null, // also when the word on its charge did not come
    p.label && p.label !== 'open' ? h('span', { class: `wc-badge is-${p.label}`, title: [T.LABEL_TITLE[p.label], T.PROOF_TEXT[p.proof]].filter(Boolean).join(' '), text: T.LABEL_TEXT[p.label] }) : null,
    h('details', { class: 'wc-evidence' }, h('summary', { text: 'Description' }), h('p', { class: 'wc-fine', text: p.prompt })),
    p.evidence ? evidenceEl(p) : null].filter(Boolean);
  const source = pictureBytes(p).then((has) => { save.disabled = !has; return has?.src ?? null; });
  const gone = () => h('p', { class: 'muted', text: T.PICTURE_GONE });
  const notes = [T.privatelyText(p) && h('p', { class: 'wc-pic-why muted', text: T.privatelyText(p) }), p.notKept ? h('p', { class: 'wc-err', text: T.PICTURE_NOT_KEPT }) : null].filter(Boolean);
  if (stage) {
    const el = stage.done(source, { img, row, missing: () => stage.el.querySelector('.wc-pic-place')?.replaceWith(gone()) });
    const at = el.querySelector('.wc-pic-place');
    at?.querySelectorAll(':scope > button').forEach((b) => b.remove()); // drawn again with a newer row
    at?.append(...acts);
    for (const x of notes) if (!el.querySelector(`:scope > .${x.classList[0]}`)) el.append(x);
    return el;
  }
  const place = picturePlace(p.width, p.height, img, acts);
  source.then((src) => { if (src) img.src = src; else place.replaceWith(gone()); });
  return h('figure', { class: 'wc-pic', dataset: { picture: p.id } }, place, h('figcaption', { class: 'wc-foot mo-row' }, row), notes);
}

/** The room of a picture, the same while it is made, while it is read and when it is there: nothing moves. */
function picturePlace(w, high, ...inside) {
  const el = h('div', { class: `wc-pic-place${high > w ? ' is-tall' : ''}` }, ...inside);
  el.style.setProperty('--ratio', String(w / high)); // set here: the page's CSP takes no style attribute
  return el;
}

/** Under an answer that reached its length or its limit for reading: why it ended there, and under the last one the way on. */
function earlyEl(m) {
  const reading = readingEnd(m); // it goes on for both, where both were reached
  if (!reading && !(m.atLength && !m.pending && !m.error)) return null;
  const act = reading ? m === state.conv?.messages.at(-1) && [reading.button, reading.text] : canContinue(state.conv, m) && [T.CONTINUE, T.CONTINUE_TEXT];
  return h('p', { class: 'muted wc-early', role: 'note' }, reading?.why ?? T.AT_LENGTH_TEXT, act ? [' ', h('button', { type: 'button', class: 'wc-link', onclick: () => goOn(act[1]), text: act[0] })] : null);
}

/** On from there: a message like any other; what is in the box stays there. */
function goOn(text) {
  if (state.abort) return notice(T.STILL_ANSWERING);
  if (direct()) return notice(T.CHAT_MODEL_FIRST);
  send({ text });
}

/** The same description once more: a new picture, at the price of one. */
function drawAgain(p) {
  if (state.abort) return notice(T.STILL_ANSWERING);
  if (!state.api.images()) return notice(T.PICTURES_AWAY);
  setPick(state.api.images().offering, { forNew: false });
  renderComposer();
  if (direct() && !picked().available) return; // the line beside the box says why
  send({ text: p.prompt, size: p.size });
}

/** { bytes, src } of a picture; null: not kept here. The page shows pictures from its own data only (its CSP), so the source holds the bytes. */
async function pictureBytes(p) {
  if (state.seen.has(p.id)) return state.seen.get(p.id);
  const { conv } = state;
  const kept = await state.pictures.get(p.id).catch(() => null);
  if (!kept) return null;
  const has = seenOf(p.type, kept.bytes);
  if (state.conv === conv) state.seen.set(p.id, has);
  return has;
}
const seenOf = (type, bytes) => ({ bytes, src: `data:${type};base64,${Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')}` });

function evidenceEl(m) {
  const b = m.evidence.bundle?.body || {};
  const g = m.evidence.gateway || {};
  const rows = [
    [T.GRADE_LABEL, T.GRADE_TEXT[b.proof_grade]], ['Request', b.request_id], ['Answer hash', b.answer_hash], ['Request hash', b.request_hash],
    ['Enclave key', b.enclave_key], ['Provider attestation hash', b.provider_attestation_hash], ['Proof', b.proof],
    ['Checked by the gateway at', Number.isSafeInteger(b.checked_at) ? new Date(b.checked_at).toISOString() : null],
    ['Accepted list version', b.accepted_list_version], ['Gateway release', g.release_hash], ['Gateway boot', g.boot_id],
    ['Gateway verified in this browser at', Number.isSafeInteger(g.verified_at) ? new Date(g.verified_at).toISOString() : null],
  ].filter(([, v]) => v !== undefined && v !== null);
  return h('details', { class: 'wc-evidence' },
    h('summary', { text: 'Evidence' }),
    h('p', { class: 'wc-fine', text: 'Signed by the verified gateway’s evidence key for this request and this exact answer; this page checked the signature and both hashes before showing the label.' }),
    h('dl', {}, rows.map(([k, v]) => [h('dt', { text: k }), h('dd', { class: k === T.GRADE_LABEL ? '' : 'mono', text: String(v) })])),
    b.proof_grade === 'open' ? null : h('p', { class: 'wc-fine', text: m.evidence.providerEvidence ? 'The provider’s attestation is kept with this answer in this browser; this browser does not re-check its hardware chain (Desktop does).' : 'The provider’s attestation is identified by its hash above; this browser does not re-check its hardware chain (Desktop does).' }),
    m.earlierEvidence?.length ? h('p', { class: 'wc-fine', text: `This answer took ${m.earlierEvidence.length + 1} requests to the model. This is the last one; the file has all of them.` }) : null,
    h('button', { type: 'button', class: 'wc-link', onclick: () => download(`idyl-evidence-${b.request_id || 'answer'}.json`, m.earlierEvidence?.length ? [...m.earlierEvidence, m.evidence] : m.evidence), text: 'Save evidence as a file' }));
}

const download = (name, obj) => downloadFile(name, JSON.stringify(obj, null, 2), 'application/json');
function downloadFile(name, data, type) {
  const url = URL.createObjectURL(new Blob([data], { type }));
  const a = h('a', { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function notice(text) {
  const n = $('#notice');
  if (!n) return;
  n.hidden = !text;
  n.replaceChildren(text ? h('span', { text }) : '', text ? h('button', { type: 'button', class: 'wc-link', onclick: () => notice(null), text: 'Dismiss' }) : '');
}

const dismissed = new Set();
/** A word at the top of the chat about something that stops nothing (R-F10), until the person dismisses it. key: what it is about; null: nothing to say. */
function headsUp(id, key, ...content) {
  const el = $(`#${id}`);
  const say = key && !dismissed.has(`${id} ${key}`) ? key : '';
  if ((el.dataset.key ?? '') === say) return; // said once
  el.dataset.key = say;
  el.hidden = !say;
  el.replaceChildren(...(say ? [h('span', {}, content[0]), ...content.slice(1), h('button', { type: 'button', class: 'wc-link', onclick: (ev) => { dismissed.add(`${id} ${key}`); headsUp(id, null); if (ev.detail === 0) $('#prompt').focus(); }, text: 'Dismiss' })] : []));
}

// ---- composer ---------------------------------------------------------------------------------------------------
let models = null; // model-list.js
function composer() {
  models = modelList({
    onTouch: touched, onView: switchView,
    onChange: async (ev) => { if (!await choose(ev.target.value)) return; renderComposer(); if (!state.conv) renderThread(); focusAfterMouse($('#prompt')); },
  });
  return h('form', { id: 'composer', class: 'wc-composer', onsubmit: (ev) => { ev.preventDefault(); send(); } },
    h('div', { id: 'attached', class: 'wc-attached', role: 'list', 'aria-label': T.ATTACHED, hidden: true }, h('span', { id: 'attached-pictures', role: 'none' }), h('span', { id: 'attached-files', role: 'none' })),
    h('div', { id: 'files-heard', class: 'sr', role: 'status', 'aria-atomic': 'false' }),
    h('textarea', { id: 'prompt', rows: 2, placeholder: 'Message IDYL', 'aria-label': 'Message', onpaste: (ev) => { if (attachFiles(pastedFiles(ev.clipboardData))) ev.preventDefault(); }, onkeydown: (ev) => { if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) { ev.preventDefault(); send(); } } }),
    h('div', { class: 'wc-controls' },
      h('span', { class: 'wc-sel mo-yield' }, models.button), models.panel,
      h('label', { class: 'wc-sel mo-yield', id: 'effort-wrap' }, h('span', { class: 'sr', id: 'effort-name', text: 'Reasoning effort' }), h('select', { id: 'effort', onchange: (ev) => { if (direct()) state.pref.size = ev.target.value; else state.pref.effort = ev.target.value || null; focusAfterMouse($('#prompt')); } })),
      h('label', { class: 'wc-sel mo-yield' }, h('span', { class: 'sr', id: 'cap-name', text: T.CAP_NAME() }), h('select', { id: 'cap', onchange: (ev) => setCap(ev.target.value).then(() => focusAfterMouse($('#prompt'))) })),
      attachButton({ files: attachFiles }),
      h('button', { id: 'send', type: 'submit', class: 'btn-gold btn-sm', text: 'Send' })),
    h('div', { id: 'attach-note', class: 'wc-err', role: 'alert', hidden: true }),
    h('p', { id: 'sight', class: 'wc-dearer', role: 'status', hidden: true }),
    h('p', { id: 'spare', class: 'wc-dearer', role: 'status', hidden: true }),
    h('p', { id: 'no-funds', class: 'wc-dearer', role: 'status', hidden: true }),
    h('p', { id: 'unavailable', class: 'wc-dearer', role: 'status', hidden: true }));
}

// ---- files and pictures a person sends (files.js, file-view.js; sight.js, sight-view.js) ------------------------------
/** There is a model that can be used now and sees: only then this page takes a picture. */
const someoneSees = () => state.offerings.some((o) => o.available && seesNow(o));
const sightLimits = () => { const off = picked(); return seesNow(off) ? off.sees : LIMITS; };
/** The ids of the pictures of the open conversation that a model that sees gets with it. */
const goingOn = () => (state.conv ? going(state.conv.messages, state.shown, sightLimits()) : new Set());
let attachSaid = { why: [], all: false }; // why some were not attached; all: every note is open
function sayAttach(text) {
  if (text === null) attachSaid = { why: [], all: false };
  else if (!attachSaid.why.includes(text)) attachSaid.why.push(text);
  renderNotes();
}
/** At the box: why some were not attached. Two at once, the rest behind a word. */
function renderNotes() {
  const box = $('#attach-note');
  if (!box) return;
  const { shown, more } = firstNotes(attachSaid.why.map((text) => ({ text })), attachSaid.all);
  const key = JSON.stringify([shown, more]);
  if (box.dataset.key === key) return;
  box.dataset.key = key;
  const list = h('div', { class: 'wc-notes', tabindex: '-1' }, shown.map((x) => h('span', x)));
  box.replaceChildren(list, ...(more ? [h('button', { type: 'button', class: 'wc-link', onclick: () => { attachSaid.all = true; renderNotes(); $('#attach-note .wc-notes').focus(); }, text: more })] : []));
  box.hidden = !shown.length;
}
/** → whether they are taken. Pictures also while a model that does not see is picked: then the box asks (R-V11). folders: the names of those that were dropped. */
function attachFiles(files, folders = []) {
  if ((!files.length && !folders.length) || !state.session) return false;
  if (!trialMore(state.account?.trial)) { notice('Files need a balance. Top up to attach them.'); return true; }
  sayAttach(null);
  const pictures = someoneSees() ? files.filter(isPictureFile) : [];
  if (pictures.length) agree(null); // it was about the pictures before these
  state.draft.add(pictures);
  state.fileDraft.add(files.filter((f) => !pictures.includes(f)));
  for (const name of folders) sayAttach(NOT.folder(name));
  $('#prompt').focus();
  return true;
}
function startAttaching() {
  const changed = () => { $('#attached').hidden = !state.draft.list.length && !state.fileDraft.any; renderComposer(); };
  state.fileDraft = createFileDraft({ cells: $('#attached-files'), files: state.files, changed, say: sayAttach });
  state.draft = createDraft({ row: $('#attached-pictures'), changed, say: sayAttach, limits: sightLimits });
  const box = $('#view-chat');
  const over = (on) => $('#composer').classList.toggle('is-drop', on);
  const files = (ev) => ev.dataTransfer?.types.includes('Files') && state.session;
  box.addEventListener('dragover', (ev) => { if (!files(ev)) return; ev.preventDefault(); ev.dataTransfer.dropEffect = 'copy'; over(true); });
  box.addEventListener('dragleave', (ev) => { if (!box.contains(ev.relatedTarget)) over(false); });
  box.addEventListener('drop', (ev) => {
    over(false);
    if (!files(ev)) return;
    const all = [...ev.dataTransfer.items].filter((i) => i.kind === 'file').map((i) => ({ file: i.getAsFile(), folder: i.webkitGetAsEntry?.()?.isDirectory === true })).filter((x) => x.file);
    if (attachFiles(all.filter((x) => !x.folder).map((x) => x.file), all.filter((x) => x.folder).map((x) => x.file.name))) ev.preventDefault();
  });
}
/** The limit of the conversation: what it has cost so far is in its name and tip, what the files may cost in its tip (R-F10). */
function renderCap(files = null) {
  const { conv } = state;
  const cap = $('#cap');
  const spent = conv ? fmtMicro((conv.spentBefore || 0) + (conv.taskSpent || 0)) : null;
  const name = T.CAP_NAME(spent);
  if ($('#cap-name').textContent !== name) $('#cap-name').textContent = name;
  const tip = [spent && T.SPENT_TIP(spent), files].filter(Boolean).join(' ');
  if (tip) cap.parentNode.dataset.tip = tip; else delete cap.parentNode.dataset.tip;
  if (files) cap.setAttribute('aria-description', files); else cap.removeAttribute('aria-description');
}
/** The model gets the tool for a web search with the next message (chat.js send). */
const maySearch = (off) => trialHas(state.account?.trial, 'searches') && searchFor(state.api.search(), off, wantSearch()) !== null;
const mayRead = (off) => trialMore(state.account?.trial) && readFor(state.api.pages(), off, wantSearch()); // the same for a web page
let filesSaid = { key: null };
/**
 * What the files cost with the next message is in the tip of the limit (R-F10); what this model gets only in part, on the file itself
 * (R-F8). Reckoned beside the page: the old words stay until the new ones are there.
 */
function renderFiles(off) {
  const { conv } = state;
  const { list } = state.fileDraft;
  const show = () => {
    renderCap(state.abort ? null : filesSaid.details);
    setPartly(filesSaid.model === off?.id ? filesSaid.partly : undefined); // not what another model would get
    const words = signsOf(list);
    const heard = $('#files-heard');
    for (const el of [...heard.children]) if (!words.includes(el.textContent)) el.remove();
    for (const text of words) if (![...heard.children].some((el) => el.textContent === text)) heard.append(h('p', { text })); // only what is new is read out
  };
  if (state.abort) return show(); // nothing is reckoned while an answer runs
  if (off?.kind === 'picture') filesSaid = { key: null, model: off.id, partly: new Map(list.map((f) => [f.id, T.FILE_STAYS])) };
  else if (!off?.available || (!list.length && !conv?.messages.some((m) => m.files?.length))) filesSaid = { key: null };
  else {
    const at = `${conv?.id} ${off.id} ${off.price_in}`;
    const typed = typedRoom($('#prompt').value);
    const mine = instructions();
    const key = JSON.stringify([at, conv?.messages.length, conv?.messages.at(-1)?.id, off.context_window, off.tools_mode, off.tools, seesNow(off), list.map((f) => f.id), typed, mine]);
    if (filesSaid.key !== key) {
      const said = (filesSaid = { ...(filesSaid.at === at ? filesSaid : {}), key, at, model: off.id });
      const messages = [...(conv?.messages ?? []), { role: 'user', content: '', files: list }];
      state.files.words((say, o) => turns(messages, pictureMode(imagesNow(), off, wantPictures()), null, { say, read: o.read, instructions: mine, day: newDay(conv?.messages ?? [], Date.now()), seeks: maySearch(off), opens: mayRead(off) }), messages, off, { typed }).catch(() => null).then((word) => {
        if (filesSaid !== said) return;
        said.details = word?.details ?? null;
        said.partly = new Map([...[...(word?.partly ?? [])].map(([id, has]) => [id, T.FILE_PARTLY(has)]), ...[...(word?.unseen ?? [])].map(([id, pages]) => [id, T.FILE_UNSEEN(pages)])]);
        renderFiles(picked()); // another one may be picked by now
      });
    }
  }
  show();
}
/** The person's word that this model gets the text alone: for this conversation, until pictures go along again. */
const agreed = () => (state.conv ?? state.pref).textOnly ?? null;
function agree(id) { const at = state.conv ?? state.pref; if (id) at.textOnly = id; else delete at.textOnly; }
/** A PDF of pictures only is one of the files of these messages: a model that does not see gets nothing of it (R-SP7). */
const scansIn = (messages) => messages.some((m) => m.files?.some((f) => f.scan));
/** The model does not see and there are pictures: nothing goes until the person has chosen (R-V11). null: nothing to choose. */
function sightWord(off) {
  const waiting = state.draft.list.filter((x) => x.kept);
  if (!off?.available || seesNow(off) || (!state.draft.list.length && !state.fileDraft.list.length && !state.conv)) return null;
  const now = goingOn();
  const makes = off.kind === 'picture'; // it gets the text of one message, never the conversation
  if (!waiting.length && (makes || !(now.size || scansIn([{ files: state.fileDraft.list }, ...state.conv?.messages ?? []])))) return null;
  if (agreed() === off.id) return null;
  const why = makes ? 'makes' : state.saw.has(off.id) || state.conv?.sight === off.id ? 'now' : 'never';
  const back = [state.conv?.sight, state.sawLast].map((id) => state.offerings.find((o) => o.id === id)).find((o) => o?.available && seesNow(o)) ?? null;
  const other = back ? 'back' : someoneSees() ? 'other' : '';
  return { key: `${why} ${off.id} ${other} ${back?.id}`, text: T.NO_SIGHT[why], back, other };
}
function renderSight(off) {
  const name = someoneSees() ? T.ATTACH_BOTH : T.ATTACH;
  const attach = $('#attach button');
  if (attach.title !== name) { attach.title = name; attach.setAttribute('aria-label', name); }
  $('#attach').hidden = !state.session || !trialMore(state.account?.trial) || off?.kind === 'picture';
  if (seesNow(off)) state.sawLast = off.id;
  const p = $('#sight');
  const word = sightWord(off);
  const key = word ? state.modelView + ' ' + word.key : '';
  if (p.dataset.key !== key) { // said once; its buttons keep the focus
    p.dataset.key = key;
    p.hidden = !word;
    const way = (text, name, onclick) => h('button', { type: 'button', class: 'wc-link', 'aria-label': name, title: name, onclick, text });
    const alone = () => way(T.WITHOUT_PICTURES.text, T.WITHOUT_PICTURES.name, (ev) => {
      agree(picked()?.id);
      renderComposer();
      const goes = Boolean($('#prompt').value.trim());
      if (goes) send();
      if (!goes || ev.detail === 0) $('#prompt').focus(); // by keyboard too: this button is gone
    });
    const keep = () => { const name = T.KEEP_MODEL((simpleModels() && simpleName(word.back)) || modelName(word.back)); return way(name, name, () => { setPick(word.back.id); renderComposer(); $('#prompt').focus(); }); };
    p.replaceChildren(...(!word ? [] : [h('span', {}, h('span', { class: 'wc-this', text: 'This model ' }), h('span', { class: 'wc-why', text: word.text })),
      alone(), ...(word.other === 'back' ? [keep()] : word.other ? [way(T.OTHER_MODEL.text, T.OTHER_MODEL.name, openModelList)] : [])]));
  }
  return Boolean(word);
}

const boxNow = () => JSON.stringify([$('#prompt').value.trim(), [...state.draft.list, ...state.fileDraft.list].map((x) => x.id)]);
/** What goes with the yes to the price, as send() takes it: always what is on the screen now. null: the message in the box, also when something was written there after the question. */
function askedFor() {
  const { again, box } = state.asks;
  if (!again || (boxNow() !== box && $('#prompt').value.trim())) return null;
  if (!again.from || again.text === undefined) return again;
  const { editing } = state; // while it waits the editor is open: closing it takes the question back
  return editing?.id !== again.from || document.querySelector('.wc-edit [type=submit]').disabled ? { empty: true } : { ...again, text: editing.text };
}
/** R-P7: the provider of this model took nothing and another one would, for more: its price and "Send", once for each model. Only this button says yes; the big Send waits. */
function renderSpare(off) {
  const { asks } = state;
  const p = $('#spare');
  const key = asks && !state.abort && off?.available && off.id === asks.id ? `${state.modelView} ${asks.id} ${JSON.stringify(asks.price)}` : '';
  if ((p.dataset.key ?? '') !== key) { // said once; its button keeps the focus
    p.dataset.key = key;
    p.hidden = !key;
    const tip = key && T.SPARE_TIP(fmtMicro(asks.price.price_cached));
    const name = `${T.SPARE_SEND}. ${tip}`;
    const had = p.contains(document.activeElement); // this button goes: a press meant for it is not one for another price
    p.replaceChildren(...(!key ? [] : simpleModels() ? [
      h('span', { text: 'A higher price needs your approval.' }),
      h('button', { type: 'button', class: 'wc-link', text: 'Review in Pro', onclick: () => switchView('pro') }),
    ] : [h('span', { title: tip }, h('span', { class: 'wc-this', text: 'This model ' }), h('span', { class: 'wc-why', text: T.SPARE_PRICE(fmtMicro(asks.price.price_in), fmtMicro(asks.price.price_out)) })),
      h('button', { type: 'button', class: 'wc-link', 'aria-label': name, title: name, onclick: () => {
        const again = askedFor();
        if (again?.empty) return document.querySelector('.wc-edit textarea')?.focus();
        agreeToPrice(asks.id, asks.price);
        state.asks = null;
        renderComposer();
        send(again);
      }, text: 'Send' })]));
    if (had) $('#prompt').focus();
  }
  return Boolean(key);
}

/** The microphone in the message box (dictation-view.js): what is said is written into the box, never sent from there. */
function startDictation() {
  const entry = () => (state.session && trialHas(state.account?.trial, 'dictation') ? state.api.dictation() : null);
  const dictation = createDictation({
    entry,
    async call(what, { signal } = {}) {
      const { session } = state;
      const trial = Boolean(state.account?.trial);
      try {
        return await state.gateway.transcribe({ ...what, ...(trial ? { trial } : {}) }, { credential: credential(), signal });
      } catch (e) {
        if (state.session === session && e?.code === 'auth_failed') leaveAccount(T.refusalText('auth_failed'));
        if (['price_changed', 'no_route', 'relay_off'].includes(e?.code)) await refreshCatalog(); // read before the person decides
        const why = trial ? { no_funds: 'no_trial', rate_limited: 'trial_busy' }[e?.code] : null;
        throw why ? Object.assign(new Error(why), { code: why }) : e;
      } finally {
        if (state.session && state.session === session) refreshAccount();
      }
    },
  });
  const button = micButton();
  $('#send').before(button);
  state.voice = dictationView({
    box: $('#composer'), button, text: $('#prompt'), line: null, dictation,
    limit: () => entry()?.max_seconds ?? 120,
    offer: () => dictationState(entry(), { trial: Boolean(state.account?.trial) }),
  });
}

// Old catalogs without either eligible family have only the original view.
function simpleModels() {
  return state.modelView === 'simple' && (!state.catalogRead || state.supportsSimple);
}

function switchView(view) {
  if (!state.session || state.modelView === view) return;
  act();
  state.modelView = view;
  saveView(state.session.account_id, view);
  renderComposer();
}

/** The model list: the rows of the view in use, and on its button the model that gets the next message. */
function renderModels(off) {
  const images = state.api.images();
  const simple = simpleModels();
  const groups = groupModels(simple ? state.offerings.filter(simpleName) : state.offerings);
  const inParts = groups.some((g) => g.section === 'open'); // two kinds: each under its own heading (R-O2)
  const option = (o, props, ...inside) => h('button', { type: 'button', role: 'option', tabindex: '-1', value: o.id, 'aria-selected': String(o.id === state.pref.offering), disabled: !o.available || needsBalance(o, state.account), title: !o.available ? T.unavailableText(o) : needsBalance(o, state.account) ? T.NEEDS_BALANCE : null, ...props }, ...inside);
  const group = (section, title, note, rows) => h('div', { role: 'group', class: `is-${section}`, 'aria-label': inParts && PARTS[section] ? `${PARTS[section].title}: ${title}` : title },
    h('div', { class: 'wc-model-head', role: 'presentation' }, title, note ? h('small', { text: note }) : null), rows);
  // Only Pro shows the index and the prices (R-FC1).
  const row = (o, g) => {
    if (simple) {
      const label = simpleName(o);
      const hint = o.available ? SIMPLE_HINT[label] : T.unavailableShort(o);
      return option(o, { 'aria-label': [`${label} · ${g.title}`, PARTS[g.section].title, hint].filter(Boolean).join(', ') }, h('span', { class: 'wc-opt' }, h('span', { text: label }), h('small', { text: hint })));
    }
    const facts = o.available && needsBalance(o, state.account) ? h('small', { text: T.NEEDS_BALANCE }) : o.available ? h('small', { dataset: { tip: 'Prices per 1M tokens.' }, text: `${fmtMicro(o.price_in)} in · ${fmtMicro(o.price_out)} out` }) : h('small', { text: T.unavailableShort(o) });
    return option(o, {}, h('span', { class: 'wc-opt', dataset: inParts && o.available ? { tip: PARTS[g.section].tip } : null }, h('span', { text: modelName(o) }), facts), scoreBadge(o));
  };
  const listOf = (section) => groups.filter((g) => g.section === section).map((g) => group(section, g.title, simple ? simpleTierHint(g.key) : g.note, g.items.map((o) => row(o, g))));
  const privates = listOf('private');
  const both = Boolean(state.api.imagesOpen()); // two ways to draw: it is no model of the private part alone, and stands under a heading of its own
  const drawn = [];
  if (images && !simple && trialHas(state.account?.trial, 'pictures')) { // made in a Trusted Execution Environment, or as the person chose; grey while they are not available
    const o = drawer();
    const price = both ? T.PICTURE_PRICES(bestPrice(), fmtMicro(images.price_image)) : `${fmtMicro(images.price_image)} per picture`;
    if (both) drawn.push(h('div', { class: 'wc-part is-ways' }, h('div', { class: 'wc-part-title' }, h('strong', { text: T.PICTURE_PART.title }), h('span', { class: 'wc-part-tag', text: T.PICTURE_PART.tag })), h('p', { text: T.PICTURE_PART.note })));
    const alone = (rows) => h('div', { role: 'group', class: 'is-ways', 'aria-label': T.PICTURE_PART.title }, rows); // the heading above says it
    (both ? drawn : privates).push((both ? alone : (rows) => group('private', T.PICTURE_GROUP.title, T.PICTURE_GROUP.note, rows))(option(o, {}, h('span', { class: 'wc-opt' }, h('span', { text: o.model }), h('small', { text: o.available ? price : 'Not available now' })))));
  }
  const parted = (section, rows) => (rows.length && (inParts || simple) ? [partHead(section, {}, simple), ...rows] : rows);
  const rows = state.offerings.length ? [...parted('private', privates), ...parted('open', listOf('open')), ...drawn] : [];
  const named = simple && simpleName(off); // else the model itself is named, also in Simple
  const text = !off ? (!state.offerings.length ? (state.catalogRead ? 'No models available' : 'Getting the models…') : state.offerings.some((o) => o.available) ? 'Pick a model' : 'No model available')
    : named ? `${named} · ${groups.find((g) => g.items.includes(off))?.title}` : off.kind === 'picture' ? off.model : modelName(off);
  const kind = !off ? null : isOpen(off) ? OPEN_TAG : simple ? PARTS.private.title : null;
  models.show({
    value: off?.id ?? '', text, label: ['Model: ' + text, kind].filter(Boolean).join(', '), rows, view: state.supportsSimple ? (simple ? 'simple' : 'pro') : null,
    now: simple && off && !named ? `${text} · ${kind}` : null,
    tags: kind ? [isOpen(off) ? h('span', { id: 'open-tag', class: 'wc-open-tag', dataset: { tip: PARTS.open.tip }, text: kind }) : h('span', { id: 'private-tag', class: 'wc-open-tag', text: kind })] : [],
  });
}

function renderComposer() {
  if (!$('#model')) return;
  state.voice?.refresh();
  const images = state.api.images();
  const simple = simpleModels();
  const off = picked();
  renderModels(off);
  const empty = $('.wc-empty'); // what it says is true of one kind only
  if (empty && empty.dataset.open !== String(state.pref.open)) renderThread();
  const why = $('#unavailable');
  const out = Boolean(off && !off.available);
  why.hidden = !out;
  const reason = out ? T.unavailableLine(off) : '';
  if (why.textContent !== reason) why.textContent = reason; // said once, not at every reading of the catalog
  const levels = effortsOf(off);
  const ask = renderSight(off);
  const asks = renderSpare(ask ? null : off);
  const was = !out && !asks && dearerThan(state.conv, off, off && agreedPrice(off.id));
  const prices = (p) => [p.price_in, p.price_cached, p.price_out].map(fmtMicro);
  const dearer = !was ? null : simple ? 'This model costs more now. Switch to Pro to see prices.' : T.dearerText(modelName(off), prices(priceNow(off)), prices(was));
  headsUp('dearer', dearer && `${state.conv.id} ${dearer}`, dearer);
  const drawing = off?.kind === 'picture';
  $('#prompt').placeholder = drawing ? 'Describe the picture' : 'Message IDYL';
  const sizes = drawing && !out ? images.sizes : [];
  $('#effort-name').textContent = drawing ? 'Shape of the picture' : 'Reasoning effort';
  $('#effort-wrap').classList.toggle('is-size', drawing);
  $('#effort-wrap').hidden = !levels.length && !sizes.length;
  if (drawing) $('#effort').replaceChildren(...sizes.map((s) => h('option', { value: s, selected: s === state.pref.size, text: shapeOf(s), title: s.replace('x', ' × ') })));
  else $('#effort').replaceChildren(h('option', { value: '', text: 'Effort: auto' }), ...levels.map((l) => h('option', { value: l, selected: l === state.pref.effort, text: `Effort: ${l}` })));
  const cap = state.conv?.capMicro ?? state.pref.cap;
  $('#cap').parentElement.hidden = Boolean(state.account?.trial);
  $('#cap').replaceChildren(...CAP_CHOICES.map((c) => h('option', { value: String(c), selected: c === cap, text: capText(c) })));
  const busy = Boolean(state.abort);
  const btn = $('#send');
  btn.textContent = busy ? 'Stop' : 'Send';
  btn.type = busy ? 'button' : 'submit';
  btn.onclick = busy ? () => state.abort?.abort() : null;
  renderFiles(off);
  const trial = state.account?.trial;
  const blocked = trial && (trial.state !== 'active' || !trial.remaining || (off && !trialModel(off, trial)));
  btn.disabled = !busy && (blocked || out || ask || asks || state.draft.reading || state.fileDraft.reading);
  renderTrial();
  btn.classList.toggle('mo-wait', !busy); // while a person dictates Send waits, Stop does not
}

// ---- models that are not private (R-O1 to R-O9) -------------------------------------------------------------------
const saidYes = () => Boolean(state.account?.open_consent?.since);
/** forNew: the person chose the model itself, so the next new conversation begins with it too (R-FC1). */
function setPick(id, { forNew = true } = {}) {
  act();
  state.trialRefused = null;
  const pick = { offering: id, open: isOpen(state.offerings.find((o) => o.id === id)) };
  Object.assign(state.pref, pick, { pickedIn: state.conv?.id ?? null, chosen: true });
  if (!forNew) return;
  state.pref.last = pick;
  if (state.session) savePick(state.session.account_id, pick);
}
/** One that is not private only after the person's yes. → whether it may be picked now */
async function mayPick(id) {
  if (!isOpen(state.offerings.find((o) => o.id === id)) || saidYes()) return true;
  renderComposer(); // what was picked stays
  return askOpen();
}
/** The list is touched. A conversation that is just being opened still opens: the click on it has ended everything older already. */
const touched = () => { if (!opening) act(); };
/** Picked in the list, for the conversation that is open: while another one is being opened, for none. */
async function choose(id) {
  if (opening) { renderComposer(); return false; }
  if (!await mayPick(id)) return false;
  setPick(id);
  return true;
}
/** Picked on the Models page, for a new chat: that is opened first, so that no open conversation ever gets the model. */
async function useModel(id) {
  const busy = () => {
    if (!state.abort) return false;
    globalThis.location.hash = 'chat';
    notice(T.STILL_ANSWERING);
    return true;
  };
  if (busy() || !await mayPick(id)) return;
  globalThis.location.hash = 'chat';
  await openConv(null);
  setPick(id);
  renderComposer();
}

/**
 * Before the first use, once per account (R-O4): → true once the yes stands. The gateway keeps it and is asked first: it may have been
 * given on another device. Whatever the person does meanwhile ends the question: then the answer is no, and nothing is picked or sent.
 */
async function askOpen() {
  const { session } = state;
  const at = act();
  const account = await refreshAccount({ sending: true, told: true });
  if (!account || at !== acts) return false;
  state.account = { ...state.account, open_consent: account.open_consent };
  if (saidYes()) return true;
  if (account.open_consent?.version !== OPEN_WARNING_VERSION) { // this page is older than the warning in force, or newer
    notice(T.refusalText('consent_not_current'));
    return false;
  }
  return await openWarning(session) && at === acts;
}
/** The yes to the words on the screen goes to the gateway, and to no others; → null once it stands there, else what to say. */
async function giveYes(session) {
  const r = await state.api.openConsent(OPEN_WARNING_VERSION);
  if (state.session !== session) return '';
  if (r.data) { state.account = { ...state.account, open_consent: r.data }; return null; }
  if (r.code === 'auth_failed') { leaveAccount(r.message); return ''; }
  return r.message;
}
function openWarning(session) {
  const d = $('#open-warning');
  const [no, ok] = d.querySelectorAll('button');
  const err = d.querySelector('.wc-err');
  err.hidden = true;
  return new Promise((resolve) => {
    let given = false;
    ok.onclick = async () => {
      ok.disabled = true;
      const why = await giveYes(session);
      ok.disabled = false;
      if (!d.open) return; // closed meanwhile: nothing is used without another click
      err.hidden = !why;
      err.textContent = why ?? '';
      if (why === null) { given = true; d.close(); }
    };
    no.onclick = () => { d.close(); openModelList(); };
    d.onclose = () => resolve(given);
    d.showModal();
  });
}
const warningDialog = () => h('dialog', { id: 'open-warning', class: 'wc-verify wc-ask', 'aria-labelledby': 'open-warning-title' },
  h('h2', { id: 'open-warning-title', text: OPEN_WARNING.title }), OPEN_WARNING.body.map((t) => h('p', { text: t })), h('p', { class: 'wc-err', role: 'alert', hidden: true }),
  h('div', { class: 'wc-ask-row' }, h('button', { type: 'button', class: 'btn-ghost', text: OPEN_WARNING.cancel }), h('button', { type: 'button', class: 'btn-gold', text: OPEN_WARNING.ok })));
// ---- two ways to draw (R-PQ; picture-way.js, picture-choice.js) ----------------------------------------------------
const person = () => (state.session ? loadPerson(state.session.account_id) : {});
/** The private one may be away while the other is there: then it still draws, for everybody who has not chosen "Private". */
function imagesNow() {
  const images = state.api.images();
  const open = state.api.imagesOpen();
  return !images || images.available || !open?.some((x) => x.available && (!state.account?.trial || x.trial)) || settingOf(person()) === 'private' ? images : { ...images, available: true };
}
/** "about $0.05": what one costs is known when it is there; a fixed price is said as it is. */
const priceWords = ({ micro, about }) => `${about ? 'about ' : ''}${fmtMicro(micro)}`;
/** What one of best quality costs somebody with this balance; null: none is there for them. */
function bestPrice() {
  const { off } = bestOf(state.api.imagesOpen(), { free: state.account?.balance_usd_micro ?? Infinity, trial: Boolean(state.account?.trial) });
  return off ? priceWords({ micro: off.price_image, about: off.price_most > off.price_image }) : null;
}
/** What chat.js needs of them for one conversation; null: there is one way. */
function waysFor(conv, session) {
  const open = state.api.imagesOpen();
  if (!open) return null;
  const id = session.account_id;
  /** What the person said of this conversation in another tab since: the later word counts. */
  async function fresh() {
    if (!state.kept.has(conv.id)) return;
    const kept = await state.history.get(conv.id).catch(() => null);
    if (kept) conv.drawn = laterOf(kept.drawn, conv.drawn);
  }
  return {
    open,
    balance: () => state.account?.balance_usd_micro ?? null,
    standing: (kind) => wayOf(kind, conv.drawn, loadPerson(id)),
    typed: (file) => typedKind(conv.drawn, loadPerson(id), file),
    fresh,
    async choose({ kind, goes, file, best, private: privately, signal }) {
      const way = await askPictureChoice({ why: goes ? 'own' : file ? 'file' : 'first', prices: { best: priceWords(best), private: priceWords(privately) }, mine: bestForMine(kind, conv.drawn, loadPerson(id)), signal });
      if (!way || signal.aborted || state.session !== session) return null;
      await fresh();
      if (signal.aborted || state.session !== session) return null;
      const next = answered(kind, way, conv.drawn, loadPerson(id), Date.now());
      conv.drawn = next.chat;
      savePerson(id, next.person);
      return way;
    },
  };
}
/** Who may be asked has the window's examples before it opens: when the browser has nothing else to do, and not where it is asked to save data. */
function examplesEarly() {
  if (!state.session || settingOf(person()) !== 'ask' || !bestPrice() || globalThis.navigator.connection?.saveData) return;
  (globalThis.requestIdleCallback ?? ((f) => setTimeout(f, 1500)))(() => { loadExamples(); });
}
/** The same in Settings, where what it means stands beside it. */
function setPictureWay(setting) {
  savePerson(state.session.account_id, setTo(setting, Date.now()));
  renderComposer();
}
/** The pictures of the conversation that a new one is made from, as they are sent: one that is too heavy, or that no gateway would take as it lies here, is saved again. */
async function pictureSources(list) {
  const out = [];
  for (const p of list) {
    const r = await state.pictures.get(p.id).catch(() => null);
    if (!r) return null;
    let has = r.bytes.length <= HEAVY ? keptPicture(r.type, r.bytes) : null;
    if (!has) {
      const again = await prepareSight(new Blob([r.bytes], { type: r.type }));
      has = keptPicture(again.type, again.bytes);
    }
    out.push(has);
  }
  return out.reduce((n, x) => n + x.size, 0) > LIMITS.max_bytes ? 'too_large' : out.map((x) => x.src);
}
const HEAVY = 1.5 * 1024 * 1024;

/** The list of models, open for a choice; on the Models page the person has it already. */
function openModelList() {
  if (!$('#view-chat').hidden) models.open();
}

async function setCap(v) {
  const cap = v === NO_LIMIT ? NO_LIMIT : Number(v);
  if (cap === NO_LIMIT && !globalThis.confirm('No limit: this conversation may then spend up to your whole balance. Continue?')) return renderComposer();
  if (state.conv) {
    state.conv.capMicro = cap;
    await save(state.conv);
  } else state.pref.cap = cap;
  renderComposer();
}

/**
 * again: instead of what is in the box: { text, size } of a picture to be made once more, { text }: that text, { from }: the message with this id is answered anew,
 * { from, text }: it is changed to this text and sent, with its pictures and files. What stood there before stays (versions.js).
 */
async function send(again = null) {
  const trial = Boolean(state.account?.trial); // preserve intent even if the account changes while the warning is open
  for (let asked = false; ; asked = true) {
    if (state.abort || trial !== Boolean(state.account?.trial)) return;
    const wrote = [];
    let ask;
    try { ask = await sendNow(again, wrote); } finally { wrote.forEach(releaseAnswer); }
    // A model that is not private and no yes (R-O4): the text is in the box. After the yes it goes out by itself, once.
    if (!ask || asked || !await askOpen()) return;
    notice(null);
    if (ask !== 'send') return;
  }
}
/** wrote: takes the ids of the messages it adds. → 'send': the person's yes is missing, the text is in the box; 'ask': the same, but they have written something else there meanwhile. */
async function sendNow(again, wrote) {
  const ta = $('#prompt');
  const draft = ta.value;
  const line = state.conv?.messages ?? [];
  const place = again?.from ? line.findIndex((m) => m.id === again.from) : -1;
  if (again?.from && place < 0) return; // not shown any more
  const old = line[place] ?? null; // the message that is answered anew, or changed
  const edit = Boolean(old && again.text !== undefined);
  const text = edit ? again.text.trim() : old?.content ?? again?.text ?? draft.trim();
  const own = { shown: old?.shown ?? [], files: edit ? old.files ?? [] : [] };
  const waiting = again ? [] : state.draft.list;
  const off = picked();
  const drawing = off?.kind === 'picture';
  const attached = again || drawing ? [] : state.fileDraft.list; // the picture model gets words alone: they stay in the box
  if (!text && !waiting.length && !attached.length && !own.shown.length && !own.files.length) return;
  const trial = state.account?.trial;
  if (trial && (trial.state !== 'active' || !trial.remaining || (off && !trialModel(off, trial)))) {
    renderTrial();
    return;
  }
  if (!trialMore(trial) && ((again && !old) || waiting.length || attached.length || !plainHistory(old ? line.slice(0, place + 1) : line))) return notice('Files and pictures need a balance. Start a new chat without them, or top up.');
  if (state.gw.state === 'checking' || !state.catalogRead) { // just opened: goes out by itself in a moment
    if (trial) return notice('Wait for the model list, then send your message.');
    if (!paidInTab() || waiting.length || attached.length || old) return notice('Checking your account. Send again when it is ready.');
    state.sendLater = { conv: state.conv?.id, open: state.pref.open, draft };
    return notice(T.SEND_SOON);
  }
  if (state.gw.state !== 'verified') return notice(T.gatewayCheckText(state.gw.code));
  if (!state.account) { refreshAccount({ told: true }); return notice('Checking your account. Send again when it is ready.'); }
  if (opening) return; // another conversation was clicked: the text stays in the box, for that one
  if (!off) return notice('Pick a model first.');
  if (!off.available) return; // the line beside the box says why; the text stays
  if (!kindAgreed(state.conv, off, state.pref.pickedIn === state.conv?.id)) { // the last look, whatever led here: the text stays
    takeConvModel(state.conv);
    renderComposer();
    return notice(T.NOT_PICKED_HERE);
  }
  if (waiting.some((x) => x.reading) || (!again && !drawing && state.fileDraft.reading) || (!again && sightWord(off))) return; // the line beside the box asks; what is written stays
  if (old && drawing && (old.shown?.length || old.files?.length)) return notice(T.WORDS_ALONE);
  if (old && !drawing && !seesNow(off) && agreed() !== off.id && (going(line.slice(0, place + 1), state.shown, sightLimits()).size || scansIn(line.slice(0, place + 1)))) return notice(T.ANSWERED_BLIND);
  if (state.asks?.id === off.id) { // R-P7: asked for a price: only the button there says yes, so the keys stay in the box
    Object.assign(state.asks, { again, box: boxNow() }); // the question is about what was sent last
    $('#spare').dataset.key = ''; // said once more to a screen reader
    return renderComposer();
  }
  if (!text && !attached.length && !own.files.length && !seesNow(off)) return old ? notice(T.WRITE_FIRST) : sayAttach(T.WRITE_FIRST); // only pictures, for a model that gets the text alone
  if (isOpen(off) && !saidYes()) return 'send';
  if (attached.length) {
    const { conv: was, session: who } = state;
    const lost = await state.files.missing(attached); // deleted in another tab, or the browser made room: nothing goes without it
    if (state.abort || opening || state.conv !== was || state.session !== who || state.fileDraft.list.length !== attached.length || ta.value.trim() !== text || picked() !== off) return; // something else was done meanwhile
    if (lost.length) {
      state.fileDraft.without(lost.map((f) => f.id));
      return sayAttach(T.FILES_LOST(lost.map((f) => f.name)));
    }
  }
  if (drawing && text.length > PROMPT_MAX) return notice(T.PROMPT_TOO_LONG(PROMPT_MAX));
  const conv = state.conv ?? newConv(text || (attached[0]?.name ?? T.A_PICTURE));
  delete state.pref.textOnly;
  if (seesNow(off)) delete conv.textOnly;
  state.conv = conv;
  conv.offering = off.id;
  if (isOpen(off)) conv.open = true; else delete conv.open;
  conv.effort = state.pref.effort;
  if (!again) ta.value = '';
  const was = old ? line[place + (edit ? 0 : 1)] ?? null : null; // what stood there
  if (old) {
    setAside(conv, place + (edit ? 0 : 1));
    state.turned++;
    if (edit) { state.editing = null; state.unsent.delete(old.id); }
    if (!edit) state.wrote.add(old.id); // what is noted on it now is kept
  }
  const { session, shown: have } = state;
  for (const x of waiting) have.set(x.id, x.kept);
  state.abort = new AbortController();
  state.asks = null;
  state.trialRefused = null;
  const yes = drawing || trial ? null : agreedPrice(off.id);
  if (waiting.length) state.draft.take();
  if (attached.length) { state.fileDraft.take(); state.files.taken(attached); }
  sayAttach(null);
  const sent = act();
  renderComposer();
  let live = null; // the reply being written
  const shown = () => live && document.querySelector(`[data-id="${live.id}"]`);
  const status = () => { // the dots' own element is left alone, so their animation runs on
    const el = shown()?.querySelector('.wc-pending');
    if (!el) return;
    const view = viewOf(live);
    el.querySelector('.wc-doing').textContent = pendingWord(view);
    el.querySelector('.wc-time').textContent = pendingTime(view);
  };
  const follow = (fn) => { fn(); if (following) toEnd(); };
  // Thinking comes in thousands of small pieces: written at most ten times a second, always onto the one text node.
  let thinkTimer = null;
  const writeThinking = () => {
    clearTimeout(thinkTimer);
    thinkTimer = null;
    const box = shown()?.querySelector('.wc-think-text');
    if (!box) return;
    const near = box.scrollHeight - box.scrollTop - box.clientHeight < 160;
    follow(() => box.firstChild.appendData(live.thinking.slice(box.firstChild.length)));
    if (near) box.scrollTop = box.scrollHeight;
  };
  let started = false;
  const had = new Set(conv.messages.map((m) => m.id));
  let given = !attached.length;
  const giveFiles = async () => {
    if (given) return;
    given = true;
    await state.files.sent(attached, conv.id).catch(() => { notice(T.FILES_NOT_KEPT); });
  };
  /** The pictures and files of this message are kept with it before it is sent: the conversation first, so that none lies there without one. */
  const keepShown = async (reply) => {
    await holdAnswer(reply.id);
    if (!await keep(conv).catch(() => true)) return; // deleted in another tab meanwhile: said when the answer ends
    try { for (const x of waiting) await state.pictures.put({ id: x.id, convId: conv.id, accountId: session.account_id, at: Date.now(), type: x.type, bytes: x.bytes }); } catch { notice(T.SIGHT_NOT_KEPT); }
    await giveFiles();
  };
  const pending = state.chat[drawing ? 'sendPicture' : 'send']({
    conv, instructions: instructions(), asked: edit ? null : old, offering: off, trial: trial ?? null, trialNow: async () => { await refreshAccount({ sending: true }); return state.session === session ? state.account?.trial ?? null : null; }, agreed: yes, text, effort: state.pref.effort, size: again?.size ?? state.pref.size, signal: state.abort.signal, images: imagesNow(), ways: waysFor(conv, session), sources: pictureSources, wantPictures: wantPictures(), searchNow: () => (wantSearch() ? state.api.search() : null), pagesNow: () => wantSearch() && state.api.pages(),
    shown: old ? own.shown : waiting.map(({ id, type, w, h: high, name }) => ({ id, type, w, h: high, name })),
    attached: old ? own.files : attached,
    refusedOnce: old ? old.refused === true : waiting.some((x) => x.refusedIn === conv.id),
    sightOf: (messages) => readShown(messages, have),
    beforeSight: keepShown,
    beforePicture: async (reply) => { await holdAnswer(reply.id); await keep(conv).catch(() => { /* said when the answer ends */ }); }, // it is paid for from here on: a closed page must not lose it
    keepPicture: async (p, bytes) => {
      state.seen.set(p.id, seenOf(p.type, bytes));
      try { await state.pictures.put({ id: p.id, convId: conv.id, accountId: session.account_id, at: p.madeAt, type: p.type, bytes: new Uint8Array(bytes) }); } catch { p.notKept = true; }
      const there = await keep(conv).catch(() => true); // could not be written: said when the answer ends
      if (!there) await state.pictures.removeOf(conv.id).catch(() => { /* the next start */ }); // deleted in another tab meanwhile
    },
    onPicture: (reply) => {
      if (thinkTimer) writeThinking();
      const el = shown();
      follow(() => el?.replaceWith(messageEl(reply, Boolean(el.querySelector('.wc-think')?.open))));
    },
    onThinking: (_d, reply) => {
      if (shown()?.querySelector('.wc-think')) thinkTimer ??= setTimeout(writeThinking, 100);
      else follow(() => shown()?.replaceWith(messageEl(reply, !reply.content.trim())));
    },
    onDelta: (d, reply) => {
      const el = shown();
      if (!started && d.trim()) { // the answer starts: the thinking folds away
        started = true;
        if (thinkTimer) writeThinking();
        const think = el?.querySelector('.wc-think');
        if (think) { think.open = false; think.querySelector('summary').textContent = thoughtText(reply); }
        status();
      }
      const target = [...(el?.querySelectorAll('.chat-text') ?? [])].at(-1);
      if (target) { if (!target.classList.contains('is-md')) target.classList.add('is-md'); streamInto(target, tailOf(viewOf(reply))); }
      if (following) toEnd();
    },
  });
  live = conv.messages.at(-1);
  wrote.push(...conv.messages.filter((m) => !had.has(m.id)).map((m) => m.id));
  for (const id of wrote) state.wrote.add(id);
  holdAnswer(live.id);
  following = true;
  renderThread();
  const timer = setInterval(status, 1000);
  let reply;
  try {
    reply = await pending;
  } catch (e) {
    notice(e?.message || 'The message could not be sent.');
  }
  clearInterval(timer);
  clearTimeout(thinkTimer);
  for (const m of conv.messages) if (m.refused) state.wrote.add(m.id); // so that the mark is kept on a message from before too
  await keep(conv).catch(() => { /* said below */ });
  await giveFiles(); // whatever came of it: the message stands in the conversation with them, or takes them back below
  if (trial && state.session === session && reply?.error !== 'auth_failed') {
    // Finish reading the shared allowance before another Send can start. A late trial settlement
    // must never replace a fresh paid balance when a top-up arrived during an answer.
    state.view.changed();
    await refreshAccount({ sending: true });
  }
  state.abort = null;
  if (state.session !== session) { // signed out meanwhile: keep the text in its own history, touch nothing on screen
    await keep(conv).catch(() => { /* there is nobody to tell */ });
    return renderComposer();
  }
  if (reply?.error === 'auth_failed') {
    await keep(conv).catch(() => { /* the account is left all the same */ });
    return leaveAccount(T.refusalText('auth_failed'));
  }
  if (['price_changed', 'rate_limited', 'no_route', 'provider_check_failed', 'no_sight'].includes(reply?.error)) await refreshCatalog(); // the price now (another route may take over), with the line that says so; or the model turns grey
  else if (reply?.paidMore || [...reply?.pictures ?? [], ...reply?.searches ?? []].some((p) => p.state !== 'done') || reply?.reads?.some((r) => r.error === 'unknown_op')) await refreshCatalog(); // another provider is in use, at its price; pictures, the search or the pages may not be available any more
  const price = drawing || trial ? null : askedPrice(reply, conv, state.offerings.find((o) => o.id === off.id)); // R-P7
  delete reply?.spare;
  delete reply?.paidMore;
  const here = () => state.session === session && state.conv === conv; // another conversation may be opened from here on: its box and its place are not ours
  let ask = null;
  const trialRefusal = trial && trialRefused(reply);
  if (trial && here() && reply?.error === 'no_funds') state.trialRefused = off.id;
  if (reply?.error === 'consent_required') {
    ask = trial ? null : ta.value && !old ? 'ask' : 'send';
    state.account = { ...state.account, open_consent: { ...state.account?.open_consent, since: null } };
  }
  let takenBack = false;
  let undone = []; // the pictures of the message that is taken back: what was kept of them goes, after the conversation is kept without it
  const undo = async () => { if (undone.length) await state.pictures.remove(undone).catch(() => { /* with the conversation */ }); };
  const back = trialRefusal || nothingCame(reply, waiting.length > 0 || (edit && own.shown.length > 0), price);
  const sayWhy = () => {
    if (price) state.asks = askedAgain({ id: off.id, price, sent: acceptedPrice(off, yes), at: Date.now(), ...(old ? { again, box: boxNow() } : {}) }, state.offerings.find((o) => o.id === off.id));
    else if (trial && state.account?.trial?.state === 'busy') notice(null);
    else if (trial && reply.error === 'no_funds') notice(state.account?.trial ? null : 'The trial ended. Review your balance before sending again.');
    else if (reply.error === 'not_chosen') notice(null); // they closed the question: the text is in the box again, and that says it
    else notice(back ? T.replyRefusal(reply) : T.whyNoAnswer(reply));
  };
  // Asked for anew and nothing came: what stood there stands there again, and a changed message is in its editor.
  if (old && was && (!wrote.length || (edit ? back && here() : (back || nothingIn(reply)) && (back || !nothingIn(was))))) {
    takenBack = true;
    for (const id of wrote) state.dropped.add(id);
    takeOut(conv, new Set(wrote));
    showWay(conv, was.id);
    state.turned++;
    if (here()) {
      if (edit) state.editing = { id: old.id, text };
      if (reply) sayWhy();
    }
  } else if (old) {
    if (!edit && was && nothingIn(was)) { state.dropped.add(was.id); takeOut(conv, new Set([was.id])); } // an answer that had only failed is no version
  // The model went away before it answered, takes no pictures now, or waits for the person's yes or for the yes to a price: the text and its pictures go back to the box
  } else if (back && !ta.value && !state.draft.list.length && !state.fileDraft.any && here()) {
    takenBack = true;
    ta.value = trial ? draft : text;
    undone = waiting.map((x) => x.id);
    if (waiting.length) state.draft.back(waiting, { refusedIn: reply.error === 'picture_refused' && !reply.why ? conv.id : null });
    if (attached.length) {
      await state.files.back(attached).catch(() => { /* found before the next sending */ });
      state.fileDraft.back(attached);
    }
    for (const id of wrote) state.dropped.add(id);
    conv.messages = conv.messages.filter((m) => !state.dropped.has(m.id));
    sayWhy();
    if (!conv.messages.length) {
      // Kept before the picture was asked for: goes again, unless another tab wrote in it meanwhile.
      const more = state.kept.has(conv.id) && await state.history.update(conv.id, (old) => { const next = merged(old, conv); return next.messages.length ? next : null; }).catch(() => null);
      if (!more) {
        state.kept.delete(conv.id);
        await undo();
        if (!here()) return null;
        if (conv.textOnly) state.pref.textOnly = conv.textOnly; // the person's word holds for the message in the box
        state.conv = null;
        renderThread();
        renderComposer();
        renderTop();
        return sent === acts ? ask : null;
      }
    }
  }
  if (state.session !== session) return keep(conv).catch(() => { /* as above */ }); // signed out while the prices were read
  if (!trial && Number.isSafeInteger(reply?.balanceAfter) && state.account) {
    const after = reply.balanceAfter; // 0 also when something is owed: what is known of that stays until the account is read again
    state.account = { ...state.account, balance_usd_micro: after, owed_micro: after > 0 ? 0 : state.account.owed_micro ?? 0 };
    balanceRead(true);
  }
  if (!trial) state.view.changed(Number.isSafeInteger(reply?.balanceAfter) ? reply.balanceAfter : null, state.account?.owed_micro); // the sections ask again
  if (!trial && (reply?.balanceAfter === 0 || reply?.error === 'no_funds' || [...reply?.pictures ?? [], ...reply?.searches ?? []].some((p) => p.unsure || p.error === 'no_funds'))) refreshAccount();
  await save(conv, { quiet: takenBack });
  await undo();
  await readShown(conv.messages, have); // another tab may have sent some meanwhile
  await readGone(conv);
  renderThread();
  renderComposer();
  renderTop();
  return sent === acts ? ask : null; // else they did something else meanwhile: the text waits in the box
}

// ---- verify panel -----------------------------------------------------------------------------------------------
function verifyDialog() {
  // A click beside the window closes it too. The press must start there as well: selecting text and letting go outside does not.
  const beside = (ev) => { const r = ev.currentTarget.getBoundingClientRect(); return ev.target === ev.currentTarget && (ev.clientX < r.left || ev.clientX > r.right || ev.clientY < r.top || ev.clientY > r.bottom); };
  let pressed = false;
  return h('dialog', { id: 'verify', class: 'wc-verify', 'aria-labelledby': 'verify-title', onpointerdown: (ev) => { pressed = beside(ev); }, onclick: (ev) => { if (pressed && beside(ev)) ev.currentTarget.close(); } },
    h('div', { class: 'wc-verify-head' }, h('h2', { id: 'verify-title', text: T.VERIFY_TEXT.title }), h('button', { type: 'button', class: 'wc-link', onclick: () => $('#verify').close(), text: 'Close' })),
    h('div', { id: 'verify-body' }));
}

function renderVerifyBody() {
  const body = $('#verify-body');
  if (!body) return;
  const g = state.gw;
  const r = g.record;
  const lists = T.verifyLists(state.offerings.some(isOpen));
  const rows = r ? [['Release', r.release_hash], ['Release list version', r.list_version], ['Gateway boot', r.boot_id], ['Encryption key id', r.key_id], ['TLS key (SHA-256 of its public key)', r.tls_spki], ['Checked at', new Date(r.verified_at).toISOString()]] : [];
  body.replaceChildren(
    h('p', { class: `wc-verify-state is-${g.state}`, text: g.state === 'verified' ? 'This page verified IDYL’s gateway.' : g.state === 'checking' ? 'Checking IDYL’s gateway…' : `${T.gatewayCheckText(g.code)} Nothing was sent.` }),
    h('p', { id: 'verify-code' }, codeLabel()),
    rows.length ? h('dl', { class: 'wc-verify-facts' }, rows.map(([k, v]) => [h('dt', { text: k }), h('dd', { class: 'mono', text: String(v) })])) : null,
    h('h3', { text: 'Checked in this browser' }), h('ul', {}, lists.checked.map((t) => h('li', { text: t }))),
    h('h3', { text: 'What a browser cannot check' }), h('ul', {}, lists.cannot.map((t) => h('li', { text: t }))),
    h('h3', { text: T.VERIFY_TEXT.howTitle }), h('ul', {}, T.VERIFY_TEXT.how.map((t) => h('li', { text: t }))),
    h('p', {}, h('a', { href: 'https://github.com/idylnetwork/idyl-gateway', target: '_blank', rel: 'noopener noreferrer', text: 'Public source' }), ' · ', h('a', { href: '/v1/web-manifest', target: '_blank', rel: 'noopener noreferrer', text: 'This page’s files and hashes' }), ' · ', h('a', { href: T.DESKTOP_URL, target: '_blank', rel: 'noopener noreferrer', text: 'IDYL Desktop' })));
}

function openVerify() {
  renderVerifyBody();
  const d = $('#verify');
  if (d && !d.open) d.showModal();
}

export const _test = { fmtMicro, short };
