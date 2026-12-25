// ---------------------------------------------------------------------------
// Vectros sub-user invitation token utilities.
//
// The invitation token is a JWT minted by the Vectros backend with the literal
// prefix `inv_` to distinguish it from other token types. The on-the-wire format:
//
//   inv_<base64url-header>.<base64url-payload>.<base64url-signature>
//
// ============================================================================
// READ FOR DISPLAY ONLY. THE SERVER DECIDES.
// ============================================================================
//
// This module reads the token's claims so the accept page can pre-fill the
// signup form and say "expired" before the invitee types anything. It does NOT
// verify the signature, and nothing it returns is proof of anything.
//
// The signature is verified by the platform, twice, before the invitation has
// any effect: when the invitee submits the signup form, and again when they
// confirm their email and the membership is activated. A signed-in invitee's
// link request is verified by the API the same way. A forged link therefore
// shows a form, but it never gives anyone a membership.
//
// Two consequences to keep if you change this file:
//   - Make no network call here. The invitee has no session and no API key, so
//     an endpoint that needs either (`GET /v1/auth/jwks` does) refuses them.
//   - Return no free text from the token, such as an organization's name.
//     Anyone can write a token that says anything, and the page would show it
//     under this app's own address.
//
// **Fork knob.** Two constants below (`EXPECTED_ISSUER` +
// `EXPECTED_AUDIENCE`) are hardcoded with a "fork to change" comment.
// ---------------------------------------------------------------------------

import { decodeJwt } from 'jose';
import type { JWTPayload } from 'jose';

/**
 * The expected `iss` (issuer) claim — Vectros backend constant, mirrored from
 * the backend's invite-token signer. Hardcoded here intentionally — if you fork
 * the Admin App AND use your own backend, change this constant.
 */
const EXPECTED_ISSUER = 'vectros-invite';

/**
 * The expected `aud` (audience) claim. Same provenance as EXPECTED_ISSUER.
 */
const EXPECTED_AUDIENCE = 'vectros-invite-accept';

/** All Vectros invite tokens MUST begin with this prefix. */
const TOKEN_PREFIX = 'inv_';

/** The backend's own shape check for an invitee's address. Without it the claim could hold any sentence. */
const EMAIL_SHAPE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

/** Clock-drift allowance applied to `exp` + `nbf`, in seconds. */
const CLOCK_TOLERANCE_SECONDS = 30;

/**
 * Discriminated union returned by decodeInviteToken. The AcceptPage switches
 * on `kind` to pick the right UI state. By returning explicit error variants
 * rather than throwing, the decoder is safe to call with adversarial input.
 *
 * Variant semantics:
 *   - `READABLE` — the token has the expected shape and is within its time
 *     window. NOT a statement that it is genuine: see the module header.
 *   - `MALFORMED` — token shape is wrong (prefix, segment count, base64,
 *     JSON, or a missing required claim).
 *   - `INVALID_ISSUER` — `iss` or `aud` claim doesn't match expected
 *     constants: some other kind of token.
 *   - `EXPIRED` — `exp` claim is in the past (beyond skew tolerance).
 *   - `NOT_YET_VALID` — `nbf` claim is in the future (beyond skew
 *     tolerance). The backend signer sets no `nbf` today.
 */
export type InviteTokenDecodeResult =
  | { readonly kind: 'READABLE'; readonly claims: InviteTokenClaims }
  | { readonly kind: 'MALFORMED' }
  | { readonly kind: 'INVALID_ISSUER' }
  | { readonly kind: 'EXPIRED' }
  | { readonly kind: 'NOT_YET_VALID' };

/** The claims the accept page uses. UNVERIFIED — see the module header. */
export interface InviteTokenClaims {
  /** Invitee email — used to pre-fill + LOCK the signup form's email field. */
  readonly email: string;
  /**
   * The pre-created backend user-record id this invite resolves to on acceptance.
   * Set by the backend as the JWT `sub` claim when the invite is minted.
   * Seeded into Cognito by AcceptPage as `custom:uuid` so the developer-API
   * can later resolve the sub-user back to their backend user record + bound
   * AccessProfile (mirrors the dev-portal's SPA-seeds-UUID-at-signup pattern
   * used for Dev Admins).
   *
   * Null for tokens that do not carry the claim (minted before the signer
   * emitted it); AcceptPage then skips the `custom:uuid` seeding.
   */
  readonly sub: string | null;
}

/**
 * Read an invitation token's claims, without verifying them and without any
 * network call. NEVER throws. Returns a discriminated union the caller
 * switches on.
 */
export function decodeInviteToken(rawToken: string): InviteTokenDecodeResult {
  if (!rawToken.startsWith(TOKEN_PREFIX)) {
    return { kind: 'MALFORMED' };
  }
  const jwt = rawToken.slice(TOKEN_PREFIX.length);
  const parts = jwt.split('.');
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    return { kind: 'MALFORMED' };
  }

  let payload: JWTPayload;
  try {
    payload = decodeJwt(jwt);
  } catch {
    return { kind: 'MALFORMED' };
  }

  if (payload.iss !== EXPECTED_ISSUER || payload.aud !== EXPECTED_AUDIENCE) {
    return { kind: 'INVALID_ISSUER' };
  }

  const email = payload['email'];
  if (typeof email !== 'string' || !EMAIL_SHAPE.test(email) || typeof payload.exp !== 'number') {
    return { kind: 'MALFORMED' };
  }

  const nowSeconds = Math.floor(Date.now() / 1000);
  if (payload.exp <= nowSeconds - CLOCK_TOLERANCE_SECONDS) {
    return { kind: 'EXPIRED' };
  }
  if (typeof payload.nbf === 'number' && payload.nbf > nowSeconds + CLOCK_TOLERANCE_SECONDS) {
    return { kind: 'NOT_YET_VALID' };
  }

  const sub = typeof payload.sub === 'string' && payload.sub.length > 0 ? payload.sub : null;
  return { kind: 'READABLE', claims: { email, sub } };
}
