// R-WL4 (2026-12-31). Which addresses the page reader may connect to: public ones, and none of our own.
import { BlockList, isIP } from 'node:net';
import { networkInterfaces } from 'node:os';

const listOf = (family, nets) => {
  const list = new BlockList();
  for (const net of nets) {
    const [address, bits] = net.split('/');
    list.addSubnet(address, Number(bits), family);
  }
  return list;
};
// The special-purpose registries of IANA. The last one is public and answers only machines of one cloud: its host's own service.
const NOT_PUBLIC_4 = listOf('ipv4', ['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24',
  '192.88.99.0/24', '192.168.0.0/16', '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/4', '240.0.0.0/4', '168.63.129.16/32']);
// Only 2000::/3 is handed out for public use: link-local, private, mapped and translated addresses all lie outside. In it: tunnels that carry
// another address inside, and examples.
const PUBLIC_6 = listOf('ipv6', ['2000::/3']);
const NOT_PUBLIC_6 = listOf('ipv6', ['2001::/23', '2001:db8::/32', '2002::/16', '3fff::/20']);

export function isPublic(address) {
  const family = isIP(address);
  if (family === 4) return !NOT_PUBLIC_4.check(address, 'ipv4');
  return family === 6 && !address.includes('%') && PUBLIC_6.check(address, 'ipv6') && !NOT_PUBLIC_6.check(address, 'ipv6');
}

/** One spelling for one address. */
const spelled = (address) => (isIP(address) === 6 ? new URL(`http://[${address}]/`).hostname : address);
const nameOf = (host) => host.toLowerCase().replace(/\.$/, '');

/**
 * Our own places: a name, everything on the same app of the host, and whatever address they have now.
 * @param {string[]} names   host names of our services
 * @param {(name: string) => Promise<string[]>} resolve
 */
export function createOwnPlaces({ names, resolve, now = Date.now, local = () => Object.values(networkInterfaces()).flat().map((i) => i.address) }) {
  const own = new Set(names.map(nameOf));
  const apps = [...own].map((n) => /^[0-9a-f]{40}(?=[-.])/.exec(n)?.[0]).filter(Boolean);
  const known = new Map(); // name → its addresses when last asked
  let asked = null;
  let askedAt = -Infinity;
  const ask = () => Promise.all([...own].map(async (name) => known.set(name, (await resolve(name)).map(spelled)))).finally(() => { asked = null; });
  return {
    isName(host) {
      const name = nameOf(host);
      return own.has(name) || apps.some((id) => name.startsWith(id));
    },
    /** What our addresses are now → (address) => is it one of them? Looked up once for all the addresses of a name. Fails while a name was never answered: then nothing is read at all. */
    async addresses() {
      if (now() - askedAt >= 60_000) {
        try {
          await (asked ??= ask());
          askedAt = now();
        } catch (e) {
          if (known.size < own.size) throw e; // else the addresses of the last time
        }
      }
      const all = new Set([...[...known.values()].flat(), ...local().map((a) => spelled(a.split('%')[0]))]);
      return (address) => all.has(spelled(address));
    },
  };
}
