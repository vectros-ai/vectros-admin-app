// ---------------------------------------------------------------------------
// TenantSwitcher — top-nav control for switching between the tenants the
// signed-in user has access to (the control-plane analogue of the data app's
// ContextSwitcher, at the tenant grain rather than the (tenant, context) grain).
//
// **Shape:** a compact dropdown (MUI Select, standard variant) sitting in the
// AppBar — one option per membership from useCurrentTenant(), under its name.
// The name carries both the account and the environment, e.g. "Acme (Live)", so
// a user in two accounts can tell their two live tenants apart.
// Two accounts with the same name also show the start of their id. A membership
// that isn't active (for example, suspended) is listed but disabled: the server
// refuses to switch to it.
//
// (Earlier this was a ToggleButtonGroup. It was replaced with a dropdown: the
// segmented buttons were styled for a dark AppBar and read as a near-invisible
// selected state on the light shell, and a single value display is calmer in a
// dense top nav. The dropdown also matches the data app's switcher for a
// consistent cross-app feel.)
//
// **Visibility:**
//   - initial load / zero memberships → render nothing.
//   - exactly one membership → a static label (nothing to switch between).
//   - two or more → the dropdown.
//
// `setTenant` is a server-side operation (persist + token refresh), so
// the control disables while a switch is in flight (a second swap can't race the
// first) or a save is under way, and surfaces a failure via a toast — the right
// affordance for a top-nav control with no inline space. A membership that stopped
// being active since the list was loaded gets its own message; any other failure
// gets a generic one.
// ---------------------------------------------------------------------------

import { useEffect, useState } from 'react';
import { useMutationState, useQueryClient } from '@tanstack/react-query';
import { Alert, FormControl, MenuItem, Select, Snackbar, Typography } from '@mui/material';
import type { SelectChangeEvent } from '@mui/material';
import { useIntl } from 'react-intl';

import { authErrorToMessage, isAuthError, useCurrentTenant } from '../auth';
import type { TenantId, TenantMembership } from '../auth';


/** Whether the server lets the user act in this tenant. A pending membership
 *  can still be selected; a suspended one can't, nor one whose status this
 *  version doesn't know (the server refuses those too). Like the server, it
 *  ignores the status's case and takes a missing one as usable. */
function isSelectable(m: TenantMembership): boolean {
  const status = (m.status as string | null | undefined)?.toUpperCase();
  return !status || status === 'ACTIVE' || status === 'PENDING';
}

/** How much of an account id tells two accounts with the same name apart. */
const SHORT_ID_LENGTH = 8;

/** The account's name: the server labels a tenant "<account> (Live)" or "<account> (Test)". */
function accountName(m: TenantMembership): string {
  return m.tenantName.replace(/\s*\((Live|Test)\)\s*$/, '').trim();
}

/** The accounts whose name another account in the list also has. */
function sameNamedAccounts(memberships: ReadonlyArray<TenantMembership>): ReadonlySet<string> {
  const byName = new Map<string, Set<string>>();
  for (const m of memberships) {
    if (!m.tenantName) continue;
    const name = accountName(m);
    byName.set(name, (byName.get(name) ?? new Set<string>()).add(m.partnerId));
  }
  return new Set([...byName.values()].filter((ids) => ids.size > 1).flatMap((ids) => [...ids]));
}

/** How long a save keeps the switcher off: longer than the API takes to answer or give up. */
const SAVE_WAIT_MS = 30_000;

/** Whether a save is under way. It belongs to the tenant on screen, and its page has to
 *  stay to tell how it ended. One that is never answered counts only for SAVE_WAIT_MS. */
function useSaving(): boolean {
  // When the newest save under way began; 0 when there is none. An older one that hangs
  // must not use up the time of the next.
  const newest = Math.max(
    0,
    ...useMutationState({ filters: { status: 'pending' }, select: (m) => m.state.submittedAt }),
  );
  const [gaveUpOn, setGaveUpOn] = useState(0);
  useEffect(() => {
    if (newest === 0) return;
    const timer = setTimeout(() => setGaveUpOn(newest), newest + SAVE_WAIT_MS - Date.now());
    return () => clearTimeout(timer);
  }, [newest]);
  return newest > gaveUpOn;
}

export function TenantSwitcher(): React.JSX.Element | null {
  const { tenant, setTenant, memberships, loading } = useCurrentTenant();
  const intl = useIntl();
  const queryClient = useQueryClient();
  const saving = useSaving();

  // `switching` disables the control while a switch settles (so a second swap
  // can't race the first); `switchError` holds the failure message (a failed
  // persist / token refresh would otherwise leave the user with no feedback). It is kept while the toast closes, so its text doesn't vanish early.
  const [switching, setSwitching] = useState(false);
  const [switchFailed, setSwitchFailed] = useState(false);
  const [switchError, setSwitchError] = useState('');

  // `loading` is initial-only (a later switch does NOT flip it), so once we're
  // past the initial load the control stays mounted across a switch — `switching`
  // disables it rather than the whole control unmounting and flashing back in.
  if (loading || memberships.length === 0) return null;

  const label = intl.formatMessage({ id: 'layout.tenantSwitcherLabel' });

  // The server's label names the account and the environment. Where two accounts have
  // the same name, the start of the account id tells them apart.
  const sameNamed = sameNamedAccounts(memberships);
  const optionLabel = (m: TenantMembership): string => {
    const base = m.partnerId && sameNamed.has(m.partnerId) ? `${m.tenantName} (${m.partnerId.slice(0, SHORT_ID_LENGTH)})` : m.tenantName;
    return isSelectable(m)
      ? base
      : intl.formatMessage({ id: 'layout.tenantNotActive' }, { tenant: base });
  };

  // Single membership → a static label; there's nothing to switch between.
  if (memberships.length === 1) {
    const only = memberships[0];
    return (
      <Typography variant="body2" sx={{ color: 'inherit', fontWeight: 600 }} aria-label={label}>
        {only ? optionLabel(only) : ''}
      </Typography>
    );
  }

  // Drop everything held for the tenant left (and its account, if that changed), so
  // switching back reads it again.
  const forget = (left: TenantId | null, next: TenantId): void => {
    const accountOf = (id: TenantId | null): string | undefined =>
      memberships.find((m) => m.tenantId === id)?.partnerId;
    const gone: unknown[] = [left];
    if (accountOf(left) !== accountOf(next)) gone.push(accountOf(left));
    queryClient.removeQueries({ predicate: ({ queryKey }) => gone.some((id) => id && queryKey.includes(id)) });
  };

  const handleChange = (event: SelectChangeEvent): void => {
    const next = event.target.value as TenantId;
    // Select fires onChange only on a real change, but guard anyway: re-selecting
    // the active tenant would needlessly drop the token cache + refetch.
    if (next === tenant || switching || saving) return;
    // A disabled option only blocks the pointer; don't rely on that alone.
    if (!memberships.some((m) => m.tenantId === next && isSelectable(m))) return;
    setSwitchFailed(false);
    setSwitching(true);
    // Await so a failure surfaces; on success the provider re-renders with the new
    // active tenant. On failure the provider leaves `tenant` unchanged, so the
    // dropdown stays visually consistent with the real state.
    void setTenant(next)
      .then(() => forget(tenant, next))
      .catch((e: unknown) => {
        setSwitchError(
          isAuthError(e) && e.code === 'MEMBERSHIP_INACTIVE'
            ? authErrorToMessage(intl, e)
            : intl.formatMessage({ id: 'layout.tenantSwitchError' }),
        );
        setSwitchFailed(true);
      })
      .finally(() => {
        setSwitching(false);
      });
  };

  return (
    <>
      <FormControl size="small" variant="standard">
        <Select
          value={tenant ?? ''}
          onChange={handleChange}
          variant="standard"
          disabled={switching || saving}
          // aria-label on the combobox so the control is reachable without a
          // visible <label> in the dense AppBar (WCAG 4.1.2).
          inputProps={{ 'aria-label': label }}
          sx={{
            color: 'inherit',
            fontWeight: 600,
            // A long account name is cut with an ellipsis, not the rest of the bar.
            maxWidth: { xs: 160, sm: 280 },
            '& .MuiSelect-icon': { color: 'inherit' },
          }}
        >
          {memberships.map((m) => (
            <MenuItem key={m.tenantId} value={m.tenantId} disabled={!isSelectable(m)}>
              {optionLabel(m)}
            </MenuItem>
          ))}
        </Select>
      </FormControl>
      <Snackbar
        open={switchFailed}
        autoHideDuration={6000}
        onClose={() => setSwitchFailed(false)}
        anchorOrigin={{ vertical: 'bottom', horizontal: 'center' }}
      >
        {/* Alert (not the bare Snackbar message) so the failure carries
            role="alert" + is announced. */}
        <Alert severity="error" onClose={() => setSwitchFailed(false)}>
          {switchError}
        </Alert>
      </Snackbar>
    </>
  );
}
