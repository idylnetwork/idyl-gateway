import fs from 'node:fs';

// Clients for the anchor (services/anchor). Both throw AnchorRefused for a refusal (the anchor answered no) and
// AnchorUnreachable for anything else (network, timeout, 5xx): the ledger fences itself on the first and
// retries on the second (R-G3.5).
export class AnchorRefused extends Error {
  constructor(code) {
    super(`anchor refused: ${code}`);
    this.code = code;
  }
}
export class AnchorUnreachable extends Error {
  constructor(cause) {
    super(`anchor unreachable: ${cause?.message ?? cause}`);
    this.cause = cause;
  }
}

/** In-process anchor (tests, single-process pilot runs). `anchor` is services/anchor/src/anchor.js Anchor. */
export function localAnchor(anchor) {
  const call = (fn) => {
    try {
      return Promise.resolve(fn());
    } catch (e) {
      return Promise.reject(e?.code ? new AnchorRefused(e.code) : new AnchorUnreachable(e));
    }
  };
  return {
    head: () => call(() => anchor.head()),
    checkpoint: (req) => call(() => anchor.checkpoint(req)),
    takeover: (req) => call(() => anchor.takeover(req)),
  };
}

/** Files that exist only inside a TEE guest (dstack / tappd agents, the TDX guest device, configfs-tsm). */
export const TEE_MARKERS = Object.freeze(['/var/run/dstack.sock', '/var/run/tappd.sock', '/dev/tdx_guest', '/sys/kernel/config/tsm/report']);

/** IDYL_ENV values (trimmed, lower-cased) under which plain HTTP may run; any other value refuses it. */
export const PLAIN_ANCHOR_ENVS = Object.freeze(['', 'development', 'dev', 'test']);

/**
 * Plain HTTP to the anchor is for a developer's machine only (R-G3.6: production talks over the attested channel).
 * Allowed only when IDYL_ENV (trimmed, lower-cased) is unset/empty, development, dev or test (an allow-list: any
 * other value, such as production, prod or a typo, refuses) AND no TEE marker exists (any TEE_MARKERS path, or
 * `extraMarkers` such as a configured dstack_socket; /dev/tdx_guest covers a CVM whose agent socket is mounted
 * elsewhere). No opt-in needed on a developer's machine or in the gateway's integration test. Shared with anchor main.js.
 */
export function plainAnchorAllowed(env = process.env, extraMarkers = []) {
  const e = String(env.IDYL_ENV ?? '').trim().toLowerCase();
  if (!PLAIN_ANCHOR_ENVS.includes(e)) return false;
  const markers = [...TEE_MARKERS, ...(Array.isArray(extraMarkers) ? extraMarkers : [extraMarkers])].filter((m) => typeof m === 'string' && m);
  return !markers.some((m) => fs.existsSync(m));
}

/**
 * Plain HTTP anchor: local and development only (plainAnchorAllowed: not in a TEE, IDYL_ENV unset/development/dev/test).
 * Production: attestedAnchor (R-G3.6, ../../anchor/src/attested.js). `dangerouslyAllowPlainForTests`: tests only.
 */
export function httpAnchor(baseUrl, { timeoutMs = 5000, dangerouslyAllowPlainForTests = false, env = process.env, markers = [] } = {}) {
  if (!dangerouslyAllowPlainForTests && !plainAnchorAllowed(env, markers)) throw new TypeError('httpAnchor: plain HTTP to the anchor is for development only (refused in a TEE or unless IDYL_ENV is unset, development, dev or test); production uses attestedAnchor (R-G3.6)');
  async function req(method, path, body) {
    let res;
    try {
      res = await fetch(new URL(path, baseUrl), {
        method,
        // a connection of its own: an idle one may be closed by the server at the moment it is used again
        headers: { connection: 'close', ...(body ? { 'content-type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      throw new AnchorUnreachable(e);
    }
    let json = null;
    try {
      json = await res.json();
    } catch {
      /* fall through */
    }
    if (res.status === 200 && json) return json;
    if ((res.status === 409 || res.status === 400) && typeof json?.error === 'string') throw new AnchorRefused(json.error);
    throw new AnchorUnreachable(new Error(`HTTP ${res.status}`));
  }
  return {
    head: () => req('GET', '/head'),
    checkpoint: (b) => req('POST', '/checkpoint', b),
    takeover: (b) => req('POST', '/takeover', b),
  };
}
