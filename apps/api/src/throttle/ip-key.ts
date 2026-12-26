import { isIPv4, isIPv6 } from 'node:net';

/**
 * Turns a client address into the key we count failures against.
 *  - IPv4-mapped IPv6 ("::ffff:1.2.3.4") is the same machine as "1.2.3.4".
 *  - A whole IPv6 /64 belongs to ONE customer (ISPs hand out /64 or bigger), so counting per full
 *    address would give an attacker 2^64 free identities. We count per /64 instead.
 */
export function ipKey(raw: string | undefined): string {
  if (!raw) return 'unknown';
  let ip = raw.split('%')[0]!.toLowerCase(); // drop an IPv6 zone id ("fe80::1%eth0")
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(ip);
  if (mapped) ip = mapped[1]!;
  if (isIPv4(ip)) return ip;
  if (!isIPv6(ip)) return 'unknown';

  // Expand "::" so we always have 8 groups, then keep the first 4 (the /64 prefix).
  const [head = '', tail = ''] = ip.split('::');
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const groups = ip.includes('::') ? [...h, ...Array(8 - h.length - t.length).fill('0'), ...t] : h;
  return groups
    .slice(0, 4)
    .map((g) => g.padStart(4, '0'))
    .join(':')
    .concat('::/64');
}
