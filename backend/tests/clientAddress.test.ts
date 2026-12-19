import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getRequestClientAddress, resolveRequestClientAddress } from '../src/http/clientAddress';
import {
  ClientAddressError,
  isAddressInCidr,
  isValidIpCidr,
  normalizeIpAddress,
  resolveClientAddress,
} from '../src/lib/clientAddress';

test('validates IPv4, IPv6 and CIDR prefixes', () => {
  for (const cidr of [
    '127.0.0.1/32',
    '10.0.0.0/8',
    '0.0.0.0/0',
    '::1/128',
    '2001:db8::/32',
    '::ffff:192.0.2.0/120',
  ]) {
    assert.equal(isValidIpCidr(cidr), true, cidr);
  }
  for (const cidr of [
    '127.0.0.1/33',
    '127.0.0.1/-1',
    '127.0.0.1/08',
    'not-an-ip/24',
    '2001:db8::/129',
    '127.0.0.1/24/2',
    'fe80::1%eth0/64',
  ]) {
    assert.equal(isValidIpCidr(cidr), false, cidr);
  }
});

test('CIDR matching handles IPv4, IPv6, boundaries and mapped IPv4', () => {
  assert.equal(isAddressInCidr('10.2.3.4', '10.0.0.0/8'), true);
  assert.equal(isAddressInCidr('11.2.3.4', '10.0.0.0/8'), false);
  assert.equal(isAddressInCidr('2001:db8::1', '2001:db8::/32'), true);
  assert.equal(isAddressInCidr('2001:db9::1', '2001:db8::/32'), false);
  assert.equal(isAddressInCidr('::ffff:127.0.0.1', '127.0.0.0/8'), true);
  assert.equal(isAddressInCidr('127.0.0.1', '::ffff:127.0.0.1/128'), true);
});

test('normalizes addresses to family-tagged byte strings', () => {
  assert.equal(normalizeIpAddress('127.0.0.1'), 'ipv4:7f000001');
  assert.equal(normalizeIpAddress('::ffff:127.0.0.1'), 'ipv4:7f000001');
  assert.equal(normalizeIpAddress('::1'), 'ipv6:00000000000000000000000000000001');
  assert.throws(() => normalizeIpAddress('not-an-ip'), ClientAddressError);
});

test('ignores forwarded headers from untrusted socket peers', () => {
  assert.equal(
    resolveClientAddress('198.51.100.10', ['203.0.113.99'], ['127.0.0.1/32']),
    'ipv4:c633640a',
  );
});

test('uses forwarded address only from a trusted immediate peer', () => {
  assert.equal(
    resolveClientAddress('::ffff:127.0.0.1', ['203.0.113.17'], ['127.0.0.0/8']),
    'ipv4:cb007111',
  );
  assert.equal(
    resolveClientAddress('127.0.0.1', [], ['127.0.0.0/8']),
    'ipv4:7f000001',
  );
});

test('rejects ambiguous or malformed forwarded addresses from trusted proxies', () => {
  for (const values of [
    ['203.0.113.1', '203.0.113.2'],
    ['203.0.113.1, 198.51.100.2'],
    ['not-an-ip'],
    [''],
  ]) {
    assert.throws(
      () => resolveClientAddress('127.0.0.1', values, ['127.0.0.1/32']),
      ClientAddressError,
    );
  }
  assert.throws(
    () => resolveClientAddress(undefined, [], []),
    ClientAddressError,
  );
});


test('request client address ignores forwarding headers from untrusted peers and caches the result', () => {
  const req = {
    socket: { remoteAddress: '198.51.100.10' },
    rawHeaders: ['X-Forwarded-For', '203.0.113.99, 203.0.113.100'],
    headers: { 'x-forwarded-for': '203.0.113.99, 203.0.113.100' },
  } as unknown as import('node:http').IncomingMessage;

  const resolved = resolveRequestClientAddress(req, ['127.0.0.1/32']);
  assert.equal(resolved, 'ipv4:c633640a');
  assert.equal(getRequestClientAddress(req, ['127.0.0.1/32']), resolved);
});

test('request client address uses one forwarded address from a trusted proxy', () => {
  const req = {
    socket: { remoteAddress: '::ffff:127.0.0.1' },
    rawHeaders: ['X-Forwarded-For', '203.0.113.17'],
    headers: { 'x-forwarded-for': '203.0.113.17' },
  } as unknown as import('node:http').IncomingMessage;

  assert.equal(
    resolveRequestClientAddress(req, ['127.0.0.0/8']),
    'ipv4:cb007111',
  );
});

test('request client address rejects duplicate forwarded headers from a trusted proxy', () => {
  const req = {
    socket: { remoteAddress: '127.0.0.1' },
    rawHeaders: ['X-Forwarded-For', '203.0.113.1', 'X-Forwarded-For', '203.0.113.2'],
    headers: { 'x-forwarded-for': ['203.0.113.1', '203.0.113.2'] },
  } as unknown as import('node:http').IncomingMessage;

  assert.throws(
    () => resolveRequestClientAddress(req, ['127.0.0.1/32']),
    /Malformed request/,
  );
});
