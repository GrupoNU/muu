/**
 * No address from outside opens a screen. Any app can start this one with any address,
 * and a route is for the app's own screens to go to.
 *
 * The one the sign-in page comes back to is read where the sign-in is (MailProvider,
 * accounts/browser.ts): its code is good once and never becomes part of a route. What
 * others ask to be written comes by its own door (compose/Arriving.tsx).
 */
export function redirectSystemPath({ initial }: { readonly initial: boolean }): string | null {
  return initial ? "/" : null;
}
