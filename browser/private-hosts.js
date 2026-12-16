// (276) Members' browsers must never reach the server's own network: loopback, private ranges,
// link-local/metadata, and local-only names. Literal check (hostnames and IPs) plus a DNS check.
import dns from 'node:dns/promises';
import net from 'node:net';

export function isPrivateHost(host) {
  let h = String(host ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal') || h.endsWith('.lan') || h.endsWith('.home.arpa')) return true;
  if (net.isIPv4(h)) {
    const [a, b] = h.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  if (net.isIPv6(h)) {
    if (h === '::1' || h === '::') return true;
    if (/^f[cd]/.test(h) || /^fe[89ab]/.test(h)) return true;
    const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(h);
    return m ? isPrivateHost(m[1]) : false;
  }
  if (!h.includes('.')) return true; // bare intranet names
  if (/^\d+$/.test(h) || /^0x[0-9a-f]+$/i.test(h)) return true; // numeric tricks
  return false;
}

/** True when the name resolves to a private address (DNS rebinding style hostnames). */
export async function resolvesPrivate(host) {
  if (net.isIP(String(host).replace(/^\[|\]$/g, ''))) return isPrivateHost(host);
  try {
    const all = await dns.lookup(host, { all: true });
    return all.some((a) => isPrivateHost(a.address));
  } catch { return false; /* unresolvable: the navigation will fail by itself */ }
}
