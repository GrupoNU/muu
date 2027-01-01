import { render } from "@testing-library/react-native";
import type { ReactElement } from "react";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { SafeAreaProvider } from "react-native-safe-area-context";

import type { SignIns } from "../accounts/signIns";
import { DraftFiles } from "../compose/draftFiles";
import { MemoryWriting } from "../compose/memoryWriting";
import { demoConnections } from "../demo/connections";
import { MailProvider } from "../mail/MailProvider";
import type { MailFiles } from "../reader/files";
import { PhoneSettingsStore } from "../settings/phoneSettings";
import { inMemory, RecentSearches } from "../settings/recentSearches";
import { MailStore } from "../state/mailStore";
import { MemoryFiles } from "./files";

/** A store already open on the invented mail, with a few older messages. */
export async function openStore(olderCount = 3): Promise<MailStore> {
  const store = new MailStore();
  await store.start(demoConnections(Date.now(), olderCount));
  return store;
}

/** Renders inside everything the real root layout provides. Without `drafts`, as in the app: those of `signIns`, that are still there when the screens are not. */
export function renderWith(
  store: MailStore | undefined,
  element: ReactElement,
  signIns?: SignIns,
  files: MailFiles = new MemoryFiles(),
  drafts: DraftFiles | null = new DraftFiles(new MemoryWriting()),
  searches: RecentSearches = new RecentSearches(inMemory()),
): ReturnType<typeof render> {
  return render(
    <SafeAreaProvider
      initialMetrics={{
        frame: { x: 0, y: 0, width: 412, height: 892 },
        insets: { top: 48, right: 0, bottom: 24, left: 0 },
      }}
    >
      <GestureHandlerRootView>
        <MailProvider searches={searches} files={files} {...(drafts && { drafts })} settings={new PhoneSettingsStore({ read: () => null, write: () => undefined })} {...(store && { store })} {...(signIns && { signIns })}>
            {element}</MailProvider>
      </GestureHandlerRootView>
    </SafeAreaProvider>,
  );
}
