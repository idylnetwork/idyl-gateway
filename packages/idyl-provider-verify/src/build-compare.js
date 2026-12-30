// R-P3 "Build rule", point 3: a new configuration of a NEAR machine is compared, by its structure, with one that a person signed.
// A configuration is dstack's app_compose: a JSON text (its sha256 is what the machine proves) with a docker compose file inside.
//   free:  comments without a `$`, and order; whole services, settings (but one: LOG_FOLDER), ports, files and script lines that go
//          away; another build of an image of NEAR's (its proof is point 2, build-rule.js); times and memory limits; host labels of a
//          model machine
//   waits: everything else, above all a new service, setting, port, volume, file, right or script line, a changed value, a protection,
//          volume or right that a service loses, another digest of an image that is not NEAR's, and whatever cannot be read without doubt.
// No list of good or bad names: what a setting does is not in its name, so every new one waits, also as a name the operator may set.
// Two readers of YAML may differ (docker's and this one). So nothing is interpreted: a scalar is compared as it is written, with a mark
// when it is quoted; doubled keys, tags, directives and characters that only some readers take for a line end are refused.
// Pure. Reasons are words of a fixed list, `about` is a name out of the configuration, cut to plain characters.
import { parseDocument, isMap, isSeq, isScalar, isAlias } from 'yaml';

const TEXT_MAX = 512 * 1024;
const plainName = (s) => String(s).replace(/[^A-Za-z0-9_.@/:=-]/g, '?').slice(0, 100);
class Unreadable extends Error {}

function plain(doc, n, depth = 0) {
  if (depth > 40) throw new Unreadable('depth');
  if (n == null) return null;
  if (isAlias(n)) return plain(doc, n.resolve(doc), depth + 1);
  if (n.tag !== undefined) throw new Unreadable('tag');
  if (isScalar(n)) {
    if (n.type !== 'PLAIN') return { quoted: String(n.value) };
    return n.value === null && !n.source ? null : String(n.source);
  }
  if (isSeq(n)) return n.items.map((x) => plain(doc, x, depth + 1));
  if (!isMap(n)) throw new Unreadable('node');
  const o = Object.create(null);
  const merged = [];
  for (const p of n.items) {
    if (!isScalar(p.key) || typeof p.key.source !== 'string') throw new Unreadable('key');
    const k = String(p.key.value);
    if (k === '<<') merged.push(...[].concat(plain(doc, p.value, depth + 1)));
    else o[k] = plain(doc, p.value, depth + 1);
  }
  for (const m of merged) {
    if (!isRecord(m)) throw new Unreadable('merge');
    for (const [a, b] of Object.entries(m)) if (!(a in o)) o[a] = b;
  }
  return o;
}
const isRecord = (x) => x !== null && typeof x === 'object' && !Array.isArray(x) && !isQuoted(x);
const isQuoted = (x) => x !== null && typeof x === 'object' && Object.keys(x).length === 1 && typeof x.quoted === 'string';
const J = (x) => JSON.stringify(x ?? null);
const eq = (a, b) => J(a) === J(b);
/** The words of a scalar, without the mark: only where every reader takes it for text. */
const words = (x) => (x == null ? '' : isQuoted(x) ? x.quoted : String(x));

// CR, NEL, LS and PS end a line for some readers and not for others: what looks like a comment here could be a line there
const ODD = /[\x00-\x08\x0b-\x1f\x7f\x85\u2028\u2029\ufeff]/;
function readYaml(text) {
  if (typeof text !== 'string' || text.length > TEXT_MAX || ODD.test(text)) throw new Unreadable('characters');
  const doc = parseDocument(text, { uniqueKeys: true, version: '1.2', merge: false });
  if (doc.errors.length || doc.warnings.length || doc.directives?.yaml?.explicit || Object.keys(doc.directives?.tags ?? {}).some((t) => t !== '!!')) throw new Unreadable('yaml');
  return plain(doc, doc.contents);
}

/** app_compose → { app: its fields, compose: the docker compose file as read }. Throws Unreadable. */
function readConfiguration(text) {
  readYaml(text); // JSON is YAML: a doubled key anywhere is refused
  const app = JSON.parse(text);
  if (!isRecord(app) || typeof app.docker_compose_file !== 'string') throw new Unreadable('app');
  const compose = readYaml(app.docker_compose_file);
  if (!isRecord(compose) || !isRecord(compose.services) || !Object.values(compose.services).every(isRecord)) throw new Unreadable('compose');
  return { app, compose };
}

/** '${VAR:-image}' or 'image' → { repo, digest } (whether VAR can be set by the operator is checked in near-verify.js). */
export function imageOf(raw) {
  const m = /^(?:\$\{[A-Z0-9_]+:-)?(?:(?:index\.|registry-1\.)?docker\.io\/)?([a-z0-9][a-z0-9._/-]*?)(?::[\w.-]+)?@(sha256:[0-9a-f]{64})(\})?$/.exec(words(raw));
  return m && words(raw).startsWith('${') === (m[3] === '}') ? { repo: m[1], digest: m[2] } : null;
}

function settingsOf(e) {
  const m = new Map();
  const put = (k, v) => {
    if (m.has(k)) throw new Unreadable('setting');
    m.set(k, v);
  };
  if (Array.isArray(e)) {
    for (const x of e) {
      if (typeof x !== 'string' && !isQuoted(x)) throw new Unreadable('setting');
      const s = words(x);
      const i = s.indexOf('=');
      if (i < 0) put(s, null);
      else put(s.slice(0, i), s.slice(i + 1));
    }
  } else if (isRecord(e)) for (const [k, v] of Object.entries(e)) put(k, v);
  else if (e != null) throw new Unreadable('setting');
  return m;
}

// Not here: volumes, pid, cap_add. What a machine runs is read from the log that the compose-manager keeps in a volume, and it looks for
// programs started before with these rights: without them something nobody looked at would not show
const GONE_OK = new Set(['ports', 'expose', 'configs', 'secrets', 'environment', 'depends_on', 'healthcheck', 'devices', 'privileged', 'extra_hosts', 'stop_grace_period', 'mem_limit', 'mem_reservation', 'shm_size', 'cpus']);
const FREE = new Set(['depends_on', 'stop_grace_period', 'mem_limit', 'mem_reservation', 'cpus', 'shm_size']);
const NOT_SHORTER = new Set(['volumes', 'cap_add']);
const LISTS = new Map([['ports', 'new_port'], ['expose', 'new_port'], ['volumes', 'new_volume'], ['configs', 'new_file'], ['secrets', 'new_file'], ['cap_add', 'new_right'], ['devices', 'new_right'], ['extra_hosts', 'new_address']]);
const NEW = new Map([...LISTS, ['privileged', 'new_right'], ['pid', 'new_right'], ['command', 'changed_command'], ['entrypoint', 'changed_command']]);
// The one setting that may not go away: it says where the compose-manager keeps the log from which we read what the machine runs. Without
// it the log may lie outside the volume and start empty, and something nobody looked at would not show (R-P3, 2026-12-30)
const LOG_FOLDER = Object.freeze({ service: 'compose-manager', setting: 'WORK_DIR' });
const HEALTH_TIMES = new Set(['interval', 'timeout', 'retries', 'start_period', 'start_interval']);
const HOST_LABELS = new Set(['INSTANCE_LABEL', 'REPLICA_STATE_HOST_ID']);
const HOST_LABEL = /^[a-z0-9-]{1,40}$/;
const TOP = new Set(['services', 'volumes', 'configs', 'networks', 'name', 'version']);

const isShell = (t) => /^#!\s*\S*\b(?:ba|da|a)?sh\b/.test(t);
function scriptLines(t) {
  const l = t.split('\n');
  const comment = (x) => /^\s*#/.test(x);
  const open = (x) => x.split("'").length % 2 === 0 || x.split('"').length % 2 === 0;
  // there a line that looks like a comment may be text: every line counts, as it is written
  if (t.includes('<<') || l.some((x) => x.endsWith('\\') || (!comment(x) && open(x)))) return l;
  return l.filter((x, i) => i === 0 || (x.trim() && !comment(x)));
}
/** The first line of `now` that does not follow, in order, out of `was`; null when lines only went away. */
function newLine(was, now) {
  let i = 0;
  for (const x of now) {
    while (i < was.length && was[i] !== x) i++;
    if (i++ >= was.length) return x;
  }
  return null;
}

/**
 * The lines where something is filled in. Docker compose fills `${NAME}` in these files wherever it stands, in a comment too, with
 * what the operator set and nobody measures; a line end in it ends the comment, and the rest is configuration. `$$` counts as well: it
 * leaves a `$` for the program, and some fill in their own files the same way. So such a line must be one that a person signed.
 */
const filledIn = (t) => t.split('\n').filter((x) => x.includes('$'));

function compareFile(name, was, now, wait) {
  if (was === now) return;
  if (newLine(filledIn(was), filledIn(now)) !== null) return wait('new_placeholder', name);
  if (isShell(was) && isShell(now)) {
    if (ODD.test(now) || newLine(scriptLines(was), scriptLines(now)) !== null) wait('new_script_line', name);
    return;
  }
  try {
    if (!isShell(was) && !isShell(now) && isRecord(readYaml(was)) && eq(readYaml(was), readYaml(now))) return; // comments only
  } catch {
    /* not readable: it waits */
  }
  wait('changed_file', name);
}

/**
 * compareConfiguration(ours, baseText, nextText, { hostLabels }) → { problems: [{ reason, about }], builds: [{ repo, digest, was }] }
 *   ours: Set of the images that are NEAR's own; builds: their digests that are new, each with the one it replaces
 *   problems empty: nothing but what is free. Never throws: what cannot be read is a problem.
 */
export function compareConfiguration(ours, baseText, nextText, { hostLabels = false } = {}) {
  const problems = [];
  const builds = [];
  const wait = (reason, about) => void problems.push({ reason, about: plainName(about) });
  if (baseText === nextText) return { problems, builds };
  let a;
  let b;
  try {
    [a, b] = [readConfiguration(baseText), readConfiguration(nextText)];
    compareAll(ours, a, b, { hostLabels, wait, builds });
  } catch {
    wait('unreadable', 'configuration');
  }
  return { problems, builds };
}

function compareAll(ours, a, b, { hostLabels, wait, builds }) {
  const [A, B] = [a.compose, b.compose];
  for (const k of new Set([...Object.keys(a.app), ...Object.keys(b.app)])) {
    if (k === 'docker_compose_file' || eq(a.app[k], b.app[k])) continue;
    if (k === 'name' && hostLabels && /^[a-z0-9.-]{1,64}$/.test(b.app[k])) continue; // the machine's label
    if (k === 'allowed_envs' && [a, b].every((x) => Array.isArray(x.app[k]) && x.app[k].every((n) => typeof n === 'string'))) {
      const had = new Set(a.app[k]);
      for (const n of b.app[k]) if (!had.has(n)) wait('new_setting', n);
      continue;
    }
    wait('machine_setting', k);
  }
  for (const k of new Set([...Object.keys(A), ...Object.keys(B)])) if (!TOP.has(k) && !k.startsWith('x-') && !eq(A[k], B[k])) wait('changed_field', k);
  for (const k of ['networks', 'name']) if (!eq(A[k], B[k])) wait('changed_field', k);
  for (const [n, v] of Object.entries(B.volumes ?? {})) {
    if (!(n in (A.volumes ?? {}))) v == null || J(v) === '{}' || wait('new_volume', n); // an empty named one: who mounts it is looked at below
    else if (!eq(v, A.volumes[n])) wait('new_volume', n);
  }
  for (const [n, v] of Object.entries(B.configs ?? {})) {
    const w = A.configs?.[n];
    if (!isRecord(w) || !isRecord(v)) wait('new_file', n);
    else if (J(Object.keys(v).sort()) !== J(Object.keys(w).sort())) wait('changed_file', n);
    else for (const k of Object.keys(v)) k === 'content' && isQuoted(v[k]) && isQuoted(w[k]) ? compareFile(n, w[k].quoted, v[k].quoted, wait) : eq(v[k], w[k]) || wait('changed_file', n);
  }
  const known = new Set(Object.values(A.services).map((s) => imageOf(s.image)).filter(Boolean).map((i) => `${i.repo}@${i.digest}`));
  for (const [s, v] of Object.entries(B.services)) {
    const w = A.services[s];
    if (!w) {
      wait('new_service', s);
      continue;
    }
    const [now, was] = [imageOf(v.image), imageOf(w.image)];
    if (!eq(v.image, w.image)) {
      if (!now || !was || now.repo !== was.repo) wait('other_image', s);
      else if (ours.has(now.repo)) now.digest === was.digest || builds.push({ repo: now.repo, digest: now.digest, was: was.digest });
      else if (!known.has(`${now.repo}@${now.digest}`)) wait('new_third_party_image', now.repo);
    }
    const [ev, ew] = [settingsOf(v.environment), settingsOf(w.environment)];
    for (const [k, x] of ev) {
      if (!ew.has(k)) wait('new_setting', `${s}.${k}`);
      else if (!eq(ew.get(k), x) && !(hostLabels && HOST_LABELS.has(k) && [x, ew.get(k)].every((y) => HOST_LABEL.test(words(y))))) wait('changed_setting', `${s}.${k}`);
    }
    if (s === LOG_FOLDER.service && ew.has(LOG_FOLDER.setting) && !ev.has(LOG_FOLDER.setting)) wait('protection_gone', `${s}.${LOG_FOLDER.setting}`);
    for (const k of new Set([...Object.keys(v), ...Object.keys(w)])) {
      if (k === 'image' || k === 'environment' || eq(v[k], w[k]) || (FREE.has(k) && k in v)) continue;
      const about = `${s}.${k}`;
      if (!(k in v)) GONE_OK.has(k) || wait('protection_gone', about);
      else if (!(k in w)) wait(NEW.get(k) ?? 'changed_field', about);
      else if (LISTS.has(k) && Array.isArray(v[k]) && Array.isArray(w[k])) {
        const had = new Set(w[k].map(J));
        const has = new Set(v[k].map(J));
        if (v[k].some((x) => !had.has(J(x)))) wait(LISTS.get(k), about);
        else if (NOT_SHORTER.has(k) && [...had].some((x) => !has.has(x))) wait('protection_gone', about);
      } else if (k === 'healthcheck' && isRecord(v[k]) && isRecord(w[k]) && [...new Set([...Object.keys(v[k]), ...Object.keys(w[k])])].every((q) => HEALTH_TIMES.has(q) || eq(v[k][q], w[k][q]))) continue;
      else wait(NEW.get(k) ?? 'changed_field', about);
    }
  }
}
