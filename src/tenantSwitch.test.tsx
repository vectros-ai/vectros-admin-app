// ---------------------------------------------------------------------------
// The tenant is switched with the switcher while a page is open.
//
// The whole app runs, wired as main.tsx wires it: the real routes, provider,
// token cache, Developer API client and SDK. Only the sign-in session and the
// network are stood in for. After a switch no page may show the other tenant's
// data, and no save may carry it over.
// ---------------------------------------------------------------------------

import { QueryClientProvider } from '@tanstack/react-query';
import { act, configure, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CognitoAuthProvider } from '@vectros-ai/react/providers/cognito';
import { clearVectrosApiTokenCache } from '@vectros-ai/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('aws-amplify/auth', async (original) => ({
  ...(await original<object>()),
  fetchAuthSession: vi.fn(async (options?: { forceRefresh?: boolean }) => {
    if (options?.forceRefresh) {
      if (refresh === 'fails') throw new Error('refresh failed');
      if (refresh === 'works') claim = stored;
    }
    const token = idToken();
    return { tokens: { idToken: { toString: () => token } } };
  }),
}));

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

const MEMBERSHIPS = [
  ['live-a', 'live', 'p-a'],
  ['test-a', 'test', 'p-a'],
  ['live-b', 'live', 'p-b'],
  ['test-b', 'test', 'p-b'],
].map(([tenantId, tenantKind, partnerId]) => ({
  tenantId,
  tenantKind,
  partnerId,
  tenantName: tenantId,
  role: 'OWNER',
  status: 'ACTIVE',
}));

let personIs: 'OWNER' | 'SUB_USER'; // what this person is in every tenant
let claim: string; // the tenant the sign-in names
let stored: string; // the server's stored choice, which a refresh of the sign-in picks up
let refresh: 'works' | 'fails' | 'keeps the old tenant';
let requests: string[]; // every read and write, with the tenant it acts on
let writes: { readonly to: string; readonly body: Record<string, unknown> }[];
let equalContent: boolean; // both tenants hold the same role and profile
let slow: { readonly tenants: string; readonly until: Promise<void> } | null; // reads in these tenants wait
let refused: string | null; // reads in this tenant are refused
let slowWrite: Promise<void> | null; // writes wait
let refuseWrites: boolean;

const part = (value: object): string => btoa(JSON.stringify(value)).replace(/=+$/, '');
const idToken = (): string => `${part({ alg: 'none' })}.${part({ sub: 'sub-p', active_tenant: claim })}.x`;
const json = (body: unknown, status = 200): Promise<Response> =>
  Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }));

/** What a tenant's own copy of everything is called. */
const label = (tenant: string): string => `${equalContent ? 'same' : tenant} copy`;
const role = (tenant: string): object => ({
  roleId: 'shared',
  name: label(tenant),
  description: '',
  scopes: [{ allowed_actions: ['records:r'], data_scope: {} }],
});
const profile = (tenant: string): object => ({
  principalId: 'key_shared',
  roleIds: [equalContent ? 'same-role' : `${tenant}-role`, 'second-role'],
  status: 'active',
});

function network(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(String(input));
  const path = url.pathname;
  const method = init?.method ?? 'GET';
  const bearer = new Headers(init?.headers).get('Authorization')!.replace('Bearer ', '');
  if (path.endsWith('/developer/memberships')) return json(MEMBERSHIPS.map((m) => ({ ...m, role: personIs })));
  if (path.endsWith('/developer/active-tenant')) {
    const { tenantId } = JSON.parse(init!.body as string) as { tenantId: string };
    const changed = stored !== tenantId;
    stored = tenantId;
    return json({ tenantId, requiresJwtRefresh: changed });
  }
  // The Developer API acts on the sign-in's account, in the live or test tenant the request names.
  const account = claim.slice(-1);
  const acts = bearer.startsWith('st-')
    ? bearer.slice(3)
    : personIs === 'SUB_USER'
      ? claim // a team member acts where the sign-in is, whatever the request names
      : `${url.searchParams.get('tenant') ?? claim.split('-')[0]}-${account}`;
  if (path.endsWith('/developer/scoped-token')) {
    return json({
      token: `st-${acts}`,
      tenantId: acts,
      expiresAt: Math.floor(Date.now() / 1000) + 900,
      resolvedScope: { allowedActions: ['*'], identity: {} },
    });
  }
  requests.push(`${method} ${path} in ${acts}`);
  if (method !== 'GET') {
    const body = JSON.parse(init!.body as string) as Record<string, unknown>;
    writes.push({ to: acts, body });
    const done = (): Promise<Response> =>
      json({ ...(path.includes('/roles') ? role(acts) : profile(acts)), ...body }, path.endsWith('scoped-keys') ? 201 : 200);
    // The server's own rule: a key is made only in a tenant of the credential's account.
    if (path.endsWith('/scoped-keys') && !String(body['tenantId']).endsWith(`-${acts.slice(-1)}`)) {
      return json({ message: 'Tenant not found' }, 404);
    }
    if (refuseWrites) return json({ message: 'Refused' }, 403);
    return slowWrite ? slowWrite.then(done) : done();
  }
  if (acts === refused) return json({ message: 'Not found' }, 404);
  return slow?.tenants.includes(acts) ? slow.until.then(() => read(path, acts)) : read(path, acts);
}

function read(path: string, acts: string): Promise<Response> {
  const page = (row: object): Promise<Response> => json({ data: [row], nextCursor: null });
  if (/\/roles\/shared$/.test(path)) return json(role(acts));
  if (/\/key_shared$/.test(path)) return json(profile(acts));
  if (/\/roles$/.test(path)) return page(role(acts));
  if (/\/(access-)?profiles$/.test(path)) return page(profile(acts));
  if (/\/app-contexts$/.test(path)) {
    return page({ id: 'shared', contextId: 'shared', name: label(acts), status: 'active' });
  }
  if (/\/app-contexts\/shared$/.test(path)) {
    return json({ id: 'shared', contextId: 'shared', name: label(acts), status: 'active' });
  }
  if (/\/users$/.test(path)) {
    return page({ id: 'u1', userType: 'HUMAN', email: 'alice@example.com', status: 'ACTIVE', tenantId: acts });
  }
  if (/\/profiles\/usr_u1$/.test(path)) return json({ principalId: 'usr_u1', roleId: 'shared', status: 'active' });
  if (/\/issuers$/.test(path)) return page({ issuerId: 'iss', name: label(acts), issuer: label(acts), status: 'active' });
  if (/\/developer\/scoped-keys$/.test(path)) {
    return json({
      data: ['live', 'test'].map((kind) => ({
        keyId: kind,
        keyName: label(`${kind}-${acts.slice(-1)}`),
        tenantId: `${kind}-${acts.slice(-1)}`,
        status: 'active',
      })),
    });
  }
  return json({ data: [], nextCursor: null });
}

async function openApp(path: string): Promise<ReturnType<typeof userEvent.setup>> {
  const provider = new CognitoAuthProvider({ developerApiBase: API_CONFIG.developerApiBase, productName: 'Test' });
  vi.spyOn(provider, 'getCurrentUser').mockResolvedValue({
    id: 'sub-p',
    sub: 'sub-p',
    email: 'pat@example.com',
    emailVerified: true,
  } as never);
  wirePartnerApiTokenMinter(provider);
  render(
    <QueryClientProvider client={createQueryClient()}>
      <IntlProvider>
        <MemoryRouter initialEntries={[path]}>
          <AuthProvider provider={provider}>
            <CurrentTenantProvider tenancyProvider={provider}>
              <App />
            </CurrentTenantProvider>
          </AuthProvider>
        </MemoryRouter>
      </IntlProvider>
    </QueryClientProvider>,
  );
  return userEvent.setup();
}

const switcher = (): HTMLElement => screen.getByRole('combobox', { name: /switch tenant/i });

/** Pick a tenant in the switcher and wait until the switch, refetches included, is over. */
async function switchTo(
  user: ReturnType<typeof userEvent.setup>,
  tenant: string,
  { settle = true } = {},
): Promise<void> {
  await user.click(switcher());
  const options = within(await screen.findByRole('listbox')).getAllByRole('option');
  await user.click(options.find((o) => o.getAttribute('data-value') === tenant)!);
  await waitFor(() => expect(claim).toBe(tenant));
  if (settle) await waitFor(() => expect(switcher()).not.toHaveAttribute('aria-disabled'));
}

/** What the page holds: its text and the values in its fields. */
const onPage = (): string =>
  [
    screen.getByRole('main').textContent,
    ...[...document.querySelectorAll<HTMLInputElement>('main input, main textarea')].map((i) => i.value),
  ].join('\n');

const save = (): HTMLElement | null => screen.queryByRole('button', { name: /^save$/i });
/** No Save button, or one that is off. */
const canSave = (): boolean => save()?.matches(':enabled') ?? false;

/** Make reads in these tenants wait. Returns the function that lets them go. */
function slowDown(...tenants: string[]): () => void {
  let release!: () => void;
  slow = { tenants: tenants.join(), until: new Promise<void>((resolve) => (release = resolve)) };
  return release;
}

beforeEach(() => {
  personIs = 'OWNER';
  refresh = 'works';
  claim = stored = 'test-a';
  requests = [];
  writes = [];
  equalContent = false;
  slow = null;
  refused = null;
  slowWrite = null;
  refuseWrites = false;
  vi.stubGlobal('fetch', vi.fn(network));
});

afterEach(() => {
  clearVectrosApiTokenCache();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const EDITORS = [
  {
    page: 'role',
    path: '/access/contexts/shared/roles/shared',
    shows: (tenant: string) => label(tenant),
    // The editor writes the whole role, so its name says which tenant's copy it carries.
    edit: async (user: ReturnType<typeof userEvent.setup>) => {
      await user.type(screen.getByRole('textbox', { name: /description/i }), 'edited');
    },
    carries: (body: Record<string, unknown>) => body['name'],
    own: (tenant: string): unknown => label(tenant),
  },
  {
    page: 'access profile',
    path: '/access/contexts/shared/profiles/key_shared',
    shows: (tenant: string) => (equalContent ? 'same-role' : `${tenant}-role`),
    // Take the second role out: the first one says whose copy it is.
    edit: async (user: ReturnType<typeof userEvent.setup>) => {
      const chip = screen.getByRole('button', { name: /second-role/i });
      chip.focus();
      await user.keyboard('{Backspace}');
    },
    carries: (body: Record<string, unknown>) => body['roleId'] ?? body['roleIds'],
    own: (tenant: string): unknown => [`${tenant}-role`],
  },
];

describe.each(EDITORS)('the $page page, switched from test to live', ({ path, shows, edit, carries, own }) => {
  it('shows the live copy, and a save sends that copy to live', async () => {
    const user = await openApp(path);
    await waitFor(() => expect(onPage()).toContain(shows('test-a')));
    requests = [];
    await switchTo(user, 'live-a');

    await waitFor(() => expect(onPage()).toContain(shows('live-a')));
    expect(onPage()).not.toContain('test-a');
    expect(requests.some((r) => r.startsWith('GET') && r.endsWith('in live-a'))).toBe(true);
    expect(save()).toBeDisabled();

    await edit(user);
    await waitFor(() => expect(save()).toBeEnabled());
    await user.click(save()!);
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0]!.to).toBe('live-a');
    expect([carries(writes[0]!.body)].flat()).toEqual([own('live-a')].flat());
  });

  it('with unsaved edits and a slow answer: nothing of test stays, and nothing can be saved', async () => {
    const user = await openApp(path);
    await waitFor(() => expect(onPage()).toContain(shows('test-a')));
    await edit(user);
    await waitFor(() => expect(save()).toBeEnabled());

    const release = slowDown('live-a');
    await switchTo(user, 'live-a', { settle: false });
    await waitFor(() => expect(onPage()).not.toContain('test-a'));
    expect(canSave()).toBe(false);

    release();
    await waitFor(() => expect(onPage()).toContain(shows('live-a')));
    expect(onPage()).not.toContain('edited');
    expect(save()).toBeDisabled();
    expect(writes).toEqual([]);
  });

  it('with unsaved edits and a refused answer: an error, and nothing to save', async () => {
    const user = await openApp(path);
    await waitFor(() => expect(onPage()).toContain(shows('test-a')));
    await edit(user);
    refused = 'live-a';
    await switchTo(user, 'live-a');

    expect(await screen.findAllByRole('alert')).not.toHaveLength(0);
    await waitFor(() => expect(onPage()).not.toContain('test-a'));
    expect(canSave()).toBe(false);
    expect(writes).toEqual([]);
  });

  it('with unsaved edits and equal content in both: the edits are gone and Save is off', async () => {
    equalContent = true;
    const user = await openApp(path);
    await waitFor(() => expect(onPage()).toContain(shows('test-a')));
    const loaded = onPage();
    await edit(user);
    await waitFor(() => expect(save()).toBeEnabled());
    await switchTo(user, 'live-a');

    await waitFor(() => expect(onPage()).toBe(loaded));
    expect(save()).toBeDisabled();
    expect(writes).toEqual([]);
  });
});

describe('the clone dialog of a role', () => {
  it('copies the live role after a switch', async () => {
    const user = await openApp('/access/contexts/shared/roles/shared');
    await waitFor(() => expect(onPage()).toContain(label('test-a')));
    await switchTo(user, 'live-a');
    await waitFor(() => expect(onPage()).toContain(label('live-a')));
    await user.click(screen.getByRole('button', { name: /^clone$/i }));
    const dialog = await screen.findByRole('dialog', { name: /clone role/i });
    expect(within(dialog).getByRole('textbox', { name: /name/i })).toHaveValue(`${label('live-a')} (copy)`);
    await user.click(within(dialog).getByRole('button', { name: /clone/i }));
    await waitFor(() => expect(writes.map((w) => w.to)).toEqual(['live-a']));
  });
});

describe('every page that lists access data', () => {
  it.each([
    ['contexts', '/access/contexts'],
    ['a context and its roles', '/access/contexts/shared'],
    ['a context and its profiles', '/access/contexts/shared?tab=profiles'],
    ['trusted issuers', '/access/issuers'],
    ['scoped keys', '/keys'],
  ])('%s: shows the tenant switched to, and never the one left', async (_, path) => {
    const user = await openApp(path);
    await waitFor(() => expect(onPage()).toContain('test-a'));
    const release = slowDown('live-a');
    await switchTo(user, 'live-a', { settle: false });
    await waitFor(() => expect(switcher()).toHaveTextContent('live-a'));
    await waitFor(() => expect(onPage()).not.toContain('test-a'));

    release();
    await waitFor(() => expect(onPage()).toContain('live-a'));
    expect(onPage()).not.toContain('test-a');
  });
});

describe('another account', () => {
  it.each([
    ['contexts', '/access/contexts'],
    ['scoped keys', '/keys'],
  ])('%s: coming back never shows the account in between, however slow the answer', async (_, path) => {
    claim = stored = 'live-a';
    const user = await openApp(path);
    await waitFor(() => expect(onPage()).toContain('live-a copy'));
    await switchTo(user, 'live-b');
    await waitFor(() => expect(onPage()).toContain('live-b copy'));

    slowDown('live-a', 'test-a');
    await switchTo(user, 'live-a', { settle: false });
    await waitFor(() => expect(switcher()).toHaveTextContent('live-a'));
    await waitFor(() => expect(onPage()).not.toContain('live-b'));
  });
});

describe('a filter set to one of the old tenant\'s contexts', () => {
  it('is back to all contexts after the switch', async () => {
    const user = await openApp('/logs');
    const filter = await screen.findByRole('combobox', { name: /context/i });
    const all = filter.textContent!;
    await user.click(filter);
    await user.click(await screen.findByRole('option', { name: 'shared' }));
    expect(filter).toHaveTextContent('shared');
    await switchTo(user, 'live-a');
    expect(screen.getByRole('combobox', { name: /context/i }).textContent).toBe(all);
  });
});

describe('a read that never answers', () => {
  it('leaves the switcher usable after a switch, and a late answer does not show under the new tenant', async () => {
    const answerTest = slowDown('test-a');
    const user = await openApp('/access/contexts');
    await waitFor(() => expect(requests).toContain('GET /dev/developer/app-contexts in test-a'));
    const answerLive = slowDown('live-a');
    await switchTo(user, 'live-a'); // waits until the switcher works again
    await waitFor(() => expect(requests).toContain('GET /dev/developer/app-contexts in live-a'));
    expect(switcher()).toHaveTextContent('live-a');

    answerTest();
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 100)));
    expect(onPage()).not.toContain('copy');
    answerLive();
    await waitFor(() => expect(onPage()).toContain('live-a copy'));
    expect(onPage()).not.toContain('test-a copy');
  });
});

describe('a save under way', () => {
  it('keeps the switcher off until it is answered, so its page can tell how it ended', async () => {
    let release!: () => void;
    slowWrite = new Promise((resolve) => (release = resolve));
    const user = await openApp('/access/contexts/shared/roles/shared');
    await waitFor(() => expect(onPage()).toContain(label('test-a')));
    await user.type(screen.getByRole('textbox', { name: /description/i }), 'edited');
    await user.click(save()!);
    await waitFor(() => expect(writes.map((w) => w.to)).toEqual(['test-a']));
    expect(switcher()).toHaveAttribute('aria-disabled', 'true');
    release();
    await waitFor(() => expect(switcher()).not.toHaveAttribute('aria-disabled'));
    await switchTo(user, 'live-a');
    await waitFor(() => expect(onPage()).toContain(label('live-a')));
    expect(onPage()).not.toContain('edited');
  });

  it('that fails says so on its page, and the switcher comes back', async () => {
    refuseWrites = true;
    const user = await openApp('/access/contexts/shared/roles/shared');
    await waitFor(() => expect(onPage()).toContain(label('test-a')));
    await user.type(screen.getByRole('textbox', { name: /description/i }), 'edited');
    await user.click(save()!);
    expect(await screen.findByText(/could not save this role/i)).toBeInTheDocument();
    await waitFor(() => expect(switcher()).not.toHaveAttribute('aria-disabled'));
    await switchTo(user, 'live-a');
    await waitFor(() => expect(onPage()).toContain(label('live-a')));
    expect(screen.queryByText(/could not save this role/i)).not.toBeInTheDocument();
  });

  it('while another tab moves the sign-in to live: the save and the page stay in test', async () => {
    let release!: () => void;
    slowWrite = new Promise((resolve) => (release = resolve));
    const user = await openApp('/access/contexts/shared/roles/shared');
    await waitFor(() => expect(onPage()).toContain(label('test-a')));
    await user.type(screen.getByRole('textbox', { name: /description/i }), 'edited');
    await user.click(save()!);
    claim = stored = 'live-a';
    release();
    await waitFor(() => expect(save()).toBeDisabled());
    clearVectrosApiTokenCache(); // and with a token renewed since
    await user.type(screen.getByRole('textbox', { name: /description/i }), ' again');
    await waitFor(() => expect(save()).toBeEnabled());
    await user.click(save()!);
    await waitFor(() => expect(writes.map((w) => w.to)).toEqual(['test-a', 'test-a']));
    expect(onPage()).toContain(label('test-a'));
    expect(switcher()).toHaveTextContent('test-a');
  });

  it('that started during a switch stays in the tenant left and does not move the new page', async () => {
    let releaseSave!: () => void;
    slowWrite = new Promise((resolve) => (releaseSave = resolve));
    let releaseSwitch!: () => void;
    const switchAnswer = new Promise<void>((resolve) => (releaseSwitch = resolve));
    vi.mocked(fetch).mockImplementation(((input: string, init?: RequestInit) =>
      input.endsWith('/active-tenant') ? switchAnswer.then(() => network(input, init)) : network(input, init)) as never);
    const user = await openApp('/access/contexts/shared/roles/new');
    await user.type(await screen.findByRole('textbox', { name: /role id/i }), 'made-in-test');
    await user.type(screen.getByRole('textbox', { name: /^name/i }), 'Made in test');
    await user.click(screen.getByRole('checkbox', { name: /read records/i }));
    await user.click(switcher());
    const options = within(await screen.findByRole('listbox')).getAllByRole('option');
    await user.click(options.find((o) => o.getAttribute('data-value') === 'live-a')!);
    await user.click(save()!); // the switch is not answered yet
    await waitFor(() => expect(writes.map((w) => w.to)).toEqual(['test-a']));
    releaseSwitch();
    // The form of the page left is gone, and the new one is empty.
    await waitFor(() => expect(screen.getByRole('textbox', { name: /role id/i })).toHaveValue(''));

    requests = [];
    releaseSave();
    await waitFor(() => expect(switcher()).not.toHaveAttribute('aria-disabled'));
    expect(screen.getByRole('heading', { level: 1, name: /create role/i })).toBeInTheDocument();
    expect(requests.filter((r) => r.includes('made-in-test'))).toEqual([]);
    expect(writes).toHaveLength(1);
  });
});

describe('the key wizard, for a user in two accounts with the second one open', () => {
  it.each(['live', 'test'])('makes the key in the second account\'s %s tenant', async (env) => {
    claim = stored = 'live-b';
    const user = await openApp('/keys');
    await waitFor(() => expect(onPage()).toContain('live-b copy'));
    requests = [];
    await user.click(screen.getAllByRole('button', { name: /create scoped key/i })[0]!);
    const next = async (): Promise<void> => {
      await waitFor(() => expect(screen.getByRole('button', { name: /^next$/i })).toBeEnabled());
      await user.click(screen.getByRole('button', { name: /^next$/i }));
    };
    await user.type(await screen.findByLabelText(/^key name$/i), 'bot');
    await user.click(screen.getByRole('radio', { name: new RegExp(`^${env}$`, 'i') }));
    await next();
    await user.click(await screen.findByText('alice@example.com'));
    await next();
    await user.click(screen.getByRole('combobox', { name: /^app context$/i }));
    await user.click(await screen.findByRole('option', { name: /^shared/ }));
    await next();
    await user.click(screen.getByRole('button', { name: /^create$/i }));

    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0]).toMatchObject({ to: `${env}-b`, body: { tenantId: `${env}-b`, contextId: 'shared' } });
    expect(await screen.findByRole('button', { name: /^done$|^close$/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^create$/i })).not.toBeInTheDocument();
    expect(requests.filter((r) => !r.endsWith('-b'))).toEqual([]);
  });
});

describe('a switch to another account that does not reach the sign-in', () => {
  /** Pick a tenant in the switcher and wait for the switcher to come back. */
  async function tryTo(user: ReturnType<typeof userEvent.setup>, tenant: string): Promise<void> {
    await user.click(switcher());
    const options = within(await screen.findByRole('listbox')).getAllByRole('option');
    await user.click(options.find((o) => o.getAttribute('data-value') === tenant)!);
    await waitFor(() => expect(switcher()).not.toHaveAttribute('aria-disabled'));
  }

  it.each(['fails', 'keeps the old tenant'] as const)(
    'refresh %s: the page stays on the old account and says so, twice; then the switch works',
    async (outcome) => {
      const user = await openApp('/access/contexts');
      await waitFor(() => expect(onPage()).toContain(label('test-a')));
      refresh = outcome;
      for (let i = 0; i < 2; i++) {
        await tryTo(user, 'test-b');
        expect(await screen.findByRole('alert')).toBeInTheDocument();
        expect(onPage()).toContain(label('test-a'));
        expect(onPage()).not.toContain(label('test-b'));
        // Nor does the next routine renewal of the sign-in move it.
        expect(stored).toBe('test-a');
      }
      refresh = 'works';
      await tryTo(user, 'test-b');
      await waitFor(() => expect(onPage()).toContain(label('test-b')));
      expect(claim).toBe('test-b');
    },
  );

  it('an account already chosen on another device: the page and the sign-in both move', async () => {
    const user = await openApp('/access/contexts');
    await waitFor(() => expect(onPage()).toContain(label('test-a')));
    stored = 'test-b';
    await tryTo(user, 'test-b');
    await waitFor(() => expect(onPage()).toContain(label('test-b')));
    expect(claim).toBe('test-b');
  });
});

describe('a switch in another tab to a tenant this page cannot reach', () => {
  // The session is shared, so an ID token renewed since names the other tenant.
  const EDITOR = '/access/contexts/shared/roles/shared';

  it.each([
    ['a team member, test to live', 'SUB_USER', 'live-a'],
    ['another account', 'OWNER', 'live-b'],
  ] as const)('%s: a save never lands there, and the page moves to it', async (_, person, to) => {
    personIs = person;
    const user = await openApp(EDITOR);
    await waitFor(() => expect(onPage()).toContain(label('test-a')));
    await user.type(screen.getByRole('textbox', { name: /description/i }), 'edited');
    claim = stored = to;
    clearVectrosApiTokenCache(); // the page's token ran out
    await user.click(save()!);

    await waitFor(() => expect(switcher()).toHaveTextContent(to));
    await waitFor(() => expect(onPage()).toContain(label(to)));
    expect(onPage()).not.toContain('edited');
    expect(writes).toEqual([]);
  });

  it.each([
    ['contexts', '/access/contexts'],
    ['trusted issuers', '/access/issuers'],
    ['scoped keys', '/keys'],
  ])('%s, opened after a switch to another account: read there, under its name', async (_, path) => {
    const user = await openApp('/account');
    await waitFor(() => expect(switcher()).toHaveTextContent('test-a'));
    await waitFor(() => expect(document.querySelector(`nav a[href="${path}"]`)).not.toBeNull());
    claim = 'live-b';
    requests = [];
    await user.click(document.querySelector(`nav a[href="${path}"]`)!);

    await waitFor(() => expect(switcher()).toHaveTextContent('live-b'));
    await waitFor(() => expect(onPage()).toContain('live-b'));
    // Asked for as "test" while the page still said test-a, it would have been read in test-b.
    expect(requests.filter((r) => !r.endsWith('in live-b'))).toEqual([]);
  });
});
