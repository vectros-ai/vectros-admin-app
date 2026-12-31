// ---------------------------------------------------------------------------
// LogsPage tests.
//
// Pinning (the contracts this file locks down):
//   1. Idle state — no query fires before the user clicks Fetch.
//   2. Page meta renders up-front.
//   3. Default time window is "last 1 hour" — start strictly before end.
//   4. Preset chips update pending range without auto-firing the query.
//   5. Clicking Fetch sends a request with the expected ISO-UTC shape. The
//      request body carries NO tenantId — the backend derives the tenant from
//      the caller's token (SDK 0.8.8 dropped the field). The active
//      tenant only selects which Vectros API client/token issues the call.
//   6. Empty result set → empty-state copy + hint.
//   7. With entries → table renders all visible columns.
//   8. data.truncated = true → truncation banner visible above the table.
//   9. SDK error → error Alert with the SDK error message.
//  10. Invalid keyId (out of `[A-Za-z0-9_-]{1,64}`) disables Fetch + shows
//      the inline validation message.
//  11. start >= end disables Fetch + shows the time-range validation message; a range over 7 days does too.
//  12. Errors-only toggle flips aria-pressed.
//  13. Refresh button — disabled in idle, enabled after first apply, refetches.
// ---------------------------------------------------------------------------

import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { TestIntlProvider } from '../../test/intl';
import { VectrosError } from '../../api/vectrosApi';
import { useDeveloperApi } from '../../api/developerApi';
import type * as DeveloperApi from '../../api/developerApi';
import { TestTenantProvider, TEST_TENANT_ID } from '../../test/TestTenantProvider';
import { LogsPage, shouldRetryLogsQuery } from './LogsPage';

// Both the context selector AND the logs read go through the owner-gated
// developer API; mock the hook so the whole page is deterministic in tests.
vi.mock('../../api/developerApi', async (importOriginal) => {
  const actual = await importOriginal<typeof DeveloperApi>();
  return {
    ...actual,
    useDeveloperApi: vi.fn(),
  };
});

/** Contexts the selector offers — includes the auto-seeded `default`. */
const CONTEXTS = [
  { contextId: 'vectros-admin' },
  { contextId: 'default' },
  { contextId: 'engineering' },
];

// Three entries spanning the 2xx / 4xx / 5xx classes so we can pin chip
// coloring + row backgrounds in one render.
const SAMPLE_ENTRIES = [
  {
    // An older row where requestId/errorCode serialized as the literal string
    // "null" — must be normalized to "absent" and render nothing.
    timestamp: '2026-05-30T14:23:11.482Z',
    method: 'POST',
    resource: 'documents',
    contextId: 'vectros-admin',
    status: 201,
    keyId: 'key_abc123',
    durationMs: 145,
    path: '/v1/documents',
    requestId: 'null',
    errorCode: 'null',
  },
  {
    timestamp: '2026-05-30T14:23:09.100Z',
    method: 'GET',
    resource: 'records',
    status: 404,
    keyId: 'key_abc123',
    durationMs: 22,
    path: '/v1/records/missing-id',
    requestId: 'req_9f8e7d6c5b4a',
  },
  {
    timestamp: '2026-05-30T14:23:05.000Z',
    method: 'DELETE',
    resource: 'records',
    status: 500,
    keyId: 'key_xyz',
    durationMs: 3100,
    path: '/v1/records/some-id',
  },
  {
    // A typed rejection (0.36+): the row carries both the correlation id and
    // the machine-readable errorCode explaining the 429.
    timestamp: '2026-05-30T14:23:01.000Z',
    method: 'POST',
    resource: 'chat',
    status: 429,
    keyId: 'key_abc123',
    durationMs: 8,
    path: '/v1/chat',
    requestId: 'req_1a2b3c4d5e6f',
    errorCode: 'RATE_LIMITED',
  },
];

const SAMPLE_RESPONSE = {
  entries: SAMPLE_ENTRIES,
  truncated: false,
  queryDurationMs: 412,
  // AdminLogsResponse still echoes the resolved tenantId in the RESPONSE
  // (the request no longer carries it — backend derives it from the token).
  tenantId: TEST_TENANT_ID,
};

interface MockOverrides {
  getAdminLogs?: ReturnType<typeof vi.fn>;
  listAppContexts?: ReturnType<typeof vi.fn>;
}

function makeMockDevApi(overrides: MockOverrides = {}) {
  return {
    getAdminLogs:
      overrides.getAdminLogs ?? vi.fn().mockResolvedValue(SAMPLE_RESPONSE),
    listAppContexts:
      overrides.listAppContexts ??
      vi.fn().mockResolvedValue({ data: CONTEXTS, nextCursor: null }),
    createAppContext: vi.fn(),
    deleteAppContext: vi.fn(),
    listScopedKeys: vi.fn(),
    revokeScopedKey: vi.fn(),
  };
}

function renderPage(opts: { devApi?: ReturnType<typeof makeMockDevApi> } = {}) {
  const devApi = opts.devApi ?? makeMockDevApi();
  vi.mocked(useDeveloperApi).mockReturnValue(devApi as never);
  const utils = render(
    <TestIntlProvider>
      <MemoryRouter>
        <TestTenantProvider>
          <LogsPage />
        </TestTenantProvider>
      </MemoryRouter>
    </TestIntlProvider>,
  );
  return { ...utils, devApi };
}

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('LogsPage', () => {
  it('renders the page meta up-front', () => {
    renderPage();
    expect(
      screen.getByRole('heading', { level: 1, name: /activity logs/i }),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/request and response bodies are never logged/i),
    ).toBeInTheDocument();
  });

  it('shows the idle state and does NOT fire a query before Fetch is clicked', () => {
    const { devApi } = renderPage();
    expect(
      screen.getByText(/click fetch logs to query/i),
    ).toBeInTheDocument();
    // Query never fires on mount — explicit user action only.
    expect(devApi.getAdminLogs).not.toHaveBeenCalled();
  });

  it('seeds the datetime pickers with the last-1h window', () => {
    // Pin "now" inside this test so the gap calculation is deterministic.
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-30T15:00:00Z'));
    try {
      renderPage();
      const startTime = screen.getByLabelText(/^from$/i) as HTMLInputElement;
      const endTime = screen.getByLabelText(/^to$/i) as HTMLInputElement;
      // The picker shows local time — its value depends on the test
      // machine's TZ. The invariant we can pin without hard-coding TZ
      // is the ORDERING and the GAP.
      expect(new Date(startTime.value).getTime()).toBeLessThan(
        new Date(endTime.value).getTime(),
      );
      const gapMs =
        new Date(endTime.value).getTime() - new Date(startTime.value).getTime();
      expect(Math.abs(gapMs - 60 * 60 * 1000)).toBeLessThan(1000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('rounds the window end UP to the next minute, never down to "now"', () => {
    // A "now" that sits mid-minute (not on a :00 boundary) — the case the
    // previous test can't exercise, since pinning exactly on a minute
    // boundary makes ceil() and floor() produce the identical result and
    // would pass just as well on a regression back to flooring. This test
    // pins 22.072s into the minute specifically to distinguish the two: a
    // floored window would end at `15:00:00`, excluding anything that
    // happened in the 22s before the page loaded; the correct, ceiled
    // window ends at `15:01:00`, always at-or-after "now".
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-30T15:00:22.072Z'));
    try {
      renderPage();
      const endTime = screen.getByLabelText(/^to$/i) as HTMLInputElement;
      const endMs = new Date(endTime.value).getTime();
      expect(endMs).toBeGreaterThanOrEqual(Date.now());
      expect(endMs).toBe(Date.UTC(2026, 4, 30, 15, 1, 0));
    } finally {
      vi.useRealTimers();
    }
  });

  it('clicking the 6h preset widens the time window without firing a query', async () => {
    const user = userEvent.setup();
    const { devApi } = renderPage();
    const startTime = screen.getByLabelText(/^from$/i) as HTMLInputElement;
    const initialStart = startTime.value;

    await user.click(screen.getByRole('button', { name: '6h' }));

    const newStart = (screen.getByLabelText(/^from$/i) as HTMLInputElement).value;
    expect(newStart).not.toBe(initialStart);
    // 6h window: gap is ~6 hours.
    const endTime = screen.getByLabelText(/^to$/i) as HTMLInputElement;
    const gapMs = new Date(endTime.value).getTime() - new Date(newStart).getTime();
    expect(Math.abs(gapMs - 6 * 60 * 60 * 1000)).toBeLessThan(1000);
    expect(devApi.getAdminLogs).not.toHaveBeenCalled();
  });

  it('clicking Fetch sends a request with the right shape — no tenantId', async () => {
    const user = userEvent.setup();
    const { devApi } = renderPage();
    await user.click(screen.getByRole('button', { name: /fetch logs/i }));

    await waitFor(() => {
      expect(devApi.getAdminLogs).toHaveBeenCalledTimes(1);
    });
    const payload = (devApi.getAdminLogs as ReturnType<typeof vi.fn>).mock
      .calls[0]?.[0] as Record<string, unknown>;

    // SDK 0.8.8: the request body carries NO tenantId — the backend
    // derives the tenant from the caller's token. The active tenant only
    // selects which Vectros API client/token issues the call.
    expect(payload.tenantId).toBeUndefined();
    // startTime + endTime come through as ISO-8601 with millisecond
    // precision (datetime-local strips seconds; new Date() pads).
    expect(payload.startTime).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(payload.endTime).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(payload.limit).toBe(200);
    // Optional fields are omitted (not `undefined`) so the SDK sends no
    // query param at all.
    expect(payload.resource).toBeUndefined();
    expect(payload.method).toBeUndefined();
    expect(payload.keyId).toBeUndefined();
    expect(payload.errorsOnly).toBeUndefined();
  });

  it('Fetch with UNCHANGED filters issues a new query instead of serving the cache', async () => {
    // The query is keyed on the applied filters, so an unchanged Fetch changes
    // no key: without an explicit re-run the cached result would be served.
    const user = userEvent.setup();
    const { devApi } = renderPage();
    await user.click(screen.getByRole('button', { name: /fetch logs/i }));
    await waitFor(() => expect(devApi.getAdminLogs).toHaveBeenCalledTimes(1));

    await user.click(screen.getByRole('button', { name: /fetch logs/i }));
    await waitFor(() => expect(devApi.getAdminLogs).toHaveBeenCalledTimes(2));
  });

  it('Fetch with UNCHANGED filters under a relative preset recomputes the window at re-run time', async () => {
    // The default "last 1h" preset is relative: re-running it must query the
    // hour ending NOW, not replay the window from the first Fetch.
    let fakeNow = Date.parse('2026-05-30T15:00:00Z');
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);
    try {
      const user = userEvent.setup();
      const { devApi } = renderPage();
      await user.click(screen.getByRole('button', { name: /fetch logs/i }));
      await waitFor(() => expect(devApi.getAdminLogs).toHaveBeenCalledTimes(1));

      fakeNow += 10 * 60 * 1000; // ten minutes later
      await user.click(screen.getByRole('button', { name: /fetch logs/i }));
      await waitFor(() => expect(devApi.getAdminLogs).toHaveBeenCalledTimes(2));

      const [first, second] = devApi.getAdminLogs.mock.calls.map(
        ([q]) => q as { startTime: string; endTime?: string },
      );
      expect(Date.parse(second!.startTime) - Date.parse(first!.startTime)).toBe(10 * 60 * 1000);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('Fetch after a key-id edit applies the edit rather than re-running the old query', async () => {
    // Guards the equality check from the other side: an over-broad "unchanged"
    // test would re-run the old filters and silently drop the edit.
    const user = userEvent.setup();
    const { devApi } = renderPage();
    await user.click(screen.getByRole('button', { name: /fetch logs/i }));
    await waitFor(() => expect(devApi.getAdminLogs).toHaveBeenCalledTimes(1));

    await user.type(screen.getByLabelText(/^key id$/i), 'key_abc123');
    await user.click(screen.getByRole('button', { name: /fetch logs/i }));
    await waitFor(() => expect(devApi.getAdminLogs).toHaveBeenCalledTimes(2));
    const payload = (devApi.getAdminLogs as ReturnType<typeof vi.fn>).mock
      .calls[1]?.[0] as Record<string, unknown>;
    expect(payload.keyId).toBe('key_abc123');
  });

  it('renders the entries table with rows from the SDK response', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByRole('button', { name: /fetch logs/i }));

    const table = await screen.findByRole('table', { name: /api call log entries/i });
    // Three rows visible (the body + the header).
    expect(within(table).getAllByRole('row')).toHaveLength(SAMPLE_ENTRIES.length + 1);
    // Paths from each row, exact match.
    expect(within(table).getByText('/v1/documents')).toBeInTheDocument();
    expect(within(table).getByText('/v1/records/missing-id')).toBeInTheDocument();
    // Status codes as chip labels.
    expect(within(table).getByText('201')).toBeInTheDocument();
    expect(within(table).getByText('404')).toBeInTheDocument();
    expect(within(table).getByText('500')).toBeInTheDocument();
    // Latency cells.
    expect(within(table).getByText('145ms')).toBeInTheDocument();
    expect(within(table).getByText('3100ms')).toBeInTheDocument();
  });

  it('surfaces the per-row requestId and the typed errorCode (0.36+)', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByRole('button', { name: /fetch logs/i }));

    const table = await screen.findByRole('table', { name: /api call log entries/i });
    // The correlation id is shown for rows that carry one, and omitted otherwise.
    expect(within(table).getByText(/Ref: req_9f8e7d6c5b4a/)).toBeInTheDocument();
    expect(within(table).getByText(/Ref: req_1a2b3c4d5e6f/)).toBeInTheDocument();
    // The typed rejection code appears under the status it explains.
    expect(within(table).getByText('RATE_LIMITED')).toBeInTheDocument();
  });

  it('omits an absent, or literal-"null", requestId/errorCode', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByRole('button', { name: /fetch logs/i }));

    const table = await screen.findByRole('table', { name: /api call log entries/i });
    // Exactly two rows carry a real requestId (the 404 + 429); the literal-"null"
    // row and the rows with no requestId contribute no "Ref:" caption.
    expect(within(table).getAllByText(/^Ref:/)).toHaveLength(2);
    expect(within(table).queryByText(/Ref: null/)).not.toBeInTheDocument();
    // The literal-"null" errorCode is normalized away — only the real typed code
    // (RATE_LIMITED) is shown, never the string "null".
    expect(within(table).queryByText('null')).not.toBeInTheDocument();
  });

  it('shows who delegated a credential (0.40.0 delegationChain), preferring sub — the delegator\'s own principal — over handle, an opaque revocation id', async () => {
    // `sub` is the delegator's own principal id — who handed this credential
    // down; `handle` is only an opaque revocation id, never an identity. Both
    // present here on purpose, to prove sub wins.
    const user = userEvent.setup();
    renderPage({
      devApi: makeMockDevApi({
        getAdminLogs: vi.fn().mockResolvedValue({
          ...SAMPLE_RESPONSE,
          entries: [
            {
              ...SAMPLE_ENTRIES[1],
              delegationChain: JSON.stringify([
                { kind: 'key', sub: 'usr_alice', handle: 'key_delegator' },
              ]),
            },
          ],
        }),
      }),
    });
    await user.click(screen.getByRole('button', { name: /fetch logs/i }));

    const table = await screen.findByRole('table', { name: /api call log entries/i });
    expect(within(table).getByText(/Delegated by usr_alice/i)).toBeInTheDocument();
    expect(within(table).queryByText(/Delegated by key_delegator/i)).not.toBeInTheDocument();
  });

  it('falls back to handle when the delegation-chain entry has no sub', async () => {
    const user = userEvent.setup();
    renderPage({
      devApi: makeMockDevApi({
        getAdminLogs: vi.fn().mockResolvedValue({
          ...SAMPLE_RESPONSE,
          entries: [
            {
              ...SAMPLE_ENTRIES[1],
              delegationChain: JSON.stringify([{ kind: 'key', handle: 'key_delegator' }]),
            },
          ],
        }),
      }),
    });
    await user.click(screen.getByRole('button', { name: /fetch logs/i }));

    const table = await screen.findByRole('table', { name: /api call log entries/i });
    expect(within(table).getByText(/Delegated by key_delegator/i)).toBeInTheDocument();
  });

  it('falls back to the raw string, and never throws, on a malformed delegationChain', async () => {
    const user = userEvent.setup();
    renderPage({
      devApi: makeMockDevApi({
        getAdminLogs: vi.fn().mockResolvedValue({
          ...SAMPLE_RESPONSE,
          entries: [
            { ...SAMPLE_ENTRIES[1], delegationChain: 'not valid json' },
          ],
        }),
      }),
    });
    await user.click(screen.getByRole('button', { name: /fetch logs/i }));

    const table = await screen.findByRole('table', { name: /api call log entries/i });
    // No parsed label to show — falls back to the raw string as the "Delegated
    // by" value rather than crashing the row or hiding the field.
    expect(within(table).getByText(/Delegated by not valid json/i)).toBeInTheDocument();
  });

  it('omits the "Delegated by" caption when delegationChain is absent (SAMPLE_ENTRIES carries no delegation at all)', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByRole('button', { name: /fetch logs/i }));

    const table = await screen.findByRole('table', { name: /api call log entries/i });
    expect(within(table).queryByText(/Delegated by/i)).not.toBeInTheDocument();
  });

  it('omits the "Delegated by" caption when delegationChain is the literal string "null" (rows predating the field normalize this way, same as requestId/errorCode)', async () => {
    const user = userEvent.setup();
    renderPage({
      devApi: makeMockDevApi({
        getAdminLogs: vi.fn().mockResolvedValue({
          ...SAMPLE_RESPONSE,
          entries: [{ ...SAMPLE_ENTRIES[1], delegationChain: 'null' }],
        }),
      }),
    });
    await user.click(screen.getByRole('button', { name: /fetch logs/i }));

    const table = await screen.findByRole('table', { name: /api call log entries/i });
    expect(within(table).queryByText(/Delegated by/i)).not.toBeInTheDocument();
  });

  it('renders the empty state when entries is []', async () => {
    const user = userEvent.setup();
    renderPage({
      devApi: makeMockDevApi({
        getAdminLogs: vi.fn().mockResolvedValue({
          ...SAMPLE_RESPONSE,
          entries: [],
        }),
      }),
    });
    await user.click(screen.getByRole('button', { name: /fetch logs/i }));

    await waitFor(() => {
      expect(
        screen.getByText(/no log entries found in this time window/i),
      ).toBeInTheDocument();
    });
    expect(
      screen.getByText(/try widening the time range or clearing filters/i),
    ).toBeInTheDocument();
  });

  it('renders the truncation banner when data.truncated is true', async () => {
    const user = userEvent.setup();
    renderPage({
      devApi: makeMockDevApi({
        getAdminLogs: vi.fn().mockResolvedValue({
          ...SAMPLE_RESPONSE,
          truncated: true,
        }),
      }),
    });
    await user.click(screen.getByRole('button', { name: /fetch logs/i }));

    expect(
      await screen.findByText(/results truncated at 200/i),
    ).toBeInTheDocument();
  });

  it('shows an error Alert on SDK failure', async () => {
    const user = userEvent.setup();
    const err = new VectrosError({ message: 'Not authorized', statusCode: 403 });
    renderPage({
      devApi: makeMockDevApi({
        getAdminLogs: vi.fn().mockRejectedValue(err),
      }),
    });
    await user.click(screen.getByRole('button', { name: /fetch logs/i }));

    await waitFor(() => {
      expect(
        screen.getByText(/could not query logs\..*not authorized/i),
      ).toBeInTheDocument();
    });
    // The error surface is an announced alert (ApiErrorAlert sets role="alert").
    expect(screen.getByRole('alert')).toHaveTextContent(/could not query logs/i);
  });

  it('surfaces the requestId on the load error (ApiErrorAlert)', async () => {
    const user = userEvent.setup();
    const err = new VectrosError({
      message: 'Not authorized',
      statusCode: 403,
      body: { message: 'Not authorized', requestId: 'req-logs-abc123' },
    });
    renderPage({
      devApi: makeMockDevApi({
        getAdminLogs: vi.fn().mockRejectedValue(err),
      }),
    });
    await user.click(screen.getByRole('button', { name: /fetch logs/i }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/could not query logs/i);
    // The support-correlation id is shown for the user to quote in a ticket.
    expect(alert).toHaveTextContent(/req-logs-abc123/);
  });

  it('shows a screen-reader-labeled spinner while the first fetch is in flight', async () => {
    const user = userEvent.setup();
    // Keep the call pending so the loading state stays mounted for the assertion.
    let resolveFetch: ((value: unknown) => void) | undefined;
    const getAdminLogs = vi.fn().mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveFetch = resolve;
        }),
    );
    renderPage({ devApi: makeMockDevApi({ getAdminLogs }) });
    await user.click(screen.getByRole('button', { name: /fetch logs/i }));

    // LoadingBlock renders a CircularProgress with an accessible label — a
    // bare spinner would announce nothing to assistive tech.
    expect(
      await screen.findByRole('progressbar', { name: /querying logs/i }),
    ).toBeInTheDocument();

    // Drain the pending promise so the test exits cleanly.
    resolveFetch?.(SAMPLE_RESPONSE);
  });

  it('invalid keyId disables Fetch and shows the inline error', async () => {
    const user = userEvent.setup();
    renderPage();
    const keyIdInput = screen.getByLabelText(/^key id$/i);
    await user.type(keyIdInput, 'has spaces!');

    expect(
      await screen.findByText(
        /use only letters, digits, hyphens, or underscores/i,
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /fetch logs/i })).toBeDisabled();
  });

  it('start >= end disables Fetch and shows the time-range error', async () => {
    renderPage();
    const startTime = screen.getByLabelText(/^from$/i) as HTMLInputElement;
    // Set From to AFTER To via fireEvent.change — the canonical way to drive
    // a controlled input from a test (userEvent.type on datetime-local
    // doesn't reliably edit the value across browsers).
    fireEvent.change(startTime, { target: { value: '2030-01-01T00:00' } });

    expect(
      await screen.findByText(/start time must be before end time/i),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /fetch logs/i })).toBeDisabled();
  });

  it('states the 7-day limit, and a longer range disables Fetch while exactly 7 days does not', async () => {
    renderPage();
    expect(screen.getByText(/a search covers at most 7 days/i)).toBeInTheDocument();
    const startTime = screen.getByLabelText(/^from$/i) as HTMLInputElement;
    const endTime = screen.getByLabelText(/^to$/i) as HTMLInputElement;

    fireEvent.change(startTime, { target: { value: '2026-05-20T00:00' } });
    fireEvent.change(endTime, { target: { value: '2026-05-27T00:00' } });
    expect(screen.queryByText(/may span at most 7 days/i)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /fetch logs/i })).toBeEnabled();

    fireEvent.change(endTime, { target: { value: '2026-05-27T00:01' } });
    expect(await screen.findByText(/may span at most 7 days/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /fetch logs/i })).toBeDisabled();
  });

  it('an empty To means now, so a From more than 7 days back with no To is too long too', async () => {
    renderPage();
    const startTime = screen.getByLabelText(/^from$/i) as HTMLInputElement;
    const endTime = screen.getByLabelText(/^to$/i) as HTMLInputElement;
    fireEvent.change(endTime, { target: { value: '' } });
    const pad = (n: number) => String(n).padStart(2, '0');
    const local = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
    fireEvent.change(startTime, { target: { value: local(new Date(Date.now() - 10 * 24 * 60 * 60 * 1000)) } });
    expect(await screen.findByText(/may span at most 7 days/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /fetch logs/i })).toBeDisabled();
    fireEvent.change(startTime, { target: { value: local(new Date(Date.now() - 2 * 24 * 60 * 60 * 1000)) } });
    expect(screen.queryByText(/may span at most 7 days/i)).not.toBeInTheDocument();
  });

  it('an empty To is sent as no endTime (the API reads it as now): Fetch works and the request carries only the start', async () => {
    const user = userEvent.setup();
    const { devApi } = renderPage();
    const startTime = screen.getByLabelText(/^from$/i) as HTMLInputElement;
    const endTime = screen.getByLabelText(/^to$/i) as HTMLInputElement;
    const pad = (n: number) => String(n).padStart(2, '0');
    const local = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
    fireEvent.change(endTime, { target: { value: '' } });
    fireEvent.change(startTime, { target: { value: local(new Date(Date.now() - 2 * 24 * 60 * 60 * 1000)) } });
    await user.click(screen.getByRole('button', { name: /fetch logs/i }));
    await waitFor(() => expect(devApi.getAdminLogs).toHaveBeenCalledTimes(1));
    const q = devApi.getAdminLogs.mock.calls[0]![0] as { startTime: string; endTime?: string };
    expect(q.startTime).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(q).not.toHaveProperty('endTime');
  });

  it('an empty From disables Fetch logs, and no search is sent', async () => {
    const { devApi } = renderPage();
    const startTime = screen.getByLabelText(/^from$/i) as HTMLInputElement;
    fireEvent.change(startTime, { target: { value: '' } });
    const fetchButton = screen.getByRole('button', { name: /fetch logs/i });
    expect(fetchButton).toBeDisabled();
    expect(screen.getByText(/pick a from time/i)).toBeInTheDocument();
    fireEvent.click(fetchButton);
    expect(devApi.getAdminLogs).not.toHaveBeenCalled();
  });

  it('after a fetch, an empty From blocks a filter re-query, and a preset pick fills it and re-queries', async () => {
    const user = userEvent.setup();
    const { devApi } = renderPage();
    await user.click(screen.getByRole('button', { name: /fetch logs/i }));
    await waitFor(() => expect(devApi.getAdminLogs).toHaveBeenCalledTimes(1));

    fireEvent.change(screen.getByLabelText(/^from$/i), { target: { value: '' } });
    await user.click(screen.getByRole('button', { name: /errors only/i }));
    expect(devApi.getAdminLogs).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole('button', { name: '6h' }));
    await waitFor(() => expect(devApi.getAdminLogs).toHaveBeenCalledTimes(2));
  });

  it.each([
    ['an invalid key id', (user: ReturnType<typeof userEvent.setup>) => user.type(screen.getByLabelText(/^key id$/i), 'has spaces!')],
    ['a From after the To', async () => {
      fireEvent.change(screen.getByLabelText(/^to$/i), { target: { value: '2026-05-01T10:00' } });
      fireEvent.change(screen.getByLabelText(/^from$/i), { target: { value: '2026-05-01T11:00' } });
    }],
    ['a range over 7 days', async () => {
      fireEvent.change(screen.getByLabelText(/^to$/i), { target: { value: '2026-05-09T10:00' } });
      fireEvent.change(screen.getByLabelText(/^from$/i), { target: { value: '2026-05-01T10:00' } });
    }],
  ])('after a fetch, %s blocks a filter re-query', async (_label, makeUnsearchable) => {
    const user = userEvent.setup();
    const { devApi } = renderPage();
    await user.click(screen.getByRole('button', { name: /fetch logs/i }));
    await waitFor(() => expect(devApi.getAdminLogs).toHaveBeenCalledTimes(1));

    await makeUnsearchable(user);
    await user.click(screen.getByRole('button', { name: /errors only/i }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(devApi.getAdminLogs).toHaveBeenCalledTimes(1);
  });

  it('offers every method the API logs, PATCH included, and sends the pick', async () => {
    const user = userEvent.setup();
    const { devApi } = renderPage();
    await user.click(screen.getByLabelText(/^method$/i));
    const options = within(await screen.findByRole('listbox')).getAllByRole('option').map((o) => o.textContent);
    expect(options.slice(1)).toEqual(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
    await user.click(screen.getByRole('option', { name: 'PATCH' }));
    await user.click(screen.getByRole('button', { name: /fetch logs/i }));
    await waitFor(() => expect(devApi.getAdminLogs).toHaveBeenCalledTimes(1));
    const payload = (devApi.getAdminLogs as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as Record<string, unknown>;
    expect(payload.method).toBe('PATCH');
  });

  it('errors-only toggle flips aria-pressed and applies as a filter', async () => {
    const user = userEvent.setup();
    const { devApi } = renderPage();
    const toggle = screen.getByRole('button', { name: /errors only/i });
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-pressed', 'true');

    await user.click(screen.getByRole('button', { name: /fetch logs/i }));
    await waitFor(() => {
      expect(devApi.getAdminLogs).toHaveBeenCalledTimes(1);
    });
    const payload = (devApi.getAdminLogs as ReturnType<typeof vi.fn>).mock
      .calls[0]?.[0] as Record<string, unknown>;
    expect(payload.errorsOnly).toBe(true);
  });

  it('Refresh is disabled in idle, enabled after Apply, and refetches on click', async () => {
    const user = userEvent.setup();
    const { devApi } = renderPage();
    const refresh = screen.getByRole('button', { name: /^refresh$/i });
    expect(refresh).toBeDisabled();

    await user.click(screen.getByRole('button', { name: /fetch logs/i }));
    await waitFor(() => {
      expect(devApi.getAdminLogs).toHaveBeenCalledTimes(1);
    });
    expect(refresh).toBeEnabled();

    await user.click(refresh);
    await waitFor(() => {
      expect(devApi.getAdminLogs).toHaveBeenCalledTimes(2);
    });
  });

  it('selecting a resource + method applies them as filters', async () => {
    const user = userEvent.setup();
    const { devApi } = renderPage();
    // Open the Resource Select and pick 'documents'.
    await user.click(screen.getByLabelText(/^resource$/i));
    await user.click(await screen.findByRole('option', { name: /^documents$/i }));
    // Open the Method Select and pick 'POST'.
    await user.click(screen.getByLabelText(/^method$/i));
    await user.click(await screen.findByRole('option', { name: /^post$/i }));

    await user.click(screen.getByRole('button', { name: /fetch logs/i }));
    await waitFor(() => {
      expect(devApi.getAdminLogs).toHaveBeenCalledTimes(1);
    });
    const payload = (devApi.getAdminLogs as ReturnType<typeof vi.fn>).mock
      .calls[0]?.[0] as Record<string, unknown>;
    expect(payload.resource).toBe('documents');
    expect(payload.method).toBe('POST');
  });

  // The server's own accepted set, transcribed from its allow-list. Every
  // option this page offers must be in here and every value in here should be
  // offered: an option the server does not accept is not a filter that returns
  // nothing, it is a dropdown entry whose only possible outcome is a 400 raised
  // BEFORE the log query runs.
  const SERVER_ACCEPTED_RESOURCES = [
    'documents',
    'records',
    'search',
    'schemas',
    'folders',
    'entities',
    'namespaces',
    'users',
    'usage',
    'auth',
    'models',
    'ping',
    'issuers',
    'rag',
    'chat',
    'ask',
    'erasure-requests',
    'export',
    'scripts',
    'triggers',
    'agents',
    'runs',
    'migrations',
    'connectors',
  ];

  it('offers exactly the server-accepted resource filters, and nothing else', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByLabelText(/^resource$/i));
    const offered = (await screen.findAllByRole('option'))
      .map((o) => o.textContent?.trim() ?? '')
      // Drop ONLY the "All resources" clear item, by exact text. A looser
      // /^all/i predicate would also swallow any unexpected option starting
      // with "all", turning a real drift into a silent pass.
      .filter((t) => t !== 'All resources');
    expect([...offered].sort()).toEqual([...SERVER_ACCEPTED_RESOURCES].sort());
  });

  it('does NOT offer `clients` or `orgs` — retired routes the server dropped from its allow-list, so both are a guaranteed 400', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByLabelText(/^resource$/i));
    // Wait for the listbox before asserting an ABSENCE, or the assertion
    // passes vacuously against a menu that has not rendered yet.
    expect(await screen.findByRole('option', { name: /^entities$/ })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /^clients$/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /^orgs$/ })).not.toBeInTheDocument();
  });

  it('offers `scripts` and `triggers` but NOT `trigger-failures`', async () => {
    // Two values, not three: the trigger-failures route reports itself as
    // `triggers`, so `trigger-failures` is not a resource any log row can
    // carry and would be a filter for a value that does not exist — the
    // server's allow-list gate agrees.
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByLabelText(/^resource$/i));
    for (const r of ['scripts', 'triggers']) {
      expect(await screen.findByRole('option', { name: new RegExp(`^${r}$`) })).toBeInTheDocument();
    }
    expect(
      screen.queryByRole('option', { name: /^trigger-failures$/ }),
    ).not.toBeInTheDocument();
  });

  it('offers the identity + generalized resource filters (matches the backend allow-list)', async () => {
    const user = userEvent.setup();
    const { devApi } = renderPage();
    await user.click(screen.getByLabelText(/^resource$/i));
    // The generic entities surface + the previously-drifted resource types.
    for (const r of ['entities', 'namespaces', 'erasure-requests', 'export', 'issuers']) {
      expect(await screen.findByRole('option', { name: new RegExp(`^${r}$`) })).toBeInTheDocument();
    }
    // And a new value flows through to the request unchanged.
    await user.click(await screen.findByRole('option', { name: /^entities$/ }));
    await user.click(screen.getByRole('button', { name: /fetch logs/i }));
    await waitFor(() => expect(devApi.getAdminLogs).toHaveBeenCalledTimes(1));
    const payload = (devApi.getAdminLogs as ReturnType<typeof vi.fn>).mock
      .calls[0]?.[0] as Record<string, unknown>;
    expect(payload.resource).toBe('entities');
  });

  // ---- dev-portal parity: horizon indicator, auto-refetch, context column ----

  it('shows the active time-horizon and updates it when a preset is picked', async () => {
    const user = userEvent.setup();
    renderPage();
    // Default window is the last hour.
    expect(screen.getByText(/showing last 1h/i)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '6h' }));
    expect(screen.getByText(/showing last 6h/i)).toBeInTheDocument();
  });

  it('switches the indicator to "custom range" when From is edited by hand', () => {
    renderPage();
    expect(screen.getByText(/showing last 1h/i)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/^from$/i), {
      target: { value: '2026-05-01T10:00' },
    });
    expect(screen.getByText(/showing custom range/i)).toBeInTheDocument();
  });

  it('auto-refetches when a discrete filter changes after the first fetch', async () => {
    const user = userEvent.setup();
    const { devApi } = renderPage();
    await user.click(screen.getByRole('button', { name: /fetch logs/i }));
    await waitFor(() => expect(devApi.getAdminLogs).toHaveBeenCalledTimes(1));

    // A preset pick now re-queries immediately — no second Fetch press needed.
    await user.click(screen.getByRole('button', { name: '6h' }));
    await waitFor(() => expect(devApi.getAdminLogs).toHaveBeenCalledTimes(2));

    // So does toggling errors-only.
    await user.click(screen.getByRole('button', { name: /errors only/i }));
    await waitFor(() => expect(devApi.getAdminLogs).toHaveBeenCalledTimes(3));
  });

  it('clicking the selected time range again runs it again, ending now', async () => {
    let fakeNow = Date.parse('2026-05-30T15:00:30Z');
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);
    try {
      const user = userEvent.setup();
      const { devApi } = renderPage();
      const oneHour = screen.getByRole('button', { name: '1h' });

      // Before the first fetch it runs nothing, like any other pick.
      await user.click(oneHour);
      expect(oneHour).toHaveAttribute('aria-pressed', 'true');
      expect(devApi.getAdminLogs).not.toHaveBeenCalled();

      await user.click(screen.getByRole('button', { name: /fetch logs/i }));
      await screen.findByRole('table', { name: /api call log entries/i });
      expect(devApi.getAdminLogs).toHaveBeenCalledTimes(1);

      fakeNow += 10 * 60 * 1000;
      await user.click(oneHour);
      await waitFor(() => expect(devApi.getAdminLogs).toHaveBeenCalledTimes(2));
      expect(oneHour).toHaveAttribute('aria-pressed', 'true');
      const [first, second] = devApi.getAdminLogs.mock.calls.map(([q]) => q as { startTime: string });
      expect(Date.parse(second!.startTime) - Date.parse(first!.startTime)).toBe(10 * 60 * 1000);
      await screen.findByRole('table', { name: /api call log entries/i });

      // Again within the same minute: the window is the same one, and it still runs.
      await user.click(oneHour);
      await waitFor(() => expect(devApi.getAdminLogs).toHaveBeenCalledTimes(3));
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('a double click on the selected time range runs one query', async () => {
    const user = userEvent.setup();
    const { devApi } = renderPage();
    await user.click(screen.getByRole('button', { name: /fetch logs/i }));
    await screen.findByRole('table', { name: /api call log entries/i });

    devApi.getAdminLogs.mockReturnValue(new Promise(() => {}) as never); // still running at the second click
    await user.dblClick(screen.getByRole('button', { name: '1h' }));
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(devApi.getAdminLogs).toHaveBeenCalledTimes(2);
  });

  it('does NOT auto-refetch on a filter change before the first fetch', async () => {
    const user = userEvent.setup();
    const { devApi } = renderPage();
    // No fetch yet — picking a preset updates the window but fires no query.
    await user.click(screen.getByRole('button', { name: '6h' }));
    await user.click(screen.getByRole('button', { name: /errors only/i }));
    expect(devApi.getAdminLogs).not.toHaveBeenCalled();
  });

  it('renders the Context column with each entry’s contextId', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByRole('button', { name: /fetch logs/i }));
    const table = await screen.findByRole('table', { name: /api call log entries/i });
    expect(within(table).getByText(/^context$/i)).toBeInTheDocument();
    expect(within(table).getByText('vectros-admin')).toBeInTheDocument();
  });

  it('defaults to ALL contexts — the first read carries no context filter', async () => {
    const user = userEvent.setup();
    const { devApi } = renderPage();
    await user.click(screen.getByRole('button', { name: /fetch logs/i }));
    await waitFor(() => expect(devApi.getAdminLogs).toHaveBeenCalledTimes(1));
    // Tenant-wide by default: no contextId is sent, so the read spans every
    // context (the account-wide view the old per-context stopgap couldn't give).
    const query = devApi.getAdminLogs.mock.calls[0]![0] as { contextId?: string };
    expect(query.contextId).toBeUndefined();
  });

  it('refetches with a contextId filter when the selector narrows to a context', async () => {
    const user = userEvent.setup();
    const { devApi } = renderPage();
    await user.click(screen.getByRole('button', { name: /fetch logs/i }));
    await waitFor(() => expect(devApi.getAdminLogs).toHaveBeenCalledTimes(1));

    // Narrow the Context selector to a single context.
    await user.click(screen.getByLabelText(/^context$/i));
    await user.click(await screen.findByRole('option', { name: /^engineering$/i }));

    // The switch re-queries on its own (no second Fetch press), now filtered to
    // that context (not a separate per-context credential).
    await waitFor(() => expect(devApi.getAdminLogs).toHaveBeenCalledTimes(2));
    const query = devApi.getAdminLogs.mock.calls[1]![0] as { contextId?: string };
    expect(query.contextId).toBe('engineering');
  });
});

describe('shouldRetryLogsQuery', () => {
  it('does not retry a search that timed out, and keeps the default single retry for any other failure', () => {
    const timedOut = new VectrosError({ message: 'x', statusCode: 400, body: { errorCode: 'LOG_SEARCH_TIMED_OUT' } });
    expect(shouldRetryLogsQuery(0, timedOut, 1)).toBe(false);
    expect(shouldRetryLogsQuery(0, timedOut, true)).toBe(false);
    const other400 = new VectrosError({ message: 'x', statusCode: 400, body: { errorCode: 'SOMETHING_ELSE' } });
    expect(shouldRetryLogsQuery(0, other400, 1)).toBe(true);
    expect(shouldRetryLogsQuery(1, other400, 1)).toBe(false);
    expect(shouldRetryLogsQuery(0, new Error('network'), 1)).toBe(true);
    expect(shouldRetryLogsQuery(1, new Error('network'), 1)).toBe(false);
    // the app's own setting rules every other failure (the tests' client turns retries off)
    expect(shouldRetryLogsQuery(0, new Error('network'), false)).toBe(false);
    expect(shouldRetryLogsQuery(0, new Error('network'), (n: number) => n < 2)).toBe(true);
    expect(shouldRetryLogsQuery(2, new Error('network'), (n: number) => n < 2)).toBe(false);
  });
});
