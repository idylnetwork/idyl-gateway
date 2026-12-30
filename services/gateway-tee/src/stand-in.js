// Where no chat is served, maintenance (maintenance.js) and the port of one machine (own-port.js), something has to stand in the
// gateway's place: everything that createHandler (server.js) uses of a gateway, and nothing more (2026-12-30).

/** @param {{ status, body }} plain  what every sealed request is answered */
export const standIn = (plain) => ({
  leaving: false,
  publicStatus: null, // no list of models here: 404
  bodyRefused() {}, // counted only where people are served
  handleSealed: async (_body, sink) => sink.plain(plain),
});
