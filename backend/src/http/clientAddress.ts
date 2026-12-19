/**
 * Request-scoped client address resolution.
 *
 * The address is resolved once at the HTTP boundary and cached in a WeakMap.
 * Route-level security controls reuse the same normalized value. Direct route
 * unit tests may call the accessor without the app factory; in that case it
 * resolves and caches the address lazily using the same rules.
 */
import type { IncomingMessage } from 'node:http';
import { readSingleHeader } from './authSecurity';
import {
  isAddressInCidr,
  resolveClientAddress,
} from '../lib/clientAddress';

const requestAddresses = new WeakMap<IncomingMessage, string>();

export function resolveRequestClientAddress(
  req: IncomingMessage,
  trustedProxyCidrs: readonly string[],
): string {
  const socketPeerAddress = req.socket?.remoteAddress;
  const peerIsTrusted = socketPeerAddress !== undefined &&
    trustedProxyCidrs.some((cidr) => isAddressInCidr(socketPeerAddress, cidr));

  // Do not parse or trust forwarding headers from an untrusted peer.
  const forwardedFor = peerIsTrusted
    ? readSingleHeader(req, 'x-forwarded-for')
    : undefined;

  const address = resolveClientAddress(
    socketPeerAddress,
    forwardedFor === undefined ? [] : [forwardedFor],
    trustedProxyCidrs,
  );
  requestAddresses.set(req, address);
  return address;
}

export function getRequestClientAddress(
  req: IncomingMessage,
  trustedProxyCidrs: readonly string[],
): string {
  return requestAddresses.get(req) ??
    resolveRequestClientAddress(req, trustedProxyCidrs);
}
