// ---------------------------------------------------------------------------
// MemberDetailPage — admin-app's `/members/:id` detail view.
//
// Functional scope:
//   - Identity summary: id (+ the `usr_<id>` principal), email, externalId,
//     status, type, externalSubject, created — everything `UserResponse`
//     carries except the create-only `created` flag and the raw `payload`
//     (rendered separately below).
//   - Payload — schema-aware when the user carries a `schemaId`: resolved via
//     `schemasForSurface(..., 'user')` + `RecordFormFields` (disabled), the
//     SAME reusable primitives EntitiesTab.tsx already uses for identity
//     entities (`entity` surface) — this is that pattern's first `user`-surface
//     caller, per `SchemaSurface`'s own doc comment in `schemaSurfaces.ts`.
//     The raw JSON payload is ALWAYS rendered too, schema or not — same
//     reasoning as EntitiesTab's EntityDetailDialog: RecordFormFields silently
//     drops array/object fields and any key the schema doesn't declare, so
//     the raw view is what actually keeps "nothing silently hidden" true.
//   - Profiles across every app context, via `useMemberProfiles` —
//     OWNER-only (see that hook's module doc); a
//     SUB_USER session sees `members.profileCrossContextUnavailable` instead
//     of a guess. Each profile's `identityProjection` (the identity claims the
//     platform copied onto it at sign-in) is listed under the chips.
//   - A member the default context cannot see. The page reads the member with
//     the default-context bearer, and the API answers 404 for a user who holds
//     no access profile there (for example one who signed up by token exchange
//     in another app context). On that 404 the page reads the member again
//     through each app context it does hold a profile in: the `context` query
//     parameter (the profile editor's "View member" link sets it) and, for an
//     OWNER, every context the cross-context profile list names. A context that
//     answers 404 or 403 is skipped and the next one tried. If none answers, the
//     page says why it could not find the member (no context answered, the
//     session cannot list the member's contexts, or that list failed to load)
//     instead of a bare load error. The profiles panel renders either way.
//
// Read-only. Editing a member's identity fields happens nowhere in admin-app
// today (MembersPage doesn't offer it either) — out of scope here.
// ---------------------------------------------------------------------------

import { useMemo } from 'react';
import { Link as RouterLink, useParams, useSearchParams } from 'react-router';
import { Alert, Box, Breadcrumbs, Link, Paper, Stack, Typography } from '@mui/material';
import { FormattedMessage, useIntl } from 'react-intl';
import { useQuery } from '@tanstack/react-query';
import { ApiErrorAlert, LoadingBlock, RecordFormFields, RequestIdCaption, isAuthError, schemasForSurface, statusCodeOf } from '@vectros-ai/react';
import type { TypedSchema } from '@vectros-ai/react';

import { useActiveTenantId } from '../../auth';
import { vectrosApiClient } from '../../api/vectrosApi';
import { accessQueryKeys } from '../../lib/accessQueryKeys';
import { drainPages, AUTH_PAGE_SIZE } from '../../lib/drainPages';
import { userPrincipalId } from '../../lib/usePrincipalDirectory';
import { useMemberProfiles } from '../../lib/useMemberProfiles';
import { MemberProfileChipList } from '../../components/MemberProfileChipList';
import { IdentityProjectionList } from '../../components/IdentityProjectionList';
import { RESERVED_DEFAULT_CONTEXT_ID, RESERVED_VECTROS_ADMIN_CONTEXT_ID } from '../../lib/reservedContexts';
import type { AccessProfileResponse, Vectros } from '../../api/vectrosApi';

interface FoundInContext {
  readonly kind: 'found';
  readonly user: Vectros.UserResponse;
  readonly contextId: string;
}
interface MissingEverywhere {
  readonly kind: 'missing';
  readonly allForbidden: boolean;
}
type FallbackResult = FoundInContext | MissingEverywhere;

type NotVisibleReason = 'tried' | 'triedLinked' | 'forbidden' | 'unlisted' | 'listFailed' | 'noOtherContext';

const NOT_VISIBLE_MESSAGE: Record<NotVisibleReason, string> = {
  tried: 'members.detail.notVisible',
  triedLinked: 'members.detail.notVisibleLinked',
  forbidden: 'members.detail.notVisibleForbidden',
  unlisted: 'members.detail.notVisibleUnlisted',
  listFailed: 'members.detail.notVisibleListFailed',
  noOtherContext: 'members.detail.notVisibleNoOtherContext',
};

/**
 * 404 or 403 when reading through a context answered that the member is not there or not readable there: from the API
 * itself, or from minting the context's bearer (a context the session cannot reach answers the mint with 404 or 403,
 * surfaced as an auth error whose message carries the status). Undefined for any other failure.
 */
function contextMissStatus(err: unknown): 404 | 403 | undefined {
  const status = statusCodeOf(err);
  if (status === 404 || status === 403) return status;
  if (status === undefined && isAuthError(err)) {
    const minted = /mint failed: (\d{3})\b/.exec(err.message);
    if (minted?.[1] === '404') return 404;
    if (minted?.[1] === '403') return 403;
  }
  return undefined;
}

/** A failure worth one more try: a 5xx, or no response at all (not an auth error). */
function isTransient(err: unknown): boolean {
  const status = statusCodeOf(err);
  if (status !== undefined) return status >= 500;
  return !isAuthError(err);
}

/** The shape of an app context id; a `context` query parameter of any other shape is ignored. */
const CONTEXT_ID_SHAPE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export function MemberDetailPage(): React.JSX.Element {
  const intl = useIntl();
  const tenant = useActiveTenantId();
  const { id = '' } = useParams<{ id: string }>();

  const [searchParams] = useSearchParams();
  const contextHint = searchParams.get('context') ?? '';

  const userQuery = useQuery({
    queryKey: accessQueryKeys.member(tenant, id),
    queryFn: () => vectrosApiClient(tenant).identity.getUser({ id }),
    enabled: id !== '',
    // Only a transient failure is retried; a 404 (the default context cannot see this member) is an answer.
    retry: (count, err) => count < 3 && isTransient(err),
  });

  const profiles = useMemberProfiles(id || undefined);

  // The app contexts to read the member through when the default context answers 404: the one the link named, then
  // every context the member holds a profile in (OWNER sessions only). The reserved control-plane context is never
  // one this app can mint a bearer for, and the default context has already answered.
  const fallbackContexts = useMemo(() => {
    const ids: string[] = [];
    const add = (c: string | undefined) => {
      if (
        c &&
        CONTEXT_ID_SHAPE.test(c) &&
        c !== RESERVED_VECTROS_ADMIN_CONTEXT_ID &&
        c !== RESERVED_DEFAULT_CONTEXT_ID &&
        !ids.includes(c)
      )
        ids.push(c);
    };
    add(contextHint);
    if (Array.isArray(profiles)) for (const p of profiles as ReadonlyArray<AccessProfileResponse>) add(p.contextId);
    return ids;
  }, [contextHint, profiles]);

  const notVisibleByDefault = userQuery.isError && statusCodeOf(userQuery.error) === 404;
  // Waits for the profile list to settle, so the set of contexts is final before the search starts. Keyed on the member,
  // the link's context and whether a profile list was available: a list that failed and then loads starts a new search,
  // while a refetch of a list already loaded (the hook keeps its last good result) never replaces a member found.
  const profilesSettled = profiles !== undefined;
  const contextsFromList = fallbackContexts.filter((c) => c !== contextHint).length > 0;
  const fallbackQuery = useQuery({
    queryKey: accessQueryKeys.memberInContexts(tenant, id, contextHint, Array.isArray(profiles) ? 'list' : String(profiles)),
    queryFn: async (): Promise<FallbackResult> => {
      let hardError: unknown;
      let forbidden = 0;
      for (const contextId of fallbackContexts) {
        try {
          const found = await vectrosApiClient(tenant, contextId).identity.getUser({ id });
          return { kind: 'found', user: found, contextId };
        } catch (err) {
          const miss = contextMissStatus(err);
          if (miss === 403) forbidden += 1;
          else if (miss === undefined && hardError === undefined) hardError = err;
        }
      }
      if (hardError !== undefined) throw hardError;
      return { kind: 'missing', allForbidden: forbidden === fallbackContexts.length };
    },
    enabled: notVisibleByDefault && profilesSettled && fallbackContexts.length > 0,
    // One retry for a transient server failure; a 404 or 403 is an answer and is never retried.
    retry: (count, err) => count < 1 && isTransient(err),
  });

  const fallbackData = fallbackQuery.data;
  const found = fallbackData?.kind === 'found' ? (fallbackData as FoundInContext) : undefined;
  const user = userQuery.data ?? found?.user;
  const readThroughContext = userQuery.data ? undefined : found?.contextId;
  // Why the member could not be shown, once the default context said 404 and the profile list has settled. The API
  // answers 404 both for a member that does not exist and for one this bearer cannot see, so every text says both.
  const missing = fallbackData?.kind === 'missing' ? (fallbackData as MissingEverywhere) : undefined;
  const notVisibleReason: NotVisibleReason | null = !(notVisibleByDefault && profilesSettled)
    ? null
    : fallbackContexts.length > 0
      ? !missing
        ? null
        : missing.allForbidden
          ? 'forbidden'
          : contextsFromList
            ? 'tried'
            : 'triedLinked'
      : profiles === 'unavailable'
        ? 'unlisted'
        : profiles === 'error'
          ? 'listFailed'
          : 'noOtherContext';
  const notVisible = notVisibleReason !== null;
  const loadError = userQuery.isError && !notVisibleByDefault ? userQuery.error : fallbackQuery.isError ? fallbackQuery.error : null;

  // Schema resolution — same shape as EntitiesTab's useSchemasForEntitySurface,
  // on the `user` surface instead of `entity`. A 403 here (this session may
  // not hold `schemas:r`) isn't retried — the raw-payload fallback below
  // handles it, not a spinner loop.
  const schemasQuery = useQuery({
    // Read through the same app context the member was read through, so a member found in another context resolves
    // that context's schemas.
    queryKey: accessQueryKeys.userSurfaceSchemas(tenant, readThroughContext),
    enabled: userQuery.isSuccess || readThroughContext !== undefined,
    queryFn: () =>
      drainPages((startFrom) =>
        vectrosApiClient(tenant, readThroughContext).schemas.listSchemas(
          startFrom === undefined
            ? { surface: 'user', limit: AUTH_PAGE_SIZE }
            : { surface: 'user', startFrom, limit: AUTH_PAGE_SIZE },
        ),
      ),
    retry: false,
  });
  const schemasById = useMemo(() => {
    const userSchemas = schemasForSurface(schemasQuery.data ?? [], 'user');
    const map = new Map<string, TypedSchema>();
    for (const s of userSchemas) if (s.id) map.set(s.id, s);
    return map;
  }, [schemasQuery.data]);
  const schema = user?.schemaId ? schemasById.get(user.schemaId) : undefined;
  const payload = (user?.payload ?? {}) as Record<string, unknown>;

  const label = user?.email ?? user?.externalId ?? id;

  return (
    <Stack spacing={3}>
      <Breadcrumbs aria-label={intl.formatMessage({ id: 'members.detail.breadcrumbRoot' })}>
        <Link component={RouterLink} to="/members" color="inherit" underline="hover">
          <FormattedMessage id="members.title" />
        </Link>
        <Typography color="text.primary" sx={{ fontFamily: 'monospace', fontSize: 14 }}>
          {label}
        </Typography>
      </Breadcrumbs>

      <Box>
        <Typography variant="h4" component="h1" sx={{ fontWeight: 700 }}>
          {label}
        </Typography>
        {id && (
          <Typography variant="body2" color="text.secondary" sx={{ fontFamily: 'monospace' }}>
            {userPrincipalId(id)}
          </Typography>
        )}
      </Box>

      {loadError != null && (
        <ApiErrorAlert error={loadError}>
          <FormattedMessage id="members.detail.loadErrorBody" />
        </ApiErrorAlert>
      )}

      {notVisible && (
        <Alert severity="info">
          <FormattedMessage
            id={NOT_VISIBLE_MESSAGE[notVisibleReason!]}
            values={{ contextId: <Box component="span" sx={{ fontFamily: 'monospace' }}>{contextHint}</Box> }}
          />
          <RequestIdCaption error={userQuery.error} />
        </Alert>
      )}

      {readThroughContext && (
        <Typography variant="body2" color="text.secondary">
          <FormattedMessage
            id="members.detail.readThroughContext"
            values={{ contextId: <Box component="span" sx={{ fontFamily: 'monospace' }}>{readThroughContext}</Box> }}
          />
        </Typography>
      )}

      {(userQuery.isLoading || fallbackQuery.isLoading || (notVisibleByDefault && !profilesSettled)) && !user && (
        <LoadingBlock label={intl.formatMessage({ id: 'members.detail.loading' })} />
      )}

      {!user && (notVisible || loadError != null) && <ProfilesPanel profiles={profiles} />}

      {user && (
        <Stack spacing={3}>
          <Paper sx={{ p: 3 }}>
            <Typography variant="overline" color="text.secondary" component="div" sx={{ mb: 1.5 }}>
              <FormattedMessage id="members.detail.identitySectionTitle" />
            </Typography>
            <Stack spacing={1.5}>
              <DetailRow labelId="members.detail.fieldId" value={user.id} monospace />
              <DetailRow labelId="members.columnEmail" value={user.email} />
              <DetailRow labelId="members.detail.fieldExternalId" value={user.externalId} monospace />
              <DetailRow
                labelId="members.columnStatus"
                value={
                  user.status &&
                  intl.formatMessage({
                    id:
                      user.status === 'ACTIVE'
                        ? 'members.statusActive'
                        : user.status === 'PENDING'
                          ? 'members.statusPending'
                          : 'members.statusSuspended',
                  })
                }
              />
              <DetailRow
                labelId="members.columnType"
                value={
                  user.type &&
                  intl.formatMessage({
                    id: user.type === 'SERVICE' ? 'members.typeService' : 'members.typeHuman',
                  })
                }
              />
              <DetailRow
                labelId="members.detail.fieldExternalSubject"
                value={user.externalSubject}
                monospace
              />
              <DetailRow
                labelId="members.detail.fieldCreated"
                value={user.createdAt ? new Date(user.createdAt).toLocaleString() : undefined}
              />
            </Stack>
          </Paper>

          <ProfilesPanel profiles={profiles} />

          <Paper sx={{ p: 3 }}>
            <Typography variant="overline" color="text.secondary" component="div" sx={{ mb: 1.5 }}>
              <FormattedMessage id="members.detail.payloadSectionTitle" />
            </Typography>
            <Stack spacing={2}>
              {/* `schema` resolving to undefined is ambiguous while `schemasQuery` is
                  still in flight — `user` (gating this whole section) and the
                  schemas list are two independently-timed queries, and the user can
                  easily resolve first. Wait for schemasQuery to settle before
                  claiming "no schema", or a member who DOES have one flashes this
                  message for a moment. */}
              {!schema && !schemasQuery.isLoading && (
                <Typography variant="body2" color="text.secondary">
                  <FormattedMessage
                    id={
                      schemasQuery.isError
                        ? 'members.detail.schemaUnavailable'
                        : 'members.detail.schemaNotFound'
                    }
                  />
                </Typography>
              )}

              {schema && (
                <RecordFormFields
                  fields={schema.fields ?? []}
                  value={payload}
                  errors={{}}
                  renderHints={schema.renderHints}
                  rawOnlyNoteId="members.detail.rawOnlyNote"
                  disabled
                  onChange={() => {}}
                />
              )}

              {/* Always present — see the block comment atop this file. */}
              <Box>
                {schema && (
                  <Typography variant="caption" color="text.secondary" component="div" sx={{ mb: 0.5 }}>
                    <FormattedMessage id="members.detail.rawPayloadLabel" />
                  </Typography>
                )}
                <Box
                  component="pre"
                  sx={{
                    m: 0,
                    p: 1.5,
                    bgcolor: 'action.hover',
                    borderRadius: 1,
                    fontSize: 12,
                    overflow: 'auto',
                    maxHeight: 320,
                  }}
                >
                  {JSON.stringify(payload, null, 2)}
                </Box>
              </Box>
            </Stack>
          </Paper>
        </Stack>
      )}
    </Stack>
  );
}

/** The member's profiles across app contexts, with each profile's identity projection. */
function ProfilesPanel({ profiles }: { readonly profiles: ReturnType<typeof useMemberProfiles> }): React.JSX.Element {
  const withProjection = Array.isArray(profiles)
    ? (profiles as ReadonlyArray<AccessProfileResponse>).filter(
        (p) => p.identityProjection && Object.keys(p.identityProjection).length > 0,
      )
    : [];
  return (
    <Paper sx={{ p: 3 }}>
      <Typography variant="overline" color="text.secondary" component="div" sx={{ mb: 1.5 }}>
        <FormattedMessage id="members.detail.profilesSectionTitle" />
      </Typography>
      <MemberProfileChipList result={profiles} />
      {withProjection.length > 0 && (
        <Stack spacing={2} sx={{ mt: 2 }}>
          {withProjection.map((p) => (
            <Box key={p.id ?? `${p.contextId ?? ''}-${p.principalId ?? ''}`}>
              <Typography variant="caption" color="text.secondary" component="div" sx={{ mb: 0.5 }}>
                <FormattedMessage
                  id="members.detail.identityProjectionFor"
                  values={{ contextId: <Box component="span" sx={{ fontFamily: 'monospace' }}>{p.contextId}</Box> }}
                />
              </Typography>
              <IdentityProjectionList projection={p.identityProjection} />
            </Box>
          ))}
        </Stack>
      )}
    </Paper>
  );
}

/** One labeled field in the identity summary — omits the row entirely when `value` is absent. */
function DetailRow({
  labelId,
  value,
  monospace = false,
}: {
  labelId: string;
  value: string | undefined | false;
  monospace?: boolean;
}): React.JSX.Element | null {
  if (!value) return null;
  return (
    <Stack direction="row" spacing={2} alignItems="baseline">
      <Typography variant="body2" color="text.secondary" sx={{ minWidth: 160 }}>
        <FormattedMessage id={labelId} />
      </Typography>
      <Typography variant="body2" sx={monospace ? { fontFamily: 'monospace' } : undefined}>
        {value}
      </Typography>
    </Stack>
  );
}
