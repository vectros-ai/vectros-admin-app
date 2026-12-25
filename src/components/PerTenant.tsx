// ---------------------------------------------------------------------------
// PerTenant — a layout route whose pages start again when the tenant changes.
//
// A query key that names the tenant keeps the CACHE apart, but a page also
// copies tenant data into state: a form's values and the baseline it compares
// them with, the row a dialog is open for, the context a filter is set to.
// Without this, a role loaded in the test tenant would stay in the form after a
// switch to live, and Save would write it there.
// ---------------------------------------------------------------------------

import { Fragment } from 'react';
import { Outlet } from 'react-router';

import { useCurrentTenant } from '../auth';

export function PerTenant(): React.JSX.Element {
  const { tenant } = useCurrentTenant();
  return (
    <Fragment key={tenant}>
      <Outlet />
    </Fragment>
  );
}
