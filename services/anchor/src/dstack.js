// The anchor CVM's own quotes (R-G3.6): dstack guest agent over its unix socket, the same calls the gateway uses
// (services/gateway-tee/src/tee.js dstackQuoter; spike S2 checked POST /GetQuote and GET /Info on dstack OS 0.6.7).
// Quoter interface shared with B: getQuote(reportData: Buffer(64)) → { quote: hex, event_log: [] },
// info() → { app_compose }, optional collateral(quoteHex) → Intel collateral or null.
import http from 'node:http';

function unixJson(socketPath, path, body) {
  return new Promise((resolve, reject) => {
    const data = body ? Buffer.from(JSON.stringify(body)) : null;
    const req = http.request({ socketPath, path, method: data ? 'POST' : 'GET', headers: data ? { 'content-type': 'application/json', 'content-length': data.length } : {} }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        if (res.statusCode !== 200) return reject(new Error(`dstack ${path}: ${res.statusCode}`));
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch {
          reject(new Error(`dstack ${path}: bad json`));
        }
      });
    });
    req.on('error', () => reject(new Error(`dstack ${path}: unreachable`)));
    req.setTimeout(10_000, () => req.destroy());
    if (data) req.write(data);
    req.end();
  });
}

const lowerHex = (v) => String(v ?? '').toLowerCase();
const parseLog = (v) => (typeof v === 'string' ? JSON.parse(v) : v);

export function dstackQuoter(socketPath = '/var/run/dstack.sock') {
  return {
    async getQuote(rd) {
      const r = await unixJson(socketPath, '/GetQuote', { report_data: rd.toString('hex') });
      return { quote: lowerHex(r.quote), event_log: parseLog(r.event_log) };
    },
    async info() {
      const r = await unixJson(socketPath, '/Info');
      const t = typeof r.tcb_info === 'string' ? JSON.parse(r.tcb_info) : (r.tcb_info ?? {});
      return { app_compose: t.app_compose ?? r.app_compose ?? null };
    },
  };
}
