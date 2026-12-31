// ---------------------------------------------------------------------------
// UsagePage — the account usage & credits report (path: `/usage`).
//
// Renders `GET /v1/usage` (client.auth.getUsage()) for the current billing
// period: account credit totals (used / plan limit / remaining), the
// per-category credit breakdown, read metering (per-call + data-out egress,
// with the read units against the allowance), the address geocoding count,
// and the live/test environment + per-AppContext decompositions. Read-only —
// the reference surface for "how do I see what my account is consuming?".
//
// Fetches on mount (a usage read is a cheap metadata GET — unlike the metered
// CloudWatch-backed Logs page, no explicit-fetch gate is warranted) and keys
// on the active tenant. The report is account-wide ONLY for a credential with
// cross-context reach (an owner's wildcard); a context-confined credential
// (0.40.0) instead sees every section narrowed to its own context, and the
// environment its context does NOT belong to comes back `null` rather than a
// real total (the `tenants.live` / `tenants.test` split below). The figures
// that do NOT narrow that way are listed in the component, beside the
// confinement check, and the notice the page shows to such a credential names them.
//
// Scope: the backend requires `billing:r` on scoped tokens (API keys always
// pass); the route + nav item gate on the same literal action string.
// ---------------------------------------------------------------------------

import {
  Alert,
  Box,
  Button,
  Card,
  CardContent,
  Chip,
  Paper,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  Typography,
} from '@mui/material';
import RefreshIcon from '@mui/icons-material/Refresh';
import { FormattedMessage, FormattedNumber, useIntl } from 'react-intl';
import { useQuery } from '@tanstack/react-query';
import { ApiErrorAlert, LoadingBlock } from '@vectros-ai/react';

import { useActiveTenantId } from '../../auth';
import { vectrosApiClient } from '../../api/vectrosApi';
import type { Vectros } from '../../api/vectrosApi';

/** The credit-breakdown categories, in display order. Each maps a
 *  CreditBreakdown field to its i18n label id.
 *
 *  This list must stay EXHAUSTIVE over every category that draws credits, not
 *  merely representative. Every category contributes to `credits.used`, so a
 *  metered category missing here leaves the headline visibly larger than the table
 *  right below it — and it fails silently, for whichever charge is newest, which is
 *  exactly the charge a customer is most likely to be querying. That has happened
 *  before, when identity writes started drawing credits and this list did not learn
 *  about them.
 *
 *  Exhaustiveness is checked at COMPILE TIME just below, against the API's own
 *  type, rather than by a unit test: a test can only compare this list against a
 *  fixture that the same author maintains in the same file, so a category NEITHER
 *  knows about passes both. `tsc` reads the shape from the SDK. */
const BREAKDOWN_ROWS = [
  { field: 'searchQueries', labelId: 'usage.categorySearchQueries' },
  { field: 'searchIngest', labelId: 'usage.categorySearchIngest' },
  { field: 'documents', labelId: 'usage.categoryDocuments' },
  { field: 'ocr', labelId: 'usage.categoryOcr' },
  { field: 'records', labelId: 'usage.categoryRecords' },
  { field: 'identity', labelId: 'usage.categoryIdentity' },
  { field: 'storageEstimate', labelId: 'usage.categoryStorage' },
  { field: 'reads', labelId: 'usage.categoryReads' },
  { field: 'dataOut', labelId: 'usage.categoryDataOut' },
  { field: 'scriptExecution', labelId: 'usage.categoryScriptExecution' },
  { field: 'agentRuns', labelId: 'usage.categoryAgentRuns' },
  { field: 'codeSandbox', labelId: 'usage.categoryCodeSandbox' },
  { field: 'publicAccess', labelId: 'usage.categoryPublicAccess' },
  { field: 'publicSearch', labelId: 'usage.categoryPublicSearch' },
  { field: 'geocodeStored', labelId: 'usage.categoryGeocoding' },
  { field: 'dataExport', labelId: 'usage.categoryDataExport' },
  { field: 'readAccessLog', labelId: 'usage.categoryReadAccessLog' },
  { field: 'setupOperations', labelId: 'usage.categorySetupOperations' },
  { field: 'tokenMints', labelId: 'usage.categoryTokenMints' },
  { field: 'webhookAttempts', labelId: 'usage.categoryWebhookAttempts' },
  { field: 'publicSearchReindex', labelId: 'usage.categoryPublicSearchReindex' },
  { field: 'schemaBackfill', labelId: 'usage.categorySchemaBackfill' },
  { field: 'inferenceFees', labelId: 'usage.categoryInferenceFees' },
  { field: 'principalBurst', labelId: 'usage.categoryPrincipalBurst' },
  { field: 'principalUsage', labelId: 'usage.categoryPrincipalUsage' },
  { field: 'recoveryCopies', labelId: 'usage.categoryRecoveryCopies' },
] as const;

/** The modes of `search.publicQueries`, in display order. */
const PUBLIC_SEARCH_MODES = [
  { mode: 'text', labelId: 'usage.searchModeText' },
  { mode: 'semantic', labelId: 'usage.searchModeSemantic' },
  { mode: 'hybrid', labelId: 'usage.searchModeHybrid' },
] as const;

/** Every credit-bearing `CreditBreakdown` key — i.e. all of them except the
 *  `*Milli` exact-precision twins, which are the same categories at finer
 *  resolution and are not separately displayable. */
type CreditCategory = Exclude<keyof Vectros.CreditBreakdown, `${string}Milli`>;

/** A category the API reports and this page does not display. Must be `never`. */
type UndisplayedCategory = Exclude<CreditCategory, (typeof BREAKDOWN_ROWS)[number]['field']>;

/** Compile-time exhaustiveness gate over BREAKDOWN_ROWS.
 *
 *  If the SDK grows a `CreditBreakdown` category and it is not added above, this
 *  line stops compiling and `npm run typecheck` fails, naming the missing key in
 *  the error. That is the whole point: the failure that motivated it — a live
 *  customer-visible charge landing in `credits.used` with nothing itemising it —
 *  is invisible to any test whose expectations are hand-maintained alongside the
 *  list being tested.
 *
 *  To fix a failure here, add the row and its i18n label; do not widen this type. */
const _breakdownRowsAreExhaustive: UndisplayedCategory extends never ? true : never = true;
void _breakdownRowsAreExhaustive;

/** Human-readable byte count (SI, one decimal). Local to this page — the
 *  usage report is its only byte-denominated admin surface. */
function formatBytes(bytes: number | undefined): string {
  if (bytes === undefined) return '—';
  if (bytes < 1000) return `${bytes} B`;
  const units = ['kB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = '';
  for (const u of units) {
    value /= 1000;
    unit = u;
    if (value < 1000) break;
  }
  return `${value.toFixed(1)} ${unit}`;
}

/** A number cell — em-dash when the API omitted the value. */
function num(value: number | undefined): React.ReactNode {
  return value === undefined ? '—' : <FormattedNumber value={value} />;
}

/** A limit/allowance cell — `null` from the API means "unlimited". */
function allowance(value: number | null | undefined, unlimitedLabel: string): React.ReactNode {
  if (value === undefined) return '—';
  if (value === null) return unlimitedLabel;
  return <FormattedNumber value={value} />;
}

/**
 * A cell for the overage-era credit fields (`admissionLimit`, `includedCredits`, `overage`). Unlike a plan limit, `null` does not
 * always mean "unlimited": these fields are not reported to a token confined to some app contexts, so `null` reads "Not reported"
 * there, and `overage` is never unlimited. Returns null when the API omits the field (an older API), so no cell is shown.
 */
function reportedCredits(
  value: number | null | undefined,
  opts: { confined: boolean; nullMeansUnlimited: boolean; unlimitedLabel: string; notReportedLabel: string },
): React.ReactNode | null {
  if (value === undefined) return null;
  if (value === null) return opts.confined || !opts.nullMeansUnlimited ? opts.notReportedLabel : opts.unlimitedLabel;
  return <FormattedNumber value={value} />;
}

export function UsagePage(): React.JSX.Element {
  const tenant = useActiveTenantId();
  const intl = useIntl();

  const usageQuery = useQuery({
    // Keyed on tenant so a TenantSwitcher change re-mints the bearer and
    // refetches — the report narrows to whatever that new bearer can see
    // (see the module comment above: account-wide only for cross-context
    // reach, context-narrowed otherwise since 0.40.0).
    queryKey: ['usage', tenant],
    queryFn: () => vectrosApiClient(tenant).auth.getUsage(),
  });

  const report = usageQuery.data;
  const credits = report?.credits;
  const breakdown = credits?.breakdown;
  // public searches by mode, for the account (or, for a context-confined credential, its own context: this section narrows)
  const publicQueries = report?.search?.publicQueries;
  const reads = report?.reads;
  const unlimited = intl.formatMessage({ id: 'usage.unlimited' });

  // Environment rows (live/test) + per-context rows for the decomposition tables.
  const envRows: ReadonlyArray<{ key: string; detail: Vectros.TenantDetail | null | undefined }> = [
    { key: 'live', detail: report?.tenants?.live },
    { key: 'test', detail: report?.tenants?.test },
  ];
  const contexts = report?.contexts ?? [];

  // 0.40.0: a context-confined credential narrows every section EXCEPT:
  // - reads.calls.used / reads.dataOut.bytes: no per-context breakdown exists
  //   for those, so they read 0 rather than a narrowed figure (don't read that
  //   as "no calls made"), and of their overage figures only the overage
  //   credits narrow;
  // - the read units: unitsUsed counts only public cache hits, and the
  //   allowance is the plan's rather than the account's, so unitsRemaining can
  //   overstate what is left;
  // - credits.limit: stays plan-wide, so credits.remaining can overstate this
  //   context's true remaining room.
  // The detectable client-side signal is the same narrowing the environment split
  // already shows: the environment the credential is NOT bound to comes back
  // `null` rather than a real total.
  // `== null` (not `=== null`) deliberately: the generated SDK type is
  // `(TenantDetail | null) | undefined` — the doc comment promises `null`
  // for the unbound side, but treating an absent key (`undefined`) the same
  // way is strictly safer and costs nothing.
  const isContextConfined =
    report?.tenants != null && (report.tenants.live == null || report.tenants.test == null);

  return (
    <Stack spacing={4}>
      <Box
        sx={{
          display: 'flex',
          flexDirection: { xs: 'column', sm: 'row' },
          alignItems: { sm: 'flex-start' },
          justifyContent: 'space-between',
          gap: 2,
        }}
      >
        <Box>
          <Typography variant="h4" component="h1" sx={{ fontWeight: 700 }}>
            <FormattedMessage id="usage.title" />
          </Typography>
          <Typography variant="body1" color="text.secondary" sx={{ mt: 1 }}>
            <FormattedMessage id="usage.subtitle" />
          </Typography>
        </Box>
        <Button
          variant="outlined"
          size="small"
          startIcon={<RefreshIcon />}
          onClick={() => void usageQuery.refetch()}
          disabled={usageQuery.isFetching}
          sx={{ flexShrink: 0 }}
        >
          <FormattedMessage id="usage.refresh" />
        </Button>
      </Box>

      {usageQuery.isPending ? (
        <LoadingBlock label={intl.formatMessage({ id: 'usage.loading' })} />
      ) : usageQuery.isError ? (
        <ApiErrorAlert error={usageQuery.error}>
          <FormattedMessage id="usage.error" />
        </ApiErrorAlert>
      ) : (
        <>
          {/* Credits — the headline numbers + per-category decomposition. */}
          <Card>
            <CardContent>
              <Box sx={{ display: 'flex', alignItems: 'baseline', gap: 1, mb: 2, flexWrap: 'wrap' }}>
                <Typography variant="h6" component="h2" sx={{ fontWeight: 700 }}>
                  <FormattedMessage id="usage.creditsTitle" />
                </Typography>
                {report?.period && (
                  <Chip size="small" variant="outlined" label={report.period} />
                )}
              </Box>
              <Stack direction="row" spacing={4} sx={{ mb: 2, flexWrap: 'wrap' }} useFlexGap>
                <Box>
                  <Typography variant="caption" color="text.secondary">
                    <FormattedMessage id="usage.creditsUsed" />
                  </Typography>
                  <Typography variant="h5">{num(credits?.used)}</Typography>
                </Box>
                <Box>
                  <Typography variant="caption" color="text.secondary">
                    <FormattedMessage id="usage.creditsLimit" />
                  </Typography>
                  <Typography variant="h5">{allowance(credits?.limit, unlimited)}</Typography>
                </Box>
                <Box>
                  <Typography variant="caption" color="text.secondary">
                    <FormattedMessage id="usage.creditsRemaining" />
                  </Typography>
                  <Typography variant="h5">{allowance(credits?.remaining, unlimited)}</Typography>
                </Box>
              </Stack>
              {(() => {
                const labels = {
                  confined: isContextConfined,
                  unlimitedLabel: unlimited,
                  notReportedLabel: intl.formatMessage({ id: 'usage.notReported' }),
                };
                const cells = [
                  { id: 'usage.creditsAdmissionLimit', value: reportedCredits(credits?.admissionLimit, { ...labels, nullMeansUnlimited: true }) },
                  { id: 'usage.creditsIncluded', value: reportedCredits(credits?.includedCredits, { ...labels, nullMeansUnlimited: true }) },
                  { id: 'usage.creditsOverage', value: reportedCredits(credits?.overage, { ...labels, nullMeansUnlimited: false }) },
                ].filter((c) => c.value !== null);
                if (cells.length === 0) return null;
                // With overage on, requests continue past the monthly limit up to the level where they stop, so a remaining of 0 is
                // not the end of the month's requests.
                const pastLimitWithOverage =
                  typeof credits?.limit === 'number' &&
                  typeof credits?.admissionLimit === 'number' &&
                  credits.admissionLimit > credits.limit &&
                  typeof credits?.used === 'number' &&
                  credits.used >= credits.limit &&
                  // once usage reaches the stop level, requests no longer continue
                  credits.used < credits.admissionLimit;
                return (
                  <>
                    <Stack direction="row" spacing={4} sx={{ mb: 2, flexWrap: 'wrap' }} useFlexGap>
                      {cells.map((c) => (
                        <Box key={c.id}>
                          <Typography variant="caption" color="text.secondary">
                            <FormattedMessage id={c.id} />
                          </Typography>
                          <Typography variant="h6">{c.value}</Typography>
                        </Box>
                      ))}
                    </Stack>
                    {pastLimitWithOverage && (
                      <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
                        <FormattedMessage id="usage.overageContinues" />
                      </Typography>
                    )}
                  </>
                );
              })()}

              {breakdown && (
                <TableContainer component={Paper} variant="outlined">
                  <Table size="small" aria-label={intl.formatMessage({ id: 'usage.breakdownLabel' })}>
                    <TableHead>
                      <TableRow>
                        <TableCell>
                          <FormattedMessage id="usage.colCategory" />
                        </TableCell>
                        <TableCell align="right">
                          <FormattedMessage id="usage.colCredits" />
                        </TableCell>
                      </TableRow>
                    </TableHead>
                    <TableBody>
                      {BREAKDOWN_ROWS.map((row) => (
                        <TableRow key={row.field}>
                          <TableCell>
                            <FormattedMessage id={row.labelId} />
                          </TableCell>
                          <TableCell align="right">{num(breakdown[row.field])}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </TableContainer>
              )}
            </CardContent>
          </Card>

          {/* Context-confinement caveat: the figures listed beside the confinement
              check above, which do not narrow to the credential's context;
              everything else narrows correctly and needs no explanation. */}
          {isContextConfined && (
            <Alert severity="info">
              <FormattedMessage id="usage.contextConfinedNotice" />
            </Alert>
          )}

          {/* Read metering — the per-call axis + unified data-out (egress). */}
          {reads && (
            <Card>
              <CardContent>
                <Typography variant="h6" component="h2" sx={{ fontWeight: 700, mb: 0.5 }}>
                  <FormattedMessage id="usage.readsTitle" />
                </Typography>
                <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
                  <FormattedMessage id="usage.readsSubtitle" />
                </Typography>
                {/* Read units: the read allowance in one currency, three per read call and one per public
                    cache hit. An older API reports none, and then the row is not shown. */}
                {reads.calls?.unitsUsed !== undefined && (
                  <Stack
                    direction="row"
                    spacing={4}
                    sx={{ mb: 2, flexWrap: 'wrap' }}
                    useFlexGap
                    role="group"
                    aria-label={intl.formatMessage({ id: 'usage.readUnitsLabel' })}
                  >
                    <Box>
                      <Typography variant="caption" color="text.secondary">
                        <FormattedMessage id="usage.readUnitsUsed" />
                      </Typography>
                      <Typography variant="h6">{num(reads.calls.unitsUsed)}</Typography>
                    </Box>
                    <Box>
                      <Typography variant="caption" color="text.secondary">
                        <FormattedMessage id="usage.readUnitsAllowance" />
                      </Typography>
                      <Typography variant="h6">{allowance(reads.calls.unitsAllowance, unlimited)}</Typography>
                    </Box>
                    <Box>
                      <Typography variant="caption" color="text.secondary">
                        <FormattedMessage id="usage.readUnitsRemaining" />
                      </Typography>
                      <Typography variant="h6">{allowance(reads.calls.unitsRemaining, unlimited)}</Typography>
                    </Box>
                  </Stack>
                )}
                {reads.calls?.unitsUsed !== undefined && (
                  <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
                    <FormattedMessage id="usage.readUnitsExplained" />
                  </Typography>
                )}
                <TableContainer component={Paper} variant="outlined">
                  <Table size="small" aria-label={intl.formatMessage({ id: 'usage.readsLabel' })}>
                    <TableHead>
                      <TableRow>
                        <TableCell>
                          <FormattedMessage id="usage.colAxis" />
                        </TableCell>
                        <TableCell align="right">
                          <FormattedMessage id="usage.colUsed" />
                        </TableCell>
                        <TableCell align="right">
                          <FormattedMessage id="usage.colAllowance" />
                        </TableCell>
                        <TableCell align="right">
                          <FormattedMessage id="usage.colOverage" />
                        </TableCell>
                        <TableCell align="right">
                          <FormattedMessage id="usage.colOverageCredits" />
                        </TableCell>
                      </TableRow>
                    </TableHead>
                    <TableBody>
                      <TableRow>
                        <TableCell>
                          <FormattedMessage id="usage.readsCalls" />
                        </TableCell>
                        <TableCell align="right">{num(reads.calls?.used)}</TableCell>
                        <TableCell align="right">
                          {allowance(reads.calls?.freeAllowance, unlimited)}
                        </TableCell>
                        <TableCell align="right">{num(reads.calls?.overage)}</TableCell>
                        <TableCell align="right">{num(reads.calls?.overageCredits)}</TableCell>
                      </TableRow>
                      {/* Public cache hits share the read allowance at a third of a read each, so the Read calls
                          overage can exceed used minus allowance; their charge is itemised under Public access. */}
                      <TableRow>
                        <TableCell>
                          <FormattedMessage id="usage.readsEdgeHits" />
                        </TableCell>
                        <TableCell align="right">{num(reads.calls?.edgeHits ?? 0)}</TableCell>
                        <TableCell align="right">
                          <FormattedMessage id="usage.readsEdgeShared" />
                        </TableCell>
                        <TableCell align="right">—</TableCell>
                        <TableCell align="right">—</TableCell>
                      </TableRow>
                      <TableRow>
                        <TableCell>
                          <FormattedMessage id="usage.readsDataOut" />
                        </TableCell>
                        <TableCell align="right">{formatBytes(reads.dataOut?.bytes)}</TableCell>
                        <TableCell align="right">
                          {reads.dataOut?.freeBytes === null
                            ? unlimited
                            : formatBytes(reads.dataOut?.freeBytes)}
                        </TableCell>
                        <TableCell align="right">{formatBytes(reads.dataOut?.overageBytes)}</TableCell>
                        <TableCell align="right">{num(reads.dataOut?.overageCredits)}</TableCell>
                      </TableRow>
                    </TableBody>
                  </Table>
                </TableContainer>
              </CardContent>
            </Card>
          )}

          {/* Public searches by mode, with the credits each mode was charged (the Public search line above). An older API
              reports no section, and then the card is not shown. */}
          {publicQueries && (
            <Card>
              <CardContent>
                <Typography variant="h6" component="h2" sx={{ fontWeight: 700, mb: 0.5 }}>
                  <FormattedMessage id="usage.publicSearchTitle" />
                </Typography>
                <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
                  <FormattedMessage id="usage.publicSearchSubtitle" />
                </Typography>
                <TableContainer component={Paper} variant="outlined">
                  <Table size="small" aria-label={intl.formatMessage({ id: 'usage.publicSearchLabel' })}>
                    <TableHead>
                      <TableRow>
                        <TableCell>
                          <FormattedMessage id="usage.colSearchMode" />
                        </TableCell>
                        <TableCell align="right">
                          <FormattedMessage id="usage.colSearches" />
                        </TableCell>
                        <TableCell align="right">
                          <FormattedMessage id="usage.colCredits" />
                        </TableCell>
                      </TableRow>
                    </TableHead>
                    <TableBody>
                      {PUBLIC_SEARCH_MODES.map((m) => (
                        <TableRow key={m.mode}>
                          <TableCell>
                            <FormattedMessage id={m.labelId} />
                          </TableCell>
                          <TableCell align="right">{num(publicQueries[m.mode]?.count)}</TableCell>
                          <TableCell align="right">{num(publicQueries[m.mode]?.credits)}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </TableContainer>
              </CardContent>
            </Card>
          )}

          {/* Address geocoding: how many lookups the geocoding credits bought. An older API reports no
              section, and then the card is not shown. */}
          {report?.geocoding && (
            <Card>
              <CardContent>
                <Typography id="usage-geocoding-title" variant="h6" component="h2" sx={{ fontWeight: 700, mb: 0.5 }}>
                  <FormattedMessage id="usage.geocodingTitle" />
                </Typography>
                <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
                  <FormattedMessage id="usage.geocodingSubtitle" />
                </Typography>
                <Stack
                  direction="row"
                  spacing={4}
                  sx={{ flexWrap: 'wrap' }}
                  useFlexGap
                  role="group"
                  aria-labelledby="usage-geocoding-title"
                >
                  <Box>
                    <Typography variant="caption" color="text.secondary">
                      <FormattedMessage id="usage.geocodingLookups" />
                    </Typography>
                    <Typography variant="h6">{num(report.geocoding.geocodes)}</Typography>
                  </Box>
                  <Box>
                    <Typography variant="caption" color="text.secondary">
                      <FormattedMessage id="usage.colCredits" />
                    </Typography>
                    <Typography variant="h6">{num(report.geocoding.credits)}</Typography>
                  </Box>
                </Stack>
              </CardContent>
            </Card>
          )}

          {/* Environment split — account totals decompose into live + test. */}
          <Card>
            <CardContent>
              <Typography variant="h6" component="h2" sx={{ fontWeight: 700, mb: 2 }}>
                <FormattedMessage id="usage.environmentsTitle" />
              </Typography>
              <TableContainer component={Paper} variant="outlined">
                <Table size="small" aria-label={intl.formatMessage({ id: 'usage.environmentsLabel' })}>
                  <TableHead>
                    <TableRow>
                      <TableCell>
                        <FormattedMessage id="usage.colEnvironment" />
                      </TableCell>
                      <TableCell align="right">
                        <FormattedMessage id="usage.colCredits" />
                      </TableCell>
                    </TableRow>
                  </TableHead>
                  <TableBody>
                    {envRows.map(({ key, detail }) => (
                      <TableRow key={key}>
                        <TableCell>
                          <FormattedMessage id={`usage.environment.${key}`} />
                        </TableCell>
                        <TableCell align="right">{num(detail?.credits?.used)}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </TableContainer>
            </CardContent>
          </Card>

          {/* Per-context decomposition — the finest attribution granularity. */}
          {contexts.length > 0 && (
            <Card>
              <CardContent>
                <Typography variant="h6" component="h2" sx={{ fontWeight: 700, mb: 0.5 }}>
                  <FormattedMessage id="usage.contextsTitle" />
                </Typography>
                <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
                  <FormattedMessage id="usage.contextsSubtitle" />
                </Typography>
                <TableContainer component={Paper} variant="outlined">
                  <Table size="small" aria-label={intl.formatMessage({ id: 'usage.contextsLabel' })}>
                    <TableHead>
                      <TableRow>
                        <TableCell>
                          <FormattedMessage id="usage.colContext" />
                        </TableCell>
                        <TableCell>
                          <FormattedMessage id="usage.colEnvironment" />
                        </TableCell>
                        <TableCell align="right">
                          <FormattedMessage id="usage.colCredits" />
                        </TableCell>
                      </TableRow>
                    </TableHead>
                    <TableBody>
                      {contexts.map((ctx) => (
                        <TableRow key={`${ctx.tenantId ?? ''}-${ctx.contextId ?? ''}`}>
                          <TableCell sx={{ fontFamily: 'monospace' }}>{ctx.contextId ?? '—'}</TableCell>
                          <TableCell>
                            {/* Same localized labels as the environments table
                                above; an unrecognized mode shows raw. */}
                            {ctx.tenantMode === 'live' || ctx.tenantMode === 'test' ? (
                              <FormattedMessage id={`usage.environment.${ctx.tenantMode}`} />
                            ) : (
                              (ctx.tenantMode ?? '—')
                            )}
                          </TableCell>
                          <TableCell align="right">{num(ctx.credits?.used)}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </TableContainer>
              </CardContent>
            </Card>
          )}

          {/* The estimate caveat: the storage line is a forecast of the month at the current stored bytes (it is charged weekly). */}
          <Alert severity="info">
            <FormattedMessage id="usage.estimateNote" />
          </Alert>
        </>
      )}
    </Stack>
  );
}
