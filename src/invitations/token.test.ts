// ---------------------------------------------------------------------------
// decodeInviteToken tests.
//
// NOTHING IS MOCKED HERE ON PURPOSE. The tokens are built the way the backend
// signer builds them, the real jose decoder reads them, and `fetch` throws. An
// invitee has no session and no API key, so a decoder that needs the network
// fails every invitation; an earlier version did, and tests with a mocked jose
// could not see it.
// ---------------------------------------------------------------------------

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { decodeInviteToken } from './token';

const NOW = 1_800_000_000;

function b64url(value: string): string {
  let binary = '';
  for (const byte of new TextEncoder().encode(value)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

/** The claims the backend signer sets, with a 64-byte (ES256-sized) signature. */
function token(overrides: Record<string, unknown> = {}): string {
  const claims = {
    iss: 'vectros-invite',
    aud: 'vectros-invite-accept',
    sub: 'ac915cda-0000-4000-8000-52e5c9097acd',
    tenant_id: 'tenant-1',
    context_id: 'default',
    email: 'invitee@example.com',
    iat: NOW,
    exp: NOW + 3600,
    ...overrides,
  };
  const header = b64url(JSON.stringify({ alg: 'ES256', typ: 'JWT', kid: 'key-1' }));
  return `inv_${header}.${b64url(JSON.stringify(claims))}.${'A'.repeat(86)}`;
}

const fetchSpy = vi.fn(() => {
  throw new Error('the decoder must not use the network');
});

beforeEach(() => {
  vi.useFakeTimers({ now: NOW * 1000 });
  vi.stubGlobal('fetch', fetchSpy);
});

afterEach(() => {
  expect(fetchSpy).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('decodeInviteToken — a genuine-shaped token', () => {
  it('is readable without any network call', () => {
    expect(decodeInviteToken(token())).toEqual({
      kind: 'READABLE',
      claims: {
        email: 'invitee@example.com',
        sub: 'ac915cda-0000-4000-8000-52e5c9097acd',
      },
    });
  });

  it('reads a non-ASCII email', () => {
    const result = decodeInviteToken(token({ email: 'zoë@example.com' }));
    expect(result.kind === 'READABLE' && result.claims.email).toBe('zoë@example.com');
  });

  it.each([undefined, '', 42])('gives a null sub for %s', (sub) => {
    const result = decodeInviteToken(token({ sub }));
    expect(result.kind === 'READABLE' && result.claims.sub).toBeNull();
  });

  it('does not pass on free text from the token', () => {
    const result = decodeInviteToken(token({ orgName: 'Any Bank', inviterName: 'Anyone' }));
    expect(JSON.stringify(result)).not.toMatch(/Any/);
  });
});

describe('decodeInviteToken — MALFORMED', () => {
  it.each([
    ['an empty string', ''],
    ['no inv_ prefix', token().slice(4)],
    ['only the prefix', 'inv_'],
    ['two segments', 'inv_one.two'],
    ['four segments', `${token()}.four`],
    ['an empty payload', 'inv_h..sig'],
    ['an empty signature', 'inv_h.p.'],
    ['a payload that is not base64url', 'inv_h.%%%.sig'],
    ['a payload that is not JSON', `inv_h.${b64url('nope')}.sig`],
    ['a payload that is not an object', `inv_h.${b64url('"text"')}.sig`],
    ['a payload cut short', `inv_h.${b64url('{"iss":"vectros-in')}.sig`],
  ])('%s', (_name, raw) => {
    expect(decodeInviteToken(raw)).toEqual({ kind: 'MALFORMED' });
  });

  it.each([
    { email: undefined },
    { email: '' },
    { email: 123 },
    { email: 'Your account is suspended, call us' },
    { email: 'call us @ example.com' },
    { exp: undefined },
    { exp: 'soon' },
  ])('a required claim is missing or of the wrong type: %o', (overrides) => {
    expect(decodeInviteToken(token(overrides))).toEqual({ kind: 'MALFORMED' });
  });
});

describe('decodeInviteToken — another kind of token', () => {
  it.each([
    { iss: 'vectros-scoped-token' },
    { iss: undefined },
    { aud: 'vectros-api' },
    { aud: undefined },
  ])('%o', (overrides) => {
    expect(decodeInviteToken(token(overrides))).toEqual({ kind: 'INVALID_ISSUER' });
  });
});

describe('decodeInviteToken — the time window, with 30 seconds of clock drift', () => {
  it.each([
    ['exp', NOW - 29, 'READABLE'],
    ['exp', NOW - 30, 'EXPIRED'],
    ['nbf', NOW + 30, 'READABLE'],
    ['nbf', NOW + 31, 'NOT_YET_VALID'],
  ])('%s at %i is %s', (claim, value, kind) => {
    expect(decodeInviteToken(token({ [claim]: value })).kind).toBe(kind);
  });
});
