import { useFocusEffect } from "expo-router";
import { useCallback, useEffect, useRef } from "react";

import { nativeKeys } from "../../modules/muu-keys";
import { useMail } from "../mail/MailProvider";
import { Keys, type Doing, type Listener } from "./keys";

/** One for the app: only one screen is in front. */
export const keys = new Keys();
nativeKeys?.addListener("onKey", (key) => {
  keys.press(key);
});

/** Answers the keys while this screen is in front. */
export function useKeys(doing: Doing, writing?: Listener["writing"]): void {
  const enabled = useMail(({ active, mail }) => (active === undefined ? undefined : mail[active]?.shortcuts)) ?? true;
  const now = useRef({ doing, writing });
  useEffect(() => {
    now.current = { doing, writing };
  });
  useFocusEffect(
    useCallback(
      () =>
        keys.listen({
          // As they are when the key is pressed.
          get doing() {
            return now.current.doing;
          },
          get writing() {
            return now.current.writing;
          },
          enabled,
        }),
      [enabled],
    ),
  );
}
