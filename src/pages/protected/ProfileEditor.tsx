// ---------------------------------------------------------------------------
// ProfileEditor — admin-app's
//   `/access/contexts/:ctxId/profiles/:principalId` and
//   `/profiles/new` editor.
//
// Functional scope:
//   - Create mode (route ends in `/new`): blank form; on save POSTs and
//     navigates to the new profile's edit page.
//   - Edit mode: fetches the profile; on save PATCHes via PUT (the SDK's
//     idempotent update path) and stays on the page.
//   - Edit mode's principal display links to `/members/<id>` for a `usr_`
//     principal — the reverse of MembersPage's own link into
//     here, derived from the `usr_` prefix directly (not the principal
//     directory, whose own "Known gap" would drop this link for a principal
//     profiled only in a non-default context).
//   - **XOR source radio**: 'role' vs 'inline'. The backend rejects
//     bodies with neither or both set; the UI enforces by only showing
//     ONE of (role Autocomplete | ScopeEditor) at a time.
//   - **Role composition (`roleIds`, 0.41.0) is a multi-select.** A
//     profile's `roleId` is present only when exactly one role composes;
//     one composing 2+ roles returns `roleIds` with `roleId` absent —
//     both shapes load into the same `roleIds: string[]` form state, and
//     save branches back the other way (single selection → `roleId` on
//     the wire, for minimal wire diff / back-compat; 2+ → `roleIds`).
//     Switching away to inline scopes discards the composition (an
//     explicit, confirmed replacement, guarded the same as switching a
//     single-role profile). Cloning a multi-role-composed profile is
//     still not supported — see the Clone dialog below.
//   - **Source switching guard**: if the user toggles the radio while
//     the abandoned side has draft content, confirm via window.confirm
//     before discarding.
//   - **Role Autocomplete**: lists roles in this context (same
//     cached query as ContextDetailPage + RoleEditor's
//     referencing-count). "View this role" link routes to the
//     role's edit page (triggers dirty-state guard if any).
//   - **ScopeEditor reuse** (inline source branch): same component as
//     RoleEditor, with the same readonly-array boundary conversion.
//   - **Identity overrides** — expandable section. Ownership dimensions are
//     namespaced (`scope:org`, `scope:client`, and custom `scope:<ns>`); EVERY
//     dimension — org/client included, no name special-casing (they are
//     ordinary registrations, not built-ins) — is an
//     "additional scopes" row. Values round-trip through the canonical
//     `scope:<ns>` form. An owned identity may carry at
//     most two scope namespaces. The namespace field suggests this context's
//     registered namespaces (`lib/namespaceRegistry.ts`) but still accepts
//     typing an unregistered one, marked as such (the backend refuses a
//     write that adds a value in an unregistered namespace). Expanded by
//     default when the loaded profile has any overrides set; collapsed
//     otherwise (the "Show advanced" pattern).
//     **Whether authoring is possible is a LIVE, per-SESSION question, not a
//     fixed fact about this app** — the platform lets a caller confer exactly
//     the identity value it itself holds (`sessionHoldsAnyIdentity` in
//     `lib/identityOverrides.ts`, reading `useScopeGate().identity`): an
//     owner session holds none, but a sub-user session bound to an identity
//     often does. A session with none sees the fields shown-but-disabled with
//     an inline explanation rather than a save that's guaranteed to fail;
//     a session that holds some sees them enabled (still bounded per-key by
//     the backend on save — this doesn't try to predict which exact VALUES
//     would succeed, only whether authoring is categorically possible).
//   - **Sticky save bar** matching RoleEditor.
//   - **Clone Dialog** with "Materialize role into inline scopes"
//     toggle (default OFF — preserves role ref). Toggle ON copies
//     the source role's scopes into the clone's inline scopes,
//     decoupling from future role changes. Identity overrides copy across
//     only when this session's identity exactly matches the source's
//     (`sessionIdentityMatchesOverrides`) — same conferral rule as the editor
//     above; otherwise the dialog warns and omits them.
//   - **Delete Dialog** — blocked (with an explanation) when the profile has
//     identity overrides this session doesn't hold — displacing (clearing)
//     an override it doesn't hold fails the same conferral rule. Copy
//     mentions the ~5-min authorizer policy-cache window for scoped-key
//     impact.
// ---------------------------------------------------------------------------

import { useEffect, useId, useMemo, useState } from 'react';
import { Link as RouterLink, useParams } from 'react-router';
import {
  Alert,
  AppBar,
  Autocomplete,
  Box,
  Breadcrumbs,
  Button,
  Chip,
  Collapse,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControlLabel,
  FormLabel,
  IconButton,
  Link,
  Radio,
  RadioGroup,
  Stack,
  Switch,
  TextField,
  Toolbar,
  Tooltip,
  Typography,
} from '@mui/material';
import AddIcon from '@mui/icons-material/Add';
import ContentCopyIcon from '@mui/icons-material/ContentCopy';
import DeleteOutlineIcon from '@mui/icons-material/DeleteOutline';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import ExpandLessIcon from '@mui/icons-material/ExpandLess';
import { FormattedMessage, useIntl } from 'react-intl';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { IdentityProjectionList } from '../../components/IdentityProjectionList';
import {
  ApiErrorAlert,
  ConfirmDialog,
  LoadingBlock,
  RequestIdCaption,
  SubmitButton,
  extractErrorMessage,
  statusCodeOf,
  useScopeGate,
} from '@vectros-ai/react';

import {
  ScopeEditor,
  emptyClause,
  normalizeScopes,
  validateClauses,
  formatScopeClauseValidationError,
  toWireScopeClauses,
} from '../../components/ScopeEditor';
import type { ScopeClause } from '../../components/ScopeEditor';
import { PermissionTooltip } from '../../components/PermissionTooltip';
import { useActiveTenantId } from '../../auth';
import { vectrosApiClient } from '../../api/vectrosApi';
import type { AccessProfileResponse, RoleResponse } from '../../api/vectrosApi';
import type { UserResponse } from '../../api/vectrosApi';
import { accessQueryKeys } from '../../lib/accessQueryKeys';
import { useAccessWriteGate } from '../../lib/useAccessWriteGate';
import {
  emptyIdentityOverrides,
  parseIdentityOverrides,
  canonicalOverridesKey,
  canonicalOverridesKeyOfModel,
  countOverrideNamespaces,
  identityOverridesRequestValue,
  sessionHoldsAnyIdentity,
  sessionIdentityMatchesOverrides,
  validateIdentityOverrides,
} from '../../lib/identityOverrides';
import type {
  IdentityOverridesModel,
  IdentityOverridesValidationError,
} from '../../lib/identityOverrides';
import { MAX_SCOPE_NAMESPACES } from '../../lib/scopeNamespace';
import { drainPages, AUTH_PAGE_SIZE } from '../../lib/drainPages';
import { useNamespaceRegistry } from '../../lib/namespaceRegistry';
import { useBeforeNavigate } from '../../lib/useBeforeNavigate';
import { useNavigateWhileMounted } from '../../lib/useNavigateWhileMounted';
import {
  usePrincipalDirectory,
  userPrincipalId,
  userLabel,
  userIdFromPrincipal,
} from '../../lib/usePrincipalDirectory';
import { isMultiRoleComposed } from '../../lib/accessProfileRoles';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/**
 * Principal-ID format: `usr_<suffix>` or `key_<suffix>`. Suffix is letters,
 * digits, underscores, dashes. Mirrors the server's principal-id format rule.
 */
const PRINCIPAL_ID_PATTERN = /^(usr|key)_[A-Za-z0-9_-]+$/;

type SourceType = 'role' | 'inline';

/** Set equality for two role-id lists — order doesn't carry meaning for a
 *  `roleIds` composition, so a same-membership reorder must not read as dirty. */
function sameRoleIdSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const bSet = new Set(b);
  return a.every((id) => bSet.has(id));
}

/**
 * Default formatter for an {@link IdentityOverridesValidationError} — one
 * user-facing string via the message catalog.
 */
function formatOverridesValidationError(
  error: IdentityOverridesValidationError,
  intl: ReturnType<typeof useIntl>,
): string {
  switch (error.code) {
    case 'tooManyNamespaces':
      return intl.formatMessage(
        { id: 'access.profiles.editor.identityOverridesTooMany' },
        { max: error.max },
      );
    case 'extraDuplicate':
      return intl.formatMessage(
        { id: 'access.profiles.editor.identityOverrideNamespaceDuplicate' },
        { namespace: error.namespace },
      );
    case 'extraMissingValue':
      return intl.formatMessage({
        id: 'access.profiles.editor.identityOverrideValueRequired',
      });
    case 'extraInvalidValue':
      return intl.formatMessage({
        id: 'access.profiles.editor.identityOverrideValueInvalid',
      });
    case 'extraNamespace':
      switch (error.error.code) {
        case 'reserved':
          return intl.formatMessage(
            { id: 'access.profiles.editor.identityOverrideNamespaceReserved' },
            { namespace: error.error.namespace },
          );
        case 'empty':
        case 'grammar':
          return intl.formatMessage({
            id: 'access.profiles.editor.identityOverrideNamespaceInvalid',
          });
      }
  }
}

// ---------------------------------------------------------------------------
// ProfileEditor
// ---------------------------------------------------------------------------

export function ProfileEditor(): React.JSX.Element {
  const intl = useIntl();
  const navigate = useNavigateWhileMounted();
  const queryClient = useQueryClient();
  const tenant = useActiveTenantId();
  const { ctxId = '', principalId: principalIdParam = '' } = useParams<{
    ctxId: string;
    principalId: string;
  }>();
  const principalIdFromUrl = decodeURIComponent(principalIdParam);

  const isCreate = principalIdParam === 'new';

  const gate = useAccessWriteGate(ctxId, 'profile');
  const canSave = isCreate ? gate.canCreate : gate.canUpdate;

  // ── Identity-override authoring — LIVE, per session, not a fixed app fact.
  // Whether this session's own credential holds any identity of its own
  // (the platform's conferral rule lets a caller grant exactly the value it
  // itself holds — an owner session holds none; a sub-user's often does).
  // Fields render disabled during `identityLoading` too (sessionIdentity
  // defaults to {}), consistent with the rest of this app's gates — but the
  // EXPLANATION only shows once resolved, so a session that turns out to
  // hold an identity never sees a wrong "can't be set" flash.
  const { identity: sessionIdentity, loading: identityLoading } = useScopeGate();
  const canAuthorIdentityOverrides = sessionHoldsAnyIdentity(sessionIdentity);

  // Tenant user directory — drives the assign-by-name picker (create) and the
  // human-readable label for the principal being edited.
  const directory = usePrincipalDirectory();

  // ── Form state ─────────────────────────────────────────────────────────
  const [principalId, setPrincipalId] = useState('');
  const [sourceType, setSourceType] = useState<SourceType>('role');
  // The role-sourced composition, as ids — one entry for a single-role
  // profile, 2+ for a `roleIds` composition (0.41.0). See the module
  // docstring's "Role composition is a multi-select" note.
  const [roleIds, setRoleIds] = useState<string[]>([]);
  const [scopes, setScopes] = useState<ScopeClause[]>(() => [emptyClause()]);
  // Namespaced identity overrides — dedicated org/client + custom-namespace
  // `extras`, with any unmodellable wire key preserved in `passthrough`.
  const [overrides, setOverrides] = useState<IdentityOverridesModel>(emptyIdentityOverrides);
  const [overridesExpanded, setOverridesExpanded] = useState(false);
  // Raw save error (null when none) — kept as the thrown error so
  // <ApiErrorAlert> can surface the requestId. A 409 on create is a
  // duplicate-principalId domain conflict, rendered as a specific message.
  const [saveError, setSaveError] = useState<unknown>(null);

  // ── Dialog state ───────────────────────────────────────────────────────
  const [cloneOpen, setCloneOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  // Pending source-switch awaiting discard confirmation (null when none).
  // Replaces the old native window.confirm with an a11y-managed, i18n,
  // testable <ConfirmDialog>.
  const [pendingSourceSwitch, setPendingSourceSwitch] = useState<SourceType | null>(null);

  // ── Queries ────────────────────────────────────────────────────────────
  const profileQuery = useQuery({
    queryKey: accessQueryKeys.profile(tenant, ctxId, principalIdFromUrl),
    queryFn: () =>
      vectrosApiClient(tenant, ctxId).auth.getAccessProfile({
        contextId: ctxId,
        principalId: principalIdFromUrl,
      }),
    enabled: !isCreate && ctxId !== '' && principalIdFromUrl !== '',
  });

  // Roles for the Autocomplete. Already cached by ContextDetailPage
  // and RoleEditor — usually returns instantly here.
  const rolesQuery = useQuery({
    queryKey: accessQueryKeys.roles(tenant, ctxId),
    queryFn: () =>
      drainPages<RoleResponse>((startFrom) =>
        vectrosApiClient(tenant, ctxId).auth.listRoles(
          startFrom === undefined
            ? { contextId: ctxId, limit: AUTH_PAGE_SIZE }
            : { contextId: ctxId, startFrom, limit: AUTH_PAGE_SIZE },
        ),
      ),
    enabled: ctxId !== '',
  });
  const roles: RoleResponse[] = useMemo(() => rolesQuery.data ?? [], [rolesQuery.data]);
  // Same `roles` query, reshaped for ScopeEditor's `assignable_roles` picker.
  // `RoleResponse.roleId` is optional on the wire (SDK type); a row somehow
  // missing one can't be composed into anything anyway, so it's dropped here
  // rather than threaded through as an unusable suggestion.
  const assignableRoleOptions = useMemo(
    () =>
      roles.flatMap((r) =>
        r.roleId ? [{ roleId: r.roleId, ...(r.name ? { name: r.name } : {}) }] : [],
      ),
    [roles],
  );
  // A failed role load falls back to [] above, which renders as "this context
  // has no roles" — indistinguishable from the real thing, and the drain now
  // fails rather than returning a partial list. Surfaced instead of implied.
  const rolesLoadFailed = rolesQuery.isError;

  // Registered namespaces this context can see (tenant-wide ∪ own, override-
  // aware) — suggests namespace names in the ScopeEditor's data-scope field
  // and the identity-overrides "additional scopes" rows below. Every
  // registered namespace, not just entity-backed ones (unlike the entity
  // browser): authoring a scope filter or an identity override doesn't
  // require the namespace to be entity-backed. A caller may still type an
  // unregistered name, marked as such — the backend refuses a write
  // that adds a value in one (a value a stored row holds stays writable).
  const {
    namespaces: registeredNamespaces,
    isLoading: namespacesLoading,
    isError: namespacesFailedToLoad,
  } = useNamespaceRegistry(ctxId);
  const namespaceSuggestions = useMemo(
    () => registeredNamespaces.map((ns) => ns.namespace),
    [registeredNamespaces],
  );
  const registeredNamespaceSet = useMemo(
    () => new Set(namespaceSuggestions),
    [namespaceSuggestions],
  );
  // Whether it's SAFE to mark a typed namespace "not registered" — only once
  // the registry has actually resolved. While loading, or on a load failure
  // (a 5xx, or a token-mint failure), `registeredNamespaceSet` reads empty
  // exactly like "nothing is registered," which would mislabel an existing,
  // correctly-registered namespace (e.g. a stored `org` row) as unanchored.
  const canFlagUnregisteredNamespace = !namespacesLoading && !namespacesFailedToLoad;

  // ── Baseline + prefill ─────────────────────────────────────────────────
  const [baseline, setBaseline] = useState<AccessProfileResponse | null>(null);
  useEffect(() => {
    if (isCreate || !profileQuery.data) return;
    const loaded = profileQuery.data;
    setPrincipalId(loaded.principalId ?? '');
    if (loaded.roleId) {
      setSourceType('role');
      setRoleIds([loaded.roleId]);
      setScopes([emptyClause()]);
    } else if (loaded.roleIds && loaded.roleIds.length > 0) {
      // `roleId` is present only when exactly one role composes; this is
      // 2+ (roleIds is otherwise the same length-1 case `roleId` already
      // covers). Do NOT fall through to 'inline' — that would show an
      // empty/wrong scope list and, if saved, silently drop the
      // composition down to whatever the inline form happened to hold.
      setSourceType('role');
      setRoleIds(loaded.roleIds);
      setScopes([emptyClause()]);
    } else {
      setSourceType('inline');
      setRoleIds([]);
      setScopes(normalizeScopes(loaded.scopes));
    }
    // Read identityOverrides through the canonical model so a `scope:org`-keyed
    // override (0.34 read-back) is visible + preserved, not silently dropped.
    // Every dimension — org/client included — populates `extras`.
    const parsed = parseIdentityOverrides(
      loaded.identityOverrides as Record<string, unknown> | undefined,
    );
    setOverrides(parsed);
    setOverridesExpanded(
      parsed.extras.length > 0 || Object.keys(parsed.passthrough).length > 0,
    );
    setBaseline(loaded);
  }, [isCreate, profileQuery.data]);

  // ── Source-switch guard: confirm before discarding the other side's draft.
  // Apply the switch, clearing the abandoned side.
  const applySourceSwitch = (next: SourceType): void => {
    if (next === 'role') {
      setScopes([emptyClause()]);
    } else {
      // Switching to inline is an explicit replacement of whatever the
      // role side held, composition included — clear it so canSubmit/
      // dirty stop reasoning about a role side that's no longer shown.
      setRoleIds([]);
    }
    setSourceType(next);
  };

  // Entry point from the radio. If the side being abandoned holds a draft,
  // defer the switch behind a <ConfirmDialog> rather than discard silently.
  const requestSourceSwitch = (next: SourceType): void => {
    if (next === sourceType) return;
    const inlineHasDraft = scopes.some((c) => c.allowed_actions.length > 0);
    const roleHasDraft = roleIds.length > 0;
    const abandoning =
      (sourceType === 'inline' && inlineHasDraft) || (sourceType === 'role' && roleHasDraft);
    if (abandoning) {
      setPendingSourceSwitch(next);
      return;
    }
    applySourceSwitch(next);
  };

  // ── Identity-override mutators ─────────────────────────────────────────
  const addOverrideExtra = (): void =>
    setOverrides((o) => ({
      ...o,
      extras: [...o.extras, { namespace: '', value: '' }],
    }));
  const updateOverrideExtra = (
    index: number,
    patch: Partial<{ namespace: string; value: string }>,
  ): void =>
    setOverrides((o) => ({
      ...o,
      extras: o.extras.map((e, i) => (i === index ? { ...e, ...patch } : e)),
    }));
  const removeOverrideExtra = (index: number): void =>
    setOverrides((o) => ({
      ...o,
      extras: o.extras.filter((_, i) => i !== index),
    }));

  // ── Dirty-state ────────────────────────────────────────────────────────
  const dirty = useMemo<boolean>(() => {
    if (isCreate) {
      return (
        principalId !== '' ||
        roleIds.length > 0 ||
        scopes.some((c) => c.allowed_actions.length > 0) ||
        countOverrideNamespaces(overrides) > 0
      );
    }
    if (!baseline) return false;
    // roleId is absent for a 2+-role composition (roleIds-only) — a
    // role-sourced profile either way, so this must NOT key on roleId
    // alone or a freshly-loaded multi-role profile reads as spuriously
    // dirty against sourceType 'role' before anything was touched.
    const baseSourceIsRole = !!baseline.roleId || (baseline.roleIds?.length ?? 0) > 0;
    if (baseSourceIsRole !== (sourceType === 'role')) return true;
    // Compare role-id SETS, not a single scalar — order doesn't carry
    // meaning here (composition order comes from the backend response,
    // never from selection order in this form).
    if (
      sourceType === 'role' &&
      !sameRoleIdSet(roleIds, baseline.roleId ? [baseline.roleId] : (baseline.roleIds ?? []))
    ) {
      return true;
    }
    // Compare against the baseline projected through the SAME normalizer used
    // to seed the form (incl. data_scope + empty→[emptyClause()]), so a freshly
    // loaded, unedited inline-scope profile is never spuriously dirty.
    if (
      sourceType === 'inline' &&
      JSON.stringify(scopes) !== JSON.stringify(normalizeScopes(baseline.scopes))
    ) {
      return true;
    }
    // Compare identity overrides through the canonical normal form so a
    // freshly-loaded profile (whose overrides read back as `scope:<ns>` keys in
    // arbitrary order) is never spuriously dirty, and a real edit to ANY
    // namespace — not just org/client — is detected.
    return (
      canonicalOverridesKeyOfModel(overrides) !==
      canonicalOverridesKey(baseline.identityOverrides as Record<string, unknown> | undefined)
    );
  }, [isCreate, baseline, principalId, sourceType, roleIds, scopes, overrides]);

  useBeforeNavigate(dirty);

  // ── Validation ─────────────────────────────────────────────────────────
  const principalIdInvalid =
    isCreate && principalId !== '' && !PRINCIPAL_ID_PATTERN.test(principalId);
  const scopeError = useMemo(
    () => (sourceType === 'inline' ? validateClauses(scopes) : null),
    [sourceType, scopes],
  );
  const scopeErrorMessage = useMemo(
    () => (scopeError !== null ? formatScopeClauseValidationError(scopeError, intl) : null),
    [scopeError, intl],
  );
  const sourceValid = sourceType === 'role' ? roleIds.length > 0 : scopeError === null;
  // Identity-overrides validation is independent of the source XOR — it applies
  // to role- and inline-source profiles alike.
  const overridesError = useMemo(() => validateIdentityOverrides(overrides), [overrides]);
  const overridesErrorMessage = useMemo(
    () => (overridesError !== null ? formatOverridesValidationError(overridesError, intl) : null),
    [overridesError, intl],
  );
  const canSubmit =
    (isCreate ? principalId !== '' && !principalIdInvalid : true) &&
    sourceValid &&
    // A stale, grammar-invalid stored override must NOT permanently block
    // saving everything else on this profile when this session has no way
    // to fix it (the fields are disabled) — only hold Save for it when the
    // session could actually correct it.
    (overridesError === null || !canAuthorIdentityOverrides) &&
    dirty;

  // Plain-language summary of what the profile currently grants — so the grant
  // is legible without decoding raw scope clauses (a bare `*` in particular).
  const grantSummary = useMemo<React.ReactNode>(() => {
    if (sourceType === 'role') {
      if (roleIds.length === 0) {
        return <FormattedMessage id="access.profiles.editor.grantNone" />;
      }
      if (roleIds.length === 1) {
        return (
          <FormattedMessage id="access.profiles.editor.grantRole" values={{ roleId: roleIds[0] }} />
        );
      }
      return (
        <FormattedMessage
          id="access.profiles.editor.grantMultiRole"
          values={{ count: roleIds.length, roleIds: roleIds.join(', ') }}
        />
      );
    }
    const actions = Array.from(new Set(scopes.flatMap((c) => c.allowed_actions))).filter(
      (a) => a.trim() !== '',
    );
    if (actions.length === 0) {
      return <FormattedMessage id="access.profiles.editor.grantNone" />;
    }
    if (actions.includes('*')) {
      return <FormattedMessage id="access.profiles.editor.grantFull" />;
    }
    return (
      <FormattedMessage
        id="access.profiles.editor.grantActions"
        values={{ actions: actions.join(', ') }}
      />
    );
  }, [sourceType, roleIds, scopes]);

  // ── Save ───────────────────────────────────────────────────────────────
  const buildBody = () => {
    // Only send identityOverrides when it's actually CHANGING — see
    // identityOverridesRequestValue's own doc comment for why (in short:
    // without this, a save that only touches an unrelated field on a
    // profile that already has overrides would resend them untouched and
    // fail for a reason the user never asked to change). This holds
    // regardless of whether THIS session can author a non-empty override —
    // when it can't, the fields are disabled below, so `overrides` never
    // diverges from what was loaded anyway; when it can, this is what keeps
    // a genuine edit correctly detected. Same canonical comparison the
    // dirty-check above uses, so the two can never disagree about whether
    // the overrides changed.
    //
    // A model CHANGED to empty (cleared) is distinguished from UNCHANGED-
    // and-empty inside identityOverridesRequestValue: the former sends an
    // explicit `{}` (a PATCH-omitted field means "leave as-is", so a real
    // clear has to say so), the latter omits the field. A session with no
    // identity can never reach the clear path anyway (its fields stay
    // disabled below); one that holds an identity can.
    const identityOverridesValue = identityOverridesRequestValue(
      overrides,
      baseline?.identityOverrides as Record<string, unknown> | undefined,
      isCreate,
    );
    return {
      principalId: isCreate ? principalId : principalIdFromUrl,
      // Single selection sends the deprecated `roleId` alias (minimal wire
      // diff / back-compat with the pre-0.41.0 shape); 2+ sends `roleIds`.
      // The backend treats them as equivalent — see AccessProfileRequest's
      // own doc comment.
      ...(sourceType === 'role'
        ? roleIds.length === 1
          ? { roleId: roleIds[0] }
          : { roleIds: [...roleIds] }
        : { scopes: toWireScopeClauses(scopes) }),
      ...(identityOverridesValue
        ? {
            identityOverrides: identityOverridesValue as unknown as Record<
              string,
              Record<string, unknown>
            >,
          }
        : {}),
    };
  };

  const saveMutation = useMutation({
    onMutate: () => {
      setSaveError(null);
    },
    mutationFn: () => {
      const client = vectrosApiClient(tenant, ctxId);
      const body = buildBody();
      if (isCreate) {
        return client.auth.createAccessProfile({ contextId: ctxId, body });
      }
      return client.auth.updateAccessProfile({
        contextId: ctxId,
        principalId: principalIdFromUrl,
        body,
      });
    },
    onSuccess: (data) => {
      void queryClient.invalidateQueries({ queryKey: accessQueryKeys.profiles(tenant, ctxId) });
      // The Members surface's cross-context profile view reads through this
      // key too (MembersPage's per-row fan-out, MemberDetailPage's profiles
      // panel) — without this, a saved role/scope change would still show
      // the pre-save profile there until its own staleTime lapses.
      const savedMemberId = data?.principalId ? userIdFromPrincipal(data.principalId) : undefined;
      if (savedMemberId) {
        void queryClient.invalidateQueries({
          queryKey: accessQueryKeys.memberProfiles(tenant, savedMemberId),
        });
      }
      if (isCreate && data?.principalId) {
        setBaseline(data);
        navigate(`/access/contexts/${ctxId}/profiles/${encodeURIComponent(data.principalId)}`);
      } else if (data) {
        setBaseline(data);
        void queryClient.invalidateQueries({
          queryKey: accessQueryKeys.profile(tenant, ctxId, principalIdFromUrl),
        });
      }
    },
    onError: (err: unknown) => {
      setSaveError(err);
    },
  });

  // A 409 on create is a duplicate-principalId domain conflict the user can fix
  // inline (the principalId is the path key); surface a specific message. On
  // update the principalId is immutable so a 409 can't be a duplicate-id
  // conflict — fall through to the generic alert.
  const isDuplicateIdConflict = isCreate && saveError != null && statusCodeOf(saveError) === 409;

  // The server's message on a save failure is actionable — e.g. 0.40.0's 400 for
  // a `usr_` principal that isn't a live user in this tenant, or a 403 naming
  // the namespace/placement a credential may not write. Surface it beneath the
  // generic title rather than dropping it. Left off the duplicate-id branch
  // above, which already renders its own specific message.
  const saveErrorDetail = extractErrorMessage(saveError);

  // Whether the SAVED profile (not the live-edited form) composes 2+ roles —
  // gates Clone below. Keyed on `baseline`, not the in-progress `roleIds`
  // selection, so toggling the picker mid-edit doesn't itself enable/disable
  // Clone before the change is saved.
  const baselineIsMultiRole = isMultiRoleComposed(baseline);

  // The member id for the reverse-link below, derived once (not re-derived
  // on every render inside the JSX that reads it twice).
  const reverseLinkMemberId = userIdFromPrincipal(principalIdFromUrl);

  // ── Render ─────────────────────────────────────────────────────────────

  return (
    <Stack spacing={3} sx={{ pb: 10 }}>
      <Breadcrumbs aria-label={intl.formatMessage({ id: 'access.breadcrumbRoot' })}>
        <Link component={RouterLink} to="/access/contexts" color="inherit" underline="hover">
          <FormattedMessage id="access.breadcrumbRoot" />
        </Link>
        <Link
          component={RouterLink}
          to={`/access/contexts/${ctxId}?tab=profiles`}
          color="inherit"
          underline="hover"
          sx={{ fontFamily: 'monospace', fontSize: 14 }}
        >
          {ctxId}
        </Link>
        <Typography color="text.primary" sx={{ fontFamily: 'monospace', fontSize: 14 }}>
          {isCreate ? (
            <FormattedMessage id="access.profiles.editor.titleCreate" />
          ) : (
            principalIdFromUrl
          )}
        </Typography>
      </Breadcrumbs>

      <Stack direction="row" alignItems="flex-start" justifyContent="space-between" spacing={2}>
        <Box>
          <Typography variant="h4" component="h1" sx={{ fontWeight: 700 }}>
            {isCreate ? (
              <FormattedMessage id="access.profiles.editor.titleCreate" />
            ) : (
              <FormattedMessage
                id="access.profiles.editor.titleEdit"
                values={{ principalId: principalIdFromUrl }}
              />
            )}
          </Typography>
        </Box>
        {!isCreate && (
          <Stack direction="row" spacing={1}>
            {/* Gated on `baseline` so Clone/Delete can't fire before the
                profile loads — Clone with a null source rejects with "No
                source". Also gated on `baselineIsMultiRole`: unlike this
                editor's own source picker, CloneProfileDialog's
                body-building logic still keys on a single `source.roleId`
                and would submit an incomplete body for a 2+-role source —
                cloning a role composition isn't supported yet. */}
            <PermissionTooltip
              action="clone"
              allowed={gate.canCreate}
              permission="profiles:c"
              otherReason={
                baselineIsMultiRole
                  ? intl.formatMessage({ id: 'access.profiles.editor.cloneMultiRoleDisabled' })
                  : ''
              }
            >
              <Button
                variant="outlined"
                startIcon={<ContentCopyIcon />}
                onClick={() => setCloneOpen(true)}
                disabled={baseline == null || baselineIsMultiRole || !gate.canCreate}
              >
                <FormattedMessage id="access.shared.clone" />
              </Button>
            </PermissionTooltip>
            <PermissionTooltip action="delete" allowed={gate.canDelete} permission="profiles:d">
              <Button
                variant="outlined"
                color="error"
                startIcon={<DeleteOutlineIcon />}
                onClick={() => setDeleteOpen(true)}
                disabled={baseline == null || !gate.canDelete}
              >
                <FormattedMessage id="access.shared.delete" />
              </Button>
            </PermissionTooltip>
          </Stack>
        )}
      </Stack>

      {!isCreate && profileQuery.isError && (
        <ApiErrorAlert error={profileQuery.error}>
          <FormattedMessage id="access.profiles.editor.loadErrorBody" />
        </ApiErrorAlert>
      )}

      {!isCreate && profileQuery.isLoading && (
        <LoadingBlock label={intl.formatMessage({ id: 'access.profiles.loading' })} />
      )}

      {(isCreate || baseline) && (
        <Stack spacing={3}>
          {/* Principal — on create, assign by user (email) via a picker; an
              API key can still be bound by typing its id (freeSolo). On edit
              the principal is immutable, shown resolved to its email. */}
          {isCreate ? (
            <Autocomplete<UserResponse, false, false, true>
              freeSolo
              options={directory.users}
              loading={directory.isLoading}
              getOptionLabel={(opt) =>
                typeof opt === 'string' ? opt : (userLabel(opt) ?? userPrincipalId(opt.id ?? ''))
              }
              isOptionEqualToValue={(opt, val) =>
                typeof opt !== 'string' && typeof val !== 'string' && opt.id === val.id
              }
              value={
                directory.users.find((u) => u.id && userPrincipalId(u.id) === principalId) ??
                (principalId || null)
              }
              onChange={(_, next) => {
                if (next == null) setPrincipalId('');
                else if (typeof next === 'string') setPrincipalId(next.trim());
                else setPrincipalId(next.id ? userPrincipalId(next.id) : '');
              }}
              onInputChange={(_, text, reason) => {
                // Treat free typing (a key id) as the value; ignore the
                // label-sync that fires on selection / programmatic reset.
                if (reason === 'input') setPrincipalId(text.trim());
              }}
              renderOption={(props, opt) =>
                typeof opt === 'string' ? null : (
                  <Box component="li" {...props} key={opt.id}>
                    <Stack spacing={0}>
                      <Typography variant="body2">
                        {userLabel(opt) ?? userPrincipalId(opt.id ?? '')}
                      </Typography>
                      <Typography
                        variant="caption"
                        color="text.secondary"
                        sx={{ fontFamily: 'monospace' }}
                      >
                        {userPrincipalId(opt.id ?? '')}
                      </Typography>
                    </Stack>
                  </Box>
                )
              }
              sx={{ maxWidth: 480 }}
              renderInput={(params) => (
                <TextField
                  {...params}
                  label={intl.formatMessage({ id: 'access.profiles.editor.principalPickerLabel' })}
                  placeholder={intl.formatMessage({
                    id: 'access.profiles.editor.principalPickerPlaceholder',
                  })}
                  error={principalIdInvalid}
                  helperText={
                    principalIdInvalid ? (
                      <FormattedMessage id="access.profiles.editor.principalIdInvalid" />
                    ) : (
                      <FormattedMessage id="access.profiles.editor.principalPickerHelper" />
                    )
                  }
                />
              )}
            />
          ) : (
            <Box sx={{ maxWidth: 480 }}>
              <Typography variant="overline" color="text.secondary" component="div">
                <FormattedMessage id="access.profiles.editor.principalIdLabel" />
              </Typography>
              <Stack direction="row" spacing={1} alignItems="baseline" flexWrap="wrap">
                <Typography variant="body1" sx={{ fontWeight: 600 }}>
                  {directory.resolve(principalIdFromUrl).label}
                </Typography>
                {directory.resolve(principalIdFromUrl).hasName && (
                  <Typography
                    variant="caption"
                    color="text.secondary"
                    sx={{ fontFamily: 'monospace' }}
                  >
                    {principalIdFromUrl}
                  </Typography>
                )}
              </Stack>
              {/* The reverse link, from a profile's principal back to the
                  member. Derived from the `usr_` prefix directly rather than the
                  directory's own resolution: the directory only ever sees users
                  profiled in the DEFAULT context (its own module doc's "Known gap"),
                  so a principal profiled only in THIS (non-default) context would
                  otherwise never get a link at all, even though it's a perfectly
                  real member. */}
              {reverseLinkMemberId && (
                <Link
                  component={RouterLink}
                  to={`/members/${encodeURIComponent(reverseLinkMemberId)}?context=${encodeURIComponent(ctxId)}`}
                  variant="body2"
                  sx={{ mt: 0.5, display: 'inline-block' }}
                >
                  <FormattedMessage id="access.profiles.editor.viewMember" />
                </Link>
              )}
            </Box>
          )}

          {/* Identity projection — platform-written, read-only; only on an existing profile. */}
          {!isCreate && profileQuery.data && (
            <Box sx={{ maxWidth: 640 }}>
              <Typography variant="overline" color="text.secondary" component="div">
                <FormattedMessage id="access.profiles.editor.identityProjectionLabel" />
              </Typography>
              <Typography variant="caption" color="text.secondary" component="div" sx={{ mb: 1 }}>
                <FormattedMessage id="access.profiles.editor.identityProjectionHelper" />
              </Typography>
              <IdentityProjectionList projection={profileQuery.data.identityProjection} />
            </Box>
          )}

          {/* Source — XOR radio */}
          <Box>
            <FormLabel id="profile-source-legend" component="legend" sx={{ mb: 1 }}>
              <FormattedMessage id="access.profiles.editor.sourceLegend" />
            </FormLabel>
            <RadioGroup
              aria-labelledby="profile-source-legend"
              value={sourceType}
              onChange={(_, v) => requestSourceSwitch(v as SourceType)}
            >
              <FormControlLabel
                value="role"
                control={<Radio />}
                label={<FormattedMessage id="access.profiles.editor.sourceRole" />}
              />
              <FormControlLabel
                value="inline"
                control={<Radio />}
                label={<FormattedMessage id="access.profiles.editor.sourceInline" />}
              />
            </RadioGroup>
          </Box>

          {/* Source body — exactly one visible at a time. Role composition is
              a multi-select: one selection is the common case, 2+ composes
              additively in the order picked (mirrors the CLI's repeatable
              `vectros access grant --role <roleId>`). */}
          {sourceType === 'role' && (
            <Stack spacing={1.5} sx={{ maxWidth: 720 }}>
              {rolesLoadFailed && (
                <ApiErrorAlert error={rolesQuery.error}>
                  <FormattedMessage id="access.profiles.editor.roleRefLoadError" />
                </ApiErrorAlert>
              )}
              <Autocomplete
                multiple
                options={roles}
                disabled={rolesLoadFailed}
                getOptionLabel={(t) => (t.name ? `${t.name} (${t.roleId})` : (t.roleId ?? ''))}
                // Derive `value` from `roleIds` STATE order (a lookup per id,
                // falling back to a bare-id placeholder), NOT from `roles`
                // array order. Two things depend on this: (1) a composing
                // role that's since been deleted from the context has no
                // entry in `roles` — filtering `roles` instead would make it
                // vanish from `value` silently, and the very next add/remove
                // would then rebuild `roleIds` from that visible set, quietly
                // dropping the stale reference the user never touched.
                // (2) `roles`-array order is the roles QUERY's order, not
                // selection order — deriving `value` from it would silently
                // reshuffle a freshly-loaded composition's order on first
                // render, contradicting the "composed... in the order
                // picked" doc comment above.
                value={roleIds.map((id) => roles.find((t) => t.roleId === id) ?? { roleId: id })}
                onChange={(_, next) =>
                  setRoleIds(next.map((t) => t.roleId).filter((id): id is string => !!id))
                }
                isOptionEqualToValue={(opt, val) => opt.roleId === val.roleId}
                renderInput={(params) => (
                  <TextField
                    {...params}
                    label={intl.formatMessage({
                      id: 'access.profiles.editor.roleRefLabel',
                    })}
                    placeholder={
                      roleIds.length === 0
                        ? intl.formatMessage({ id: 'access.profiles.editor.roleRefPlaceholder' })
                        : undefined
                    }
                    helperText={<FormattedMessage id="access.profiles.editor.roleRefHelper" />}
                  />
                )}
              />
              {roleIds.length === 1 && (
                <Box>
                  <Link
                    component={RouterLink}
                    to={`/access/contexts/${ctxId}/roles/${roleIds[0]}`}
                    underline="hover"
                  >
                    <FormattedMessage id="access.profiles.editor.roleRefViewLink" />
                  </Link>
                </Box>
              )}
            </Stack>
          )}

          {sourceType === 'inline' && (
            <Box>
              <Typography variant="overline" color="text.secondary" component="div" sx={{ mb: 1 }}>
                <FormattedMessage id="access.profiles.editor.scopesLabel" />
              </Typography>
              <ScopeEditor
                value={scopes}
                onChange={setScopes}
                roleOptions={assignableRoleOptions}
                namespaceOptions={namespaceSuggestions}
                canFlagUnregisteredNamespace={canFlagUnregisteredNamespace}
              />
              {scopeErrorMessage && (
                <Typography variant="body2" color="error.main" role="alert" sx={{ mt: 1 }}>
                  {scopeErrorMessage}
                </Typography>
              )}
            </Box>
          )}

          {/* Effective-grant summary — plain language, so the grant is legible
              (a `*` reads as "full access" rather than a cryptic chip). */}
          <Box
            sx={{
              p: 1.5,
              border: 1,
              borderColor: 'divider',
              borderRadius: 1,
              bgcolor: 'action.hover',
              maxWidth: 720,
            }}
          >
            <Typography variant="overline" color="text.secondary" component="div">
              <FormattedMessage id="access.profiles.editor.grantLegend" />
            </Typography>
            <Typography variant="body2">{grantSummary}</Typography>
          </Box>

          {/* Identity overrides — collapsed by default. */}
          <Box>
            <Button
              size="small"
              variant="text"
              onClick={() => setOverridesExpanded((v) => !v)}
              endIcon={overridesExpanded ? <ExpandLessIcon /> : <ExpandMoreIcon />}
              sx={{ textTransform: 'none' }}
              aria-expanded={overridesExpanded}
            >
              <FormattedMessage
                id={
                  overridesExpanded
                    ? 'access.profiles.editor.identityOverridesHide'
                    : 'access.profiles.editor.identityOverridesShow'
                }
              />
            </Button>
            <Collapse in={overridesExpanded}>
              <Stack spacing={2.5} sx={{ mt: 1.5, maxWidth: 560 }}>
                <Typography variant="body2" color="text.secondary">
                  <FormattedMessage id="access.profiles.editor.identityOverridesHelp" />
                </Typography>
                {/* Suppress this while `identityLoading`, not just base the
                    fields' disabled state on it — showing "can't be set"
                    before the session's real identity resolves would flash
                    the wrong copy at a session that turns out to hold one. */}
                {!identityLoading && !canAuthorIdentityOverrides && (
                  // role="status" (not the MUI default "alert"): informational,
                  // not an error — and keeps this from colliding with a save
                  // error's role="alert" when both render at once.
                  <Alert severity="info" role="status">
                    <FormattedMessage id="access.profiles.editor.identityOverridesUnavailable" />
                  </Alert>
                )}
                {/* Scope overrides — every namespace, org/client included,
                    with no dedicated fields and no name special-casing. The
                    namespace field suggests this context's registered
                    namespaces but still accepts an unregistered name, marked
                    as such (the backend refuses a write that adds a value in
                    one; a value a stored row already holds stays writable). */}
                <Box>
                  <Typography variant="overline" color="text.secondary" component="div">
                    <FormattedMessage id="access.profiles.editor.identityOverrideExtrasLegend" />
                  </Typography>
                  <Typography
                    variant="caption"
                    color="text.secondary"
                    component="div"
                    sx={{ mb: overrides.extras.length ? 1.5 : 0.5 }}
                  >
                    <FormattedMessage id="access.profiles.editor.identityOverrideExtrasHelp" />
                  </Typography>
                  <Stack spacing={1}>
                    {overrides.extras.map((extra, i) => {
                      const trimmedNs = extra.namespace.trim();
                      const notRegistered =
                        canFlagUnregisteredNamespace &&
                        trimmedNs !== '' &&
                        !registeredNamespaceSet.has(trimmedNs);
                      return (
                      <Stack key={i} direction="row" spacing={1} alignItems="flex-start">
                        <Autocomplete
                          freeSolo
                          disabled={!canAuthorIdentityOverrides}
                          options={namespaceSuggestions}
                          value={extra.namespace}
                          onInputChange={(_evt, v) => updateOverrideExtra(i, { namespace: v })}
                          sx={{ width: 200 }}
                          renderInput={(params) => (
                            <TextField
                              {...params}
                              size="small"
                              label={intl.formatMessage({
                                id: 'access.profiles.editor.identityOverrideNamespaceLabel',
                              })}
                              placeholder={intl.formatMessage({
                                id: 'access.profiles.editor.identityOverrideNamespacePlaceholder',
                              })}
                              helperText={
                                notRegistered
                                  ? intl.formatMessage({
                                      id: 'access.profiles.editor.identityOverrideNamespaceUnregistered',
                                    })
                                  : undefined
                              }
                              inputProps={{
                                ...params.inputProps,
                                spellCheck: false,
                                style: { fontFamily: 'monospace' },
                              }}
                            />
                          )}
                        />
                        <TextField
                          size="small"
                          label={intl.formatMessage({
                            id: 'access.profiles.editor.identityOverrideValueLabel',
                          })}
                          value={extra.value}
                          onChange={(e) => updateOverrideExtra(i, { value: e.target.value })}
                          disabled={!canAuthorIdentityOverrides}
                          inputProps={{ spellCheck: false }}
                          sx={{ flex: 1 }}
                        />
                        <Tooltip
                          title={intl.formatMessage({
                            id: 'access.profiles.editor.identityOverrideRemoveScope',
                          })}
                        >
                          <span>
                            <IconButton
                              size="small"
                              onClick={() => removeOverrideExtra(i)}
                              disabled={!canAuthorIdentityOverrides}
                              aria-label={intl.formatMessage({
                                id: 'access.profiles.editor.identityOverrideRemoveScope',
                              })}
                              sx={{ mt: 0.5 }}
                            >
                              <DeleteOutlineIcon fontSize="small" />
                            </IconButton>
                          </span>
                        </Tooltip>
                      </Stack>
                      );
                    })}
                  </Stack>
                  <Button
                    size="small"
                    variant="text"
                    startIcon={<AddIcon />}
                    onClick={addOverrideExtra}
                    disabled={
                      !canAuthorIdentityOverrides ||
                      countOverrideNamespaces(overrides) >= MAX_SCOPE_NAMESPACES
                    }
                    sx={{ textTransform: 'none', mt: overrides.extras.length ? 1 : 0.5 }}
                  >
                    <FormattedMessage id="access.profiles.editor.identityOverrideAddScope" />
                  </Button>
                </Box>

                {overridesErrorMessage && (
                  <Typography variant="body2" color="error.main" role="alert">
                    {overridesErrorMessage}
                  </Typography>
                )}
              </Stack>
            </Collapse>
          </Box>

          {saveError != null &&
            (isDuplicateIdConflict ? (
              <ApiErrorAlert error={saveError}>
                <FormattedMessage id="access.profiles.editor.duplicateId" />
              </ApiErrorAlert>
            ) : (
              <ApiErrorAlert error={saveError}>
                <FormattedMessage id="access.profiles.editor.saveErrorBody" />
                {saveErrorDetail && (
                  <Typography variant="caption" component="p" sx={{ mt: 0.5, opacity: 0.85 }}>
                    {saveErrorDetail}
                  </Typography>
                )}
              </ApiErrorAlert>
            ))}
        </Stack>
      )}

      {/* Sticky save bar. */}
      <AppBar
        component="footer"
        position="fixed"
        color="default"
        elevation={3}
        sx={{ top: 'auto', bottom: 0 }}
      >
        <Toolbar sx={{ justifyContent: 'flex-end', gap: 1.5 }}>
          {!isCreate && baseline && (
            <Chip
              size="small"
              label={
                sourceType === 'role' ? (
                  <FormattedMessage
                    id="access.profiles.sourceRole"
                    values={{ roleId: roleIds.length > 0 ? roleIds.join(', ') : '—' }}
                  />
                ) : (
                  <FormattedMessage
                    id="access.profiles.sourceInline"
                    values={{ count: scopes.length }}
                  />
                )
              }
              variant="outlined"
            />
          )}
          <Button
            onClick={() => navigate(`/access/contexts/${ctxId}?tab=profiles`)}
            disabled={saveMutation.isPending}
          >
            <FormattedMessage id="access.shared.cancel" />
          </Button>
          <PermissionTooltip action="save" allowed={canSave} permission={isCreate ? 'profiles:c' : 'profiles:u'}>
            <SubmitButton
              variant="contained"
              onClick={() => saveMutation.mutate()}
              disabled={!canSubmit || !canSave}
              pending={saveMutation.isPending}
            >
              <FormattedMessage id="access.shared.save" />
            </SubmitButton>
          </PermissionTooltip>
        </Toolbar>
      </AppBar>

      {/* Source-switch discard confirmation — replaces the old native
          window.confirm so the prompt is styled, localized, focus-managed and
          testable. Destructive-styled because it discards a draft. */}
      <ConfirmDialog
        open={pendingSourceSwitch !== null}
        title={<FormattedMessage id="access.profiles.editor.sourceSwitchTitle" />}
        body={<FormattedMessage id="access.profiles.editor.sourceSwitchBody" />}
        confirmLabel={<FormattedMessage id="access.profiles.editor.sourceSwitchConfirmCta" />}
        cancelLabel={<FormattedMessage id="access.profiles.editor.sourceSwitchCancel" />}
        onConfirm={() => {
          if (pendingSourceSwitch !== null) applySourceSwitch(pendingSourceSwitch);
          setPendingSourceSwitch(null);
        }}
        onClose={() => setPendingSourceSwitch(null)}
      />

      <CloneProfileDialog
        open={cloneOpen}
        onClose={() => setCloneOpen(false)}
        source={baseline}
        ctxId={ctxId}
        roles={roles}
        sessionIdentity={sessionIdentity}
      />
      <DeleteProfileDialog
        open={deleteOpen}
        onClose={() => setDeleteOpen(false)}
        ctxId={ctxId}
        principalId={principalIdFromUrl}
        blockedByOverrides={
          !sessionIdentityMatchesOverrides(
            sessionIdentity,
            baseline?.identityOverrides as Record<string, unknown> | undefined,
          )
        }
      />
    </Stack>
  );
}

// ---------------------------------------------------------------------------
// CloneProfileDialog — collects new principalId + materialize toggle.
// ---------------------------------------------------------------------------

function CloneProfileDialog({
  open,
  onClose,
  source,
  ctxId,
  roles,
  sessionIdentity,
}: {
  open: boolean;
  onClose: () => void;
  source: AccessProfileResponse | null;
  ctxId: string;
  roles: RoleResponse[];
  /** This session's own decoded identity claim — see ProfileEditor's own
      `useScopeGate().identity`, threaded down rather than re-minted here. */
  sessionIdentity: Readonly<Record<string, string>>;
}): React.JSX.Element {
  const intl = useIntl();
  const navigate = useNavigateWhileMounted();
  const queryClient = useQueryClient();
  const tenant = useActiveTenantId();

  const titleId = useId();
  const [newPrincipalId, setNewPrincipalId] = useState('');
  const [materialize, setMaterialize] = useState(false);
  const [cloneError, setCloneError] = useState<unknown>(null);

  useEffect(() => {
    if (!open) return;
    setNewPrincipalId('');
    setMaterialize(false);
    setCloneError(null);
  }, [open]);

  const idInvalid = newPrincipalId !== '' && !PRINCIPAL_ID_PATTERN.test(newPrincipalId);
  // Same roleId-only blind spot as ProfileEditor's own load path: `roleId`
  // is absent for a 2+-role composition (roleIds-only), so this must not
  // key on roleId alone. The Clone button itself is disabled for that
  // shape (see its Tooltip-wrapped disabled state above) — this is a
  // second, defense-in-depth guard should this dialog ever be reachable
  // some other way.
  const sourceIsMultiRole = isMultiRoleComposed(source);
  const canSubmit = newPrincipalId !== '' && !idInvalid && !sourceIsMultiRole;
  const sourceIsRole = !!source?.roleId;
  const sourceOverridesRaw = (source?.identityOverrides ?? null) as Record<string, unknown> | null;
  const sourceHasIdentityOverrides =
    sourceOverridesRaw != null && Object.keys(sourceOverridesRaw).length > 0;
  // Same conferral rule the main editor applies: this session may confer
  // identity overrides onto the clone only if it holds EXACTLY the source's
  // values, key for key. True trivially when the source has none.
  const sessionCanConferSourceOverrides = sessionIdentityMatchesOverrides(
    sessionIdentity,
    sourceOverridesRaw,
  );

  const mutation = useMutation({
    onMutate: () => {
      setCloneError(null);
    },
    mutationFn: () => {
      if (!source) return Promise.reject(new Error('No source'));
      const client = vectrosApiClient(tenant, ctxId);
      // Determine the body shape based on source + materialize toggle.
      let body: Record<string, unknown>;
      if (sourceIsRole && !materialize) {
        // Keep the role reference.
        body = {
          principalId: newPrincipalId,
          roleId: source.roleId,
        };
      } else if (sourceIsRole && materialize) {
        // Materialize: find the source role + copy its scopes inline.
        //
        // `assumable` comes from the ROLE here, not from the profile: a
        // role-referencing profile has no grant of its own, so the entitlement
        // lives on the role and materializing is precisely the moment it has to
        // be brought down with the clauses. Dropping it produces an inline
        // profile that reads like the role it was made from and cannot assume
        // anything. (Accepted only alongside inline `scopes`, which is this
        // branch by construction.)
        const tpl = roles.find((t) => t.roleId === source.roleId);
        body = {
          principalId: newPrincipalId,
          scopes: toWireScopeClauses(tpl?.scopes),
          ...(tpl?.assumable ? { assumable: tpl.assumable } : {}),
        };
      } else {
        // Source is already inline — copy scopes verbatim. (Materialize
        // toggle is a no-op visually but we still surface it for symmetry.)
        // `assumable` rides along for the same reason as the branch above: it
        // is not a clause field, so the clause-level carry-through cannot see
        // it, and a clone without it is silently less than its source.
        body = {
          principalId: newPrincipalId,
          scopes: toWireScopeClauses(source.scopes),
          ...(source.assumable ? { assumable: source.assumable } : {}),
        };
      }
      // `status` is the third field in this family — accepted by create, present
      // on the source, and carried explicitly. Create applies it
      // unconditionally and defaults a missing one to active, so cloning a
      // SUSPENDED profile without it would silently produce an ACTIVE one.
      //
      // Carried deliberately, and the choice is between two bad outcomes rather
      // than an obvious one. Dropping it fails OPEN: an admin who suspended a
      // profile clones it and gets live access back without being told.
      // Carrying it fails SAFE but lands the clone somewhere this app cannot
      // rescue it from — nothing here authors a status transition (the one
      // `status` this app sends is a hard-coded `active` on a FRESH profile in
      // the scoped-key wizard, not a control). A disclosed dead end beats a
      // silent grant on an access-control artifact, and the CHANGELOG says so
      // rather than leaving the admin to discover it.
      if (source.status) body.status = source.status;
      // identityOverrides copy across only when THIS session holds exactly
      // the source's values — carrying over anything else would fail the
      // whole create. The dialog warns above when it can't.
      if (
        sourceOverridesRaw != null &&
        sourceHasIdentityOverrides &&
        sessionCanConferSourceOverrides
      ) {
        body.identityOverrides = sourceOverridesRaw;
      }
      return client.auth.createAccessProfile({
        contextId: ctxId,
        body: body as never,
      });
    },
    onSuccess: (data) => {
      void queryClient.invalidateQueries({ queryKey: accessQueryKeys.profiles(tenant, ctxId) });
      const clonedMemberId = data?.principalId ? userIdFromPrincipal(data.principalId) : undefined;
      if (clonedMemberId) {
        void queryClient.invalidateQueries({
          queryKey: accessQueryKeys.memberProfiles(tenant, clonedMemberId),
        });
      }
      onClose();
      if (data?.principalId) {
        navigate(`/access/contexts/${ctxId}/profiles/${encodeURIComponent(data.principalId)}`);
      }
    },
    onError: (err: unknown) => {
      setCloneError(err);
    },
  });

  const isDuplicateIdConflict = cloneError != null && statusCodeOf(cloneError) === 409;

  return (
    <Dialog
      open={open}
      onClose={() => !mutation.isPending && onClose()}
      maxWidth="sm"
      fullWidth
      aria-labelledby={titleId}
    >
      <DialogTitle id={titleId}>
        <FormattedMessage id="access.profiles.cloneDialog.title" />
      </DialogTitle>
      <DialogContent>
        <Stack spacing={2.5} sx={{ pt: 1 }}>
          <TextField
            label={intl.formatMessage({
              id: 'access.profiles.cloneDialog.newPrincipalIdLabel',
            })}
            value={newPrincipalId}
            onChange={(e) => setNewPrincipalId(e.target.value)}
            error={idInvalid}
            helperText={
              idInvalid ? (
                <FormattedMessage id="access.profiles.editor.principalIdInvalid" />
              ) : (
                <FormattedMessage id="access.profiles.editor.principalIdHelper" />
              )
            }
            inputProps={{ spellCheck: false }}
            sx={{ '& input': { fontFamily: 'monospace' } }}
          />
          {sourceIsRole && (
            <Box>
              <FormControlLabel
                control={<Switch checked={materialize} onChange={(_, v) => setMaterialize(v)} />}
                label={<FormattedMessage id="access.profiles.cloneDialog.materializeToggle" />}
              />
              <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
                <FormattedMessage id="access.profiles.cloneDialog.materializeHelp" />
              </Typography>
            </Box>
          )}
          {sourceHasIdentityOverrides && !sessionCanConferSourceOverrides && (
            // role="status": informational, not the dialog's error slot — see
            // the same choice on the editor's own notice above.
            <Alert severity="warning" role="status">
              <FormattedMessage id="access.profiles.cloneDialog.identityOverridesWontCopy" />
            </Alert>
          )}
          {cloneError != null &&
            (isDuplicateIdConflict ? (
              <ApiErrorAlert error={cloneError}>
                <FormattedMessage id="access.profiles.cloneDialog.duplicateId" />
              </ApiErrorAlert>
            ) : (
              <ApiErrorAlert error={cloneError}>
                <FormattedMessage id="access.profiles.cloneDialog.cloneErrorBody" />
              </ApiErrorAlert>
            ))}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={mutation.isPending}>
          <FormattedMessage id="access.shared.cancel" />
        </Button>
        <SubmitButton
          variant="contained"
          onClick={() => mutation.mutate()}
          disabled={!canSubmit}
          pending={mutation.isPending}
        >
          <FormattedMessage id="access.profiles.cloneDialog.cta" />
        </SubmitButton>
      </DialogActions>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// DeleteProfileDialog — unconditional, UNLESS the profile carries identity
// overrides this SESSION doesn't hold: deleting one removes its identity
// wholesale (the platform's displacement rule — clearing/removing an
// existing override value requires holding it, same as setting one). The
// caller decides `blockedByOverrides` (via `sessionIdentityMatchesOverrides`)
// since that needs the session's own identity, which this dialog doesn't
// mint independently. The server has no other ref-refusal beyond that case.
// ---------------------------------------------------------------------------

function DeleteProfileDialog({
  open,
  onClose,
  ctxId,
  principalId,
  blockedByOverrides,
}: {
  open: boolean;
  onClose: () => void;
  ctxId: string;
  principalId: string;
  /** True when this session's identity doesn't cover the profile's existing
      identity overrides (if any) — deletion would displace a value it
      doesn't hold. False (deletable) trivially when the profile has none. */
  blockedByOverrides: boolean;
}): React.JSX.Element {
  const navigate = useNavigateWhileMounted();
  const queryClient = useQueryClient();
  const tenant = useActiveTenantId();

  const mutation = useMutation({
    mutationFn: () =>
      vectrosApiClient(tenant, ctxId).auth.deleteAccessProfile({
        contextId: ctxId,
        principalId,
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: accessQueryKeys.profiles(tenant, ctxId) });
      const deletedMemberId = userIdFromPrincipal(principalId);
      if (deletedMemberId) {
        void queryClient.invalidateQueries({
          queryKey: accessQueryKeys.memberProfiles(tenant, deletedMemberId),
        });
      }
      onClose();
      navigate(`/access/contexts/${ctxId}?tab=profiles`);
    },
  });

  // Reset the mutation on close so a prior failure doesn't re-appear when the
  // dialog is reopened.
  const handleClose = (): void => {
    if (mutation.isPending) return;
    mutation.reset();
    onClose();
  };

  return (
    <ConfirmDialog
      open={open}
      title={<FormattedMessage id="access.profiles.deleteConfirm.title" values={{ principalId }} />}
      body={
        <FormattedMessage
          id={
            blockedByOverrides
              ? 'access.profiles.deleteConfirm.bodyBlockedByOverrides'
              : 'access.profiles.deleteConfirm.body'
          }
          values={{ principalId, contextId: ctxId }}
        />
      }
      confirmLabel={<FormattedMessage id="access.profiles.deleteConfirm.cta" />}
      cancelLabel={<FormattedMessage id="access.shared.cancel" />}
      onConfirm={() => mutation.mutate()}
      onClose={handleClose}
      pending={mutation.isPending}
      confirmDisabled={blockedByOverrides}
      error={
        mutation.isError ? (
          <>
            <FormattedMessage id="access.profiles.deleteConfirm.errorBody" />
            <RequestIdCaption error={mutation.error} />
          </>
        ) : undefined
      }
    />
  );
}
