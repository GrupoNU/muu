import { UNDO_WINDOW_MS } from "@muu/core/mail/undo";
import { useEffect } from "react";
import { AccessibilityInfo } from "react-native";

import { useStrings } from "../i18n/useStrings";
import { useMail, useMailStore } from "./MailProvider";
import { whatFailed, whatWasDone } from "./verbs";

/**
 * Tells a screen reader what the bar says, once, and takes the bar away when its
 * time is over. One for the app, and not in the bar: a screen that comes to the
 * front, or one without a bar, does not give an old offer more time.
 */
export function BarClock() {
  const strings = useStrings();
  const { t } = strings;
  const store = useMailStore();
  const offer = useMail((state) => state.undo);
  const failure = useMail((state) => state.failure);
  const said = offer === undefined ? undefined : offer.reversible ? `${whatWasDone(offer, strings)}. ${t("action.undo")}` : whatWasDone(offer, strings);
  const wrong = failure === undefined ? undefined : whatFailed(failure, strings);

  useStay(offer?.id, said, (id) => { store.dismissUndo(id); });
  useStay(failure?.id, wrong, (id) => { store.dismissFailure(id); });
  return null;
}

function useStay(id: number | undefined, text: string | undefined, dismiss: (id: number) => void): void {
  useEffect(() => {
    if (id === undefined) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let gone = false;
    // The system knows when somebody needs longer to reach a button.
    void AccessibilityInfo.getRecommendedTimeoutMillis(UNDO_WINDOW_MS)
      .catch(() => UNDO_WINDOW_MS)
      .then((delay) => {
        if (!gone) timer = setTimeout(() => { dismiss(id); }, delay);
      });
    if (text !== undefined) AccessibilityInfo.announceForAccessibility(text);
    return () => {
      gone = true;
      clearTimeout(timer);
    };
    // Its text may change when the server answers. Its time, and what was said, do not.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);
}
