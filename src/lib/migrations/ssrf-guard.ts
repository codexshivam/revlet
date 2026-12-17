import dns from 'node:dns/promises';
import net from 'node:net';

const ALLOWED_IMAP_PORTS = new Set([993, 143]);
const BLOCKED_HOST_SUFFIXES = ['.local', '.internal', '.localhost', '.localdomain', '.arpa'];

function ipv4ToInt(ip: string): number {
  const parts = ip.split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return -1;
  }
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

function inCidr4(ipInt: number, base: string, prefix: number): boolean {
  const baseInt = ipv4ToInt(base);
  if (baseInt < 0 || ipInt < 0) return true;
  const mask = prefix === 0 ? 0 : (~((1 << (32 - prefix)) - 1)) >>> 0;
  return (ipInt & mask) === (baseInt & mask);
}

const RESERVED_IPV4_CIDRS: Array<[string, number]> = [
  ['0.0.0.0', 8],       // Current network
  ['10.0.0.0', 8],      // RFC 1918 private
  ['100.64.0.0', 10],   // Carrier-grade NAT
  ['127.0.0.0', 8],     // Loopback
  ['169.254.0.0', 16],  // Link-local / Cloud metadata (AWS/GCP/Azure)
  ['172.16.0.0', 12],   // RFC 1918 private
  ['192.0.0.0', 24],    // IETF protocol assignments
  ['192.0.2.0', 24],    // TEST-NET-1
  ['192.168.0.0', 16],  // RFC 1918 private
  ['198.18.0.0', 15],   // Benchmarking
  ['198.51.100.0', 24], // TEST-NET-2
  ['203.0.113.0', 24],  // TEST-NET-3
  ['224.0.0.0', 4],     // Multicast
  ['240.0.0.0', 4],     // Reserved / Broadcast
];

/**
 * Returns true if an IPv4 or IPv6 address is private, loopback, link-local,
 * cloud-metadata, or otherwise unsafe for outbound worker connections.
 */
export function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip = String(rawIp || '').trim().toLowerCase();
  if (!ip) return true;

  if (net.isIPv4(ip)) {
    const ipInt = ipv4ToInt(ip);
    if (ipInt < 0) return true;
    return RESERVED_IPV4_CIDRS.some(([base, prefix]) => inCidr4(ipInt, base, prefix));
  }

  if (net.isIPv6(ip)) {
    // Restrict to global unicast, excluding documentation and transition ranges.
    if (ip.includes('%')) return true;
    const canonical = new URL(`http://[${ip}]/`).hostname.slice(1, -1);
    return !/^[23][a-f0-9]{3}:/.test(canonical) ||
      /^(2001:(?:[0-1]?[a-f0-9]{1,2}|db8):|2002:|3ff[0-f]:)/.test(canonical);
  }

  return true;
}

export function sanitizeHeaderString(value: string): string {
  return String(value || '').replace(/[\r\n\0]/g, '').trim();
}

export interface SafeImapTarget {
  host: string;
  port: number;
  resolvedIp: string;
}

/**
 * Validates an IMAP host & port against SSRF vectors before opening any socket.
 */
export async function validateSafeImapHost(rawHost: string, rawPort: number): Promise<SafeImapTarget> {
  const host = sanitizeHeaderString(rawHost).toLowerCase();
  const port = Number(rawPort);

  if (!Number.isInteger(port) || !ALLOWED_IMAP_PORTS.has(port)) {
    throw new Error('Only standard IMAP ports 993 (TLS) and 143 (STARTTLS) are permitted.');
  }

  if (!host || host.length > 253) {
    throw new Error('Please enter a valid IMAP server hostname.');
  }

  if (
    host === 'localhost' ||
    BLOCKED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))
  ) {
    throw new Error('Local or internal hostnames are not allowed.');
  }

  // Reject raw IP literals if private/reserved, or disallow raw IPs altogether in favor of hostnames
  if (net.isIP(host)) {
    if (isPrivateOrReservedIp(host)) {
      throw new Error('Private or reserved IP addresses are not permitted.');
    }
    return { host, port, resolvedIp: host };
  }

  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(host)) {
    throw new Error('Invalid IMAP hostname format.');
  }

  const addresses = await dns.lookup(host, { all: true, verbatim: true }).catch(() => []);
  if (!addresses.length) {
    throw new Error(`Could not resolve DNS for "${host}". Check the hostname and try again.`);
  }

  for (const addr of addresses) {
    if (isPrivateOrReservedIp(addr.address)) {
      throw new Error(`Connection blocked: "${host}" resolves to a private or reserved network address.`);
    }
  }

  return { host, port, resolvedIp: addresses[0].address };
}
