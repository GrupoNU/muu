/**
 * Whether the app was opened at the address a QR code says, taking the code out of the
 * address if it was: what stays there ends up in the history, in a synced tab, or in
 * whatever the person copies.
 */
export function takePairAddress(win: Pick<Window, "location" | "history"> = window): boolean {
  if (win.location.pathname !== "/pair") return false;
  if (win.location.hash !== "" || win.location.search !== "") win.history.replaceState(null, "", "/pair");
  return true;
}
