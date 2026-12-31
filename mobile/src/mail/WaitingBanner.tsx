import { Alert } from "react-native";

import { useStrings } from "../i18n/useStrings";
import type { AccountKey } from "../state/accounts";
import { useMail, useMailStore } from "./MailProvider";
import { Banner } from "./notices";

/** Above the list: what was done here and its server does not have, for one account or for all of them. */
export function WaitingBanner({ account }: { readonly account: AccountKey | undefined }) {
  const { t, format, region } = useStrings();
  const store = useMailStore();
  const waiting = useMail((state) => state.waiting);
  const mine = Object.entries(waiting).filter(([key]) => account === undefined || key === account) as [AccountKey, (typeof waiting)[AccountKey]][];
  const count = mine.reduce((sum, [, status]) => sum + status.waiting, 0);
  const isOffline = mine.every(([, status]) => status.waiting === 0 || status.trouble === "network");
  return (
    <>
      {count > 0 && <Banner icon="schedule" title={format("phone.waiting", count)} body={t(isOffline ? "phone.waitingOffline" : "phone.waitingBody")} />}
      {mine.map(([key, { held }]) => {
        if (held === undefined) return undefined;
        const since = new Intl.DateTimeFormat(region, { day: "numeric", month: "long" }).format(held.since);
        const title = format("phone.held", held.messages, since);
        return (
          <Banner
            key={key}
            icon="history"
            title={title}
            body={t("phone.heldBody")}
            onPress={() => {
              Alert.alert(title, t("phone.heldAsk"), [
                { text: t("phone.cancel"), style: "cancel" },
                { text: t("phone.heldDrop"), onPress: () => void store.settleHeld(key, false) },
                { text: t("phone.heldDo"), onPress: () => void store.settleHeld(key, true) },
              ]);
            }}
          />
        );
      })}
    </>
  );
}
