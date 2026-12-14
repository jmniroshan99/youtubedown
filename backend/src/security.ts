import ipaddr from 'ipaddr.js';
import { lookup } from 'node:dns/promises';
import { fail } from './errors';

export function publicAddress(address: string) {
  let parsed = ipaddr.parse(address);
  if (parsed.kind() === 'ipv6' && (parsed as ipaddr.IPv6).isIPv4MappedAddress()) parsed = (parsed as ipaddr.IPv6).toIPv4Address();
  if (parsed.range() !== 'unicast') throw new Error('TARGET_REJECTED');
  return address;
}
export function mediaUrl(value: string) {
  try {
    if (value.length > 4096 || /[\x00-\x20\x7f\\]/.test(value)) throw new Error();
    const url = new URL(value);
    const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port ||
      host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.includes('%')) throw new Error();
    if (ipaddr.isValid(host)) publicAddress(host);
    url.hash = '';
    return url;
  } catch {
    fail(400, 'INVALID_URL', 'Use a public HTTP or HTTPS URL on a standard web port, without credentials.');
  }
}
export async function publicTarget(host: string, resolveAddresses: (name: string, options: { all: true }) => Promise<{ address: string; family: number }[]> = lookup) {
  const name = host.replace(/^\[|\]$/g, '');
  const addresses = await resolveAddresses(name, { all: true });
  if (!addresses.length) throw new Error('DNS_RESOLUTION_FAILED');
  for (const { address } of addresses) publicAddress(address);
  // Use the validated numeric address when opening the socket: no second DNS resolution.
  // Netlify's Lambda runtime normally uses IPv4 outbound connections. Prefer a
  // validated A record over AAAA without ever resolving a second time.
  return addresses.find(address => address.family === 4) || addresses[0];
}
export function downloadFilename(title: string, extension: string) {
  if (!/^[a-z0-9]{1,10}$/.test(extension)) throw new Error('INVALID_FORMAT');
  const clean = title.normalize('NFC').replace(/[\p{Cc}\p{Cf}<>:"/\\|?*]/gu, ' ').replace(/\s+/g, ' ').replace(/\.{2,}/g, '.').trim().replace(/[. ]+$/, '');
  const bounded = [...clean].reduce((text, char) => Buffer.byteLength(text + char) <= 170 ? text + char : text, '');
  return `youtubedown - ${bounded || 'Untitled video'}.${extension}`;
}
export function objectExpiry(path: string, user?: string, id?: string) {
  const match = /^ephemeral\/([0-9a-f-]{36})__([0-9a-f-]{36})__(\d{10,12})\.([a-z0-9]{1,10})$/.exec(path);
  if (!match || (user && match[1] !== user) || (id && match[2] !== id)) return null;
  return Number(match[3]);
}
