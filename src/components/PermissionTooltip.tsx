import { Tooltip } from '@mui/material';
import { useIntl } from 'react-intl';

/**
 * Wraps a button the signed-in person may not use, and says which permission it needs. The button is disabled by the
 * caller, so the span is what receives the pointer, the keyboard focus and the screen reader's attention instead.
 */
export function PermissionTooltip({
  action,
  allowed,
  permission,
  otherReason = '',
  children,
}: {
  action: 'save' | 'clone' | 'delete';
  allowed: boolean;
  permission: string;
  /** Shown when the permission is there but something else disables the button. */
  otherReason?: string;
  children: React.ReactNode;
}): React.JSX.Element {
  const intl = useIntl();
  const reason = allowed ? otherReason : intl.formatMessage({ id: `access.shared.${action}Forbidden` }, { permission });
  // The tooltip names the span with the reason; the role makes a screen reader read that name. Without a reason the
  // span is not a stop for the keyboard: the button is.
  return (
    <Tooltip title={reason}>
      <span {...(reason ? { role: 'group', tabIndex: 0 } : {})}>{children}</span>
    </Tooltip>
  );
}
