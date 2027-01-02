#!/usr/bin/env node
// idyl-broker [--port 8790] [--gateway https://gw.idylnetwork.com] [--state DIR]
// An OpenAI-compatible server on 127.0.0.1 that verifies IDYL's gateway and seals every request to it.
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';

const DEFAULTS = { port: '8790', gateway: 'https://gw.idylnetwork.com', state: path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'), 'idyl-broker') };
const HELP = `idyl-broker: the encrypted IDYL API on your own machine

  node packages/idyl-broker/bin/idyl-broker.js [options]

  --port N        port on 127.0.0.1 (default ${DEFAULTS.port})
  --gateway URL   IDYL gateway (default ${DEFAULTS.gateway})
  --state DIR     where the newest verified list versions are kept (default ${DEFAULTS.state})

Then point any OpenAI client at http://127.0.0.1:${DEFAULTS.port}/v1 with your IDYL API key.`;
const stop = (text) => { process.stderr.write(`${text}\n`); process.exit(1); };

let args;
try {
  args = parseArgs({ options: { port: { type: 'string', default: DEFAULTS.port }, gateway: { type: 'string', default: DEFAULTS.gateway }, state: { type: 'string', default: DEFAULTS.state }, help: { type: 'boolean', short: 'h' } } }).values;
} catch (e) {
  stop(`${e.message}\n\n${HELP}`);
}
if (args.help) { process.stdout.write(`${HELP}\n`); process.exit(0); }
const port = Number(args.port);
if (!Number.isInteger(port) || port < 1 || port > 65535) stop('--port: a number from 1 to 65535');
if (!/^https:\/\//.test(args.gateway)) stop('--gateway: an https:// address');
const [major, minor] = process.versions.openssl.split('.').map(Number);
if (major < 3 || (major === 3 && minor < 5)) stop(`This Node.js (${process.version}, OpenSSL ${process.versions.openssl}) cannot do post-quantum TLS. Install the current Node.js 22, 24 or newer.`);

try {
  await import('../../idyl-provider-verify/src/phala-release.js');
  await import('../../idyl-provider-verify/node_modules/@sigstore/verify/package.json', { with: { type:'json' } });
} catch {
  stop('Install the provider verifier with npm ci --prefix packages/idyl-provider-verify');
}
const [{ createBroker, brokerError }, { dcapQuoteVerifier }, pins] = await Promise.all([
  import('../src/index.js'),
  import('../../idyl-verify/src/index.js'),
  import('../../../apps/web-chat/config.js'), // the release keys and list floor every IDYL client of this version pins
]);
try {
  await import('../../idyl-verify/src/quote/node_modules/@phala/dcap-qvl/package.json', { with: { type: 'json' } });
} catch {
  stop('One step is missing. Run this once in the repository folder:\n  npm ci --prefix packages/idyl-verify/src/quote');
}
const broker = createBroker({ gatewayUrl: args.gateway, releaseKeys: pins.RELEASE_KEYS, threshold: pins.RELEASE_THRESHOLD, minListVersion: pins.MIN_LIST_VERSION, quoteVerifier: dcapQuoteVerifier(), stateDir: args.state });
broker.server.on('error', (e) => stop(e.code === 'EADDRINUSE' ? `Port ${port} is in use. Choose another with --port.` : `Cannot listen: ${e.code}`));
broker.server.listen(port, '127.0.0.1', async () => {
  try {
    const r = await broker.verify();
    process.stdout.write(`Gateway verified: ${args.gateway}\n  release ${r.release_hash}\n`);
  } catch (e) {
    process.stderr.write(`${brokerError(e).message} It is checked again with each request.\n`);
  }
  process.stdout.write(`Ready: http://127.0.0.1:${port}/v1\n`);
});
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => { broker.server.close(() => process.exit(0)); broker.server.closeIdleConnections(); setTimeout(() => process.exit(0), 5000).unref(); });
