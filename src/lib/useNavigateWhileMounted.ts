import { useCallback, useEffect, useRef } from 'react';
import { useNavigate } from 'react-router';

/**
 * `navigate`, for use when a request has finished. A mutation's `onSuccess` still
 * runs after its page is gone: a role created in the test tenant would then move a
 * page that already shows live to that role's address. Does nothing by then.
 */
export function useNavigateWhileMounted(): (to: string) => void {
  const navigate = useNavigate();
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  return useCallback(
    (to) => {
      if (mounted.current) void navigate(to);
    },
    [navigate],
  );
}
