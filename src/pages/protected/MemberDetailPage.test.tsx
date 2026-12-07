// ---------------------------------------------------------------------------
// MemberDetailPage tests.
//
// Pinning:
//   1. Loading + identity summary fields render from getUser.
//   2. The usr_<id> principal is shown.
//   3. Schema-aware payload rendering (RecordFormFields, disabled) + the
//      raw payload ALWAYS also rendered.
//   4. No schema resolved → raw-only fallback, with the right reason text
//      (not found vs. couldn't load).
//   5. Cross-context profiles render via the OWNER-gated developer route;
//      a SUB_USER sees the "requires OWNER access" message instead.
//   6. Load error on getUser.
// ---------------------------------------------------------------------------

import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { TestIntlProvider } from '../../test/intl';
import { pageOf } from '../../test/pageOf';
import { vectrosApiClient, VectrosError } from '../../api/vectrosApi';
import { AuthError } from '@vectros-ai/react';
import type * as VectrosApi from '../../api/vectrosApi';
import { useDeveloperApi } from '../../api/developerApi';
import type * as DeveloperApi from '../../api/developerApi';
import { TestTenantProvider, TEST_MEMBERSHIPS } from '../../test/TestTenantProvider';
import { MemberDetailPage } from './MemberDetailPage';

vi.mock('../../api/vectrosApi', async (importOriginal) => {
  const actual = await importOriginal<typeof VectrosApi>();
  return { ...actual, vectrosApiClient: vi.fn() };
});

vi.mock('../../api/developerApi', async (importOriginal) => {
  const actual = await importOriginal<typeof DeveloperApi>();
  return { ...actual, useDeveloperApi: vi.fn() };
});

const ALICE = {
  id: 'u_alice',
  email: 'alice@example.com',
  externalId: 'ext-alice',
  status: 'ACTIVE',
  type: 'HUMAN',
  externalSubject: 'sub-alice',
  createdAt: '2026-05-15T08:00:00Z',
  payload: {},
};

function makeMockClient(
  overrides: {
    getUser?: ReturnType<typeof vi.fn>;
    listSchemas?: ReturnType<typeof vi.fn>;
  } = {},
) {
  return {
    identity: {
      getUser: overrides.getUser ?? vi.fn().mockResolvedValue(ALICE),
    },
    schemas: {
      listSchemas: overrides.listSchemas ?? vi.fn().mockResolvedValue(pageOf([])),
    },
  };
}

function makeMockDeveloperApi(
  overrides: { listUserProfiles?: ReturnType<typeof vi.fn> } = {},
) {
  return {
    listUserProfiles: overrides.listUserProfiles ?? vi.fn().mockResolvedValue(pageOf([])),
  };
}

function renderPage(
  opts: {
    client?: ReturnType<typeof makeMockClient>;
    devApi?: ReturnType<typeof makeMockDeveloperApi>;
    memberships?: typeof TEST_MEMBERSHIPS;
    id?: string;
    search?: string;
    clientsByContext?: Record<string, ReturnType<typeof makeMockClient>>;
  } = {},
) {
  const client = opts.client ?? makeMockClient();
  const devApi = opts.devApi ?? makeMockDeveloperApi();
  vi.mocked(vectrosApiClient).mockImplementation(
    ((_tenant: string, contextId?: string) =>
      (contextId !== undefined && opts.clientsByContext?.[contextId]) || client) as never,
  );
  vi.mocked(useDeveloperApi).mockReturnValue(devApi as never);
  const utils = render(
    <TestIntlProvider>
      <MemoryRouter initialEntries={[`/members/${opts.id ?? 'u_alice'}${opts.search ?? ''}`]}>
        <TestTenantProvider kind="live" {...(opts.memberships ? { memberships: opts.memberships } : {})}>
          <Routes>
            <Route path="/members/:id" element={<MemberDetailPage />} />
          </Routes>
        </TestTenantProvider>
      </MemoryRouter>
    </TestIntlProvider>,
  );
  return { ...utils, client, devApi };
}

afterEach(() => {
  vi.clearAllMocks();
});

describe('MemberDetailPage', () => {
  it('renders the identity summary from getUser', async () => {
    renderPage();
    // The email appears twice (breadcrumb + h1 title) — assert presence, not uniqueness.
    expect((await screen.findAllByText('alice@example.com')).length).toBeGreaterThan(0);
    expect(screen.getByText('usr_u_alice')).toBeInTheDocument();
    expect(screen.getByText('ext-alice')).toBeInTheDocument();
    expect(screen.getByText('sub-alice')).toBeInTheDocument();
    expect(screen.getByText('Active')).toBeInTheDocument();
    expect(screen.getByText('Human')).toBeInTheDocument();
  });

  it('shows a load error when getUser fails', async () => {
    const err = new VectrosError({ message: 'not found', statusCode: 404 });
    renderPage({ client: makeMockClient({ getUser: vi.fn().mockRejectedValue(err) }) });
    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());
  });

  it('renders the payload schema-aware (RecordFormFields, disabled) when the user carries a schemaId', async () => {
    const listSchemas = vi.fn().mockResolvedValue(
      pageOf([
        {
          id: 'schema_agent',
          typeName: 'agentProfile',
          allowedSurfaces: ['user'],
          fields: [{ fieldId: 'seatCount', fieldType: 'number' }],
        },
      ]),
    );
    const withSchema = { ...ALICE, schemaId: 'schema_agent', payload: { seatCount: 4 } };
    renderPage({
      client: makeMockClient({ getUser: vi.fn().mockResolvedValue(withSchema), listSchemas }),
    });

    const seatInput = await screen.findByRole('spinbutton', { name: /seatCount/i });
    expect(seatInput).toHaveValue(4);
    expect(seatInput).toBeDisabled();

    // The raw payload is ALWAYS also rendered.
    expect(screen.getByText(/"seatCount": 4/)).toBeInTheDocument();
  });

  it('falls back to raw-only with a "no schema" reason when schemaId is absent', async () => {
    renderPage({
      client: makeMockClient({
        getUser: vi.fn().mockResolvedValue({ ...ALICE, payload: { note: 'hi' } }),
      }),
    });
    expect(await screen.findByText(/no schema was found/i)).toBeInTheDocument();
    expect(screen.getByText(/"note": "hi"/)).toBeInTheDocument();
  });

  it('falls back to raw-only with a "couldn\'t load" reason when the schemas call fails', async () => {
    const withSchema = { ...ALICE, schemaId: 'schema_agent', payload: { note: 'hi' } };
    renderPage({
      client: makeMockClient({
        getUser: vi.fn().mockResolvedValue(withSchema),
        listSchemas: vi.fn().mockRejectedValue(new VectrosError({ message: 'boom', statusCode: 403 })),
      }),
    });
    expect(await screen.findByText(/schema couldn't be loaded/i)).toBeInTheDocument();
  });

  it('OWNER: renders every context the member holds a profile in', async () => {
    const listUserProfiles = vi.fn().mockResolvedValue(
      pageOf([
        { id: 'p1', contextId: 'default', principalId: 'usr_u_alice', roleId: 'tmpl-owner' },
        { id: 'p2', contextId: 'billing', principalId: 'usr_u_alice', roleId: 'tmpl-billing' },
      ]),
    );
    renderPage({ devApi: makeMockDeveloperApi({ listUserProfiles }) });

    expect(await screen.findByRole('link', { name: 'default' })).toHaveAttribute(
      'href',
      '/access/contexts/default/profiles/usr_u_alice',
    );
    expect(screen.getByRole('link', { name: 'billing' })).toHaveAttribute(
      'href',
      '/access/contexts/billing/profiles/usr_u_alice',
    );
  });

  it('SUB_USER: shows the cross-context-unavailable message instead of guessing', async () => {
    const listUserProfiles = vi.fn().mockResolvedValue(pageOf([]));
    renderPage({
      devApi: makeMockDeveloperApi({ listUserProfiles }),
      memberships: [{ ...TEST_MEMBERSHIPS[0]!, role: 'SUB_USER' }],
    });
    expect(await screen.findByText(/requires owner access/i)).toBeInTheDocument();
    expect(listUserProfiles).not.toHaveBeenCalled();
  });
});

describe('MemberDetailPage — a member the default context cannot see', () => {
  const notFound = () => vi.fn().mockRejectedValue(new VectrosError({ message: 'not found', statusCode: 404 }));

  it('reads the member through an app context it holds a profile in (OWNER)', async () => {
    const other = makeMockClient();
    const listUserProfiles = vi.fn().mockResolvedValue(
      pageOf([{ id: 'p1', contextId: 'can-app', principalId: 'usr_u_alice' }]),
    );
    renderPage({
      client: makeMockClient({ getUser: notFound() }),
      clientsByContext: { 'can-app': other },
      devApi: makeMockDeveloperApi({ listUserProfiles }),
    });
    expect((await screen.findAllByText('alice@example.com')).length).toBeGreaterThan(0);
    expect(other.identity.getUser).toHaveBeenCalledWith({ id: 'u_alice' });
    expect(screen.getByText(/the default app context can't see this member/)).toBeInTheDocument();
    expect(screen.queryByText(/isn't visible from the default app context/)).not.toBeInTheDocument();
  });

  it('uses the context the link named, also for a SUB_USER', async () => {
    const other = makeMockClient();
    renderPage({
      client: makeMockClient({ getUser: notFound() }),
      clientsByContext: { 'can-app': other },
      memberships: [{ ...TEST_MEMBERSHIPS[0]!, role: 'SUB_USER' }],
      search: '?context=can-app',
    });
    expect((await screen.findAllByText('alice@example.com')).length).toBeGreaterThan(0);
    expect(other.identity.getUser).toHaveBeenCalled();
  });

  it('never reads through the reserved control-plane context', async () => {
    const reserved = makeMockClient();
    const listUserProfiles = vi.fn().mockResolvedValue(
      pageOf([{ id: 'p1', contextId: 'vectros-admin', principalId: 'usr_u_alice' }]),
    );
    renderPage({
      client: makeMockClient({ getUser: notFound() }),
      clientsByContext: { 'vectros-admin': reserved },
      devApi: makeMockDeveloperApi({ listUserProfiles }),
    });
    expect(await screen.findByText(/isn't visible from the default app context/)).toBeInTheDocument();
    expect(reserved.identity.getUser).not.toHaveBeenCalled();
  });

  it('says the member is not visible, and still shows the profiles, when no context returns them', async () => {
    const listUserProfiles = vi.fn().mockResolvedValue(
      pageOf([{ id: 'p1', contextId: 'can-app', principalId: 'usr_u_alice' }]),
    );
    renderPage({
      client: makeMockClient({ getUser: notFound() }),
      clientsByContext: { 'can-app': makeMockClient({ getUser: notFound() }) },
      devApi: makeMockDeveloperApi({ listUserProfiles }),
    });
    expect(await screen.findByText(/isn't visible from the default app context/)).toBeInTheDocument();
    expect(screen.getByText('can-app')).toBeInTheDocument();
    expect(screen.queryByText("Couldn't load this member.")).not.toBeInTheDocument();
  });

  it('a failure other than 404 or 403 is still a load error', async () => {
    // Through the fallback path, which does not retry, so the test does not wait out the default read's backoff.
    const listUserProfiles = vi.fn().mockResolvedValue(
      pageOf([{ id: 'p1', contextId: 'can-app', principalId: 'usr_u_alice' }]),
    );
    renderPage({
      client: makeMockClient({ getUser: notFound() }),
      clientsByContext: {
        'can-app': makeMockClient({ getUser: vi.fn().mockRejectedValue(new VectrosError({ message: 'boom', statusCode: 500 })) }),
      },
      devApi: makeMockDeveloperApi({ listUserProfiles }),
    });
    // A 5xx is retried once before it is shown.
    expect(await screen.findByText("Couldn't load this member.", {}, { timeout: 4000 })).toBeInTheDocument();
    expect(screen.queryByText(/isn't visible from the default app context/)).not.toBeInTheDocument();
  });

  it('lists each profile identity projection under the chips', async () => {
    const listUserProfiles = vi.fn().mockResolvedValue(
      pageOf([
        { id: 'p1', contextId: 'can-app', principalId: 'usr_u_alice', identityProjection: { given_name: 'Alice' } },
        { id: 'p2', contextId: 'default', principalId: 'usr_u_alice' },
      ]),
    );
    renderPage({ devApi: makeMockDeveloperApi({ listUserProfiles }) });
    expect(await screen.findByText('given_name')).toBeInTheDocument();
    expect(screen.getByText('Alice')).toBeInTheDocument();
    expect(screen.getAllByText(/Identity projection in/)).toHaveLength(1);
  });

  it('skips a context that answers 403 and finds the member in the next one', async () => {
    const forbidden = makeMockClient({ getUser: vi.fn().mockRejectedValue(new VectrosError({ message: 'no', statusCode: 403 })) });
    const other = makeMockClient();
    const listUserProfiles = vi.fn().mockResolvedValue(
      pageOf([
        { id: 'p1', contextId: 'gone-app', principalId: 'usr_u_alice' },
        { id: 'p2', contextId: 'can-app', principalId: 'usr_u_alice' },
      ]),
    );
    renderPage({
      client: makeMockClient({ getUser: notFound() }),
      clientsByContext: { 'gone-app': forbidden, 'can-app': other },
      devApi: makeMockDeveloperApi({ listUserProfiles }),
    });
    expect((await screen.findAllByText('alice@example.com')).length).toBeGreaterThan(0);
    expect(forbidden.identity.getUser).toHaveBeenCalledTimes(1);
    expect(other.identity.getUser).toHaveBeenCalledTimes(1);
  });

  it('tries the linked context first, once, with the profile contexts after it, and waits for the profile list', async () => {
    let resolveProfiles: (v: unknown) => void = () => {};
    const listUserProfiles = vi.fn(() => new Promise((r) => { resolveProfiles = r; }));
    const linked = makeMockClient({ getUser: notFound() });
    const other = makeMockClient();
    renderPage({
      client: makeMockClient({ getUser: notFound() }),
      clientsByContext: { 'can-app': linked, 'b-app': other },
      devApi: makeMockDeveloperApi({ listUserProfiles: listUserProfiles as never }),
      search: '?context=can-app',
    });
    await waitFor(() => expect(listUserProfiles).toHaveBeenCalled());
    // Nothing is claimed while the profile list is pending.
    expect(screen.queryByText(/isn't visible from the default app context/)).not.toBeInTheDocument();
    expect(linked.identity.getUser).not.toHaveBeenCalled();
    resolveProfiles(
      pageOf([
        { id: 'p1', contextId: 'can-app', principalId: 'usr_u_alice' },
        { id: 'p2', contextId: 'b-app', principalId: 'usr_u_alice' },
      ]),
    );
    expect((await screen.findAllByText('alice@example.com')).length).toBeGreaterThan(0);
    expect(linked.identity.getUser).toHaveBeenCalledTimes(1);
    expect(other.identity.getUser).toHaveBeenCalledTimes(1);
    expect(vi.mocked(linked.identity.getUser).mock.invocationCallOrder[0]!).toBeLessThan(
      vi.mocked(other.identity.getUser).mock.invocationCallOrder[0]!,
    );
  });

  it('a SUB_USER without a linked context is told only an owner can look across contexts', async () => {
    renderPage({
      client: makeMockClient({ getUser: notFound() }),
      memberships: [{ ...TEST_MEMBERSHIPS[0]!, role: 'SUB_USER' }],
    });
    expect(await screen.findByText(/Only an account owner can look a member up across app contexts/)).toBeInTheDocument();
  });

  it('an OWNER whose profile list fails is told the contexts could not be loaded, not left loading', async () => {
    renderPage({
      client: makeMockClient({ getUser: notFound() }),
      devApi: makeMockDeveloperApi({ listUserProfiles: vi.fn().mockRejectedValue(new Error('down')) }),
    });
    expect(await screen.findByText(/couldn't be loaded. Try again/, {}, { timeout: 8000 })).toBeInTheDocument();
    expect(screen.queryByText('Loading member…')).not.toBeInTheDocument();
  }, 10000);

  it('ignores a linked context that is reserved, the default context, or not a context id', async () => {
    for (const hint of ['vectros-admin', 'default', 'a%7Cb']) {
      const hinted = makeMockClient();
      renderPage({
        client: makeMockClient({ getUser: notFound() }),
        clientsByContext: { [decodeURIComponent(hint)]: hinted },
        memberships: [{ ...TEST_MEMBERSHIPS[0]!, role: 'SUB_USER' }],
        search: `?context=${hint}`,
      });
      expect(await screen.findByText(/Only an account owner/)).toBeInTheDocument();
      expect(hinted.identity.getUser).not.toHaveBeenCalled();
      cleanup();
    }
  });

  const mintFailed = (status: number) =>
    vi.fn().mockRejectedValue(new AuthError('UNKNOWN', `Vectros API token mint failed: ${status} {"message":"Not found"}`));

  it('a context whose bearer cannot be minted (404 or 403) is skipped, not a load error: SUB_USER with a linked context', async () => {
    renderPage({
      client: makeMockClient({ getUser: notFound() }),
      clientsByContext: { 'can-app': makeMockClient({ getUser: mintFailed(404) }) },
      memberships: [{ ...TEST_MEMBERSHIPS[0]!, role: 'SUB_USER' }],
      search: '?context=can-app',
    });
    expect(await screen.findByText(/or from app context/)).toBeInTheDocument();
    expect(screen.getByText('can-app', { selector: 'span' })).toBeInTheDocument();
    expect(screen.queryByText("Couldn't load this member.")).not.toBeInTheDocument();
  });

  it('an OWNER with a deleted context in the profile list skips it on a failed mint and finds the member next', async () => {
    const listUserProfiles = vi.fn().mockResolvedValue(
      pageOf([
        { id: 'p1', contextId: 'deleted-app', principalId: 'usr_u_alice' },
        { id: 'p2', contextId: 'can-app', principalId: 'usr_u_alice' },
      ]),
    );
    renderPage({
      client: makeMockClient({ getUser: notFound() }),
      clientsByContext: { 'deleted-app': makeMockClient({ getUser: mintFailed(404) }), 'can-app': makeMockClient() },
      devApi: makeMockDeveloperApi({ listUserProfiles }),
    });
    expect((await screen.findAllByText('alice@example.com')).length).toBeGreaterThan(0);
    const line = screen.getByText(/the default app context can't see this member/);
    expect(line).toHaveTextContent('can-app');
  });

  it('every context answering 403 gets its own message', async () => {
    const listUserProfiles = vi.fn().mockResolvedValue(pageOf([{ id: 'p1', contextId: 'can-app', principalId: 'usr_u_alice' }]));
    renderPage({
      client: makeMockClient({ getUser: notFound() }),
      clientsByContext: { 'can-app': makeMockClient({ getUser: mintFailed(403) }) },
      devApi: makeMockDeveloperApi({ listUserProfiles }),
    });
    expect(await screen.findByText(/isn't allowed to read members in the other app contexts/)).toBeInTheDocument();
  });

  it('a member that does not exist, for an OWNER with no other profile, reads as not found or not visible, with the request id', async () => {
    const err = new VectrosError({ message: 'not found', statusCode: 404, body: { message: 'Not found', requestId: 'req-123' } });
    renderPage({ client: makeMockClient({ getUser: vi.fn().mockRejectedValue(err) }) });
    expect(await screen.findByText(/wasn't found, or isn't visible from the default app context: they hold no profile/)).toBeInTheDocument();
    expect(screen.getByText(/req-123/)).toBeInTheDocument();
  });

  it('a linked context with no profile list available does not claim a search of their profiles', async () => {
    renderPage({
      client: makeMockClient({ getUser: notFound() }),
      clientsByContext: { 'can-app': makeMockClient({ getUser: notFound() }) },
      memberships: [{ ...TEST_MEMBERSHIPS[0]!, role: 'SUB_USER' }],
      search: '?context=can-app',
    });
    expect(await screen.findByText(/or from app context/)).toBeInTheDocument();
    expect(screen.queryByText(/none of the app contexts they hold a profile in/)).not.toBeInTheDocument();
  });

  it('the default read answering 403 is a load error, not "not visible"', async () => {
    const err = new VectrosError({ message: 'forbidden', statusCode: 403 });
    renderPage({ client: makeMockClient({ getUser: vi.fn().mockRejectedValue(err) }) });
    expect(await screen.findByText("Couldn't load this member.")).toBeInTheDocument();
    expect(screen.queryByText(/isn't visible from the default app context/)).not.toBeInTheDocument();
  });

  it('a network failure of the default read is a load error after its retries, not "not visible"', async () => {
    renderPage({ client: makeMockClient({ getUser: vi.fn().mockRejectedValue(new TypeError('Failed to fetch')) }) });
    expect(await screen.findByText("Couldn't load this member.", {}, { timeout: 12000 })).toBeInTheDocument();
    expect(screen.queryByText(/isn't visible from the default app context/)).not.toBeInTheDocument();
  }, 15000);

  it('reads the member schemas through the context the member was read through', async () => {
    const listUserProfiles = vi.fn().mockResolvedValue(pageOf([{ id: 'p1', contextId: 'can-app', principalId: 'usr_u_alice' }]));
    const other = makeMockClient({
      getUser: vi.fn().mockResolvedValue({ ...ALICE, schemaId: 'schema_agent', payload: { seatCount: 2 } }),
      listSchemas: vi.fn().mockResolvedValue(
        pageOf([{ id: 'schema_agent', typeName: 'agentProfile', allowedSurfaces: ['user'], fields: [{ fieldId: 'seatCount', fieldType: 'number' }] }]),
      ),
    });
    const base = makeMockClient({ getUser: notFound() });
    renderPage({ client: base, clientsByContext: { 'can-app': other }, devApi: makeMockDeveloperApi({ listUserProfiles }) });
    expect(await screen.findByRole('spinbutton', { name: /seatCount/i })).toHaveValue(2);
    expect(other.schemas.listSchemas).toHaveBeenCalled();
    expect(base.schemas.listSchemas).not.toHaveBeenCalled();
  });

  it('keeps member A and member B apart', async () => {
    const listUserProfiles = vi.fn().mockResolvedValue(pageOf([{ id: 'p1', contextId: 'can-app', principalId: 'usr_u_alice' }]));
    const getUser = vi.fn(async ({ id }: { id: string }) => ({ ...ALICE, id, email: `${id}@example.com` }));
    renderPage({
      client: makeMockClient({ getUser: notFound() }),
      clientsByContext: { 'can-app': makeMockClient({ getUser: getUser as never }) },
      devApi: makeMockDeveloperApi({ listUserProfiles }),
      id: 'u_a',
    });
    expect((await screen.findAllByText('u_a@example.com')).length).toBeGreaterThan(0);
    cleanup();
    renderPage({
      client: makeMockClient({ getUser: notFound() }),
      clientsByContext: { 'can-app': makeMockClient({ getUser: getUser as never }) },
      devApi: makeMockDeveloperApi({ listUserProfiles }),
      id: 'u_b',
    });
    expect((await screen.findAllByText('u_b@example.com')).length).toBeGreaterThan(0);
    expect(screen.queryByText('u_a@example.com')).not.toBeInTheDocument();
  });

  it('does not read the default context again when the profile list names it', async () => {
    const defaultCtx = makeMockClient({ getUser: notFound() });
    const other = makeMockClient();
    const listUserProfiles = vi.fn().mockResolvedValue(
      pageOf([
        { id: 'p0', contextId: 'default', principalId: 'usr_u_alice' },
        { id: 'p1', contextId: 'can-app', principalId: 'usr_u_alice' },
      ]),
    );
    renderPage({
      client: makeMockClient({ getUser: notFound() }),
      clientsByContext: { default: defaultCtx, 'can-app': other },
      devApi: makeMockDeveloperApi({ listUserProfiles }),
    });
    expect((await screen.findAllByText('alice@example.com')).length).toBeGreaterThan(0);
    expect(defaultCtx.identity.getUser).not.toHaveBeenCalled();
    expect(other.identity.getUser).toHaveBeenCalledTimes(1);
  });

  it('a mix of 403 and 404 across the contexts reads as not found, not as forbidden', async () => {
    const listUserProfiles = vi.fn().mockResolvedValue(
      pageOf([
        { id: 'p1', contextId: 'locked-app', principalId: 'usr_u_alice' },
        { id: 'p2', contextId: 'can-app', principalId: 'usr_u_alice' },
      ]),
    );
    renderPage({
      client: makeMockClient({ getUser: notFound() }),
      clientsByContext: {
        'locked-app': makeMockClient({ getUser: vi.fn().mockRejectedValue(new VectrosError({ message: 'no', statusCode: 403 })) }),
        'can-app': makeMockClient({ getUser: notFound() }),
      },
      devApi: makeMockDeveloperApi({ listUserProfiles }),
    });
    expect(await screen.findByText(/none of the app contexts they hold a profile in returned them/)).toBeInTheDocument();
    expect(screen.queryByText(/isn't allowed to read members in the other app contexts/)).not.toBeInTheDocument();
  });

  it('a 5xx from the first context does not stop the search: the member is found in the second', async () => {
    const failing = makeMockClient({ getUser: vi.fn().mockRejectedValue(new VectrosError({ message: 'busy', statusCode: 503 })) });
    const other = makeMockClient();
    const listUserProfiles = vi.fn().mockResolvedValue(
      pageOf([
        { id: 'p1', contextId: 'busy-app', principalId: 'usr_u_alice' },
        { id: 'p2', contextId: 'can-app', principalId: 'usr_u_alice' },
      ]),
    );
    renderPage({
      client: makeMockClient({ getUser: notFound() }),
      clientsByContext: { 'busy-app': failing, 'can-app': other },
      devApi: makeMockDeveloperApi({ listUserProfiles }),
    });
    expect((await screen.findAllByText('alice@example.com')).length).toBeGreaterThan(0);
    expect(failing.identity.getUser).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("Couldn't load this member.")).not.toBeInTheDocument();
  });

  it('retries a transient 5xx in the fallback once, then finds the member', async () => {
    const listUserProfiles = vi.fn().mockResolvedValue(pageOf([{ id: 'p1', contextId: 'can-app', principalId: 'usr_u_alice' }]));
    const getUser = vi
      .fn()
      .mockRejectedValueOnce(new VectrosError({ message: 'busy', statusCode: 503 }))
      .mockResolvedValue(ALICE);
    renderPage({
      client: makeMockClient({ getUser: notFound() }),
      clientsByContext: { 'can-app': makeMockClient({ getUser }) },
      devApi: makeMockDeveloperApi({ listUserProfiles }),
    });
    expect((await screen.findAllByText('alice@example.com', {}, { timeout: 4000 })).length).toBeGreaterThan(0);
    expect(getUser).toHaveBeenCalledTimes(2);
    expect(screen.queryByText("Couldn't load this member.")).not.toBeInTheDocument();
  });
});

