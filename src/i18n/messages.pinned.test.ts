// ---------------------------------------------------------------------------
// messages.pinned — exact wording for messages that state platform behaviour.
//
// These messages tell an operator what the API does: which status code a key
// gets after a revoke or a profile delete, and how storage is charged. A
// rewording that changes the claim must change this test too, so the claim is
// checked against the platform before it ships. One of them once shipped
// saying 401 where the API answers 403.
//
// It reads the real merged catalog (`MESSAGES_BY_LOCALE`), the same object
// <IntlProvider> renders from, so an override in a per-area catalog is pinned
// too.
// ---------------------------------------------------------------------------

import { describe, expect, it } from 'vitest';

import { MESSAGES_BY_LOCALE } from './IntlProvider';

const en: Record<string, string> = MESSAGES_BY_LOCALE.en ?? {};

describe('messages that state platform behaviour keep their exact wording', () => {
  it('deleting an access profile: bound scoped keys get 403, and 401 on the inference endpoints', () => {
    expect(en['access.profiles.deleteConfirm.body']).toBe(
      'This removes the binding in {contextId}. Scoped API keys bound to this profile will start returning 403 ' +
        '(401 on the inference endpoints) within ~5 minutes (the time authorization is cached). This cannot be undone.',
    );
  });

  it('revoking a scoped key: anything still using it gets 403', () => {
    expect(en['keys.revokeConfirmWarning']).toBe(
      'This takes effect within ~5 minutes (the time authorization is cached). Anything currently using this key ' +
        'will start receiving 403 errors once the cache flushes.',
    );
  });

  it('the usage estimate note: storage is charged weekly on the bytes held', () => {
    expect(en['usage.estimateNote']).toBe(
      'Storage is an in-period estimate: a month at your current stored bytes. Storage is charged weekly on the ' +
        'bytes held. Credit values are rounded down to whole credits, except overage, which is shown as billed.',
    );
  });

  it('none of them says 401 alone or end-of-cycle billing', () => {
    for (const id of ['access.profiles.deleteConfirm.body', 'keys.revokeConfirmWarning', 'usage.estimateNote']) {
      expect(en[id]).not.toMatch(/receiving 401|returning 401 within|end of the cycle/);
    }
  });
});
