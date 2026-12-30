// Requirement labels in comments (R-G8, G4, I14, section N, ...) are explained in GLOSSARY.md at the repository root.
// @idyl/provider-tee — verify each provider enclave and forward to it, one module per provider behind
// one interface (rules G4, R-P1–R-P4, R-P6, R-K1, I2 of the system logic).
// The gateway imports createProviders from this file by fixed path (services/gateway-tee/src/main.js).
//
// createProviders({ pools, routes, releaseKeys, releaseThreshold, acceptedList, now, onAlert, log, modules })
//   pools        { tinfoil: [key...], near: [...], phala: [...] } (the gateway's validateEnv; CVM secrets)
//   routes       measured route config: [{ id: '<provider>:<upstream model>', provider, upstream_model, tools?,
//                reasoning_effort?, context_window? (tokens, the provider's published figure), availability?, cost?,
//                max_tps?, abort_delay_ms? }]. No cost price: those live only in
//                the gateway's IDYL_PROVIDER_PRICES secret, which the gateway reads; it refuses provider_price in the config
//                (route_price_in_config, policy 2026-12-16), and this module never passes one on in routes()
//   releaseKeys  release public key(s) (R-G7) that sign the AcceptedList; from the measured config
//   releaseThreshold  distinct release keys that must sign it: the measured config's release_threshold (default 1;
//                out of 1..releaseKeys.length → every list refused, fail closed)
//   acceptedList the signed AcceptedList to start with (optional; later: providers.loadAcceptedList(doc))
//   nearBuilds   createNearBuilds(...): what is fetched and kept to judge new code of NEAR's (R-P3 build rule); one for all instances
//   buildRule    () → false while the operator has switched that rule off
//   openHost     the host name of the provider without a TEE (grade open), from the measured config; none: its routes stay down
//   modules      override (tests); default: the real modules
// Without release keys or an AcceptedList in force every check fails closed (G4: measurement ∉ list).
import { createProviderApi } from './src/api.js';

export { ProviderError, CheckFailed } from './src/errors.js';
export { createProviderApi, loadRoutes } from './src/api.js';
export { createNearBuilds } from './src/near-builds.js';
export { PROVIDERS, GRADE, ROUTE_ID_SEP, routeIdOf, MEASUREMENT_KINDS, PROOF } from './src/constants.js';

export async function defaultModules({ openHost = null } = {}) {
  const out = {};
  const load = async (name, path, how) => {
    try {
      const m = await import(path);
      out[name] = m.createModule(how);
    } catch {
      /* a provider module that cannot load leaves its routes down (fail closed) */
    }
  };
  await load('tinfoil', './src/providers/tinfoil.js');
  await load('near', './src/providers/near.js');
  await load('phala', './src/providers/phala.js');
  if (openHost !== null) await load('outside', './src/providers/outside.js', { host: openHost });
  return out;
}

export async function createProviders(opts = {}) {
  const modules = opts.modules ?? (await defaultModules({ openHost: opts.openHost ?? null }));
  return createProviderApi({ ...opts, modules });
}
