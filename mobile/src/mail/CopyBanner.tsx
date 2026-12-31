import { useStrings } from "../i18n/useStrings";
import type { AccountKey } from "../state/accounts";
import type { CopyTrouble } from "../state/keptMail";
import { useMail, useMailStore } from "./MailProvider";
import { Banner } from "./notices";

const ORDER: readonly CopyTrouble[] = ["failing", "full", "refilling"];

/** Above the list: what is wrong with the mail that the phone keeps, of one account or of all of them. It is of the phone, so it is said once. */
export function CopyBanner({ account }: { readonly account: AccountKey | undefined }) {
  const { t } = useStrings();
  const store = useMailStore();
  const copies = useMail((state) => state.copies);
  const mine = (Object.entries(copies) as [AccountKey, CopyTrouble][]).filter(([key]) => account === undefined || key === account);
  const worst = ORDER.find((one) => mine.some(([, trouble]) => trouble === one));
  if (worst === undefined) return null;
  if (worst !== "failing") return <Banner icon={worst === "full" ? "error" : "refresh"} title={t(`phone.copy.${worst}`)} body={t(`phone.copy.${worst}Body`)} />;
  return (
    <Banner
      icon="error"
      title={t("phone.copy.failing")}
      body={t("phone.copy.failingBody")}
      onPress={() => {
        for (const [key, trouble] of mine) if (trouble === "failing") void store.keepAgain(key).catch(() => undefined);
      }}
    />
  );
}
