// ---------------------------------------------------------------------------
// The password of the sign-up just made in this tab, so the confirm page need
// not ask for it again.
//
// Memory only: never storage, the URL, router state or a log. A reload or
// another device does not have it, and the confirm page then asks.
// ---------------------------------------------------------------------------

let kept: { readonly email: string; readonly password: string } | null = null;

export function rememberSignUpPassword(email: string, password: string): void {
  kept = { email: email.toLowerCase(), password };
}

/** The kept password, or null when there is none for this address. */
export function signUpPasswordFor(email: string): string | null {
  return kept?.email === email.toLowerCase() ? kept.password : null;
}

export function forgetSignUpPassword(): void {
  kept = null;
}
