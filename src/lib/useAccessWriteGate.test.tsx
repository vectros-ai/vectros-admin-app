import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { __resetVectrosApiTokenCacheForTest, setPartnerApiTokenMinter } from '@vectros-ai/react';

import { TestTenantProvider } from '../test/TestTenantProvider';
import { useAccessWriteGate } from './useAccessWriteGate';

afterEach(() => {
  vi.useRealTimers();
  __resetVectrosApiTokenCacheForTest();
});

it('a permission granted while the page is open turns the button on', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  let allowedActions = ['profiles:r'];
  // Already due for renewal, so every read mints again.
  setPartnerApiTokenMinter(async () => ({
    token: 'st_test_opaque',
    expiresAtMs: Date.now(),
    resolvedScope: { allowedActions, identity: {} },
  }));
  const queryClient = new QueryClient();
  const { result } = renderHook(() => useAccessWriteGate('engineering', 'role'), {
    wrapper: ({ children }) => (
      <QueryClientProvider client={queryClient}>
        <TestTenantProvider>{children}</TestTenantProvider>
      </QueryClientProvider>
    ),
  });
  await waitFor(() => expect(result.current.canUpdate).toBe(false));

  allowedActions = ['profiles:ru'];
  await act(() => vi.advanceTimersByTimeAsync(60_000));
  await waitFor(() => expect(result.current.canUpdate).toBe(true));
});
