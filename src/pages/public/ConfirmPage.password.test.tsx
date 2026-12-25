// ---------------------------------------------------------------------------
// Confirming an account asks for its password.
//
// The page signs in first. `CONFIRMATION_REQUIRED` means the password is right
// and the account is waiting for its code, so only that answer is followed by
// confirmSignUp. The password typed on the accept page is kept in memory for
// this tab; after a reload, or on another device, the page asks for it.
// ---------------------------------------------------------------------------

import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, Route, Routes } from 'react-router';

import { AuthError, AuthProvider } from '../../auth';
import type { SignInResult } from '../../auth';
import {
  forgetSignUpPassword,
  rememberSignUpPassword,
  signUpPasswordFor,
} from '../../auth/signUpPassword';
import { makeMockAuthProvider } from '../../test/mockAuthProvider';
import type { FullMockProvider } from '../../test/mockAuthProvider';
import { TestIntlProvider } from '../../test/intl';
import { ConfirmPage } from './ConfirmPage';

const EMAIL = 'alice@example.com';
const WAITING: SignInResult = { kind: 'CONFIRMATION_REQUIRED' };

function renderConfirm(overrides: Partial<FullMockProvider> = {}, query = ''): FullMockProvider {
  const provider = makeMockAuthProvider({
    signIn: vi.fn().mockResolvedValue(WAITING),
    ...overrides,
  });
  render(
    <TestIntlProvider>
      <MemoryRouter initialEntries={[`/confirm?email=${encodeURIComponent(EMAIL)}${query}`]}>
        <AuthProvider provider={provider}>
          <Routes>
            <Route path="/confirm" element={<ConfirmPage />} />
            <Route path="/login" element={<div>login page</div>} />
            <Route path="/" element={<div>home page</div>} />
          </Routes>
        </AuthProvider>
      </MemoryRouter>
    </TestIntlProvider>,
  );
  return provider;
}

const passwordField = (): HTMLElement | null => screen.queryByLabelText(/^Password/);

async function submit(password?: string): Promise<void> {
  const user = userEvent.setup();
  await user.type(screen.getByLabelText(/verification code/i), '123456');
  if (password) await user.type(screen.getByLabelText(/^Password/), password);
  await user.click(screen.getByRole('button', { name: 'Confirm' }));
}

beforeEach(() => forgetSignUpPassword());

describe('ConfirmPage — the password comes first', () => {
  it('signs in, then confirms', async () => {
    const provider = renderConfirm();
    await submit('Right-1!');
    await screen.findByText('login page');
    expect(provider.signIn).toHaveBeenCalledWith({ email: EMAIL, password: 'Right-1!' });
    expect(provider.confirmSignUp).toHaveBeenCalledWith({ email: EMAIL, code: '123456' });
    expect(vi.mocked(provider.signIn).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(provider.confirmSignUp).mock.invocationCallOrder[0] ?? 0,
    );
  });

  it('asks for the password when it is empty, without a call', async () => {
    const provider = renderConfirm();
    await submit();
    await screen.findByText('Enter your password.');
    expect(provider.signIn).not.toHaveBeenCalled();
    expect(provider.confirmSignUp).not.toHaveBeenCalled();
  });

  it('a wrong password is not confirmed, and the field is emptied', async () => {
    const provider = renderConfirm({
      signIn: vi
        .fn()
        .mockRejectedValue(new AuthError('INVALID_CREDENTIALS', 'Incorrect username or password.')),
    });
    await submit('wrong');
    await screen.findByText(
      'That is not the password this account was created with. Your account is not confirmed yet. ' +
        'If you forgot it, or did not create this account, contact the person who invited you or your support team.',
    );
    expect(provider.confirmSignUp).not.toHaveBeenCalled();
    expect(passwordField()).toHaveValue('');
  });

  it.each([
    ['too many attempts', new AuthError('INVALID_CREDENTIALS', 'Password attempts exceeded')],
    ['a rate limit', new AuthError('LIMIT_EXCEEDED', 'native')],
  ])('%s is reported as that, not as a wrong password', async (_label, fault) => {
    const provider = renderConfirm({ signIn: vi.fn().mockRejectedValue(fault) });
    await submit('Right-1!');
    await screen.findByText(/too many attempts/i);
    expect(provider.confirmSignUp).not.toHaveBeenCalled();
    expect(passwordField()).toHaveValue('Right-1!');
  });

  it.each<[SignInResult, string]>([
    [{ kind: 'COMPLETE' }, 'home page'],
    [{ kind: 'MFA_REQUIRED', methods: ['TOTP'] }, 'login page'],
    [{ kind: 'NEW_PASSWORD_REQUIRED' }, 'login page'],
  ])('an account that is not waiting for a code (%o) is not confirmed', async (result, landing) => {
    const provider = renderConfirm({ signIn: vi.fn().mockResolvedValue(result) });
    await submit('Right-1!');
    await screen.findByText(landing);
    expect(provider.confirmSignUp).not.toHaveBeenCalled();
  });

  it('signs out a session that is still open for somebody else first', async () => {
    const provider = renderConfirm({
      getCurrentUser: vi.fn().mockResolvedValue({
        sub: 's',
        email: 'other@example.com',
        firstName: null,
        lastName: null,
      }),
    });
    await waitFor(() => expect(provider.getCurrentUser).toHaveBeenCalled());
    await submit('Right-1!');
    await screen.findByText('login page');
    expect(provider.signOut).toHaveBeenCalledTimes(1);
  });

  it('the e-mail link fills in the code, and sends nothing by itself', async () => {
    const provider = renderConfirm({}, '&code=040742');
    expect(screen.getByLabelText(/verification code/i)).toHaveValue('040742');
    expect(provider.signIn).not.toHaveBeenCalled();
    const user = userEvent.setup();
    await user.type(screen.getByLabelText(/^Password/), 'Right-1!');
    await user.click(screen.getByRole('button', { name: 'Confirm' }));
    await screen.findByText('login page');
    expect(provider.confirmSignUp).toHaveBeenCalledWith({ email: EMAIL, code: '040742' });
  });

  it('resending a code needs no password', async () => {
    const provider = renderConfirm();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Resend code' }));
    await screen.findByText(`A new code was sent to ${EMAIL}`);
    expect(provider.signIn).not.toHaveBeenCalled();
  });
});

describe('ConfirmPage — the password typed on the accept page', () => {
  it('is used without asking again, and forgotten once confirmed', async () => {
    rememberSignUpPassword('Alice@Example.com', 'Right-1!');
    const provider = renderConfirm();
    expect(passwordField()).toBeNull();
    await submit();
    await screen.findByText('login page');
    expect(provider.signIn).toHaveBeenCalledWith({ email: EMAIL, password: 'Right-1!' });
    expect(signUpPasswordFor(EMAIL)).toBeNull();
  });

  it('is not used for another address', () => {
    rememberSignUpPassword('other@example.com', 'Right-1!');
    renderConfirm();
    expect(passwordField()).toBeInTheDocument();
  });

  it('stays for a wrong code', async () => {
    rememberSignUpPassword(EMAIL, 'Right-1!');
    renderConfirm({
      confirmSignUp: vi.fn().mockRejectedValue(new AuthError('CODE_MISMATCH', 'native')),
    });
    await submit();
    await screen.findByText(/code you entered is incorrect/i);
    expect(signUpPasswordFor(EMAIL)).toBe('Right-1!');
  });

  it('is forgotten when it proves wrong, and the field appears', async () => {
    rememberSignUpPassword(EMAIL, 'Right-1!');
    renderConfirm({
      signIn: vi.fn().mockRejectedValue(new AuthError('INVALID_CREDENTIALS', 'native')),
    });
    await submit();
    expect(await screen.findByLabelText(/^Password/)).toBeInTheDocument();
    expect(signUpPasswordFor(EMAIL)).toBeNull();
  });
});
