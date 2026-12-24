import { APP_ID } from "../build/appInfo";

/**
 * The address the sign-in page comes back to is not a screen: it is read where
 * the sign-in is (MailProvider, accounts/browser.ts), and the router stays where
 * it was. Its code is good once and never becomes part of a route.
 */
export function redirectSystemPath({ path, initial }: { path: string; initial: boolean }): string | null {
  if (path.startsWith(`${APP_ID}:`) || path.includes("/oauth/callback")) return initial ? "/" : null;
  return path;
}
