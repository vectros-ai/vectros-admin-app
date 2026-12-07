// ---------------------------------------------------------------------------
// IdentityProjectionList — the read-only identity claims the platform copied
// onto an access profile at sign-in (`identityProjection`), one row per claim.
// Values that are not strings (a number, a boolean, a list, an object) are shown as JSON. Everything is rendered as
// text, never as markup.
// ---------------------------------------------------------------------------

import { Box, Stack, Typography } from '@mui/material';
import { FormattedMessage } from 'react-intl';

function display(value: unknown): string {
  if (typeof value === 'string') return value;
  return JSON.stringify(value) ?? String(value);
}

export function IdentityProjectionList({
  projection,
}: {
  readonly projection: Record<string, unknown> | undefined;
}): React.JSX.Element {
  const entries = Object.entries(projection ?? {});
  if (entries.length === 0) {
    return (
      <Typography variant="body2" color="text.secondary">
        <FormattedMessage id="access.identityProjection.none" />
      </Typography>
    );
  }
  return (
    <Stack spacing={0.5} component="dl" sx={{ m: 0 }}>
      {entries.map(([claim, value]) => (
        <Stack key={claim} direction="row" spacing={2} alignItems="baseline">
          <Box
            component="dt"
            sx={{ minWidth: 160, fontFamily: 'monospace', fontSize: 13, color: 'text.secondary', wordBreak: 'break-all' }}
          >
            {claim}
          </Box>
          <Box component="dd" sx={{ m: 0, fontSize: 14, wordBreak: 'break-all' }}>
            {display(value)}
          </Box>
        </Stack>
      ))}
    </Stack>
  );
}
