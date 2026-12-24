import * as Linking from "expo-linking";
import * as WebBrowser from "expo-web-browser";
import { AppState, Platform } from "react-native";

import { pageAddress } from "../net/wire";
import { NO_BROWSER, NOT_OPENED } from "./signIns";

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
      // The person may have left while the app was getting ready. Android then
      // opens nothing, and says nothing either: coming back has to end the wait.
      let away = AppState.currentState !== "active";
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
      // In the app's own task. In one of its own, which is the default, a page
      // that outlived the app came up again in place of the next one: seen on a
      // phone where Android had closed the app, with another company's page.
      WebBrowser.openBrowserAsync(url, { showTitle: true, createTask: false }).catch((error: unknown) => {
        const { code = "" } = error as { readonly code?: string };
        const none = /MATCHING_ACTIVITY|PREFERRED_PACKAGE/.test(code);
        reject(Object.assign(new Error(`the page could not be opened: ${code}`), { code: none ? NO_BROWSER : NOT_OPENED }));
      });
    });
  } finally {
    clearTimeout(timer);
    for (const subscription of subscriptions) subscription.remove();
  }
}
