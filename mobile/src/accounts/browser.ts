import * as Linking from "expo-linking";
import * as WebBrowser from "expo-web-browser";
import { AppState, Platform } from "react-native";

import { pageAddress } from "../net/wire";
import { NO_BROWSER } from "./signIns";

/** The address that brings the browser back may come a moment after the app does. */
const GRACE_MS = 1500;

/**
 * The server's page in the system's browser sheet: never inside the app, which
 * could then read what is typed there.
 *
 * On iOS the sheet is private: it needs no cookies, and it spares the person a
 * system question. On Android the page is a Custom Tab, or the browser itself.
 */
export async function openPage(address: string, redirectUri: string): Promise<string | undefined> {
  const url = pageAddress(address);
  if (Platform.OS === "ios") {
    const result = await WebBrowser.openAuthSessionAsync(url, redirectUri, { preferEphemeralSession: true });
    return result.type === "success" ? result.url : undefined;
  }
  const subscriptions: { remove: () => void }[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<string | undefined>((resolve, reject) => {
      let away = false;
      subscriptions.push(
        Linking.addEventListener("url", (event) => {
          if (event.url.startsWith(redirectUri)) resolve(event.url);
        }),
        AppState.addEventListener("change", (state) => {
          clearTimeout(timer);
          if (state !== "active") away = true;
          // Back without an answer: the person closed the page.
          else if (away) timer = setTimeout(() => { resolve(undefined); }, GRACE_MS);
        }),
      );
      WebBrowser.openBrowserAsync(url, { showTitle: true }).catch(() => {
        reject(Object.assign(new Error("no browser could be opened"), { code: NO_BROWSER }));
      });
    });
  } finally {
    clearTimeout(timer);
    for (const subscription of subscriptions) subscription.remove();
  }
}
