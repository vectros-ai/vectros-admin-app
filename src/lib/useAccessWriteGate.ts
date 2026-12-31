// ---------------------------------------------------------------------------
// useAccessWriteGate — whether the signed-in person may create, change or
// delete roles or access profiles in one app context.
//
// The editors act with a credential minted for the context they show, and its
// grants can differ from those of the default one `useScopeGate` reads. So this
// hook reads the scope of the context's own credential, the same cached mint
// the editors' requests use.
//
// While that scope loads, and when it cannot be read, every answer is yes: the
// API decides on every request, and a person who may act must not lose a button.
// ---------------------------------------------------------------------------

import { useQuery } from '@tanstack/react-query';
import { getVectrosResolvedScope } from '@vectros-ai/react';

import { useActiveTenantId } from '../auth';

export interface AccessWriteGate {
  readonly canCreate: boolean;
  readonly canUpdate: boolean;
  readonly canDelete: boolean;
}

/**
 * Roles and access profiles share the API resource `profiles`. A grant limited to one principal
 * (`profiles:u:usr_123`, `profiles:u:self`) covers access profiles only, never roles. It counts for any profile here,
 * because which principal it covers is for the API to decide.
 */
export function useAccessWriteGate(ctxId: string, target: 'role' | 'profile'): AccessWriteGate {
  const tenant = useActiveTenantId();
  const { data: scope } = useQuery({
    queryKey: ['resolvedScope', tenant, ctxId],
    queryFn: () => getVectrosResolvedScope(tenant, ctxId),
    enabled: ctxId !== '',
    retry: false,
    // A permission granted while the page is open turns up here once the credential is renewed. In between this reads the cache.
    refetchInterval: 60_000,
    // The token cache already keeps it for as long as the credential lives, and drops it at sign-out.
    gcTime: 0,
    staleTime: 0,
  });

  const may = (op: 'c' | 'u' | 'd'): boolean =>
    scope == null ||
    scope.allowedActions.some((action) => {
      const [resource, ops = '', qualifier] = action.split(':');
      return (
        action === '*' ||
        (resource === 'profiles' && ops.includes(op) && (qualifier === undefined || target === 'profile'))
      );
    });
  return { canCreate: may('c'), canUpdate: may('u'), canDelete: may('d') };
}
