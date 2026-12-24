import { useBranding } from "../../branding/BrandingProvider";
import { BrandMark } from "../../components/BrandMark";
import { LegalFooter } from "../../components/LegalFooter";
import { useTranslation } from "../../i18n/I18nProvider";
import styles from "./LoginScreen.module.css";

/**
 * Where the QR code of "Add a phone" leads if it is read with the phone's camera and
 * not with the app: it says so, and nothing else.
 *
 * The code in the address is a secret. It is taken out of the address before anything
 * is drawn (takePairAddress), and never read: only the app may use it.
 */
export function PairScreen(): React.JSX.Element {
  const { t } = useTranslation();
  const branding = useBranding();
  return (
    <div className={styles.layout}>
      <main className={styles.formSide} id="main">
        <div className={styles.formCard}>
          <div className={styles.compactBrand}>
            <BrandMark branding={branding} size="sm" />
          </div>
          <header className={styles.header}>
            <h1 className={styles.heading}>{t("pair.pageTitle")}</h1>
            <p className={styles.subheading}>{t("pair.pageBody")}</p>
          </header>
          <p>
            <a href="/">{t("pair.pageMail")}</a>
          </p>
          <LegalFooter placement="login" />
        </div>
      </main>
    </div>
  );
}
