import { useRouter } from "expo-router";
import { useEffect, useRef } from "react";
import { AppState } from "react-native";

import { takeBack } from "../compose/outgoing";
import { useDemo, useMailStore, useNotices, useSignIns, useStage } from "../mail/MailProvider";
import { INBOX } from "../state/view";
import { PATIENCE_MS } from "./acts";
import { until } from "./until";

/** A tap on a notice shows its message, in its account, or the draft that an answer became. It draws nothing. */
export function NoticeTaps() {
  const notices = useNotices();
  const signIns = useSignIns();
  const store = useMailStore();
  const router = useRouter();
  const stage = useStage();
  const { on: isDemo, leave } = useDemo();
  // It is asked for once, and what is under this may change while its account opens.
  const asked = useRef<ReturnType<NonNullable<typeof notices>["opening"]>>(undefined);
  const isLoaded = signIns?.getState().loaded === true && stage === "mail";
  useEffect(() => {
    if (notices === undefined || signIns === undefined || !isLoaded) return undefined;
    let isHere = true;
    const look = async (): Promise<void> => {
      const to = (asked.current = notices.opening() ?? asked.current);
      if (to === undefined) return;
      const { account, email, draft } = to;
      if (isDemo) leave();
      const { signInId } = store.getState().accounts.find(({ key }) => key === account)?.ref ?? {};
      // From the phone or from its server. With neither, the screen says so.
      const isKnown = (): boolean => store.account(account) !== undefined || (signInId !== undefined && store.getState().trouble[signInId] !== undefined);
      await until(isKnown, store.subscribe, PATIENCE_MS);
      const { writing } = notices;
      // Not there any more: somebody sent it or threw it away.
      if (draft !== undefined) await until(() => writing.getState().loaded, writing.subscribe, PATIENCE_MS);
      if (!isHere || asked.current !== to) return;
      asked.current = undefined;
      if (router.canDismiss()) router.dismissAll();
      if (store.getState().active !== account) await store.switchAccount(account);
      else if (email === undefined) await store.show(INBOX);
      const kept = draft === undefined ? undefined : writing.find(draft);
      if (kept !== undefined && kept.discarded !== true) {
        const show = (): void => { router.push({ pathname: "/compose", params: { draft: kept.id } }); };
        if (kept.sending === undefined) show();
        else takeBack(writing, kept.id, show);
      } else if (email !== undefined) router.push({ pathname: "/conversation", params: { account, email } });
    };
    void look();
    const heard = [
      signIns.notices?.addListener("onOpening", () => void look()),
      AppState.addEventListener("change", (state) => {
        if (state === "active") void look();
      }),
    ];
    return () => {
      isHere = false;
      for (const one of heard) one?.remove();
    };
  }, [notices, signIns, store, router, isLoaded, isDemo, leave]);
  return null;
}
