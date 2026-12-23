// The web chat's fixed settings. Served from the gateway's measured image like every other file of the page, and
// kept equal to the gateway's measured config by a test (release keys, threshold): the page trusts only lists these
// keys sign (R-G7).
//
// SIMULATED is false in every release. Only a local development run serves another config.js (with a test key and a
// simulated quote); the page then shows that it checks nothing real.
export const RELEASE_KEYS = Object.freeze([
  {
    "alg": "ed25519+ml-dsa-65",
    "ed25519": "bYTkCSq9688CqUEpmqU9SXLHf3+Dd5VayMZUELxRyDw=",
    "ml_dsa_65": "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"
  }
]);
export const RELEASE_THRESHOLD = 1;
/**
 * The release-list version this page knows (R-G1/N8): an older list is never accepted. Stamped when a release is
 * prepared with the newest list already published (scripts/web-chat/stamp-min-list.mjs); a test keeps it >= 1. A
 * browser that has seen a newer list also keeps that version (localStorage), but a private window or cleared storage
 * starts again from this floor.
 */
export const MIN_LIST_VERSION = 4;
export const SIMULATED = false;
/**
 * Sign-in with Google (src/google.js), offered when the gateway offers it (login.methods). `home`: the one address of
 * this page that Google sends people back to (<home>/signin/google, entered in Google's client settings).
 */
export const GOOGLE = Object.freeze({ authorize: 'https://accounts.google.com/o/oauth2/v2/auth', home: 'https://gw.idylnetwork.com' });
