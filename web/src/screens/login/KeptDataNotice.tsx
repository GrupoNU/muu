import { useState } from "react";

import { useConfirm } from "../../components/useConfirm";
import { useTranslation } from "../../i18n/I18nProvider";
import { eraseKeptData, hasKeptData, keptUnsentCount } from "../../offline/keptData";
import styles from "./LoginScreen.module.css";

/**
 * Says that this browser still holds the last session's mail, and offers to
 * erase it.
 *
 * It appears only after a refused app password (`offline/keptData.ts`). The
 * person it belongs to signs in again and it is gone; anyone else presses "Not
 * me". Erasing asks first, and says how many unsent messages go with it: that
 * is the one part nobody can get back.
 */
export function KeptDataNotice(): React.JSX.Element {
  const { t, format } = useTranslation();
  const { confirm, dialog } = useConfirm();
  const [phase, setPhase] = useState<"kept" | "erased" | "failed" | "none">(() =>
    hasKeptData() ? "kept" : "none",
  );

  async function erase(): Promise<void> {
    const unsent = await keptUnsentCount();
    const agreed = await confirm({
      title: t("login.kept.title"),
      message:
        unsent === undefined ? t("login.kept.confirmUnknown") : format("login.kept.confirm", unsent),
      confirmLabel: t("login.kept.erase"),
      destructive: true,
    });
    if (agreed) setPhase((await eraseKeptData()) ? "erased" : "failed");
  }

  const offered = phase === "kept" || phase === "failed";
  return (
    <>
      {offered && (
        <div className={styles.kept}>
          <span>{t("login.kept.text")}</span>
          <button type="button" className={styles.keptButton} onClick={() => void erase()}>
            {t("login.kept.notMe")}
          </button>
        </div>
      )}
      {/* Always mounted: a live region added together with its text is often not announced. */}
      <p className={phase === "kept" || phase === "none" ? "visually-hidden" : styles.help} role="status">
        {phase === "erased" ? t("login.kept.erased") : phase === "failed" ? t("login.kept.failed") : ""}
      </p>
      {dialog}
    </>
  );
}
