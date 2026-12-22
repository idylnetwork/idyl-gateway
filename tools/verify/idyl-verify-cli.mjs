#!/usr/bin/env node
// IDYL verify tool: check that a running IDYL gateway is the published, rebuildable code inside an Intel TDX
// confidential VM, and that the signed release list names it. See VERIFY.md at the repository root.
//
//   node tools/verify/idyl-verify-cli.mjs attest  --gateway https://gateway.example [--list <file>] [--keys <file>]
//   node tools/verify/idyl-verify-cli.mjs attest  --anchor https://anchor.example:8443 [--list <file>]
//   node tools/verify/idyl-verify-cli.mjs rebuild [--role gateway|anchor] [--dockerfile <file>] [--image-digest sha256:..
//                                                 [--code-sha256 <hex>]] [--write-app-compose <file>]
//   node tools/verify/idyl-verify-cli.mjs list    --file <signed release list> [--keys <file>[,<file>]] [--threshold N]
//   node tools/verify/idyl-verify-cli.mjs verify  --gateway <url> [--list <file>] [--keys <file>]
//                                                 [--rebuild | --image-digest sha256:.. --code-sha256 <hex>] [--anchor <url>
//                                                 [--anchor-image-digest sha256:..]]
// Common: --repo <dir> (default: the repository this file is in), --ca <pem> (extra TLS root, tests),
//   --pccs <url> (always fetch fresh Intel collateral from this PCCS instead of the collateral the CVM bundles).
// Output: one line per check, "OK|FAIL|SKIP <item>: <reason>". Exit 0 = all passed, 1 = a check failed, 3 = nothing
// failed but something was not checked, 2 = usage error. A gateway's --image-digest needs --code-sha256 (its compose
// names the image's code hash, build-image.mjs code_sha256); a rebuild computes both.
// Quote checks need the DCAP library pinned in packages/idyl-verify/src/quote: run `npm ci` there once.
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import {
  findRepo, loadRepo, reporter, loadKeys, checkList, rebuildImage, expectedCompose, sourceDigest, realQuoteVerifier,
  gatewayGet, checkGateway, checkAnchor,
} from './lib.mjs';

const OPTIONS = {
  repo: { type: 'string' }, gateway: { type: 'string' }, anchor: { type: 'string' }, list: { type: 'string' },
  file: { type: 'string' }, keys: { type: 'string' }, threshold: { type: 'string' }, ca: { type: 'string' },
  pccs: { type: 'string' }, rebuild: { type: 'boolean' }, 'image-digest': { type: 'string' }, 'code-sha256': { type: 'string' },
  'anchor-image-digest': { type: 'string' }, role: { type: 'string' }, dockerfile: { type: 'string' },
  'write-app-compose': { type: 'string' }, help: { type: 'boolean', short: 'h' },
};

function usage(msg) {
  if (msg) process.stderr.write(`${msg}\n`);
  const head = fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 20).filter((l) => l.startsWith('//')).map((l) => l.slice(3));
  process.stderr.write(`${head.join('\n')}\n`);
  return 2;
}

/** Run one command. deps (tests only): { out, quoteVerifier, build, now }. → exit code */
export async function run(argv, deps = {}) {
  let a;
  try { a = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true }); } catch (e) { return usage(e.message); }
  const [cmd] = a.positionals;
  const o = a.values;
  if (o.help || !['attest', 'rebuild', 'list', 'verify'].includes(cmd)) return usage(o.help ? '' : `unknown command: ${cmd ?? '(none)'}`);
  const R = await loadRepo(o.repo ? path.resolve(o.repo) : findRepo(path.dirname(fileURLToPath(import.meta.url))));
  const rep = reporter(deps.out);
  const now = deps.now ?? Date.now();
  const ca = o.ca ? fs.readFileSync(o.ca) : undefined;
  const quoteVerifier = deps.quoteVerifier ?? realQuoteVerifier(R, { pccs: o.pccs });
  const threshold = o.threshold ? Number(o.threshold) : undefined;

  if (cmd === 'list') {
    if (!o.file) return usage('list: --file <signed release list> is required');
    checkList(R, rep, JSON.parse(fs.readFileSync(o.file, 'utf8')), loadKeys(R, o.keys, threshold), { now });
    return rep.code();
  }

  if (cmd === 'rebuild') {
    const role = o.role ?? 'gateway';
    if (!['gateway', 'anchor'].includes(role)) return usage('--role gateway|anchor');
    const src = sourceDigest(R, rep, role, { imageDigest: o['image-digest'], codeSha256: o['code-sha256'], rebuild: true, dockerfile: o.dockerfile, build: deps.build ?? rebuildImage });
    if (!src) return rep.code();
    const exp = expectedCompose(R, role, src.digest, src.code_sha256);
    for (const x of exp) {
      rep.ok(`compose_hash (${role}, kms ${x.kms})`, x.compose_hash);
      rep.info(`app-compose (${x.app_compose.length} bytes): ${x.app_compose.slice(0, 120)}...`);
    }
    if (o['write-app-compose']) { fs.writeFileSync(o['write-app-compose'], exp[0].app_compose); rep.info(`app-compose for kms ${exp[0].kms} written to ${o['write-app-compose']}`); }
    rep.info('MRTD and RTMR0-2 come from the dstack OS image, not from this build: see os-measurements.json');
    return rep.code();
  }

  // attest | verify
  if (!o.gateway && !o.anchor) return usage(`${cmd}: --gateway <url> and/or --anchor <url> is required`);
  const keys = loadKeys(R, o.keys, threshold);
  let listDoc = null;
  if (o.list) listDoc = JSON.parse(fs.readFileSync(o.list, 'utf8'));
  else if (cmd === 'verify' && o.gateway) {
    try {
      ({ json: listDoc } = await gatewayGet(R, o.gateway, R.P.HTTP.RELEASE_LIST, { ca }));
      rep.info(`release list fetched from the gateway (${R.P.HTTP.RELEASE_LIST}); its signature is what makes it trustworthy`);
    } catch (e) { rep.fail('release list', `not given (--list) and not fetched: ${e.message}`); }
  }
  const list = listDoc ? checkList(R, rep, listDoc, keys, { now }) : null;
  if (!listDoc && cmd === 'attest') rep.skip('release list', 'not checked (--list <file>)');
  if (listDoc && !list) listDoc = null; // a refused list is not used further

  const rebuild = cmd === 'verify' && !!o.rebuild;
  if (o['code-sha256'] && !o['image-digest'] && !rebuild) rep.info('--code-sha256 is not used without --image-digest or --rebuild');
  if (o.gateway) {
    rep.info(`--- gateway ${o.gateway}`);
    const expected = cmd === 'verify' || o['image-digest'] ? sourceDigest(R, rep, 'gateway', { imageDigest: o['image-digest'], codeSha256: o['code-sha256'], rebuild, dockerfile: o.dockerfile, build: deps.build ?? rebuildImage }) : null;
    await checkGateway(R, rep, o.gateway, { listDoc, list, keys, expected, quoteVerifier, ca, pccs: o.pccs, now });
  }
  if (o.anchor) {
    rep.info(`--- anchor ${o.anchor}`);
    const expected = cmd === 'verify' || o['anchor-image-digest'] ? sourceDigest(R, rep, 'anchor', { imageDigest: o['anchor-image-digest'], rebuild, build: deps.build ?? rebuildImage }) : null;
    await checkAnchor(R, rep, o.anchor, { list, expected, quoteVerifier, pccs: o.pccs, now });
  }
  const code = rep.code();
  rep.emit(code === 0 ? 'RESULT: all checks passed' : code === 3 ? 'RESULT: no check failed, but some were not done (SKIP): not a full verification' : 'RESULT: FAILED');
  return code;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  run(process.argv.slice(2)).then((c) => { process.exitCode = c; }, (e) => { process.stderr.write(`error: ${e.message}\n`); process.exitCode = 2; });
}
