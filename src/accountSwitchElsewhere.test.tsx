// ---------------------------------------------------------------------------
// The account is switched in another tab or app while this one is open.
//
// The whole app runs, wired as main.tsx wires it: the real routes, provider,
// token cache, Developer API client and SDK. Only the sign-in session and the
// network are stood in for. Whatever the page then sends must not reach the
// account it doesn't show, and the user must be told what was not sent.
// ---------------------------------------------------------------------------

import { QueryClientProvider } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import { act, configure, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CognitoAuthProvider } from '@vectros-ai/react/providers/cognito';
import { clearVectrosApiTokenCache } from '@vectros-ai/react';
import { MemoryRouter, useLocation } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import App from './App';
import { AuthProvider, CurrentTenantProvider } from './auth';
import { wirePartnerApiTokenMinter } from './auth/wireTokenMinter';
import { API_CONFIG } from './config';
import { IntlProvider } from './i18n/IntlProvider';
import { createQueryClient } from './lib/queryClient';

// The whole app runs here, and a loaded machine can need more than the default second.
// The limit of a test stays above the sum of its waits, so that a failure names its line.
configure({ asyncUtilTimeout: 5_000 });
vi.setConfig({ testTimeout: 90_000 });

const REFUSED =
  'Your active account changed, so this request was not sent. Check which account you are in, then try again.';

const MEMBERSHIPS = [
  ['live-a', 'live', 'p-a', 'Alpha (Live)'],
  ['test-a', 'test', 'p-a', 'Alpha (Test)'],
  ['live-b', 'live', 'p-b', 'Beta (Live)'],
  ['test-b', 'test', 'p-b', 'Beta (Test)'],
].map(([tenantId, tenantKind, partnerId, tenantName]) => ({
  tenantId,
  tenantKind,
  partnerId,
  tenantName,
  role: 'OWNER',
  status: 'ACTIVE',
}));

let claim: string | null; // the tenant the shared sign-in names
let person: string;
let signedIn: () => Promise<string | null>; // reads the shared sign-in's token
let accounts: 'usable' | 'none' | 'unreadable';
let writes: string[]; // every write that left the app, with the account it acts on
let reads: string[];

const part = (value: object): string => btoa(JSON.stringify(value)).replace(/=+$/, '');
const idToken = (): string =>
  `${part({ alg: 'none' })}.${part({ sub: person, ...(claim ? { active_tenant: claim } : {}) })}.x`;

function network(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(String(input));
  const bearer = new Headers(init?.headers).get('Authorization')!.replace('Bearer ', '');
  const as = bearer.startsWith('st-')
    ? bearer
    : ((JSON.parse(atob(bearer.split('.')[1]!)) as { active_tenant?: string }).active_tenant ?? 'none');
  const json = (body: unknown): Promise<Response> =>
    Promise.resolve(new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } }));
  if (url.pathname.endsWith('/developer/memberships')) {
    if (accounts === 'unreadable') return Promise.reject(new Error('down'));
    return json(accounts === 'none' ? [] : MEMBERSHIPS);
  }
  if (url.pathname.endsWith('/developer/active-tenant')) {
    claim = (JSON.parse(init!.body as string) as { tenantId: string }).tenantId;
    return json({ tenantId: claim, requiresJwtRefresh: false });
  }
  if (url.pathname.endsWith('/developer/scoped-token')) {
    reads.push(`token as ${as}`);
    return json({
      token: `st-${as}`,
      expiresAt: Math.floor(Date.now() / 1000) + 900,
      resolvedScope: { allowedActions: ['*'], identity: {} },
    });
  }
  const method = init?.method ?? 'GET';
  if (method !== 'GET') {
    writes.push(`${method} ${url.pathname.replace(/^\/\w+/, '')} as ${as}`);
    return json({});
  }
  if (url.pathname.endsWith('/developer/app-contexts')) {
    reads.push(`contexts as ${as}`);
    const id = as.endsWith('-b') ? 'beta-ctx' : 'alpha-ctx';
    return json({ data: [{ id, contextId: id, name: id, status: 'active' }], nextCursor: null });
  }
  // Both accounts have a context called `shared`, so its pages have the same address in both.
  if (url.pathname.endsWith('/app-contexts/shared')) {
    reads.push(`detail as ${as}`);
    if (as.endsWith('-b')) {
      const init404 = { status: 404, headers: { 'Content-Type': 'application/json' } };
      return Promise.resolve(new Response(JSON.stringify({ message: 'Not found' }), init404));
    }
    return json({ id: 'shared', contextId: 'shared', name: 'Alpha space', description: 'Alpha notes', status: 'active' });
  }
  return json({ data: [], nextCursor: null });
}

let signOut: ReturnType<typeof vi.spyOn>;

/** This tab comes to the front again. jsdom's page is always visible. */
const look = (): void => void document.dispatchEvent(new Event('visibilitychange'));

let queryClient: QueryClient;
let address: string;
function Where(): null {
  const { pathname, search } = useLocation();
  address = pathname + search;
  return null;
}

async function openApp(path: string): Promise<ReturnType<typeof userEvent.setup>> {
  const provider = new CognitoAuthProvider({
    developerApiBase: API_CONFIG.developerApiBase,
    productName: 'Test',
  });
  vi.spyOn(provider, 'getIdToken').mockImplementation(() => signedIn());
  vi.spyOn(provider, 'getCurrentUser').mockImplementation((() =>
    Promise.resolve({ id: person, sub: person, email: `${person}@example.com`, emailVerified: true })) as never);
  signOut = vi.spyOn(provider, 'signOut');
  wirePartnerApiTokenMinter(provider);
  queryClient = createQueryClient();
  render(
    <QueryClientProvider client={queryClient}>
      <IntlProvider>
        <MemoryRouter initialEntries={[path]}>
          <AuthProvider provider={provider}>
            <CurrentTenantProvider tenancyProvider={provider}>
              <App />
              <Where />
            </CurrentTenantProvider>
          </AuthProvider>
        </MemoryRouter>
      </IntlProvider>
    </QueryClientProvider>,
  );
  return userEvent.setup();
}

async function openContexts(): Promise<ReturnType<typeof userEvent.setup>> {
  const user = await openApp('/access/contexts');
  await screen.findAllByText('alpha-ctx');
  return user;
}

/** Fill in the create dialog (a Developer API write). */
async function fillCreate(user: ReturnType<typeof userEvent.setup>): Promise<HTMLElement> {
  await user.click(screen.getByRole('button', { name: /create app context/i }));
  const dialog = await screen.findByRole('dialog', { name: /create app context/i });
  await user.type(within(dialog).getByLabelText(/context id/i), 'taskflow');
  await user.type(within(dialog).getByRole('textbox', { name: /name/i }), 'TaskFlow');
  return within(dialog).getByRole('button', { name: /^create$/i });
}

/** Fill in the edit dialog (a Vectros API write, with a data token). */
async function fillEdit(user: ReturnType<typeof userEvent.setup>): Promise<HTMLElement> {
  await user.click(screen.getByRole('button', { name: /edit name & description/i }));
  const dialog = await screen.findByRole('dialog', { name: /edit app context/i });
  await user.type(within(dialog).getByRole('textbox', { name: /name/i }), ' renamed');
  return within(dialog).getByRole('button', { name: /^save$/i });
}

beforeEach(() => {
  claim = 'live-a';
  person = 'sub-p';
  signedIn = () => Promise.resolve(idToken());
  accounts = 'usable';
  writes = [];
  reads = [];
  vi.stubGlobal('fetch', vi.fn(network));
});

afterEach(() => {
  clearVectrosApiTokenCache();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('an account switched in another tab', () => {
  it.each([
    ['a Developer API write', fillCreate, false],
    ['a Vectros API write, with a token cached before the switch', fillEdit, false],
    ['a Vectros API write that needs a new token', fillEdit, true],
  ])('%s is not sent; the app moves to the account and says so', async (_, fill, dropToken) => {
    const user = await openContexts();
    const submit = await fill(user);
    if (dropToken) clearVectrosApiTokenCache();
    claim = 'live-b';
    reads = [];
    await user.click(submit);

    expect(await screen.findByText(REFUSED)).toBeInTheDocument();
    expect(writes).toEqual([]);
    expect(await screen.findAllByText('beta-ctx')).not.toHaveLength(0);
    expect(screen.queryByText('alpha-ctx')).not.toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: /switch tenant/i })).toHaveTextContent('Beta');
    expect(reads.filter((r) => !r.endsWith('live-b'))).toEqual([]);
  });

  it.each([
    ['in another tab', false],
    ['with the switcher here', true],
  ])('a detail page keeps its address but nothing of the old account: switched %s', async (_, here) => {
    const user = await openApp('/access/contexts/shared');
    await screen.findAllByText(/Alpha space/);
    if (here) {
      await user.click(screen.getByRole('combobox', { name: /switch tenant/i }));
      const beta = within(await screen.findByRole('listbox')).getAllByRole('option', { name: /Beta.*Live/ });
      claim = 'live-b'; // the renewal that follows the switch
      await user.click(beta[0]!);
    } else {
      claim = 'live-b';
      await user.click(screen.getByRole('tab', { name: /profiles/i })); // a read notices it
    }
    await waitFor(() => expect(reads).toContain('detail as st-live-b'));
    await waitFor(() => expect(document.body.textContent).not.toContain('Alpha'));
    expect(screen.getByRole('combobox', { name: /switch tenant/i })).toHaveTextContent('Beta');
  });

  it.each([
    ['the sign-in moves to the test tenant of the same account', 'test-a'],
    ['the sign-in names no tenant', null],
  ])('%s: the write is sent and the page stays', async (_, to) => {
    const user = await openContexts();
    const submit = await fillCreate(user);
    claim = to;
    await user.click(submit);
    await waitFor(() => expect(writes).toEqual([`POST /developer/app-contexts as ${to ?? 'none'}`]));
    expect(screen.queryByText(REFUSED)).not.toBeInTheDocument();
    expect(screen.queryAllByText('alpha-ctx')).not.toHaveLength(0);
  });

  it('a role is deleted, but answered once the app shows the other account: the address stays', async () => {
    let answer!: () => void;
    vi.mocked(fetch).mockImplementation(((input: string, init?: RequestInit) => {
      if (init?.method === 'DELETE') {
        return new Promise((resolve) => (answer = () => resolve(new Response(null, { status: 204 }))));
      }
      if (new URL(input).pathname.endsWith('/roles/r-one')) {
        const role = { roleId: 'r-one', contextId: 'shared', name: 'Alpha role', scopes: [], status: 'active' };
        return Promise.resolve(
          new Response(JSON.stringify(role), { headers: { 'Content-Type': 'application/json' } }),
        );
      }
      return network(input, init);
    }) as never);
    const user = await openApp('/access/contexts/shared/roles/r-one');
    await waitFor(() => expect(screen.getByRole('button', { name: /^delete/i })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: /^delete/i }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: /^delete/i }));
    await waitFor(() => expect(answer).toBeDefined());
    claim = 'live-b';
    await act(async () => void queryClient.invalidateQueries()); // a read notices it
    await waitFor(() => expect(screen.getByRole('combobox', { name: /switch tenant/i })).toHaveTextContent('Beta'));
    await act(async () => answer());
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 50)));
    expect(address).toBe('/access/contexts/shared/roles/r-one');
  });

  it('a switch while a write is under way: it is sent once, for the account it was made in', async () => {
    const user = await openContexts();
    const submit = await fillCreate(user);
    vi.mocked(fetch).mockImplementation(((input: string, init?: RequestInit) => {
      const answer = network(input, init);
      if (init?.method === 'POST') {
        claim = 'live-b';
        reads = [];
      }
      return answer;
    }) as never);
    await user.click(submit);
    expect(await screen.findAllByText('beta-ctx')).not.toHaveLength(0);
    expect(writes).toEqual(['POST /developer/app-contexts as live-a']);
    // Nothing more is asked for, or shown, as the account left.
    expect(reads.filter((r) => !r.endsWith('live-b'))).toEqual([]);
    expect(screen.queryByText('alpha-ctx')).not.toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: /switch tenant/i })).toHaveTextContent('Beta');
    expect(screen.queryByText(REFUSED)).not.toBeInTheDocument();
  });
});

describe('the user was removed from the account the sign-in names', () => {
  it('and opens the app: it works at once, in an account they still have', async () => {
    claim = 'live-gone';
    await openApp('/access/contexts');
    expect(await screen.findAllByText('alpha-ctx')).not.toHaveLength(0);
    const menu = screen.getByRole('navigation', { name: /primary/i, hidden: true });
    expect(within(menu).getAllByRole('link', { hidden: true }).length).toBeGreaterThan(1);
    expect(claim).toBe('live-a');
    expect(reads.filter((r) => !r.endsWith('live-a'))).toEqual([]);
  });
});

describe('this tab comes to the front', () => {
  const settle = (ms = 100): Promise<void> => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  it('the same person is signed in: nothing changes, and unsaved input stays', async () => {
    const user = await openContexts();
    await fillCreate(user);
    reads = [];
    look();
    await settle();
    expect(screen.getByLabelText(/context id/i)).toHaveValue('taskflow');
    expect(reads).toEqual([]);
  });

  it('another person is signed in: the app shows them, with nothing of the first one', async () => {
    const user = await openContexts();
    await fillCreate(user);
    person = 'sub-q';
    claim = 'live-b';
    look();
    expect(await screen.findAllByText('beta-ctx')).not.toHaveLength(0);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/alpha/i);
    await user.click(screen.getByRole('button', { name: /account menu|user menu|sub-q/i }));
    expect(await screen.findByText('sub-q@example.com')).toBeInTheDocument();
    expect(writes).toEqual([]);
  });

  it.each(['none', 'unreadable'] as const)('another person, their accounts %s: nothing of the first one stays', async (theirs) => {
    const user = await openContexts();
    await fillCreate(user);
    person = 'sub-q';
    claim = 'live-b';
    accounts = theirs;
    look();
    await waitFor(() => expect(document.body.textContent).not.toMatch(/alpha/i));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: /account menu|user menu|sub-q/i }));
    expect(await screen.findByText('sub-q@example.com')).toBeInTheDocument();
  });

  it('nobody is signed in: the sign-in page shows, and no other session is ended', async () => {
    const user = await openContexts();
    await fillCreate(user);
    signedIn = () => Promise.resolve(null);
    look();
    expect(await screen.findByLabelText(/password/i, { selector: 'input' })).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/alpha/i);
    expect(signOut).not.toHaveBeenCalled();
  });

  it('no token at first, then one (another tab was signing in): nothing changes', async () => {
    const user = await openContexts();
    await fillCreate(user);
    let looks = 0;
    signedIn = () => Promise.resolve(++looks === 1 ? null : idToken());
    look();
    await waitFor(() => expect(looks).toBe(2));
    await settle();
    expect(screen.getByLabelText(/context id/i)).toHaveValue('taskflow');
    expect(screen.queryAllByText('alpha-ctx')).not.toHaveLength(0);
  });

  it('the sign-in cannot be read: the page stays as it is', async () => {
    const user = await openContexts();
    await fillCreate(user);
    signedIn = () => Promise.reject(new Error('Network error'));
    look();
    await settle(1300);
    expect(screen.getByLabelText(/context id/i)).toHaveValue('taskflow');
    expect(screen.queryAllByText('alpha-ctx')).not.toHaveLength(0);
  });
});
