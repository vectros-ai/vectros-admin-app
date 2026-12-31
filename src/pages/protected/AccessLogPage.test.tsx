// ---------------------------------------------------------------------------
// AccessLogPage tests.
//
// Pinning (the contracts this file locks down):
//   1. Page meta + the standing coverage caveat render up-front.
//   2. Idle state — no query fires before the required axes are set + Fetch.
//   3. Fetch is gated until a context AND a subject id are provided.
//   4. Clicking Fetch sends the expected request shape — contextId + subject
//      axes present, NO tenantId, optional filters omitted — and mints the
//      bearer for the SELECTED context (context-binding contract).
//   5. Rows render, including the accounting-critical revealedSensitive column
//      (a warning "Revealed" chip when true, a muted "No" when false).
//   6. Empty result → the empty copy AND the "logging may be disabled" hint
//      (lock #3: an empty table must never read as "no one accessed this
//      subject").
//   7. SDK error → error alert with the SDK message + the requestId.
//   8. The revealed-sensitive filter sends revealedSensitive true/false, and
//      'Any' omits it; the action filter sends `action`.
//   9. Optional from/to flow through (as ISO-8601 UTC).
//  10. start >= end disables Fetch + shows the time-range message.
//  11. Cursor pagination — "Load more" fetches the next page (with startFrom)
//      and appends its rows.
//  12. A discrete filter change after the first fetch re-queries immediately.
// ---------------------------------------------------------------------------

import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { onlineManager } from '@tanstack/react-query';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { TestIntlProvider } from '../../test/intl';
import { vectrosApiClient, VectrosError } from '../../api/vectrosApi';
import type * as VectrosApi from '../../api/vectrosApi';
import type { ReadAccessLogPage, ReadAccessLogRow } from '../../api/vectrosApi';
import { useDeveloperApi } from '../../api/developerApi';
import type * as DeveloperApi from '../../api/developerApi';
import { TestTenantProvider, TEST_TENANT_ID } from '../../test/TestTenantProvider';
import { AccessLogPage } from './AccessLogPage';

// The read-access query goes through the Vectros API SDK client; the context
// list through the owner-gated developer API. Mock both so the page is
// deterministic.
vi.mock('../../api/vectrosApi', async (importOriginal) => {
  const actual = await importOriginal<typeof VectrosApi>();
  return { ...actual, vectrosApiClient: vi.fn() };
});
vi.mock('../../api/developerApi', async (importOriginal) => {
  const actual = await importOriginal<typeof DeveloperApi>();
  return { ...actual, useDeveloperApi: vi.fn() };
});

// ---- fixtures ------------------------------------------------------------

const CONTEXTS = [{ contextId: 'ctx_intake' }, { contextId: 'engineering' }];

const SAMPLE_ROWS = [
  {
    id: 'ral_1',
    contextId: 'ctx_intake',
    subjects: [{ type: 'user', id: 'user_abc' }],
    callerKeyId: 'key_root',
    action: 'read',
    resourceType: 'intake_form',
    resourceId: 'rec_1',
    revealedSensitive: true,
    createdAt: '2026-05-30T14:23:11.482Z',
  },
  {
    id: 'ral_2',
    contextId: 'ctx_intake',
    subjects: [{ type: 'user', id: 'user_abc' }],
    callerKeyId: 'key_scoped',
    actingVia: { kind: 'agent-run', actorId: 'agt_1', runId: 'run_9', tool: 'records_query' },
    action: 'search',
    resourceType: 'search',
    resourceId: 'rec_2',
    revealedSensitive: false,
    createdAt: '2026-05-30T14:20:00.000Z',
  },
] satisfies ReadAccessLogRow[];

// A sparse row — the accounting query legitimately returns rows with absent
// optional fields (no resourceId, no caller, undefined reveal). The
// cell fallbacks (em dash + "No") must render for these.
const SPARSE_ROW = {
  id: 'ral_sparse',
  contextId: 'ctx_intake',
  subjects: [{ type: 'user', id: 'user_abc' }],
  action: 'list',
} satisfies ReadAccessLogRow;

const SAMPLE_PAGE = { data: SAMPLE_ROWS, nextCursor: null } satisfies ReadAccessLogPage;

interface ClientOverrides {
  getAccessLog?: ReturnType<typeof vi.fn>;
  listNamespaces?: ReturnType<typeof vi.fn>;
}

/** The namespace registry: `org` and `client` tenant-wide, and `team` registered by
 *  `ctx_intake` alone. `GET /v1/namespaces` returns the tenant-wide rows without a
 *  `contextId` and only that context's own rows with one. */
function defaultListNamespaces(): ReturnType<typeof vi.fn> {
  return vi.fn().mockImplementation((req?: { contextId?: string }) =>
    Promise.resolve(
      req?.contextId === undefined
        ? { data: [{ namespace: 'org', entityBacked: true }, { namespace: 'client', entityBacked: true }], nextCursor: null }
        : req.contextId === 'ctx_intake'
          ? { data: [{ namespace: 'team', entityBacked: false, contextId: 'ctx_intake' }], nextCursor: null }
          : { data: [], nextCursor: null },
    ),
  );
}

function makeMockClient(o: ClientOverrides = {}) {
  return {
    auth: {
      getAccessLog: o.getAccessLog ?? vi.fn().mockResolvedValue(SAMPLE_PAGE),
    },
    identity: {
      listNamespaces: o.listNamespaces ?? defaultListNamespaces(),
    },
  };
}

function makeMockDevApi() {
  return {
    listAppContexts: vi.fn().mockResolvedValue({ data: CONTEXTS, nextCursor: null }),
    createAppContext: vi.fn(),
    deleteAppContext: vi.fn(),
    listScopedKeys: vi.fn(),
    revokeScopedKey: vi.fn(),
    getAdminLogs: vi.fn(),
  };
}

function renderPage(opts: {
  client?: ReturnType<typeof makeMockClient>;
  devApi?: ReturnType<typeof makeMockDevApi>;
  staleTime?: number;
} = {}) {
  const client = opts.client ?? makeMockClient();
  const devApi = opts.devApi ?? makeMockDevApi();
  vi.mocked(vectrosApiClient).mockReturnValue(client as never);
  vi.mocked(useDeveloperApi).mockReturnValue(devApi as never);
  const utils = render(
    <TestIntlProvider staleTime={opts.staleTime}>
      <MemoryRouter>
        <TestTenantProvider>
          <AccessLogPage />
        </TestTenantProvider>
      </MemoryRouter>
    </TestIntlProvider>,
  );
  return { ...utils, client, devApi };
}

/** The getAccessLog mock on a rendered client, typed for `.mock.calls`. */
function getAccessLogMock(client: ReturnType<typeof makeMockClient>): ReturnType<typeof vi.fn> {
  return client.auth.getAccessLog as ReturnType<typeof vi.fn>;
}

/** Pick a context from the (async-loaded) required selector. */
async function selectContext(
  user: ReturnType<typeof userEvent.setup>,
  name: RegExp,
): Promise<void> {
  const trigger = await screen.findByLabelText(/context/i);
  // The selector is disabled until the context list loads.
  await waitFor(() => expect(trigger).not.toHaveAttribute('aria-disabled', 'true'));
  await user.click(trigger);
  await user.click(await screen.findByRole('option', { name }));
}

/** Open a MUI Select by its label and pick an option. */
async function pickOption(
  user: ReturnType<typeof userEvent.setup>,
  labelRe: RegExp,
  optionRe: RegExp,
): Promise<void> {
  await user.click(screen.getByLabelText(labelRe));
  await user.click(await screen.findByRole('option', { name: optionRe }));
}

/** The subject-kind field: free entry with suggestions. */
function subjectKindInput(): HTMLElement {
  return screen.getByRole('combobox', { name: /subject type/i });
}

/** Replace the subject kind by typing it (a suggestion or not). */
async function typeSubjectKind(
  user: ReturnType<typeof userEvent.setup>,
  kind: string,
): Promise<void> {
  await user.clear(subjectKindInput());
  await user.type(subjectKindInput(), kind);
}

/** Pick a suggested subject kind from the field's list. */
async function pickSubjectKind(
  user: ReturnType<typeof userEvent.setup>,
  optionRe: RegExp,
): Promise<void> {
  await user.click(subjectKindInput());
  await user.click(await screen.findByRole('option', { name: optionRe }));
}

function lastPayload(client: ReturnType<typeof makeMockClient>): Record<string, unknown> {
  return getAccessLogMock(client).mock.calls.at(-1)?.[0] as Record<string, unknown>;
}

/** Fill the required identity axes (context + subject id) so Fetch enables. */
async function fillRequired(
  user: ReturnType<typeof userEvent.setup>,
  subjectId = 'user_abc',
): Promise<void> {
  await selectContext(user, /ctx_intake/i);
  await user.type(screen.getByLabelText(/subject id/i), subjectId);
}

afterEach(() => {
  vi.clearAllMocks();
});

describe('AccessLogPage', () => {
  it('renders the page meta and the standing coverage caveat', () => {
    renderPage();
    expect(
      screen.getByRole('heading', { level: 1, name: /accounting of disclosures/i }),
    ).toBeInTheDocument();
    // The critical framing: an empty result is ambiguous, and logging is off by default.
    expect(
      screen.getByText(/does not mean no one accessed this subject/i),
    ).toBeInTheDocument();
    expect(screen.getByText(/opt-in and off by default/i)).toBeInTheDocument();
  });

  it('shows the idle state and fires no query before Fetch', () => {
    const { client } = renderPage();
    expect(screen.getByText(/choose a context and enter a subject/i)).toBeInTheDocument();
    expect(getAccessLogMock(client)).not.toHaveBeenCalled();
  });

  it('gates Fetch until both a context and a subject id are provided', async () => {
    const user = userEvent.setup();
    renderPage();
    const fetchBtn = screen.getByRole('button', { name: /fetch disclosures/i });
    // Nothing selected yet.
    expect(fetchBtn).toBeDisabled();

    // Context alone is not enough.
    await selectContext(user, /ctx_intake/i);
    expect(screen.getByRole('button', { name: /fetch disclosures/i })).toBeDisabled();

    // Add a subject id → enabled.
    await user.type(screen.getByLabelText(/subject id/i), 'user_abc');
    expect(screen.getByRole('button', { name: /fetch disclosures/i })).toBeEnabled();
  });

  it('sends the expected request shape and mints the bearer for the selected context', async () => {
    const user = userEvent.setup();
    const { client } = renderPage();
    await fillRequired(user);
    await user.click(screen.getByRole('button', { name: /fetch disclosures/i }));

    await waitFor(() => expect(getAccessLogMock(client)).toHaveBeenCalledTimes(1));
    const payload = getAccessLogMock(client).mock.calls[0]?.[0] as Record<string, unknown>;
    expect(payload.contextId).toBe('ctx_intake');
    expect(payload.subjectType).toBe('user');
    expect(payload.subjectId).toBe('user_abc');
    expect(payload.limit).toBe(200);
    // Tenant is derived server-side from the token — never sent.
    expect(payload.tenantId).toBeUndefined();
    // Optional filters omitted entirely (not `undefined`) so no query param is sent.
    expect(payload.action).toBeUndefined();
    expect(payload.revealedSensitive).toBeUndefined();
    expect(payload.from).toBeUndefined();
    expect(payload.to).toBeUndefined();
    expect(payload.startFrom).toBeUndefined();

    // The bearer is minted for the SELECTED context (context-binding contract).
    expect(vi.mocked(vectrosApiClient)).toHaveBeenCalledWith(TEST_TENANT_ID, 'ctx_intake');
  });

  it('renders rows including the revealedSensitive column (revealed + masked)', async () => {
    const user = userEvent.setup();
    renderPage();
    await fillRequired(user);
    await user.click(screen.getByRole('button', { name: /fetch disclosures/i }));

    const table = await screen.findByRole('table', { name: /read-access disclosure rows/i });
    // Header + two data rows.
    expect(within(table).getAllByRole('row')).toHaveLength(SAMPLE_ROWS.length + 1);
    // The retired nested-client narrower column is gone (subject is the query axis).
    const headers = within(table).getAllByRole('columnheader').map((h) => h.textContent);
    expect(headers).not.toContain('Client');
    // Resource cells (type:id).
    expect(within(table).getByText('intake_form:rec_1')).toBeInTheDocument();
    expect(within(table).getByText('search:rec_2')).toBeInTheDocument();
    // Caller cell.
    expect(within(table).getByText('key_root')).toBeInTheDocument();
    // A read an agent run made names the agent and the run under the key; a direct read names none.
    const via = within(table).getAllByTestId('access-log-acting-via');
    expect(via).toHaveLength(1);
    expect(via[0]?.textContent).toBe('via agent agt_1 · run run_9');
    // revealedSensitive=true → a "Revealed" chip; the masked row shows "No".
    expect(within(table).getByText(/^revealed$/i)).toBeInTheDocument();
    expect(within(table).getByText(/^no$/i)).toBeInTheDocument();
  });

  it('renders the empty state with the logging-disabled hint (not just "no access")', async () => {
    const user = userEvent.setup();
    renderPage({
      client: makeMockClient({
        getAccessLog: vi.fn().mockResolvedValue({ data: [], nextCursor: null }),
      }),
    });
    await fillRequired(user);
    await user.click(screen.getByRole('button', { name: /fetch disclosures/i }));

    await waitFor(() =>
      expect(screen.getByText(/no recorded disclosures for/i)).toBeInTheDocument(),
    );
    // Lock #3: the empty state must surface that logging is off by default and
    // disclosures are simply not recorded when disabled.
    expect(
      screen.getByText(/read-access logging is enabled for this context/i),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/disclosures are not recorded and cannot appear here/i),
    ).toBeInTheDocument();
  });

  it('shows an error alert with the SDK message and requestId', async () => {
    const user = userEvent.setup();
    const err = new VectrosError({
      message: 'Not authorized',
      statusCode: 403,
      body: { message: 'Not authorized', requestId: 'req-acc-abc123' },
    });
    renderPage({
      client: makeMockClient({ getAccessLog: vi.fn().mockRejectedValue(err) }),
    });
    await fillRequired(user);
    await user.click(screen.getByRole('button', { name: /fetch disclosures/i }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/could not query the read-access log/i);
    expect(alert).toHaveTextContent(/not authorized/i);
    expect(alert).toHaveTextContent(/req-acc-abc123/);
  });

  it('sends revealedSensitive=true when the Revealed filter is picked', async () => {
    const user = userEvent.setup();
    const { client } = renderPage();
    await fillRequired(user);
    await user.click(screen.getByRole('button', { name: /^revealed$/i }));
    await user.click(screen.getByRole('button', { name: /fetch disclosures/i }));

    await waitFor(() => expect(getAccessLogMock(client)).toHaveBeenCalled());
    const payload = getAccessLogMock(client).mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(payload.revealedSensitive).toBe(true);
  });

  it('sends revealedSensitive=false when the Masked filter is picked', async () => {
    const user = userEvent.setup();
    const { client } = renderPage();
    await fillRequired(user);
    await user.click(screen.getByRole('button', { name: /^masked$/i }));
    await user.click(screen.getByRole('button', { name: /fetch disclosures/i }));

    await waitFor(() => expect(getAccessLogMock(client)).toHaveBeenCalled());
    const payload = getAccessLogMock(client).mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(payload.revealedSensitive).toBe(false);
  });

  it('sends the action filter', async () => {
    const user = userEvent.setup();
    const { client } = renderPage();
    await fillRequired(user);
    // Pick an action.
    await user.click(screen.getByLabelText(/^action$/i));
    await user.click(await screen.findByRole('option', { name: /^read$/i }));

    await user.click(screen.getByRole('button', { name: /fetch disclosures/i }));
    await waitFor(() => expect(getAccessLogMock(client)).toHaveBeenCalled());
    const payload = getAccessLogMock(client).mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(payload.action).toBe('read');
  });

  it('offers the export action: a data export that revealed sensitive values is logged as export', async () => {
    const user = userEvent.setup();
    const { client } = renderPage();
    await fillRequired(user);
    await user.click(screen.getByLabelText(/^action$/i));
    await user.click(await screen.findByRole('option', { name: /^export$/i }));

    await user.click(screen.getByRole('button', { name: /fetch disclosures/i }));
    await waitFor(() => expect(getAccessLogMock(client)).toHaveBeenCalled());
    const payload = getAccessLogMock(client).mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(payload.action).toBe('export');
  });

  it('does not offer the aggregate action: those entries name no subject, so a subject query never returns one', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByLabelText(/^action$/i));
    expect(await screen.findByRole('option', { name: /^export$/i })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /aggregate/i })).not.toBeInTheDocument();
  });

  it('converts the from/to window to ISO-8601 UTC', async () => {
    const user = userEvent.setup();
    const { client } = renderPage();
    await fillRequired(user);
    fireEvent.change(screen.getByLabelText(/^from$/i), {
      target: { value: '2026-05-01T00:00' },
    });
    fireEvent.change(screen.getByLabelText(/^to$/i), {
      target: { value: '2026-06-01T00:00' },
    });
    await user.click(screen.getByRole('button', { name: /fetch disclosures/i }));

    await waitFor(() => expect(getAccessLogMock(client)).toHaveBeenCalled());
    const payload = getAccessLogMock(client).mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(payload.from).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(payload.to).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });

  it('start >= end disables Fetch and shows the time-range error', async () => {
    const user = userEvent.setup();
    renderPage();
    await fillRequired(user);
    fireEvent.change(screen.getByLabelText(/^from$/i), {
      target: { value: '2030-01-01T00:00' },
    });
    fireEvent.change(screen.getByLabelText(/^to$/i), {
      target: { value: '2029-01-01T00:00' },
    });
    expect(
      await screen.findByText(/start time must be before end time/i),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /fetch disclosures/i })).toBeDisabled();
  });

  it('paginates: Load more fetches the next page with startFrom and appends rows', async () => {
    const user = userEvent.setup();
    const getAccessLog = vi
      .fn()
      .mockResolvedValueOnce({ data: [SAMPLE_ROWS[0]], nextCursor: 'cursor-2' })
      .mockResolvedValueOnce({ data: [SAMPLE_ROWS[1]], nextCursor: null });
    const { client } = renderPage({ client: makeMockClient({ getAccessLog }) });
    await fillRequired(user);
    await user.click(screen.getByRole('button', { name: /fetch disclosures/i }));

    // First page loaded — one row + a Load more button.
    expect(await screen.findByText('intake_form:rec_1')).toBeInTheDocument();
    const loadMore = await screen.findByRole('button', { name: /load more/i });

    await user.click(loadMore);

    // Second page appended, and the fetch carried the cursor as startFrom.
    expect(await screen.findByText('search:rec_2')).toBeInTheDocument();
    await waitFor(() => expect(getAccessLogMock(client)).toHaveBeenCalledTimes(2));
    const secondCall = getAccessLogMock(client).mock.calls[1]?.[0] as Record<string, unknown>;
    expect(secondCall.startFrom).toBe('cursor-2');
    // The next page carries the same applied query — not just the cursor.
    expect(secondCall.contextId).toBe('ctx_intake');
    expect(secondCall.subjectId).toBe('user_abc');
    // No more pages → the button is gone.
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: /load more/i })).not.toBeInTheDocument(),
    );
  });

  it('re-queries immediately on a discrete filter change after the first fetch', async () => {
    const user = userEvent.setup();
    const { client } = renderPage();
    await fillRequired(user);
    await user.click(screen.getByRole('button', { name: /fetch disclosures/i }));
    await waitFor(() => expect(getAccessLogMock(client)).toHaveBeenCalledTimes(1));

    // Toggling the revealed filter re-queries without a second Fetch press.
    await user.click(screen.getByRole('button', { name: /^revealed$/i }));
    await waitFor(() => expect(getAccessLogMock(client)).toHaveBeenCalledTimes(2));
  });

  it('sends a non-default subjectType (org)', async () => {
    const user = userEvent.setup();
    const { client } = renderPage();
    await selectContext(user, /ctx_intake/i);
    await pickSubjectKind(user, /^org$/i);
    await user.type(screen.getByLabelText(/subject id/i), 'org_42');
    await user.click(screen.getByRole('button', { name: /fetch disclosures/i }));

    await waitFor(() => expect(getAccessLogMock(client)).toHaveBeenCalled());
    const payload = getAccessLogMock(client).mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(payload.subjectType).toBe('org');
    expect(payload.subjectId).toBe('org_42');
  });

  it('queries a subject of a namespace the context registered itself (team)', async () => {
    const user = userEvent.setup();
    const { client } = renderPage();
    await selectContext(user, /ctx_intake/i);
    await pickSubjectKind(user, /^team$/i);
    await user.type(screen.getByLabelText(/subject id/i), 'team_7');
    await user.click(screen.getByRole('button', { name: /fetch disclosures/i }));

    await waitFor(() => expect(getAccessLogMock(client)).toHaveBeenCalled());
    const payload = getAccessLogMock(client).mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(payload.subjectType).toBe('team');
    expect(payload.subjectId).toBe('team_7');
  });

  it('suggests user and the namespaces registered for the chosen context', async () => {
    const user = userEvent.setup();
    renderPage();
    await selectContext(user, /engineering/i);
    await user.click(subjectKindInput());
    await screen.findByRole('option', { name: /^org$/i });
    const offered = screen.getAllByRole('option').map((o) => o.textContent);
    // `team` is registered by ctx_intake alone, so engineering does not offer it.
    expect(offered).toEqual(['user', 'org', 'client']);
  });

  it('queries a namespace no context registered: the server accepts any valid kind', async () => {
    // A namespace deleted after its disclosures were logged still has history to account for.
    const user = userEvent.setup();
    const { client } = renderPage();
    await selectContext(user, /engineering/i);
    await typeSubjectKind(user, ' Retired_NS ');
    await user.type(screen.getByLabelText(/subject id/i), 'r_1');
    await user.click(screen.getByRole('button', { name: /fetch disclosures/i }));

    await waitFor(() => expect(getAccessLogMock(client)).toHaveBeenCalled());
    // Trimmed and lower-cased, as the server reads it.
    expect(lastPayload(client).subjectType).toBe('retired_ns');
    expect(lastPayload(client).subjectId).toBe('r_1');
  });

  it('refuses a reserved or malformed subject kind before sending anything', async () => {
    const user = userEvent.setup();
    const { client } = renderPage();
    await fillRequired(user);
    const fetchButton = screen.getByRole('button', { name: /fetch disclosures/i });
    for (const kind of ['record', 'lookup', '1team', 'x']) {
      await typeSubjectKind(user, kind);
      expect(fetchButton).toBeDisabled();
      expect(screen.getByText(/some names are reserved/i)).toBeInTheDocument();
    }
    // `user` is reserved as a namespace but is the principal kind: accepted.
    await typeSubjectKind(user, 'user');
    expect(fetchButton).toBeEnabled();
    expect(screen.queryByText(/some names are reserved/i)).not.toBeInTheDocument();
    expect(getAccessLogMock(client)).not.toHaveBeenCalled();
  });

  it('keeps the field usable when the namespace registry cannot be read', async () => {
    const user = userEvent.setup();
    const { client } = renderPage({
      client: makeMockClient({ listNamespaces: vi.fn().mockRejectedValue(new Error('registry down')) }),
    });
    await selectContext(user, /ctx_intake/i);
    expect(
      await screen.findByText(/could not load the namespaces registered for this context/i),
    ).toBeInTheDocument();

    await typeSubjectKind(user, 'org');
    await user.type(screen.getByLabelText(/subject id/i), 'org_42');
    await user.click(screen.getByRole('button', { name: /fetch disclosures/i }));
    await waitFor(() => expect(getAccessLogMock(client)).toHaveBeenCalled());
    expect(lastPayload(client).subjectType).toBe('org');
  });

  it('keeps the applied subject when the context changes: same kind, same id, new context', async () => {
    const user = userEvent.setup();
    const { client } = renderPage();
    await selectContext(user, /ctx_intake/i);
    await pickSubjectKind(user, /^org$/i);
    await user.type(screen.getByLabelText(/subject id/i), 'org_42');
    await user.click(screen.getByRole('button', { name: /fetch disclosures/i }));
    await waitFor(() => expect(getAccessLogMock(client)).toHaveBeenCalledTimes(1));

    await pickOption(user, /context/i, /^engineering$/i);
    await waitFor(() => expect(getAccessLogMock(client)).toHaveBeenCalledTimes(2));
    expect(lastPayload(client)).toMatchObject({
      contextId: 'engineering',
      subjectType: 'org',
      subjectId: 'org_42',
    });
    expect(subjectKindInput()).toHaveValue('org');
  });

  it('an un-fetched subject-kind edit is applied by Fetch, never by itself', async () => {
    const user = userEvent.setup();
    const { client } = renderPage();
    await fillRequired(user, 'org_42');
    await user.click(screen.getByRole('button', { name: /fetch disclosures/i }));
    await waitFor(() => expect(getAccessLogMock(client)).toHaveBeenCalledTimes(1));

    // Editing the kind alone must not query `org:` + the applied id.
    await typeSubjectKind(user, 'org');
    await user.click(screen.getByRole('button', { name: /^revealed$/i }));
    await waitFor(() => expect(getAccessLogMock(client)).toHaveBeenCalledTimes(2));
    expect(lastPayload(client).subjectType).toBe('user');

    await user.click(screen.getByRole('button', { name: /fetch disclosures/i }));
    await waitFor(() => expect(getAccessLogMock(client)).toHaveBeenCalledTimes(3));
    expect(lastPayload(client)).toMatchObject({ subjectType: 'org', subjectId: 'org_42' });
  });

  it('re-mints the bearer for the NEW context when the context selector changes', async () => {
    const user = userEvent.setup();
    const { client } = renderPage();
    await fillRequired(user);
    await user.click(screen.getByRole('button', { name: /fetch disclosures/i }));
    await waitFor(() => expect(getAccessLogMock(client)).toHaveBeenCalledTimes(1));

    // Switch context → auto re-query. Context-binding follows the selection:
    // the query must both target the new context AND be issued with a bearer
    // minted for it (security-relevant).
    await pickOption(user, /context/i, /^engineering$/i);
    await waitFor(() => expect(getAccessLogMock(client)).toHaveBeenCalledTimes(2));
    const payload = getAccessLogMock(client).mock.calls[1]?.[0] as Record<string, unknown>;
    expect(payload.contextId).toBe('engineering');
    expect(vi.mocked(vectrosApiClient)).toHaveBeenCalledWith(TEST_TENANT_ID, 'engineering');
  });

  it('a discrete toggle does NOT commit an un-fetched subject-id edit', async () => {
    const user = userEvent.setup();
    const { client } = renderPage();
    await fillRequired(user); // subject = user_abc
    await user.click(screen.getByRole('button', { name: /fetch disclosures/i }));
    await waitFor(() => expect(getAccessLogMock(client)).toHaveBeenCalledTimes(1));

    // Type a NEW subject id but do not Fetch — this is a free-text edit that
    // must wait for an explicit Fetch.
    const subjectInput = screen.getByLabelText(/subject id/i);
    await user.clear(subjectInput);
    await user.type(subjectInput, 'user_SHOULD_NOT_APPLY');

    // Toggling a discrete filter re-queries — but on the LAST APPLIED subject,
    // not the half-typed one. (Regression guard for the whole-form auto-apply
    // bug where the discrete toggle silently shifted the queried subject.)
    await user.click(screen.getByRole('button', { name: /^revealed$/i }));
    await waitFor(() => expect(getAccessLogMock(client)).toHaveBeenCalledTimes(2));
    const payload = getAccessLogMock(client).mock.calls[1]?.[0] as Record<string, unknown>;
    expect(payload.subjectId).toBe('user_abc');
    expect(payload.revealedSensitive).toBe(true);
    // The results header still describes the applied subject, not the edit.
    expect(screen.getByText(/user:user_abc/i)).toBeInTheDocument();
  });

  describe('re-running the applied query', () => {
    // The query is keyed on the applied filters, so Fetch with unchanged filters
    // changes no key: without an explicit re-run the cached pages are served and
    // no request goes out. The log is append-only, so "show me the latest" has
    // to be expressible.

    it('keeps Refresh disabled until a query has been applied', async () => {
      const user = userEvent.setup();
      renderPage();
      await fillRequired(user);
      expect(screen.getByRole('button', { name: /^refresh$/i })).toBeDisabled();
    });

    it('Fetch with UNCHANGED filters issues a new request instead of serving the cache', async () => {
      const user = userEvent.setup();
      const getAccessLog = vi
        .fn()
        .mockResolvedValueOnce({ data: [], nextCursor: null })
        .mockResolvedValue(SAMPLE_PAGE);
      const { client } = renderPage({ client: makeMockClient({ getAccessLog }) });
      await fillRequired(user);
      await user.click(screen.getByRole('button', { name: /fetch disclosures/i }));
      expect(await screen.findByText(/no recorded disclosures for/i)).toBeInTheDocument();

      await user.click(screen.getByRole('button', { name: /fetch disclosures/i }));
      await waitFor(() => expect(getAccessLogMock(client)).toHaveBeenCalledTimes(2));
      expect(await screen.findByText('intake_form:rec_1')).toBeInTheDocument();
    });

    it('Fetch after an un-fetched subject-id edit applies the edit rather than re-running', async () => {
      // Guards the equality check from the other side: an over-broad "unchanged"
      // test would re-run the OLD subject and silently ignore the new one.
      const user = userEvent.setup();
      const { client } = renderPage();
      await fillRequired(user);
      await user.click(screen.getByRole('button', { name: /fetch disclosures/i }));
      await waitFor(() => expect(getAccessLogMock(client)).toHaveBeenCalledTimes(1));

      const subjectInput = screen.getByLabelText(/subject id/i);
      await user.clear(subjectInput);
      await user.type(subjectInput, 'user_xyz');
      await user.click(screen.getByRole('button', { name: /fetch disclosures/i }));

      await waitFor(() => expect(getAccessLogMock(client)).toHaveBeenCalledTimes(2));
      const payload = getAccessLogMock(client).mock.calls[1]?.[0] as Record<string, unknown>;
      expect(payload.subjectId).toBe('user_xyz');
    });

    it('Refresh re-runs the APPLIED query, not an un-fetched edit in the form', async () => {
      const user = userEvent.setup();
      const { client } = renderPage();
      await fillRequired(user); // subject = user_abc
      await user.click(screen.getByRole('button', { name: /fetch disclosures/i }));
      await waitFor(() => expect(getAccessLogMock(client)).toHaveBeenCalledTimes(1));

      const subjectInput = screen.getByLabelText(/subject id/i);
      await user.clear(subjectInput);
      await user.type(subjectInput, 'user_SHOULD_NOT_APPLY');
      await user.click(screen.getByRole('button', { name: /^refresh$/i }));

      await waitFor(() => expect(getAccessLogMock(client)).toHaveBeenCalledTimes(2));
      const payload = getAccessLogMock(client).mock.calls[1]?.[0] as Record<string, unknown>;
      expect(payload.subjectId).toBe('user_abc');
    });

    it('Refresh re-runs from the EMPTY state', async () => {
      const user = userEvent.setup();
      const getAccessLog = vi
        .fn()
        .mockResolvedValueOnce({ data: [], nextCursor: null })
        .mockResolvedValue(SAMPLE_PAGE);
      renderPage({ client: makeMockClient({ getAccessLog }) });
      await fillRequired(user);
      await user.click(screen.getByRole('button', { name: /fetch disclosures/i }));
      expect(await screen.findByText(/no recorded disclosures for/i)).toBeInTheDocument();

      await user.click(screen.getByRole('button', { name: /^refresh$/i }));
      expect(await screen.findByText('intake_form:rec_1')).toBeInTheDocument();
    });

    it('Refresh re-runs from the ERROR state', async () => {
      const user = userEvent.setup();
      const getAccessLog = vi
        .fn()
        .mockRejectedValueOnce(new Error('upstream failed'))
        .mockResolvedValue(SAMPLE_PAGE);
      renderPage({ client: makeMockClient({ getAccessLog }) });
      await fillRequired(user);
      await user.click(screen.getByRole('button', { name: /fetch disclosures/i }));
      expect(await screen.findByText(/could not query the read-access log/i)).toBeInTheDocument();

      await user.click(screen.getByRole('button', { name: /^refresh$/i }));
      expect(await screen.findByText('intake_form:rec_1')).toBeInTheDocument();
      expect(screen.queryByText(/could not query the read-access log/i)).not.toBeInTheDocument();
    });

    it('Refresh after Load more re-runs ONLY the first page, never re-walking every loaded page', async () => {
      // A plain refetch() on an infinite query re-issues every loaded page in
      // sequence: here that would be a second, cursor-carrying read the operator
      // never asked for. Rows are newest-first, so the first page is the refresh.
      const user = userEvent.setup();
      const getAccessLog = vi
        .fn()
        .mockResolvedValueOnce({ data: [SAMPLE_ROWS[0]], nextCursor: 'cursor-2' })
        .mockResolvedValueOnce({ data: [SAMPLE_ROWS[1]], nextCursor: null })
        .mockResolvedValue({ data: [SAMPLE_ROWS[0]], nextCursor: 'cursor-2' });
      const { client } = renderPage({ client: makeMockClient({ getAccessLog }) });
      await fillRequired(user);
      await user.click(screen.getByRole('button', { name: /fetch disclosures/i }));
      await user.click(await screen.findByRole('button', { name: /load more/i }));
      expect(await screen.findByText('search:rec_2')).toBeInTheDocument();
      expect(getAccessLogMock(client)).toHaveBeenCalledTimes(2);

      await user.click(screen.getByRole('button', { name: /^refresh$/i }));
      await waitFor(() => expect(getAccessLogMock(client)).toHaveBeenCalledTimes(3));
      const refreshCall = getAccessLogMock(client).mock.calls[2]?.[0] as Record<string, unknown>;
      expect(refreshCall.startFrom).toBeUndefined();
      // The second page's row is gone (only page one was re-fetched), and no
      // further page request follows.
      await waitFor(() => expect(screen.queryByText('search:rec_2')).not.toBeInTheDocument());
      expect(await screen.findByText('intake_form:rec_1')).toBeInTheDocument();
      await new Promise((r) => setTimeout(r, 50));
      expect(getAccessLogMock(client)).toHaveBeenCalledTimes(3);
    });

    it('Fetch with unchanged filters after Load more also re-runs only the first page', async () => {
      const user = userEvent.setup();
      const getAccessLog = vi
        .fn()
        .mockResolvedValueOnce({ data: [SAMPLE_ROWS[0]], nextCursor: 'cursor-2' })
        .mockResolvedValueOnce({ data: [SAMPLE_ROWS[1]], nextCursor: null })
        .mockResolvedValue({ data: [SAMPLE_ROWS[0]], nextCursor: 'cursor-2' });
      const { client } = renderPage({ client: makeMockClient({ getAccessLog }) });
      await fillRequired(user);
      await user.click(screen.getByRole('button', { name: /fetch disclosures/i }));
      await user.click(await screen.findByRole('button', { name: /load more/i }));
      expect(await screen.findByText('search:rec_2')).toBeInTheDocument();

      await user.click(screen.getByRole('button', { name: /fetch disclosures/i }));
      await waitFor(() => expect(getAccessLogMock(client)).toHaveBeenCalledTimes(3));
      const call = getAccessLogMock(client).mock.calls[2]?.[0] as Record<string, unknown>;
      expect(call.startFrom).toBeUndefined();
      await new Promise((r) => setTimeout(r, 50));
      expect(getAccessLogMock(client)).toHaveBeenCalledTimes(3);
    });

    it('toggling a filter off and back on after Load more reads the first page once, never re-walking', async () => {
      // Production data goes stale after a finite time, and react-query's
      // automatic refetches re-fetch every loaded page. `staleTime: 0` reproduces
      // that staleness; returning to a cached filter set must not re-walk it.
      const user = userEvent.setup();
      const getAccessLog = vi.fn().mockImplementation((req: Record<string, unknown>) =>
        Promise.resolve(
          req.startFrom
            ? { data: [SAMPLE_ROWS[1]], nextCursor: null }
            : { data: [SAMPLE_ROWS[0]], nextCursor: 'cursor-2' },
        ),
      );
      const { client } = renderPage({ client: makeMockClient({ getAccessLog }), staleTime: 0 });
      await fillRequired(user);
      await user.click(screen.getByRole('button', { name: /fetch disclosures/i }));
      await user.click(await screen.findByRole('button', { name: /load more/i }));
      expect(await screen.findByText('search:rec_2')).toBeInTheDocument();

      await user.click(screen.getByRole('button', { name: /^revealed$/i }));
      await waitFor(() => expect(getAccessLogMock(client)).toHaveBeenCalledTimes(3));
      await user.click(screen.getByRole('button', { name: /^any$/i }));
      await waitFor(() => expect(getAccessLogMock(client)).toHaveBeenCalledTimes(4));
      await new Promise((r) => setTimeout(r, 50));

      const calls = getAccessLogMock(client).mock.calls.map(
        ([req]) => `${(req as Record<string, unknown>).revealedSensitive ?? 'any'}@${(req as Record<string, unknown>).startFrom ?? 'first'}`,
      );
      // first page, next page, revealed first page, then the original set's first page once.
      expect(calls).toEqual(['any@first', 'any@cursor-2', 'true@first', 'any@first']);
    });

    it('a network reconnect does not refetch a result set with several pages loaded', async () => {
      const user = userEvent.setup();
      const getAccessLog = vi.fn().mockImplementation((req: Record<string, unknown>) =>
        Promise.resolve(
          req.startFrom
            ? { data: [SAMPLE_ROWS[1]], nextCursor: null }
            : { data: [SAMPLE_ROWS[0]], nextCursor: 'cursor-2' },
        ),
      );
      const { client } = renderPage({ client: makeMockClient({ getAccessLog }), staleTime: 0 });
      await fillRequired(user);
      await user.click(screen.getByRole('button', { name: /fetch disclosures/i }));
      await user.click(await screen.findByRole('button', { name: /load more/i }));
      expect(await screen.findByText('search:rec_2')).toBeInTheDocument();
      expect(getAccessLogMock(client)).toHaveBeenCalledTimes(2);

      try {
        act(() => onlineManager.setOnline(false));
        act(() => onlineManager.setOnline(true));
        await new Promise((r) => setTimeout(r, 50));
        expect(getAccessLogMock(client)).toHaveBeenCalledTimes(2);
      } finally {
        onlineManager.setOnline(true);
      }
    });

    it('keeps Refresh disabled while a fetch is running', async () => {
      const user = userEvent.setup();
      let resolveFirst: (value: unknown) => void = () => {};
      const getAccessLog = vi
        .fn()
        .mockImplementationOnce(() => new Promise((r) => { resolveFirst = r; }))
        .mockResolvedValue(SAMPLE_PAGE);
      renderPage({ client: makeMockClient({ getAccessLog }) });
      await fillRequired(user);
      await user.click(screen.getByRole('button', { name: /fetch disclosures/i }));
      await waitFor(() => expect(getAccessLog).toHaveBeenCalledTimes(1));
      expect(screen.getByRole('button', { name: /^refresh$/i })).toBeDisabled();

      resolveFirst(SAMPLE_PAGE);
      expect(await screen.findByText('intake_form:rec_1')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /^refresh$/i })).toBeEnabled();
    });

    it('Fetch with unchanged filters while Load more is in flight sends nothing and cancels nothing', async () => {
      // Fetch stays enabled during a next-page read. Resetting then would cancel
      // a read that was already sent and re-issue page one on top of it.
      const user = userEvent.setup();
      let resolvePageTwo: (value: unknown) => void = () => {};
      const getAccessLog = vi
        .fn()
        .mockResolvedValueOnce({ data: [SAMPLE_ROWS[0]], nextCursor: 'cursor-2' })
        .mockImplementationOnce(() => new Promise((r) => { resolvePageTwo = r; }))
        .mockResolvedValue({ data: [SAMPLE_ROWS[0]], nextCursor: 'cursor-2' });
      const { client } = renderPage({ client: makeMockClient({ getAccessLog }) });
      await fillRequired(user);
      await user.click(screen.getByRole('button', { name: /fetch disclosures/i }));
      await user.click(await screen.findByRole('button', { name: /load more/i }));
      await waitFor(() => expect(getAccessLogMock(client)).toHaveBeenCalledTimes(2));

      await user.click(screen.getByRole('button', { name: /fetch disclosures/i }));
      await new Promise((r) => setTimeout(r, 50));
      expect(getAccessLogMock(client)).toHaveBeenCalledTimes(2);

      resolvePageTwo({ data: [SAMPLE_ROWS[1]], nextCursor: null });
      expect(await screen.findByText('search:rec_2')).toBeInTheDocument();
      expect(getAccessLogMock(client)).toHaveBeenCalledTimes(2);
    });
  });

  it('renders em-dash + "No" fallbacks for a sparse row', async () => {
    const user = userEvent.setup();
    renderPage({
      client: makeMockClient({
        getAccessLog: vi.fn().mockResolvedValue({ data: [SPARSE_ROW], nextCursor: null }),
      }),
    });
    await fillRequired(user);
    await user.click(screen.getByRole('button', { name: /fetch disclosures/i }));

    const table = await screen.findByRole('table', { name: /read-access disclosure rows/i });
    // Undefined revealedSensitive renders the muted "No", never a false positive.
    expect(within(table).getByText(/^no$/i)).toBeInTheDocument();
    // Absent resource / caller / client / timestamp render the em-dash fallback.
    expect(within(table).getAllByText('—').length).toBeGreaterThan(0);
  });

  describe('Destination (where a routed model call or an agent run on an own provider sends what it read)', () => {
    const ROUTED_ROW = {
      id: 'ral_routed',
      contextId: 'ctx_intake',
      subjects: [{ type: 'user', id: 'user_abc' }],
      callerKeyId: 'key_scoped',
      action: 'rag',
      resourceType: 'rag',
      resourceId: 'rec_9',
      revealedSensitive: true,
      destinationAlias: 'my-vllm',
      destinationHost: 'llm.example.com',
      createdAt: '2026-05-30T14:25:00.000Z',
    } satisfies ReadAccessLogRow;

    async function fetchRows(rows: unknown[]) {
      const user = userEvent.setup();
      renderPage({
        client: makeMockClient({
          getAccessLog: vi.fn().mockResolvedValue({ data: rows, nextCursor: null }),
        }),
      });
      await fillRequired(user);
      await user.click(screen.getByRole('button', { name: /fetch disclosures/i }));
      return screen.findByRole('table', { name: /read-access disclosure rows/i });
    }

    /** The "Destination" cell of the data row whose resource cell reads `resource`. */
    function destinationCell(table: HTMLElement, resource: string): HTMLElement {
      const headers = within(table).getAllByRole('columnheader').map((h) => h.textContent);
      const col = headers.indexOf('Destination');
      expect(col).toBeGreaterThanOrEqual(0);
      const row = within(table).getByText(resource).closest('tr') as HTMLElement;
      return within(row).getAllByRole('cell')[col] as HTMLElement;
    }

    it('shows the alias and the host for a routed read, and an em dash for one that was not routed', async () => {
      const table = await fetchRows([ROUTED_ROW, ...SAMPLE_ROWS]);
      const routed = destinationCell(table, 'rag:rec_9');
      expect(within(routed).getByText('my-vllm')).toBeInTheDocument();
      expect(within(routed).getByText('llm.example.com')).toBeInTheDocument();
      expect(destinationCell(table, 'intake_form:rec_1')).toHaveTextContent(/^—$/);
      expect(destinationCell(table, 'search:rec_2')).toHaveTextContent(/^—$/);
    });

    it('carries both values in the tooltip, alias then host', async () => {
      const user = userEvent.setup();
      const table = await fetchRows([ROUTED_ROW]);
      const cell = destinationCell(table, 'rag:rec_9');
      await user.hover(within(cell).getByText('my-vllm'));
      expect(await screen.findByRole('tooltip')).toHaveTextContent('my-vllm · llm.example.com');
    });

    it('shows and carries the TRIMMED value when the API pads it with whitespace', async () => {
      const user = userEvent.setup();
      const table = await fetchRows([
        { ...ROUTED_ROW, destinationAlias: '  my-vllm  ', destinationHost: '	llm.example.com ' },
      ]);
      const cell = destinationCell(table, 'rag:rec_9');
      // getByText normalizes whitespace, so read the raw text of each line instead.
      const lines = Array.from(cell.querySelectorAll('span span')).map((n) => n.textContent);
      expect(lines).toEqual(['my-vllm', 'llm.example.com']);
      await user.hover(within(cell).getByText('my-vllm'));
      expect(await screen.findByRole('tooltip')).toHaveTextContent(/^my-vllm · llm\.example\.com$/);
    });

    it('clips a long host on its own line (nowrap + ellipsis) and keeps the whole value in the DOM and the tooltip', async () => {
      const user = userEvent.setup();
      const longHost = `${'a'.repeat(200)}.example.com`;
      const table = await fetchRows([{ ...ROUTED_ROW, destinationHost: longHost }]);
      const cell = destinationCell(table, 'rag:rec_9');
      const hostLine = within(cell).getByText(longHost);
      expect(hostLine).toHaveStyle({ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' });
      // The alias line clips the same way: each line owns its ellipsis.
      expect(within(cell).getByText('my-vllm')).toHaveStyle({ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' });
      await user.hover(hostLine);
      expect(await screen.findByRole('tooltip')).toHaveTextContent(`my-vllm · ${longHost}`);
    });

    it('treats null and empty values as not routed (the API returns null for every other read)', async () => {
      const table = await fetchRows([
        { ...SAMPLE_ROWS[0], destinationAlias: null, destinationHost: null },
        { ...SAMPLE_ROWS[1], destinationAlias: '', destinationHost: '  ' },
      ]);
      expect(destinationCell(table, 'intake_form:rec_1')).toHaveTextContent(/^—$/);
      expect(destinationCell(table, 'search:rec_2')).toHaveTextContent(/^—$/);
    });

    it('shows whichever half is present, and does not crash on a response from a platform without the fields', async () => {
      const table = await fetchRows([
        { ...ROUTED_ROW, id: 'ral_alias_only', resourceId: 'rec_a', destinationHost: undefined },
        { ...ROUTED_ROW, id: 'ral_host_only', resourceId: 'rec_h', destinationAlias: undefined },
        SPARSE_ROW,
      ]);
      const aliasOnly = destinationCell(table, 'rag:rec_a');
      expect(within(aliasOnly).getByText('my-vllm')).toBeInTheDocument();
      expect(within(aliasOnly).queryByText('llm.example.com')).not.toBeInTheDocument();
      const hostOnly = destinationCell(table, 'rag:rec_h');
      expect(within(hostOnly).getByText('llm.example.com')).toBeInTheDocument();
      expect(within(hostOnly).queryByText('my-vllm')).not.toBeInTheDocument();
      // 3 data rows rendered, the sparse one (no fields at all) included.
      expect(within(table).getAllByRole('row')).toHaveLength(4);
    });
  });

  it('surfaces a context-list failure instead of leaving Fetch silently gated', async () => {
    // The selector's source is a drained list that now REFUSES to return a
    // partial result. Before, a failure left the dropdown empty and Fetch
    // disabled with nothing said — indistinguishable from an account with no
    // contexts, and permanent.
    const devApi = makeMockDevApi();
    devApi.listAppContexts = vi.fn().mockRejectedValue(new Error('boom'));
    renderPage({ devApi });

    await waitFor(() =>
      expect(
        screen.getByText(/couldn't load your app contexts/i),
      ).toBeInTheDocument(),
    );
  });
});
