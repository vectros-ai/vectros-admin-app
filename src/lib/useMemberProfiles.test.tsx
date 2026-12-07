import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { useDeveloperApi } from '../api/developerApi';
import type * as DeveloperApi from '../api/developerApi';
import { TestTenantProvider } from '../test/TestTenantProvider';
import { pageOf } from '../test/pageOf';
import { useMemberProfiles } from './useMemberProfiles';

vi.mock('../api/developerApi', async (importOriginal) => {
  const actual = await importOriginal<typeof DeveloperApi>();
  return { ...actual, useDeveloperApi: vi.fn() };
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('useMemberProfiles', () => {
  it('keeps the last good list when a background refetch fails', async () => {
    const listUserProfiles = vi
      .fn()
      .mockResolvedValueOnce(pageOf([{ id: 'p1', contextId: 'can-app', principalId: 'usr_u_alice' }]))
      .mockRejectedValue(new Error('down'));
    vi.mocked(useDeveloperApi).mockReturnValue({ listUserProfiles } as never);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>
        <TestTenantProvider kind="live">{children}</TestTenantProvider>
      </QueryClientProvider>
    );
    const { result } = renderHook(() => useMemberProfiles('u_alice'), { wrapper });
    await waitFor(() => expect(Array.isArray(result.current)).toBe(true));

    await act(async () => {
      await client.refetchQueries();
    });
    expect(listUserProfiles).toHaveBeenCalledTimes(2);
    expect(result.current).toEqual([{ id: 'p1', contextId: 'can-app', principalId: 'usr_u_alice' }]);
  });

  it("reads 'error' when the list never loaded", async () => {
    vi.mocked(useDeveloperApi).mockReturnValue({ listUserProfiles: vi.fn().mockRejectedValue(new Error('down')) } as never);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>
        <TestTenantProvider kind="live">{children}</TestTenantProvider>
      </QueryClientProvider>
    );
    const { result } = renderHook(() => useMemberProfiles('u_alice'), { wrapper });
    await waitFor(() => expect(result.current).toBe('error'));
  });
});
