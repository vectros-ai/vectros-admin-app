// ---------------------------------------------------------------------------
// TenantSwitcher tests (real memberships).
//
// Pinning:
//   1. A dropdown with one option per membership, under its name, which says
//      both the account and the environment.
//   2. The active tenant is shown as the selected value.
//   3. Selecting an option switches the active tenant (persists via the adapter).
//   4. Re-selecting the active tenant does NOT fire a switch.
//   5. Single-membership user → a static label (no dropdown).
//   6. The combobox ARIA label.
//   7. Switch lifecycle: disabled while in flight; a failure toast keeps the
//      prior tenant and re-enables the control for a retry.
//   8. A suspended membership is listed but disabled; a pending one is not.
//   9. Several accounts → options carry the account name, not just Live/Test.
//  10. A MEMBERSHIP_INACTIVE refusal shows its own message, never raw text.
// ---------------------------------------------------------------------------

import { useMutation } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AuthError, AuthProvider } from '../auth';
import { CurrentTenantProvider } from '../auth';
import type { TenantMembership, VectrosTenancyProvider } from '../auth';
import { makeMockAuthProvider } from '../test/mockAuthProvider';
import { TestIntlProvider } from '../test/intl';
import { TenantSwitcher } from './TenantSwitcher';

const LIVE: TenantMembership = {
  tenantId: 'tnt_live',
  tenantName: 'Acme Org (Live)',
  tenantKind: 'live',
  role: 'OWNER',
  status: 'ACTIVE',
  partnerId: 'p1',
};
const TEST: TenantMembership = {
  tenantId: 'tnt_test',
  tenantName: 'Acme Org (Test)',
  tenantKind: 'test',
  role: 'OWNER',
  status: 'ACTIVE',
  partnerId: 'p1',
};

/** A save that is never answered. */
function Save(): React.JSX.Element {
  const save = useMutation({ mutationFn: () => new Promise<void>(() => undefined) });
  return <button onClick={() => save.mutate()}>Save</button>;
}

function renderSwitcher(
  opts: {
    tenant?: string;
    memberships?: ReadonlyArray<TenantMembership>;
    setActiveTenant?: VectrosTenancyProvider['setActiveTenant'];
  } = {},
) {
  const adapter = makeMockAuthProvider(
    opts.setActiveTenant ? { setActiveTenant: opts.setActiveTenant } : {},
  );
  return render(
    <TestIntlProvider>
      <AuthProvider provider={adapter}>
        <CurrentTenantProvider
          tenancyProvider={adapter}
          initialTenant={opts.tenant ?? 'tnt_test'}
          initialMemberships={opts.memberships ?? [LIVE, TEST]}
        >
          <TenantSwitcher />
          <Save />
        </CurrentTenantProvider>
      </AuthProvider>
    </TestIntlProvider>,
  );
}

/** Open the dropdown and return its option elements. */
async function openOptions(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('combobox', { name: /Switch tenant/i }));
  const listbox = await screen.findByRole('listbox');
  return listbox;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('TenantSwitcher', () => {
  it('renders a dropdown with one option per membership', async () => {
    const user = userEvent.setup();
    renderSwitcher();
    const listbox = await openOptions(user);
    expect(within(listbox).getByRole('option', { name: 'Acme Org (Live)' })).toBeInTheDocument();
    expect(within(listbox).getByRole('option', { name: 'Acme Org (Test)' })).toBeInTheDocument();
  });

  it('shows the active tenant as the selected value', () => {
    renderSwitcher({ tenant: 'tnt_test' });
    expect(screen.getByRole('combobox', { name: /Switch tenant/i })).toHaveTextContent('Acme Org (Test)');
  });

  it('two accounts with the same name show the start of their id; a third does not', async () => {
    const user = userEvent.setup();
    const account = (id: string, name: string): TenantMembership => ({
      ...LIVE,
      tenantId: `tnt_${id}`,
      tenantName: name,
      partnerId: id,
    });
    renderSwitcher({
      tenant: 'tnt_aaaa1111-long',
      memberships: [
        account('aaaa1111-long', 'Acme (Live)'),
        account('bbbb2222-long', 'Acme (Live)'),
        account('cccc3333-long', 'Beta (Live)'),
      ],
    });
    const options = within(await openOptions(user)).getAllByRole('option').map((o) => o.textContent);
    expect(options[0]).toContain('(aaaa1111)');
    expect(options[1]).toContain('(bbbb2222)');
    expect(options[2]).toContain('Beta');
    expect(options[2]).not.toContain('cccc3333');
  });

  it('adds nothing for an account without an id', async () => {
    const user = userEvent.setup();
    renderSwitcher({
      memberships: [
        { ...TEST, tenantName: 'Acme (Test)', partnerId: '' },
        { ...LIVE, tenantName: 'Acme (Live)', partnerId: 'aaaa1111-long' },
      ],
    });
    const options = within(await openOptions(user)).getAllByRole('option').map((o) => o.textContent);
    expect(options).toEqual(['Acme (Test)', 'Acme (Live) (aaaa1111)']);
  });

  it('switches the active tenant on selection (persists via the adapter)', async () => {
    const user = userEvent.setup();
    const setActiveTenant = vi.fn().mockResolvedValue(undefined);
    renderSwitcher({ tenant: 'tnt_test', setActiveTenant });

    await openOptions(user);
    await user.click(screen.getByRole('option', { name: 'Acme Org (Live)' }));

    expect(setActiveTenant).toHaveBeenCalledWith('tnt_live');
    await waitFor(() =>
      expect(screen.getByRole('combobox', { name: /Switch tenant/i })).toHaveTextContent('Acme Org (Live)'),
    );
  });

  it('does NOT switch when the already-active option is re-selected', async () => {
    const user = userEvent.setup();
    const setActiveTenant = vi.fn().mockResolvedValue(undefined);
    renderSwitcher({ tenant: 'tnt_test', setActiveTenant });

    await openOptions(user);
    await user.click(screen.getByRole('option', { name: 'Acme Org (Test)' }));

    expect(setActiveTenant).not.toHaveBeenCalled();
    expect(screen.getByRole('combobox', { name: /Switch tenant/i })).toHaveTextContent('Acme Org (Test)');
  });

  it('renders a static label (no dropdown) for a single-membership user', () => {
    renderSwitcher({ tenant: 'tnt_test', memberships: [TEST] });
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    expect(screen.getByLabelText(/Switch tenant/i)).toHaveTextContent('Acme Org (Test)');
  });

  it('tells the live tenants of two accounts apart', async () => {
    const user = userEvent.setup();
    const other = { ...LIVE, tenantId: 'tnt_other', tenantName: 'Globex (Live)', partnerId: 'p2' };
    renderSwitcher({ memberships: [LIVE, TEST, other] });
    const names = within(await openOptions(user)).getAllByRole('option').map((o) => o.textContent);
    expect(names).toEqual(['Acme Org (Live)', 'Acme Org (Test)', 'Globex (Live)']);
  });

  it('exposes the combobox ARIA label', () => {
    renderSwitcher();
    expect(screen.getByRole('combobox', { name: /Switch tenant/i })).toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// Hardening: switching is a server-side op (persist / token refresh / refetch).
// The control disables while a switch settles (a second swap can't race the
// first), and a failure surfaces a role="alert" toast while the dropdown stays
// on its prior, unchanged value (the provider leaves `tenant` untouched).
// ---------------------------------------------------------------------------
describe('TenantSwitcher — switch lifecycle', () => {
  function deferred<T>(): {
    promise: Promise<T>;
    resolve: (v: T) => void;
    reject: (e: unknown) => void;
  } {
    let resolve!: (v: T) => void;
    let reject!: (e: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  it('disables the dropdown while the switch is in flight', async () => {
    const user = userEvent.setup();
    const gate = deferred<void>();
    const setActiveTenant = vi.fn().mockReturnValue(gate.promise);
    renderSwitcher({ tenant: 'tnt_test', setActiveTenant });

    await user.click(screen.getByRole('combobox', { name: /Switch tenant/i }));
    await user.click(screen.getByRole('option', { name: 'Acme Org (Live)' }));

    // While in flight: the combobox reports disabled (announced via aria-disabled).
    const combobox = screen.getByRole('combobox', { name: /Switch tenant/i });
    await waitFor(() => expect(combobox).toHaveAttribute('aria-disabled', 'true'));

    gate.resolve();
    // After settling: interactive again.
    await waitFor(() => expect(combobox).not.toHaveAttribute('aria-disabled'));
  });

  it('surfaces a role="alert" toast when the switch fails (and keeps the prior tenant)', async () => {
    const user = userEvent.setup();
    const setActiveTenant = vi.fn().mockRejectedValue(new Error('persist failed'));
    renderSwitcher({ tenant: 'tnt_test', setActiveTenant });

    await user.click(screen.getByRole('combobox', { name: /Switch tenant/i }));
    await user.click(screen.getByRole('option', { name: 'Acme Org (Live)' }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/couldn't switch tenant/i);
    // The dropdown stays on the prior (Test) tenant — the provider left it
    // unchanged on failure, so the visual state matches reality.
    expect(screen.getByRole('combobox', { name: /Switch tenant/i })).toHaveTextContent('Acme Org (Test)');
    // Interactive again so the user can retry.
    await waitFor(() =>
      expect(screen.getByRole('combobox', { name: /Switch tenant/i })).not.toHaveAttribute(
        'aria-disabled',
      ),
    );
  });
});

describe('TenantSwitcher — memberships that are not active', () => {
  it('lists a suspended membership as disabled and never switches to it', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const setActiveTenant = vi.fn().mockResolvedValue(undefined);
    renderSwitcher({ memberships: [{ ...LIVE, status: 'SUSPENDED' }, TEST], setActiveTenant });

    const listbox = await openOptions(user);
    const option = within(listbox).getByRole('option', { name: 'Acme Org (Live) (not active)' });
    expect(option).toHaveAttribute('aria-disabled', 'true');
    await user.click(option);
    expect(setActiveTenant).not.toHaveBeenCalled();
  });

  it('treats a status it does not know as not active', async () => {
    const user = userEvent.setup();
    const setActiveTenant = vi.fn().mockResolvedValue(undefined);
    const unknown = { ...LIVE, status: 'ARCHIVED' } as unknown as typeof LIVE;
    renderSwitcher({ memberships: [unknown, TEST], setActiveTenant });

    const listbox = await openOptions(user);
    expect(within(listbox).getByRole('option', { name: 'Acme Org (Live) (not active)' })).toHaveAttribute('aria-disabled', 'true');
  });

  it.each(['active', undefined])('keeps a membership whose status is %s selectable, as the server does', async (status) => {
    const user = userEvent.setup();
    const setActiveTenant = vi.fn().mockResolvedValue(undefined);
    renderSwitcher({ memberships: [{ ...LIVE, status } as unknown as typeof LIVE, TEST], setActiveTenant });

    await openOptions(user);
    await user.click(screen.getByRole('option', { name: 'Acme Org (Live)' }));
    expect(setActiveTenant).toHaveBeenCalledWith('tnt_live');
  });

  it('keeps a pending membership selectable', async () => {
    const user = userEvent.setup();
    const setActiveTenant = vi.fn().mockResolvedValue(undefined);
    renderSwitcher({ memberships: [{ ...LIVE, status: 'PENDING' }, TEST], setActiveTenant });

    await openOptions(user);
    await user.click(screen.getByRole('option', { name: 'Acme Org (Live)' }));
    expect(setActiveTenant).toHaveBeenCalledWith('tnt_live');
  });

  it('shows the specific message when the server refuses an inactive membership', async () => {
    const user = userEvent.setup();
    const setActiveTenant = vi
      .fn()
      .mockRejectedValue(new AuthError('MEMBERSHIP_INACTIVE', 'provider text'));
    renderSwitcher({ setActiveTenant });

    await openOptions(user);
    await user.click(screen.getByRole('option', { name: 'Acme Org (Live)' }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/your access to that tenant is not active/i);
    expect(alert).not.toHaveTextContent('provider text');
    expect(screen.getByRole('combobox', { name: /Switch tenant/i })).toHaveTextContent('Test');
  });

  it('keeps the generic message for any other AuthError', async () => {
    const user = userEvent.setup();
    const setActiveTenant = vi
      .fn()
      .mockRejectedValue(new AuthError('UNKNOWN', 'Failed to switch active tenant: 404 {}'));
    renderSwitcher({ setActiveTenant });

    await openOptions(user);
    await user.click(screen.getByRole('option', { name: 'Acme Org (Live)' }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/couldn't switch tenant/i);
    expect(alert).not.toHaveTextContent('404');
  });
});

describe('TenantSwitcher — several accounts', () => {
  const OTHER: TenantMembership = {
    tenantId: 'tnt_other',
    tenantName: 'Beta Org (Live)',
    tenantKind: 'live',
    role: 'SUB_USER',
    status: 'ACTIVE',
    partnerId: 'p2',
  };

  it('labels each option with its account name', async () => {
    const user = userEvent.setup();
    renderSwitcher({
      tenant: 'tnt_live',
      memberships: [{ ...LIVE, tenantName: 'Acme Org (Live)' }, OTHER],
    });
    expect(screen.getByRole('combobox', { name: /Switch tenant/i })).toHaveTextContent(
      'Acme Org (Live)',
    );
    const listbox = await openOptions(user);
    expect(within(listbox).getByRole('option', { name: 'Acme Org (Live)' })).toBeInTheDocument();
    expect(within(listbox).getByRole('option', { name: 'Beta Org (Live)' })).toBeInTheDocument();
  });

  it('marks a suspended membership in another account by name', async () => {
    const user = userEvent.setup();
    renderSwitcher({ memberships: [LIVE, TEST, { ...OTHER, status: 'SUSPENDED' }] });
    const listbox = await openOptions(user);
    expect(
      within(listbox).getByRole('option', { name: 'Beta Org (Live) (not active)' }),
    ).toHaveAttribute('aria-disabled', 'true');
  });
});

describe('TenantSwitcher — a save under way', () => {
  it('is off, and comes back after 30 seconds without an answer', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      const setActiveTenant = vi.fn().mockResolvedValue(undefined);
      renderSwitcher({ tenant: 'tnt_test', setActiveTenant });
      const switcher = screen.getByRole('combobox', { name: /Switch tenant/i });
      await user.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(switcher).toHaveAttribute('aria-disabled', 'true'));

      act(() => vi.advanceTimersByTime(25_000));
      expect(switcher).toHaveAttribute('aria-disabled', 'true');
      act(() => vi.advanceTimersByTime(6_000));
      expect(switcher).not.toHaveAttribute('aria-disabled');

      // A later save counts by itself, though the first never got an answer.
      await user.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(switcher).toHaveAttribute('aria-disabled', 'true'));
      act(() => vi.advanceTimersByTime(31_000));
      expect(switcher).not.toHaveAttribute('aria-disabled');

      await openOptions(user);
      await user.click(screen.getByRole('option', { name: 'Acme Org (Live)' }));
      expect(setActiveTenant).toHaveBeenCalledWith('tnt_live');
    } finally {
      vi.useRealTimers();
    }
  });
});
