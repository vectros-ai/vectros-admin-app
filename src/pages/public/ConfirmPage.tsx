// ---------------------------------------------------------------------------
// ConfirmPage — post-signup email verification.
//
// The user lands here after AcceptPage (or any other signup flow) redirected
// them with `?email=<email>`, or from the confirmation e-mail, whose link also
// carries `&code=<code>`. They enter the verification code Cognito sent
// to that email and the password they signed up with. We sign in first: the
// answer CONFIRMATION_REQUIRED means the password is right and the account is
// waiting for its code, and only then do we call confirmSignUp(). On success
// we navigate to /login. The password is not asked for when it was typed on
// AcceptPage in this tab (see auth/signUpPassword.ts).
//
// For invite-acceptance flows specifically: the `?t=<token>` query param is
// preserved from AcceptPage's redirect for breadcrumb purposes — Cognito's
// PostConfirmation Lambda is the one that consumes the invite token
// server-side (it reads the `custom:invite_token` Cognito user attribute
// that was set during signUp, not from URL state). The URL token is just
// here so a refresh of /confirm doesn't lose the chain.
//
// State machine:
//
//   form  ──signIn()→ CONFIRMATION_REQUIRED ──→ confirmSignUp()
//         ──signIn()→ wrong password    ──→ inline error, not confirmed
//         ──signIn()→ COMPLETE          ──→ navigate / (confirmed earlier)
//         ──signIn()→ COMPLETE, but the user could not be read ──→ AccountNotLoaded
//         ──signIn()→ any other step    ──→ navigate /login
//         ──confirmSignUp()→ success    ──→ navigate /login
//         ──confirmSignUp()→ AuthError  ──→ inline error
//         ──resendSignUpCode() success  ──→ transient "code sent" banner
//         ──resendSignUpCode() error    ──→ inline error
//
// Like every other page in this app, ConfirmPage is auth-provider-agnostic.
// ---------------------------------------------------------------------------

import { useState } from 'react';
import type { FormEvent } from 'react';
import { Link as RouterLink, useNavigate, useSearchParams } from 'react-router';
import { Alert, Box, Link, Stack, TextField, Typography } from '@mui/material';

import { FormattedMessage, useIntl } from 'react-intl';

import { AuthError, authErrorToMessage, isAuthError, useAuth } from '../../auth';
import { forgetSignUpPassword, signUpPasswordFor } from '../../auth/signUpPassword';
import { AccountNotLoaded, AuthCard, PasswordField } from '@vectros-ai/react';
import { SubmitButton } from '@vectros-ai/react';
import { BRAND } from '../../brand';

/**
 * Loose email-shape check. Not RFC-complete — just enough to reject a bogus
 * `?email=notanemail` so we render the error state instead of echoing the
 * literal junk into the subtitle. React already escapes
 * XSS; this is a UX guard.
 */
function isLikelyEmail(value: string): boolean {
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value);
}

/** Too many attempts arrives under the wrong-password code; the password may still be right. */
function isTooManyAttempts(err: AuthError): boolean {
  return /attempts exceeded/i.test(err.message);
}

/** Error variant — shown when ?email is missing or malformed in the URL. */
function ErrorState(): React.JSX.Element {
  const intl = useIntl();
  return (
    <AuthCard
      brandName={BRAND.productName}
      title={intl.formatMessage({ id: 'confirm.noEmailTitle' })}
      footer={
        <Link component={RouterLink} to="/login" variant="body2">
          <FormattedMessage id="confirm.backToSignIn" />
        </Link>
      }
    >
      <Typography variant="body1">
        <FormattedMessage id="confirm.noEmailBody" />
      </Typography>
    </AuthCard>
  );
}

export function ConfirmPage(): React.JSX.Element {
  const [searchParams] = useSearchParams();
  const email = searchParams.get('email');
  const navigate = useNavigate();
  const { user, signIn, signOut, confirmSignUp, resendSignUpCode } = useAuth();
  const intl = useIntl();

  // The confirmation e-mail links here with the code; it is filled in, and nothing is sent until the form is submitted.
  const [code, setCode] = useState(() => searchParams.get('code') ?? '');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [resendSuccess, setResendSuccess] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [resending, setResending] = useState(false);
  const [accountRead, setAccountRead] = useState<'FAILED' | 'SIGNED_OUT' | null>(null);

  // Page cannot proceed without a well-formed email — render bail-out.
  if (!email || !isLikelyEmail(email)) {
    return <ErrorState />;
  }

  if (accountRead) {
    return (
      <AccountNotLoaded
        brandName={BRAND.productName}
        accountRead={accountRead}
        onLoaded={() => navigate('/')}
        onBack={() => navigate('/login')}
      />
    );
  }

  const keptPassword = signUpPasswordFor(email);

  const handleSubmit = async (e: FormEvent<HTMLFormElement>): Promise<void> => {
    e.preventDefault();
    setError(null);
    setResendSuccess(null);
    const proof = keptPassword ?? password;
    if (!proof) {
      setError(intl.formatMessage({ id: 'confirm.passwordMissing' }));
      return;
    }
    setSubmitting(true);
    try {
      // A session still open here belongs to another sign-in, and would refuse this one.
      if (user) await signOut();
      let result;
      try {
        result = await signIn({ email, password: proof });
      } catch (err) {
        if (!isAuthError(err) || err.code !== 'INVALID_CREDENTIALS') throw err;
        if (isTooManyAttempts(err)) throw new AuthError('LIMIT_EXCEEDED', err.message);
        forgetSignUpPassword();
        setPassword('');
        setError(intl.formatMessage({ id: 'confirm.passwordWrong' }));
        return;
      }
      if (result.kind !== 'CONFIRMATION_REQUIRED') {
        forgetSignUpPassword();
        if (result.kind === 'COMPLETE' && result.accountRead) {
          setAccountRead(result.accountRead);
          return;
        }
        navigate(result.kind === 'COMPLETE' ? '/' : '/login');
        return;
      }
      await confirmSignUp({ email, code: code.trim() });
      forgetSignUpPassword();
      // Confirmation succeeded. Cognito's PostConfirmation Lambda has now
      // fired server-side (where the invite-activation logic runs).
      // The user is NOT auto-signed-in by Cognito after confirmSignUp —
      // they must sign in next.
      navigate('/login');
    } catch (err) {
      setError(authErrorToMessage(intl, err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleResend = async (): Promise<void> => {
    // Guard the click directly. MUI's <Link component="button"> forwards
    // `disabled` to the native <button>, but a disabled button still won't
    // get pointer events in jsdom-style synthetic dispatch — so we also bail
    // here defensively to guarantee a double-click while a resend (or a
    // submit) is in flight can't fire a second request.
    if (resending || submitting) return;
    setError(null);
    setResendSuccess(null);
    setResending(true);
    try {
      await resendSignUpCode({ email });
      setResendSuccess(intl.formatMessage({ id: 'confirm.resentSuccess' }, { email }));
    } catch (err) {
      setError(authErrorToMessage(intl, err));
    } finally {
      setResending(false);
    }
  };

  const codeLabel = intl.formatMessage({ id: 'confirm.codeLabel' });
  return (
    <AuthCard
      brandName={BRAND.productName}
      title={intl.formatMessage({ id: 'confirm.title' })}
      subtitle={intl.formatMessage({ id: 'confirm.subtitle' }, { email })}
      footer={
        <Link component={RouterLink} to="/login" variant="body2">
          <FormattedMessage id="confirm.backToSignIn" />
        </Link>
      }
    >
      <form onSubmit={handleSubmit} noValidate>
        <Stack spacing={2}>
          {error && (
            <Alert severity="error" role="alert">
              {error}
            </Alert>
          )}
          {resendSuccess && (
            <Alert severity="success" role="status">
              {resendSuccess}
            </Alert>
          )}
          <TextField
            label={codeLabel}
            // MUI v7 — `slotProps.htmlInput` is the v7-idiomatic way to
            // pass native-input HTML attributes (vs v5's `inputProps`).
            slotProps={{
              htmlInput: {
                inputMode: 'numeric',
                pattern: '[0-9]*',
                autoComplete: 'one-time-code',
                'aria-label': codeLabel,
              },
            }}
            // The user just clicked the link in their email and is expecting
            // to enter a code immediately — focusing the field is the right UX.
            // eslint-disable-next-line jsx-a11y/no-autofocus
            autoFocus
            required
            fullWidth
            value={code}
            onChange={(e) => setCode(e.target.value)}
            disabled={submitting}
          />
          {keptPassword === null && (
            <PasswordField
              label={intl.formatMessage({ id: 'confirm.passwordLabel' })}
              helperText={intl.formatMessage({ id: 'confirm.passwordHelp' })}
              autoComplete="current-password"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              disabled={submitting}
            />
          )}
          <SubmitButton
            type="submit"
            variant="contained"
            size="large"
            fullWidth
            pending={submitting}
            disabled={!code.trim()}
          >
            <FormattedMessage id={submitting ? 'confirm.submitting' : 'confirm.submit'} />
          </SubmitButton>
          <Box
            sx={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 1,
              flexWrap: 'wrap',
            }}
          >
            <Typography variant="body2" color="text.secondary">
              <FormattedMessage id="confirm.resendPrompt" />
            </Typography>
            <Link
              component="button"
              type="button"
              variant="body2"
              onClick={() => void handleResend()}
              disabled={resending || submitting}
              aria-disabled={resending || submitting || undefined}
              aria-busy={resending || undefined}
              sx={{ cursor: 'pointer' }}
            >
              <FormattedMessage id={resending ? 'confirm.resending' : 'confirm.resendButton'} />
            </Link>
          </Box>
        </Stack>
      </form>
    </AuthCard>
  );
}
