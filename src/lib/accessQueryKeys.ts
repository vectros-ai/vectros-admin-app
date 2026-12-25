// ---------------------------------------------------------------------------
// TanStack Query keys for the Access surface.
//
// Why centralized constants: the three Access entities (AppContext, Role,
// AccessProfile) get queried + invalidated from multiple files (list pages,
// detail pages, editors, clone dialogs, delete confirmations). String-literal
// keys at each site invite drift — KeysPage shipped with
// `['scopedKeys', tenant]` at the query site and just `['scopedKeys']` at
// one invalidation site, and the cache silently fragmented. Centralizing
// here makes drift a typecheck error.
//
// Convention (matches `KeysPage`'s `['scopedKeys']` flat-array shape):
//   - Top-level entity name first, then path discriminators.
//   - The tenant comes right after the entity name (`scopedKeys` aside). A context,
//     role or profile id can exist in both the live and the test tenant (every
//     tenant has a `default` context), so a key without it would show one
//     tenant's data in the other, and a save would write it there.
//   - Specific keys narrow the broader ones — invalidating
//     `appContexts(tenant)` also invalidates the per-id detail.
//
// References:
//   - src/lib/queryClient.ts (the shared client config)
// ---------------------------------------------------------------------------

/**
 * Query keys for the Access surface. Use as the `queryKey` and the
 * `invalidateQueries({ queryKey })` argument.
 *
 * Example:
 *
 *     useQuery({
 *       queryKey: accessQueryKeys.profiles(tenant, ctxId),
 *       // Auth lists are cursor-paginated — drain to completeness (see drainPages).
 *       queryFn: () =>
 *         drainPages<AccessProfileResponse>((startFrom) =>
 *           client.auth.listAccessProfiles(
 *             startFrom === undefined
 *               ? { contextId: ctxId, limit: AUTH_PAGE_SIZE }
 *               : { contextId: ctxId, startFrom, limit: AUTH_PAGE_SIZE },
 *           ),
 *         ),
 *     });
 *
 *     queryClient.invalidateQueries({ queryKey: accessQueryKeys.profiles(tenant, ctxId) });
 */
export const accessQueryKeys = {
  /** All app contexts in a tenant. */
  appContexts: (tenantId: string): readonly ['appContexts', string] =>
    ['appContexts', tenantId] as const,

  /** One specific app context (read endpoint). Narrows `appContexts(tenantId)`. */
  appContext: (tenantId: string, contextId: string): readonly ['appContexts', string, string] =>
    ['appContexts', tenantId, contextId] as const,

  /** All roles in a context. */
  roles: (tenantId: string, contextId: string): readonly ['roles', string, string] =>
    ['roles', tenantId, contextId] as const,

  /** One specific role. Narrows `roles(tenantId, ctxId)`. */
  role: (
    tenantId: string,
    contextId: string,
    roleId: string,
  ): readonly ['roles', string, string, string] =>
    ['roles', tenantId, contextId, roleId] as const,

  /** All access profiles in a context. */
  profiles: (tenantId: string, contextId: string): readonly ['accessProfiles', string, string] =>
    ['accessProfiles', tenantId, contextId] as const,

  /** One specific access profile. Narrows `profiles(tenantId, ctxId)`. */
  profile: (
    tenantId: string,
    contextId: string,
    principalId: string,
  ): readonly ['accessProfiles', string, string, string] =>
    ['accessProfiles', tenantId, contextId, principalId] as const,

  /**
   * Every scoped key of an ACCOUNT, across its live and test tenants. The one
   * key here without a tenant: one list serves both, and KeysPage filters it.
   */
  scopedKeys: (partnerId: string): readonly ['scopedKeys', string] =>
    ['scopedKeys', partnerId] as const,

  /** All registered trusted issuers in a tenant (0.42.0). */
  issuers: (tenantId: string): readonly ['issuers', string] => ['issuers', tenantId] as const,

  /**
   * The tenant-wide namespace registrations (`GET /v1/namespaces` with no
   * `contextId`) — half of the two-call, override-aware merge every
   * namespace-registry consumer needs (see `lib/namespaceRegistry.ts`).
   * A namespace registry query can also run against a tenant that ISN'T the
   * app's globally active one (`useNamespaceRegistry`'s `tenantOverride`, used by the
   * scoped-key wizard's own tenant/env picker) — omitting it here would let
   * a Test-tenant caller serve a Live-tenant caller's cached page for up to
   * `staleTime`, the exact cross-tenant leak passing an explicit tenant was
   * meant to prevent.
   */
  namespacesTenantWide: (tenantId: string): readonly ['namespaces', string, 'tenant-wide'] =>
    ['namespaces', tenantId, 'tenant-wide'] as const,

  /** One context's OWN namespace registrations — the other half of the merge. */
  namespacesForContext: (
    tenantId: string,
    contextId: string,
  ): readonly ['namespaces', string, string, 'own'] =>
    ['namespaces', tenantId, contextId, 'own'] as const,

  /** Entities in one namespace, for a given owning context (or tenant-wide). */
  entities: (
    tenantId: string,
    namespace: string,
    contextId: string | null,
  ): readonly ['entities', string, string, string] =>
    ['entities', tenantId, namespace, contextId ?? ''] as const,

  /** Schemas bindable to the `entity` surface, for one (tenant, context). */
  entitySurfaceSchemas: (
    tenantId: string,
    contextId: string,
  ): readonly ['schemas', 'entity-surface', string, string] =>
    ['schemas', 'entity-surface', tenantId, contextId] as const,

  /** Schemas bindable to the `user` surface, for one tenant (no context — see EntitiesTab's own note on why `entitySurfaceSchemas` IS context-keyed; a member's payload schema is read through the same default-context bearer MembersPage/usePrincipalDirectory already use). */
  userSurfaceSchemas: (tenantId: string, contextId?: string): readonly ['schemas', 'user-surface', string, string] =>
    ['schemas', 'user-surface', tenantId, contextId ?? ''] as const,

  /** One member's access profiles across EVERY app context (the OWNER-gated developer-API cross-context view — see `developerApi.ts#listUserProfiles`). */
  memberProfiles: (tenantId: string, memberId: string): readonly ['memberProfiles', string, string] =>
    ['memberProfiles', tenantId, memberId] as const,

  /** One member's identity record (`GET /v1/users/{id}`), for MemberDetailPage. */
  member: (tenantId: string, memberId: string): readonly ['members', string, string] =>
    ['members', tenantId, memberId] as const,

  /** The same member read through each app context it holds a profile in, when the default context cannot see it. */
  // Nested under `member(...)` so invalidating a tenant's members also invalidates these reads.
  memberInContexts: (
    tenantId: string,
    memberId: string,
    linkedContextId: string,
    profileListState: string,
  ): readonly ['members', string, string, 'contexts', string, string] =>
    ['members', tenantId, memberId, 'contexts', linkedContextId, profileListState] as const,
} as const;
