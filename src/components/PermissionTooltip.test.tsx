import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { IntlProvider } from 'react-intl';
import { describe, expect, it } from 'vitest';

import messages from '../i18n/messages.en.json';
import { PermissionTooltip } from './PermissionTooltip';

function renderSave(allowed: boolean): void {
  render(
    <IntlProvider locale="en" messages={messages}>
      <PermissionTooltip action="save" allowed={allowed} permission="profiles:u">
        <button disabled={!allowed}>Save</button>
      </PermissionTooltip>
    </IntlProvider>,
  );
}

describe('PermissionTooltip', () => {
  it('a turned-off button: Tab reaches the reason, which is what a screen reader reads', async () => {
    renderSave(false);
    await userEvent.tab();
    expect(screen.getByRole('group', { name: /requires the profiles:u permission/i })).toHaveFocus();
  });

  it('an allowed button: Tab goes to the button itself', async () => {
    renderSave(true);
    await userEvent.tab();
    expect(screen.getByRole('button', { name: 'Save' })).toHaveFocus();
    expect(screen.queryByRole('group')).not.toBeInTheDocument();
  });
});
