import { useRouter } from "expo-router";
import { useEffect, useState } from "react";

import { useStrings } from "../i18n/useStrings";
import { useKept, useOwnDrafts } from "../mail/MailProvider";
import { Banner } from "../mail/notices";

/** Above the list: what somebody was writing that is on this phone and is not among the drafts. */
export function KeptBanner() {
  const { t, format } = useStrings();
  const router = useRouter();
  const own = useOwnDrafts();
  const { apart, shut, isLost } = useKept();
  const [seen, setSeen] = useState(false);
  // Its days count from when the person it belongs to was told, who may come after others.
  const seenBy = apart.map(({ name, access }) => `${name} ${access}`).join();
  useEffect(() => {
    if (seenBy !== "") void own?.told();
  }, [own, seenBy]);

  const why = [...shut.values()];
  const [first] = apart;
  const address = first?.address;
  const canSee = apart.some(({ access, isDamaged }) => access === "open" && isDamaged !== true);
  const damaged = apart.some(({ isDamaged }) => isDamaged);
  return (
    <>
      {why.length > 0 && (
        <Banner
          icon="draft"
          title={t("phone.kept.shut")}
          body={t(why.includes("newer") ? "phone.kept.newer" : why.includes("failed") ? "phone.kept.failed" : "phone.kept.locked")}
        />
      )}
      {damaged && (
        <Banner
          icon="error"
          title={t("phone.kept.damaged")}
          body={t("phone.kept.damagedBody")}
          onPress={() => {
            router.push("/settings/apart");
          }}
        />
      )}
      {first !== undefined && (canSee || !damaged) && (
        <Banner
          icon="draft"
          title={canSee ? t("phone.kept.title") : address === undefined ? t("phone.kept.titleOther") : format("phone.kept.titleOf", address)}
          body={t(canSee ? "phone.kept.see" : first.access === "signIn" ? "phone.kept.signIn" : first.access === "waiting" ? "phone.kept.waiting" : "phone.kept.lost")}
          onPress={() => {
            router.push("/settings/apart");
          }}
        />
      )}
      {isLost && !seen && (
        <Banner
          icon="error"
          title={t("phone.kept.gone")}
          body={t("phone.kept.goneBody")}
          onPress={() => {
            setSeen(true);
          }}
        />
      )}
    </>
  );
}
