// ---------------------------------------------------------------------------
// UsagePage tests.
//
// Pinning:
//   1. Loading state while getUsage is in flight.
//   2. Renders the credit headline numbers, the category breakdown, read
//      metering, the live/test split, and the per-context table.
//   3. Unlimited plan (limit: null) renders as "Unlimited", not a dash.
//   4. Error alert on getUsage failure.
//   5. Refresh re-queries.
//   6. The read units (used / included / remaining) and the address geocoding
//      lookups render when the report carries them, and are absent when not.
// ---------------------------------------------------------------------------

import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { TestIntlProvider } from '../../test/intl';
import { vectrosApiClient, VectrosError } from '../../api/vectrosApi';
import type * as VectrosApi from '../../api/vectrosApi';
import { TestTenantProvider } from '../../test/TestTenantProvider';
import { UsagePage } from './UsagePage';

vi.mock('../../api/vectrosApi', async (importOriginal) => {
  const actual = await importOriginal<typeof VectrosApi>();
  return {
    ...actual,
    vectrosApiClient: vi.fn(),
  };
});

/** A representative usage report — real response shape (fields the page reads).
 *
 *  The breakdown categories SUM to `credits.used` on purpose: that is the property
 *  `reconciles the category breakdown against the headline total` asserts, and the
 *  one a category missing from BREAKDOWN_ROWS breaks. Keep it true when you add a
 *  category here. */
const SAMPLE_REPORT = {
  period: '2026-07',
  credits: {
    used: 211,
    limit: 1000,
    remaining: 789,
    breakdown: {
      searchQueries: 12,
      searchIngest: 5,
      documents: 3,
      records: 8,
      identity: 1,
      storageEstimate: 1,
      reads: 2,
      dataOut: 2,
      scriptExecution: 7,
      publicAccess: 3,
      publicSearch: 4,
      geocodeStored: 1,
      dataExport: 2,
      readAccessLog: 1,
      setupOperations: 4,
      tokenMints: 1,
      webhookAttempts: 2,
      publicSearchReindex: 3,
      schemaBackfill: 5,
      recoveryCopies: 6,
      ocr: 13,
      agentRuns: 17,
      codeSandbox: 19,
      inferenceFees: 23,
      principalBurst: 29,
      principalUsage: 37,
    },
  },
  search: {
    publicQueries: {
      text: { count: 10, credits: 0, creditsMilli: 500 },
      semantic: { count: 0, credits: 0, creditsMilli: 0 },
      hybrid: { count: 120, credits: 4, creditsMilli: 4200 },
    },
  },
  reads: {
    calls: { used: 1500, freeAllowance: 10000, overage: 0, overageCredits: 0 },
    dataOut: { bytes: 52_400_000, freeBytes: 100_000_000, overageBytes: 0, overageCredits: 0 },
  },
  tenants: {
    live: { id: 'tnt_live_001', credits: { used: 50 } },
    test: { id: 'tnt_test_001', credits: { used: 12 } },
  },
  contexts: [
    { contextId: 'default', tenantId: 'tnt_live_001', tenantMode: 'live', credits: { used: 25 } },
    { contextId: 'staging-eval', tenantId: 'tnt_test_001', tenantMode: 'test', credits: { used: 12 } },
  ],
};

function renderPage(getUsage: ReturnType<typeof vi.fn>) {
  vi.mocked(vectrosApiClient).mockReturnValue({ auth: { getUsage } } as never);
  render(
    <TestIntlProvider>
      <MemoryRouter>
        <TestTenantProvider>
          <UsagePage />
        </TestTenantProvider>
      </MemoryRouter>
    </TestIntlProvider>,
  );
}

describe('UsagePage', () => {
  beforeEach(() => vi.mocked(vectrosApiClient).mockReset());

  it('shows a loading state while the report is in flight', () => {
    renderPage(vi.fn(() => new Promise(() => undefined)));
    // LoadingBlock renders a spinner whose accessible name is the label.
    expect(screen.getByRole('progressbar', { name: /loading usage/i })).toBeInTheDocument();
  });

  it('renders credits, breakdown, read metering, environments, and contexts', async () => {
    renderPage(vi.fn().mockResolvedValue(SAMPLE_REPORT));

    // Headline credit numbers + the billing period chip.
    expect(await screen.findByText('2026-07')).toBeInTheDocument();
    expect(screen.getByText('211')).toBeInTheDocument();
    expect(screen.getByText('1,000')).toBeInTheDocument();
    expect(screen.getByText('789')).toBeInTheDocument();

    // Category breakdown rows.
    const breakdown = screen.getByRole('table', { name: /credit breakdown/i });
    expect(within(breakdown).getByText('Search queries')).toBeInTheDocument();
    expect(within(breakdown).getByText('12')).toBeInTheDocument();
    expect(within(breakdown).getByText('Storage (estimate)')).toBeInTheDocument();

    // Read metering — both axes; bytes humanized.
    const reads = screen.getByRole('table', { name: /read metering/i });
    expect(within(reads).getByText('Read calls')).toBeInTheDocument();
    expect(within(reads).getByText('1,500')).toBeInTheDocument();
    expect(within(reads).getByText('52.4 MB')).toBeInTheDocument();

    // Live/test split.
    const envs = screen.getByRole('table', { name: /usage by environment/i });
    expect(within(envs).getByText('Live')).toBeInTheDocument();
    expect(within(envs).getByText('50')).toBeInTheDocument();
    expect(within(envs).getByText('Test')).toBeInTheDocument();

    // Per-context attribution.
    const contexts = screen.getByRole('table', { name: /usage by app context/i });
    expect(within(contexts).getByText('default')).toBeInTheDocument();
    expect(within(contexts).getByText('staging-eval')).toBeInTheDocument();
  });

  // Proves every category in the fixture (all the API reports) RENDERS, and that they add
  // up to the headline.
  //
  // ⚠️ It does NOT catch a category neither this fixture nor BREAKDOWN_ROWS has
  // learned about — both are hand-maintained in the repo, so a new API category is
  // absent from both and this stays green. An earlier comment here claimed
  // otherwise. That gap is closed at COMPILE time instead, by
  // `_breakdownRowsAreExhaustive` in UsagePage.tsx, which checks the row list
  // against the SDK's own `CreditBreakdown` type.
  it('reconciles the category breakdown against the headline total', async () => {
    renderPage(vi.fn().mockResolvedValue(SAMPLE_REPORT));

    const breakdown = await screen.findByRole('table', { name: /credit breakdown/i });
    const rendered = within(breakdown)
      .getAllByRole('row')
      .map((row) => row.querySelectorAll('td')[1]?.textContent?.trim())
      .filter((cell): cell is string => cell !== undefined && cell !== '')
      // Cells render through `FormattedNumber`, so anything >= 1000 arrives
      // group-separated — a bare `Number()` would read `1,234` as NaN and silently
      // drop the row from the sum, which is precisely the reconciliation this
      // asserts. Strip separators before parsing.
      .map((cell) => Number(cell.replace(/[^0-9.-]/g, '')))
      .filter((n) => !Number.isNaN(n));

    const total = rendered.reduce((sum, n) => sum + n, 0);
    expect(total).toBe(SAMPLE_REPORT.credits.used);
    // Every category the API reported must be one of the rows we just summed.
    expect(rendered).toHaveLength(Object.keys(SAMPLE_REPORT.credits.breakdown).length);
  });

  it.each([
    ['OCR (scanned pages and images)', 'ocr'],
    ['Agent runs', 'agentRuns'],
    ['Code sandbox', 'codeSandbox'],
    ['Model call fees', 'inferenceFees'],
    ['Per-principal burst limit', 'principalBurst'],
    ['Per-principal usage tracking', 'principalUsage'],
  ] as const)('shows the credits of %s on its own line', async (label, field) => {
    renderPage(vi.fn().mockResolvedValue(SAMPLE_REPORT));
    const breakdown = await screen.findByRole('table', { name: /credit breakdown/i });
    const cells = within(breakdown).getByText(label).closest('tr')!.querySelectorAll('td');
    expect(cells[1]).toHaveTextContent(new RegExp(`^${SAMPLE_REPORT.credits.breakdown[field]}$`));
  });

  it('shows public search on its own breakdown line and its searches by mode', async () => {
    renderPage(vi.fn().mockResolvedValue(SAMPLE_REPORT));
    const breakdown = await screen.findByRole('table', { name: /credit breakdown/i });
    const line = within(breakdown).getByText('Public search').closest('tr')!;
    expect(within(line as HTMLElement).getByText('4')).toBeInTheDocument();
    const byMode = screen.getByRole('table', { name: /public searches by mode/i });
    const hybrid = within(byMode).getByText('Hybrid').closest('tr')!;
    expect(within(hybrid as HTMLElement).getByText('120')).toBeInTheDocument();
    expect(within(hybrid as HTMLElement).getByText('4')).toBeInTheDocument();
    expect(within(byMode).getByText('Text').closest('tr')).toHaveTextContent('10');
  });

  it('shows no public searches card when the API reports no section (an older API)', async () => {
    const { search: _omit, ...older } = SAMPLE_REPORT;
    void _omit;
    renderPage(vi.fn().mockResolvedValue(older));
    await screen.findByRole('table', { name: /credit breakdown/i });
    expect(screen.queryByRole('table', { name: /public searches by mode/i })).not.toBeInTheDocument();
  });

  it('itemises the script execution charge WITHOUT calling it trigger-only', async () => {
    renderPage(vi.fn().mockResolvedValue(SAMPLE_REPORT));

    const breakdown = await screen.findByRole('table', { name: /credit breakdown/i });
    expect(within(breakdown).getByText('Script execution')).toBeInTheDocument();
    expect(within(breakdown).getByText('7')).toBeInTheDocument();
    // The figure covers trigger firings AND synchronous script-execution calls
    // together, so an account that runs no triggers can still be charged on this
    // row. Labelling it "Trigger script execution time" told that account its
    // charge came from something it does not use.
    expect(within(breakdown).queryByText(/trigger/i)).not.toBeInTheDocument();
  });

  it('labels the documents charge as writes and deletes, never as downloads (downloads are on data out)', async () => {
    renderPage(vi.fn().mockResolvedValue(SAMPLE_REPORT));

    const breakdown = await screen.findByRole('table', { name: /credit breakdown/i });
    const row = within(breakdown).getByText('Document writes and deletes').closest('tr') as HTMLElement;
    expect(within(row).getByText('3')).toBeInTheDocument();
    expect(within(breakdown).queryByText(/download/i)).not.toBeInTheDocument();
  });

  it('itemises the public access and address geocoding charges', async () => {
    renderPage(vi.fn().mockResolvedValue(SAMPLE_REPORT));

    const breakdown = await screen.findByRole('table', { name: /credit breakdown/i });
    const rowFor = (label: string) => within(breakdown).getByText(label).closest('tr') as HTMLElement;
    expect(within(rowFor('Public access')).getByText('3')).toBeInTheDocument();
    expect(within(rowFor('Address geocoding')).getByText('1')).toBeInTheDocument();
  });

  it('itemises data export, the read-access log, setup operations, token mints, webhook attempts and public search re-indexing', async () => {
    renderPage(vi.fn().mockResolvedValue(SAMPLE_REPORT));

    const breakdown = await screen.findByRole('table', { name: /credit breakdown/i });
    const rowFor = (label: string) => within(breakdown).getByText(label).closest('tr') as HTMLElement;
    expect(within(rowFor('Data export')).getByText('2')).toBeInTheDocument();
    expect(within(rowFor('Read-access log')).getByText('1')).toBeInTheDocument();
    expect(within(rowFor('Setup operations')).getByText('4')).toBeInTheDocument();
    expect(within(rowFor('Token mints')).getByText('1')).toBeInTheDocument();
    expect(within(rowFor('Webhook attempts')).getByText('2')).toBeInTheDocument();
    expect(within(rowFor('Re-indexing for public search')).getByText('3')).toBeInTheDocument();
    expect(within(rowFor('Schema backfills')).getByText('5')).toBeInTheDocument();
    expect(within(rowFor('Replaced and deleted copies')).getByText('6')).toBeInTheDocument();
  });

  it('lists public cache hits as shared with the read allowance, and says why overage can exceed used minus allowance', async () => {
    renderPage(
      vi.fn().mockResolvedValue({
        ...SAMPLE_REPORT,
        reads: {
          ...SAMPLE_REPORT.reads,
          calls: { used: 1000, freeAllowance: 1000, edgeHits: 300, overage: 100, overageCredits: 0 },
        },
      }),
    );

    const reads = await screen.findByRole('table', { name: /read metering/i });
    const row = within(reads).getByText('Public cache hits').closest('tr') as HTMLElement;
    expect(within(row).getByText('300')).toBeInTheDocument();
    expect(within(row).getByText('Shared with read calls')).toBeInTheDocument();
    expect(
      screen.getByText(
        /Public cache hits count a third of a read each against the same allowance, so Overage on the Read calls row can be more than Used minus Allowance. Their charge is under Public access in the credit breakdown./,
      ),
    ).toBeInTheDocument();
  });

  it('renders the public cache hits row with 0 when the report has none', async () => {
    renderPage(vi.fn().mockResolvedValue(SAMPLE_REPORT));

    const reads = await screen.findByRole('table', { name: /read metering/i });
    const row = within(reads).getByText('Public cache hits').closest('tr') as HTMLElement;
    expect(within(row).getByText('0')).toBeInTheDocument();
    expect(within(row).getByText('Shared with read calls')).toBeInTheDocument();
  });

  it('shows the read units used, included and remaining beside the read metering', async () => {
    renderPage(
      vi.fn().mockResolvedValue({
        ...SAMPLE_REPORT,
        reads: {
          ...SAMPLE_REPORT.reads,
          calls: {
            ...SAMPLE_REPORT.reads.calls,
            edgeHits: 300,
            unitsUsed: 4800,
            unitsAllowance: 30000,
            unitsRemaining: 25200,
          },
        },
      }),
    );

    const units = await screen.findByRole('group', { name: 'Read units' });
    const cell = (label: string) => within(units).getByText(label).parentElement as HTMLElement;
    expect(within(cell('Read units used')).getByText('4,800')).toBeInTheDocument();
    expect(within(cell('Read units included')).getByText('30,000')).toBeInTheDocument();
    expect(within(cell('Read units remaining')).getByText('25,200')).toBeInTheDocument();
  });

  it('a used-up read allowance shows 0 remaining, and a units report missing the allowance shows a dash', async () => {
    renderPage(
      vi.fn().mockResolvedValue({
        ...SAMPLE_REPORT,
        reads: { ...SAMPLE_REPORT.reads, calls: { ...SAMPLE_REPORT.reads.calls, unitsUsed: 31000, unitsRemaining: 0 } },
      }),
    );

    const units = await screen.findByRole('group', { name: 'Read units' });
    const cell = (label: string) => within(units).getByText(label).parentElement as HTMLElement;
    expect(within(cell('Read units remaining')).getByText('0')).toBeInTheDocument();
    expect(within(cell('Read units included')).getByText('—')).toBeInTheDocument();
    expect(within(units).queryByText('Unlimited')).not.toBeInTheDocument();
  });

  it('defines the read units beside them: three per read call, one per public cache hit', async () => {
    renderPage(
      vi.fn().mockResolvedValue({
        ...SAMPLE_REPORT,
        reads: { ...SAMPLE_REPORT.reads, calls: { ...SAMPLE_REPORT.reads.calls, unitsUsed: 4500 } },
      }),
    );

    await screen.findByRole('group', { name: 'Read units' });
    expect(screen.getByText('A read call counts three units; a public cache hit counts one.')).toBeInTheDocument();
  });

  it('shows the read units row when units used is 0, with 0 used', async () => {
    renderPage(
      vi.fn().mockResolvedValue({
        ...SAMPLE_REPORT,
        reads: {
          ...SAMPLE_REPORT.reads,
          calls: { ...SAMPLE_REPORT.reads.calls, unitsUsed: 0, unitsAllowance: 30000, unitsRemaining: 30000 },
        },
      }),
    );

    const units = await screen.findByRole('group', { name: 'Read units' });
    expect(within(within(units).getByText('Read units used').parentElement as HTMLElement).getByText('0')).toBeInTheDocument();
  });

  it('read units used with no allowance or remaining shows dashes for both', async () => {
    renderPage(
      vi.fn().mockResolvedValue({
        ...SAMPLE_REPORT,
        reads: { ...SAMPLE_REPORT.reads, calls: { ...SAMPLE_REPORT.reads.calls, unitsUsed: 4500 } },
      }),
    );

    const units = await screen.findByRole('group', { name: 'Read units' });
    const cell = (label: string) => within(units).getByText(label).parentElement as HTMLElement;
    expect(within(cell('Read units used')).getByText('4,500')).toBeInTheDocument();
    expect(within(cell('Read units included')).getByText('—')).toBeInTheDocument();
    expect(within(cell('Read units remaining')).getByText('—')).toBeInTheDocument();
    expect(within(units).queryByText('Unlimited')).not.toBeInTheDocument();
  });

  it('renders an unlimited read allowance in units as Unlimited', async () => {
    renderPage(
      vi.fn().mockResolvedValue({
        ...SAMPLE_REPORT,
        reads: {
          ...SAMPLE_REPORT.reads,
          calls: { ...SAMPLE_REPORT.reads.calls, unitsUsed: 4500, unitsAllowance: null, unitsRemaining: null },
        },
      }),
    );

    const units = await screen.findByRole('group', { name: 'Read units' });
    expect(within(units).getByText('4,500')).toBeInTheDocument();
    expect(within(units).getAllByText('Unlimited')).toHaveLength(2);
  });

  it('shows the address geocoding lookups and their credits', async () => {
    renderPage(vi.fn().mockResolvedValue({ ...SAMPLE_REPORT, geocoding: { geocodes: 1234, credits: 1234 } }));

    const geocoding = await screen.findByRole('group', { name: 'Address geocoding' });
    const cell = (label: string) => within(geocoding).getByText(label).parentElement as HTMLElement;
    expect(within(cell('Lookups')).getByText('1,234')).toBeInTheDocument();
    expect(within(cell('Credits')).getByText('1,234')).toBeInTheDocument();
    expect(screen.getByText(/a reused lookup is not counted/i)).toBeInTheDocument();
  });

  it('a geocoding section with no lookups shows 0, and one missing a field shows a dash', async () => {
    renderPage(vi.fn().mockResolvedValue({ ...SAMPLE_REPORT, geocoding: { geocodes: 0 } }));

    const geocoding = await screen.findByRole('group', { name: 'Address geocoding' });
    expect(within(within(geocoding).getByText('Lookups').parentElement as HTMLElement).getByText('0')).toBeInTheDocument();
    expect(within(within(geocoding).getByText('Credits').parentElement as HTMLElement).getByText('—')).toBeInTheDocument();
  });

  it('a geocoding section with credits but no lookup count shows a dash for the lookups', async () => {
    renderPage(vi.fn().mockResolvedValue({ ...SAMPLE_REPORT, geocoding: { credits: 7 } }));

    const geocoding = await screen.findByRole('group', { name: 'Address geocoding' });
    expect(within(within(geocoding).getByText('Lookups').parentElement as HTMLElement).getByText('—')).toBeInTheDocument();
    expect(within(within(geocoding).getByText('Credits').parentElement as HTMLElement).getByText('7')).toBeInTheDocument();
  });

  it('a null geocoding section shows no card', async () => {
    renderPage(vi.fn().mockResolvedValue({ ...SAMPLE_REPORT, geocoding: null }));

    await screen.findByRole('table', { name: /read metering/i });
    expect(screen.queryByRole('group', { name: 'Address geocoding' })).not.toBeInTheDocument();
    expect(screen.queryByText('Lookups')).not.toBeInTheDocument();
  });

  it('a confined report without read units shows the notice and no read units row', async () => {
    renderPage(
      vi.fn().mockResolvedValue({
        ...SAMPLE_REPORT,
        reads: {
          calls: { used: 0, freeAllowance: 10000, overage: 0, overageCredits: 0 },
          dataOut: { bytes: 0, freeBytes: 100_000_000, overageBytes: 0, overageCredits: 0 },
        },
        tenants: { live: SAMPLE_REPORT.tenants.live, test: null },
      }),
    );

    await screen.findByText('2026-07');
    expect(screen.getByText(/confined to a single app context/i)).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'Read units' })).not.toBeInTheDocument();
    expect(screen.queryByText('Read units used')).not.toBeInTheDocument();
  });

  it('a report without the read units or the geocoding section shows neither, and the rest of the page as before', async () => {
    renderPage(vi.fn().mockResolvedValue(SAMPLE_REPORT));

    const reads = await screen.findByRole('table', { name: /read metering/i });
    expect(within(reads).getByText('1,500')).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'Read units' })).not.toBeInTheDocument();
    expect(screen.queryByText('Read units used')).not.toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'Address geocoding' })).not.toBeInTheDocument();
    expect(screen.queryByText('Lookups')).not.toBeInTheDocument();
  });

  it('renders a null plan limit as Unlimited', async () => {
    renderPage(
      vi.fn().mockResolvedValue({
        ...SAMPLE_REPORT,
        credits: { ...SAMPLE_REPORT.credits, limit: null, remaining: null },
      }),
    );

    expect(await screen.findByText('211')).toBeInTheDocument();
    // Both the limit and remaining slots say Unlimited on an unlimited plan.
    expect(screen.getAllByText('Unlimited')).toHaveLength(2);
  });

  it('with overage on and the limit used up, shows where requests stop, the included credits and the overage, and says requests continue', async () => {
    renderPage(
      vi.fn().mockResolvedValue({
        ...SAMPLE_REPORT,
        credits: { ...SAMPLE_REPORT.credits, used: 1200, limit: 1000, remaining: 0, admissionLimit: 1600, includedCredits: 1000, overage: 200 },
      }),
    );

    expect(await screen.findByText('Credit use stops at')).toBeInTheDocument();
    expect(screen.getByText('1,600')).toBeInTheDocument();
    expect(screen.getByText('Included credits')).toBeInTheDocument();
    expect(screen.getByText('Overage this period')).toBeInTheDocument();
    expect(screen.getByText('200')).toBeInTheDocument();
    expect(screen.getByText(/requests continue past it, billed as overage/i)).toBeInTheDocument();
  });

  it('once usage reaches the stop level, says nothing about requests continuing', async () => {
    renderPage(
      vi.fn().mockResolvedValue({
        ...SAMPLE_REPORT,
        credits: { ...SAMPLE_REPORT.credits, used: 1600, limit: 1000, remaining: 0, admissionLimit: 1600, includedCredits: 1000, overage: 600 },
      }),
    );
    expect(await screen.findByText('Credit use stops at')).toBeInTheDocument();
    expect(screen.queryByText(/requests continue past it/i)).not.toBeInTheDocument();
  });

  it('with overage on but usage still below the limit, says nothing about continuing', async () => {
    renderPage(
      vi.fn().mockResolvedValue({
        ...SAMPLE_REPORT,
        credits: { ...SAMPLE_REPORT.credits, used: 400, limit: 1000, remaining: 600, admissionLimit: 1600, includedCredits: 1000, overage: 0 },
      }),
    );
    expect(await screen.findByText('Credit use stops at')).toBeInTheDocument();
    expect(screen.queryByText(/requests continue past it/i)).not.toBeInTheDocument();
  });

  it('an unlimited contract with an included amount: the limit and stop level read Unlimited, the included credits show their number', async () => {
    renderPage(
      vi.fn().mockResolvedValue({
        ...SAMPLE_REPORT,
        credits: { ...SAMPLE_REPORT.credits, limit: null, remaining: null, admissionLimit: null, includedCredits: 5000, overage: 120 },
      }),
    );
    expect(await screen.findByText('Included credits')).toBeInTheDocument();
    expect(screen.getByText('5,000')).toBeInTheDocument();
    // limit, remaining and the stop level
    expect(screen.getAllByText('Unlimited')).toHaveLength(3);
    expect(screen.queryByText(/requests continue past it/i)).not.toBeInTheDocument();
  });

  it('without overage (the stop level equals the limit) says nothing about continuing', async () => {
    renderPage(
      vi.fn().mockResolvedValue({
        ...SAMPLE_REPORT,
        credits: { ...SAMPLE_REPORT.credits, used: 1000, limit: 1000, remaining: 0, admissionLimit: 1000, includedCredits: 1000, overage: 0 },
      }),
    );

    expect(await screen.findByText('Credit use stops at')).toBeInTheDocument();
    expect(screen.queryByText(/requests continue past it/i)).not.toBeInTheDocument();
  });

  it('renders the new fields as Not reported, never Unlimited, for a context-confined credential; an older API shows no cells', async () => {
    renderPage(
      vi.fn().mockResolvedValue({
        ...SAMPLE_REPORT,
        credits: { ...SAMPLE_REPORT.credits, admissionLimit: null, includedCredits: null, overage: null },
        tenants: { live: SAMPLE_REPORT.tenants.live, test: null },
      }),
    );
    expect(await screen.findByText('Credit use stops at')).toBeInTheDocument();
    expect(screen.getAllByText('Not reported')).toHaveLength(3);
    expect(screen.queryByText('Unlimited')).not.toBeInTheDocument();
  });

  it('an account with no monthly limit: the stop level and included credits read Unlimited, the overage Not reported only if null', async () => {
    renderPage(
      vi.fn().mockResolvedValue({
        ...SAMPLE_REPORT,
        credits: { ...SAMPLE_REPORT.credits, limit: null, remaining: null, admissionLimit: null, includedCredits: null, overage: 0 },
      }),
    );
    expect(await screen.findByText('Credit use stops at')).toBeInTheDocument();
    // limit, remaining, the stop level and the included credits
    expect(screen.getAllByText('Unlimited')).toHaveLength(4);
    expect(screen.queryByText('Not reported')).not.toBeInTheDocument();
  });

  it('an API without the new fields shows none of their cells', async () => {
    renderPage(vi.fn().mockResolvedValue(SAMPLE_REPORT));
    await screen.findByText('2026-07');
    expect(screen.queryByText('Credit use stops at')).not.toBeInTheDocument();
  });

  it('does not show the context-confinement notice for a cross-context credential (both environments populated)', async () => {
    renderPage(vi.fn().mockResolvedValue(SAMPLE_REPORT));

    await screen.findByText('2026-07');
    expect(screen.queryByText(/confined to a single app context/i)).not.toBeInTheDocument();
  });

  it('shows the context-confinement notice when one environment is null (0.40.0)', async () => {
    renderPage(
      vi.fn().mockResolvedValue({
        ...SAMPLE_REPORT,
        reads: {
          calls: {
            used: 0,
            freeAllowance: 10000,
            overage: 0,
            overageCredits: 0,
            edgeHits: 90,
            unitsUsed: 90,
            unitsAllowance: 30000,
            unitsRemaining: 29910,
          },
          dataOut: { bytes: 0, freeBytes: 100_000_000, overageBytes: 0, overageCredits: 0 },
        },
        tenants: { live: SAMPLE_REPORT.tenants.live, test: null },
      }),
    );

    await screen.findByText('2026-07');
    expect(screen.getByText(/confined to a single app context/i)).toBeInTheDocument();
    // The read units of a confined credential count only its public cache hits, and the notice says so.
    expect(screen.getByText(/read units, where shown, count only public cache hits/)).toBeInTheDocument();
    const units = screen.getByRole('group', { name: 'Read units' });
    expect(within(within(units).getByText('Read units used').parentElement as HTMLElement).getByText('90')).toBeInTheDocument();
  });

  it('shows the error alert when the report fails to load', async () => {
    renderPage(
      vi.fn().mockRejectedValue(
        new VectrosError({ statusCode: 500, body: { message: 'boom' } }),
      ),
    );

    expect(await screen.findByText(/couldn't load the usage report/i)).toBeInTheDocument();
  });

  it('refresh re-queries the report', async () => {
    const user = userEvent.setup();
    const getUsage = vi.fn().mockResolvedValue(SAMPLE_REPORT);
    renderPage(getUsage);

    await screen.findByText('2026-07');
    const before = getUsage.mock.calls.length;
    await user.click(screen.getByRole('button', { name: /refresh/i }));
    await waitFor(() => expect(getUsage.mock.calls.length).toBeGreaterThan(before));
  });
});
