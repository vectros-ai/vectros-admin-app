// ---------------------------------------------------------------------------
// A sign-in that is accepted while the account cannot be read, on the real pages
// with the real Cognito provider. Only the identity-provider library is replaced,
// by a small session that a refused refresh or a sign-out deletes.
// ---------------------------------------------------------------------------

import { render, screen, waitFor } from '@testing-library/react';
import { StrictMode } from 'react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Link, MemoryRouter, Route, Routes, useLocation } from 'react-router';

vi.mock('aws-amplify/auth', () => ({
  confirmResetPassword: vi.fn(),
  confirmSignIn: vi.fn(),
  confirmSignUp: vi.fn(),
  fetchAuthSession: vi.fn(),
  fetchMFAPreference: vi.fn(),
  fetchUserAttributes: vi.fn(),
  getCurrentUser: vi.fn(),
  resendSignUpCode: vi.fn(),
  resetPassword: vi.fn(),
  setUpTOTP: vi.fn(),
  signIn: vi.fn(),
  signOut: vi.fn(),
  signUp: vi.fn(),
  updateMFAPreference: vi.fn(),
  updatePassword: vi.fn(),
  verifyTOTPSetup: vi.fn(),
}));

import * as amplify from 'aws-amplify/auth';

import { RequireAuth } from '@vectros-ai/react';
import { CognitoAuthProvider } from '@vectros-ai/react/providers/cognito';
import { AuthProvider, useAuth } from './auth';
import { ConfirmPage } from './pages/public/ConfirmPage';
import { LoginPage } from './pages/public/LoginPage';
import { TestIntlProvider } from './test/intl';

const named = (name: string): Error => Object.assign(new Error(name), { name });
const DONE = { isSignedIn: true, nextStep: { signInStep: 'DONE' } };
const CODE = { isSignedIn: false, nextStep: { signInStep: 'CONFIRM_SIGN_IN_WITH_TOTP_CODE' } };

let session: boolean;
/** What reading the account does; undefined reads it. */
let readFailure: string | undefined;

beforeEach(() => {
  session = false;
  readFailure = undefined;
  vi.mocked(amplify.getCurrentUser).mockImplementation(async () => {
    if (!session) throw named('UserUnAuthenticatedException');
    return { userId: 'sub-1', username: 'sub-1' };
  });
  vi.mocked(amplify.fetchUserAttributes).mockImplementation(async () => {
    if (readFailure === 'refused refresh') session = false;
    if (!session) throw named('UserUnAuthenticatedException');
    if (readFailure) throw named(readFailure);
    return { sub: 'sub-1', email: 'alice@example.com' };
  });
  vi.mocked(amplify.signIn).mockImplementation(async () => {
    if (session) throw named('UserAlreadyAuthenticatedException');
    session = true;
    return DONE as never;
  });
  vi.mocked(amplify.confirmSignIn).mockImplementation(async () => {
    session = true;
    return DONE as never;
  });
  vi.mocked(amplify.signOut).mockImplementation(async () => {
    session = false;
  });
});

afterEach(() => vi.clearAllMocks());

function Home(): React.JSX.Element {
  return <div>home of {useAuth().user?.email}</div>;
}

function Deep(): React.JSX.Element {
  const { pathname, search, hash } = useLocation();
  return <div>opened {pathname + search + hash}</div>;
}

function open(path = '/login'): void {
  const provider = new CognitoAuthProvider({ developerApiBase: 'https://api.test', productName: 'Test' });
  render(
    <StrictMode>
    <TestIntlProvider>
      <MemoryRouter initialEntries={[path]}>
        <AuthProvider provider={provider}>
          <Link to="/away">leave</Link>
          <Routes>
            <Route path="/away" element={<Link to="/login">come back</Link>} />
            <Route path="/login" element={<LoginPage />} />
            <Route path="/confirm" element={<ConfirmPage />} />
            <Route path="/deep" element={<RequireAuth><Deep /></RequireAuth>} />
            <Route path="/" element={<RequireAuth><Home /></RequireAuth>} />
          </Routes>
        </AuthProvider>
      </MemoryRouter>
    </TestIntlProvider>
    </StrictMode>,
  );
}

async function signIn(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  await user.type(await screen.findByLabelText(/email address/i), 'alice@example.com');
  await user.type(screen.getByLabelText(/^password/i), 'Right-1!');
  await user.click(screen.getByRole('button', { name: 'Sign in' }));
}

const tryAgain = () => screen.findByRole('button', { name: 'Try again' });
const back = () => screen.findByRole('button', { name: 'Back to sign in' });

describe('an accepted sign-in whose account read fails', () => {
  it.each(['NetworkError', 'TooManyRequestsException', 'InternalErrorException'])(
    '%s: says so, and "Try again" repeats only the read',
    async (failure) => {
      const user = userEvent.setup();
      readFailure = failure;
      open();
      await signIn(user);

      const retry = await tryAgain();
      expect(screen.getByRole('alert')).not.toBeEmptyDOMElement();
      expect(screen.queryByLabelText(/^password/i)).not.toBeInTheDocument();
      readFailure = undefined;
      await user.click(retry);

      expect(await screen.findByText('home of alice@example.com')).toBeInTheDocument();
      expect(amplify.signIn).toHaveBeenCalledTimes(1);
      expect(amplify.signOut).not.toHaveBeenCalled();
    },
  );

  it('says so again when the person leaves the sign-in page and comes back', async () => {
    const user = userEvent.setup();
    readFailure = 'NetworkError';
    open();
    await signIn(user);
    await tryAgain();
    await user.click(screen.getByRole('link', { name: 'leave' }));
    await user.click(await screen.findByRole('link', { name: 'come back' }));
    expect(await tryAgain()).toBeInTheDocument();
  });

  it('a refused refresh offers only the way back, and the next sign-in works', async () => {
    const user = userEvent.setup();
    readFailure = 'refused refresh';
    open();
    await signIn(user);

    const toForm = await back();
    expect(screen.getByRole('alert')).toHaveTextContent('Your sign-in has expired. Go back and sign in again.');
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
    readFailure = undefined;
    await user.click(toForm);
    await user.type(await screen.findByLabelText(/^password/i), 'Right-1!');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));

    expect(await screen.findByText('home of alice@example.com')).toBeInTheDocument();
  });

  it('a refresh refused during "Try again" takes that button away', async () => {
    const user = userEvent.setup();
    readFailure = 'NetworkError';
    open();
    await signIn(user);
    const retry = await tryAgain();
    readFailure = 'refused refresh';
    await user.click(retry);

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Your sign-in has expired.'));
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
  });

  it('says so after the verification code too', async () => {
    const user = userEvent.setup();
    vi.mocked(amplify.signIn).mockResolvedValue(CODE as never);
    readFailure = 'NetworkError';
    open();
    await signIn(user);
    await user.type(await screen.findByLabelText(/^verification code/i), '123456');
    await user.click(screen.getByRole('button', { name: 'Verify' }));

    expect(await tryAgain()).toBeInTheDocument();
  });

  it('says so on the confirm page, for an account confirmed earlier', async () => {
    const user = userEvent.setup();
    readFailure = 'NetworkError';
    open('/confirm?email=alice@example.com&code=123456');
    await user.type(await screen.findByLabelText(/^password/i), 'Right-1!');
    await user.click(screen.getByRole('button', { name: /confirm|verify/i }));
    const retry = await tryAgain();
    readFailure = undefined;
    await user.click(retry);

    expect(await screen.findByText('home of alice@example.com')).toBeInTheDocument();
    expect(amplify.signIn).toHaveBeenCalledTimes(1);
  });

  it('a sign-out that is still running does not end the next sign-in', async () => {
    const user = userEvent.setup();
    readFailure = 'NetworkError';
    open();
    await signIn(user);
    let answer!: () => void;
    vi.mocked(amplify.signOut).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          answer = () => {
            session = false;
            resolve();
          };
        }),
    );
    await user.click(await back());
    // The form does not wait for the answer for longer than a few seconds.
    const password = await screen.findByLabelText(/^password/i, {}, { timeout: 5000 });
    readFailure = undefined;
    await user.type(password, 'Right-1!');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(amplify.signIn).toHaveBeenCalledTimes(1);
    answer();

    expect(await screen.findByText('home of alice@example.com', {}, { timeout: 5000 })).toBeInTheDocument();
    expect(session).toBe(true);
  }, 15_000);

  it('someone who is not signed in gets the form, without a message', async () => {
    open('/');
    expect(await screen.findByLabelText(/^password/i)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  }, 15_000);

  it('a wrong password keeps its message', async () => {
    const user = userEvent.setup();
    vi.mocked(amplify.signIn).mockRejectedValue(named('NotAuthorizedException'));
    open();
    await signIn(user);
    expect(await screen.findByRole('alert')).toHaveTextContent('The email or password you entered is incorrect.');
    expect(screen.getByLabelText(/^password/i)).toBeInTheDocument();
  });
});

describe('opening a page while signed in, when the account read fails', () => {
  it.each(['NetworkError', 'TooManyRequestsException', 'InternalErrorException'])(
    '%s: says so, and "Try again" leads to the page that was opened',
    async (failure) => {
      const user = userEvent.setup();
      session = true;
      readFailure = failure;
      open('/deep?tab=2#row-3');
      const retry = await tryAgain();
      expect(screen.getByRole('alert')).not.toBeEmptyDOMElement();
      expect(screen.queryByLabelText(/^password/i)).not.toBeInTheDocument();
      readFailure = undefined;
      await user.click(retry);

      expect(await screen.findByText('opened /deep?tab=2#row-3')).toBeInTheDocument();
      expect(amplify.signIn).not.toHaveBeenCalled();
    },
  );

  it('the way back shows the form and keeps it, also when the sign-out is answered late', async () => {
    const user = userEvent.setup();
    session = true;
    readFailure = 'NetworkError';
    open('/deep');
    let answer!: () => void;
    vi.mocked(amplify.signOut).mockImplementationOnce(() => new Promise<void>((resolve) => (answer = resolve)));
    await user.click(await back());
    await user.type(await screen.findByLabelText(/^password/i, {}, { timeout: 5000 }), 'Right-1!');
    session = false;
    answer();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.getByLabelText(/^password/i)).toHaveValue('Right-1!');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  }, 15_000);

  it.each(['refused refresh', 'NotAuthorizedException'])('%s: gets the plain form', async (failure) => {
    session = true;
    readFailure = failure;
    open('/deep');
    expect(await screen.findByLabelText(/^password/i)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
  });
});
