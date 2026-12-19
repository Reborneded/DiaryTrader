import { isIP } from 'node:net';

export class ClientAddressError extends Error {
  public override readonly name = 'ClientAddressError';
  public readonly statusCode = 400;
  public readonly code = 'INVALID_CLIENT_ADDRESS';
}

interface ParsedAddress {
  readonly bytes: Buffer;
  readonly version: 4 | 6;
}

interface ParsedCidr extends ParsedAddress {
  readonly prefixLength: number;
}

function parseIpv4(value: string): Buffer | undefined {
  if (isIP(value) !== 4) return undefined;
  const parts = value.split('.');
  if (parts.length !== 4) return undefined;
  const bytes = parts.map((part) => Number(part));
  if (bytes.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return undefined;
  }
  return Buffer.from(bytes);
}

function parseIpv6(value: string): Buffer | undefined {
  if (isIP(value) !== 6 || value.includes('%')) return undefined;

  let address = value.toLowerCase();
  if (address.includes('.')) {
    const separator = address.lastIndexOf(':');
    if (separator < 0) return undefined;
    const ipv4 = parseIpv4(address.slice(separator + 1));
    if (ipv4 === undefined) return undefined;
    const high = ((ipv4[0] as number) << 8) | (ipv4[1] as number);
    const low = ((ipv4[2] as number) << 8) | (ipv4[3] as number);
    address = address.slice(0, separator + 1) + high.toString(16) + ':' + low.toString(16);
  }

  const halves = address.split('::');
  if (halves.length > 2) return undefined;
  const left = halves[0] === '' ? [] : (halves[0] as string).split(':');
  const right = halves.length === 1 || halves[1] === ''
    ? []
    : (halves[1] as string).split(':');
  const missing = 8 - left.length - right.length;
  if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 1)) {
    return undefined;
  }

  const groups = [...left, ...Array<string>(missing).fill('0'), ...right];
  if (groups.length !== 8 || groups.some((group) => !/^[0-9a-f]{1,4}$/.test(group))) {
    return undefined;
  }

  const bytes = Buffer.alloc(16);
  groups.forEach((group, index) => bytes.writeUInt16BE(Number.parseInt(group, 16), index * 2));
  return bytes;
}

function parseAddress(value: string): ParsedAddress | undefined {
  const version = isIP(value);
  if (version === 4) {
    const bytes = parseIpv4(value);
    return bytes === undefined ? undefined : { bytes, version: 4 };
  }
  if (version !== 6) return undefined;

  const bytes = parseIpv6(value);
  if (bytes === undefined) return undefined;

  const isMappedIpv4 =
    bytes.subarray(0, 10).every((byte) => byte === 0) &&
    bytes[10] === 0xff &&
    bytes[11] === 0xff;
  if (isMappedIpv4) {
    return { bytes: bytes.subarray(12), version: 4 };
  }
  return { bytes, version: 6 };
}

function parseCidr(value: string): ParsedCidr | undefined {
  const parts = value.split('/');
  if (parts.length > 2 || parts[0] === '') return undefined;
  const parsed = parseAddress(parts[0] as string);
  if (parsed === undefined) return undefined;

  const rawPrefix = parts[1];
  let prefixLength = rawPrefix === undefined
    ? parsed.version === 4 ? 32 : 128
    : Number(rawPrefix);
  if (
    rawPrefix !== undefined &&
    (!/^(0|[1-9][0-9]{0,2})$/.test(rawPrefix) || !Number.isInteger(prefixLength))
  ) {
    return undefined;
  }

  // IPv4-mapped IPv6 CIDRs with a /96-or-longer prefix normalize to IPv4.
  if (isIP(parts[0] as string) === 6 && parsed.version === 4) {
    if (prefixLength < 96) return undefined;
    prefixLength -= 96;
  }

  const maxPrefix = parsed.version === 4 ? 32 : 128;
  if (prefixLength < 0 || prefixLength > maxPrefix) return undefined;
  return { ...parsed, prefixLength };
}

export function isValidIpCidr(value: string): boolean {
  return parseCidr(value) !== undefined;
}

export function isAddressInCidr(address: string, cidr: string): boolean {
  const parsedAddress = parseAddress(address);
  const parsedCidr = parseCidr(cidr);
  if (
    parsedAddress === undefined ||
    parsedCidr === undefined ||
    parsedAddress.version !== parsedCidr.version
  ) {
    return false;
  }

  const wholeBytes = Math.floor(parsedCidr.prefixLength / 8);
  const remainingBits = parsedCidr.prefixLength % 8;
  for (let index = 0; index < wholeBytes; index += 1) {
    if (parsedAddress.bytes[index] !== parsedCidr.bytes[index]) return false;
  }
  if (remainingBits > 0) {
    const mask = (0xff << (8 - remainingBits)) & 0xff;
    if (
      ((parsedAddress.bytes[wholeBytes] as number) & mask) !==
      ((parsedCidr.bytes[wholeBytes] as number) & mask)
    ) {
      return false;
    }
  }
  return true;
}

/** Canonical, family-tagged byte representation suitable as an HMAC input. */
export function normalizeIpAddress(value: string): string {
  const parsed = parseAddress(value);
  if (parsed === undefined) throw new ClientAddressError('Invalid IP address');
  return (parsed.version === 4 ? 'ipv4:' : 'ipv6:') + parsed.bytes.toString('hex');
}

/**
 * Uses X-Forwarded-For only when the immediate socket peer is trusted.
 * Trusted proxies must overwrite the header with exactly one client address;
 * multi-hop or comma-separated chains are rejected instead of guessed.
 */
export function resolveClientAddress(
  socketPeerAddress: string | undefined,
  forwardedForValues: readonly string[],
  trustedProxyCidrs: readonly string[],
): string {
  if (socketPeerAddress === undefined) {
    throw new ClientAddressError('Socket peer address is unavailable');
  }

  const peer = normalizeIpAddress(socketPeerAddress);
  const trusted = trustedProxyCidrs.some((cidr) => isAddressInCidr(socketPeerAddress, cidr));
  if (!trusted || forwardedForValues.length === 0) return peer;

  if (forwardedForValues.length !== 1) {
    throw new ClientAddressError('Ambiguous forwarded client address');
  }
  const forwarded = forwardedForValues[0]?.trim();
  if (forwarded === undefined || forwarded === '' || forwarded.includes(',')) {
    throw new ClientAddressError('Malformed forwarded client address');
  }
  return normalizeIpAddress(forwarded);
}
