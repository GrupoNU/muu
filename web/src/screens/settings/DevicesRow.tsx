import { useId, useState } from "react";

import { formatFullDate, formatListDate, machineDate } from "@muu/core/mail/format";
import { openDevices, wipedDevices, type DeviceSession } from "@muu/core/signin/devices";

import { ConfirmDialog } from "../../components/ModalDialog";
import { useTranslation } from "../../i18n/I18nProvider";
import styles from "./DevicesRow.module.css";
import type { DevicesState } from "./useDevices";

/**
 * "Your devices" (docs/specs/L2-device-sessions.md §5.15).
 *
 * The names are what each app said about itself, and nobody checked them: they are
 * text, and never decide anything.
 *
 * Of an order to erase, this says that it was delivered, or that the device has
 * not connected yet. Never that the mail was erased: nobody here can know.
 */
export function DevicesRow({ state, devices, reload, close }: DevicesState): React.JSX.Element {
  const { t, format, locale } = useTranslation();
  const wipeId = useId();
  /** What is being asked about: one device, or all of them. */
  const [asking, setAsking] = useState<DeviceSession | "all" | undefined>(undefined);
  const [wipe, setWipe] = useState(true);
  const [isBusy, setIsBusy] = useState(false);
  const [outcome, setOutcome] = useState<
    "devices.closed" | "devices.closedNotWiped" | "devices.closeFailed" | undefined
  >(undefined);

  if (state === "failed") {
    return (
      <div className={styles.wrap}>
        <p className={styles.error} role="alert">
          {t("devices.loadFailed")}
        </p>
        <button type="button" className={styles.button} onClick={reload}>
          {t("devices.retry")}
        </button>
      </div>
    );
  }
  if (devices === undefined) return <span className={styles.hint}>{t("app.loading")}</span>;
  if (!devices.canManage) return <p className={styles.hint}>{t("devices.needPassword")}</p>;

  const open = openDevices(devices);
  const wiped = wipedDevices(devices);
  const nameOf = (d: DeviceSession): string => d.deviceName || t("devices.unnamed");
  const when = (iso: string): string => formatListDate(iso, locale);

  const ask = (what: DeviceSession | "all"): void => {
    // Ticked every time it is opened: a phone that is closed from here is usually
    // one that is not at hand.
    setWipe(true);
    setOutcome(undefined);
    setAsking(what);
  };

  const confirm = async (): Promise<void> => {
    if (asking === undefined || isBusy) return;
    const asked = wipe && devices.canWipe;
    setAsking(undefined);
    setIsBusy(true);
    const closed = await close(asking === "all" ? undefined : asking.id, asked);
    setIsBusy(false);
    setOutcome(
      closed === undefined
        ? "devices.closeFailed"
        : asked && !closed.wipe
          ? "devices.closedNotWiped"
          : "devices.closed",
    );
  };

  return (
    <div className={styles.wrap}>
      {asking !== undefined && (
        <ConfirmDialog
          isOpen
          title={asking === "all" ? t("devices.closeAllTitle") : format("devices.closeTitle", nameOf(asking))}
          message={t("devices.closeMessage")}
          confirmLabel={t("devices.close")}
          onConfirm={() => {
            void confirm();
          }}
          onCancel={() => {
            setAsking(undefined);
          }}
        >
          {devices.canWipe ? (
            <div className={styles.choice}>
              <input
                type="checkbox"
                id={wipeId}
                checked={wipe}
                aria-describedby={wipe ? `${wipeId}-note` : undefined}
                onChange={(event) => {
                  setWipe(event.target.checked);
                }}
              />
              <div>
                <label htmlFor={wipeId}>{t(asking === "all" ? "devices.wipeAll" : "devices.wipe")}</label>
                {wipe && (
                  <p className={styles.hint} id={`${wipeId}-note`}>
                    {t("devices.wipeNote")}
                  </p>
                )}
              </div>
            </div>
          ) : (
            <p className={styles.hint}>{t("devices.cannotWipe")}</p>
          )}
        </ConfirmDialog>
      )}

      {open.length === 0 ? (
        <p className={styles.hint}>{t("devices.none")}</p>
      ) : (
        <ul className={styles.list} aria-label={t("devices.label")}>
          {open.map((d) => (
            <li key={d.id} className={styles.item}>
              <PhoneIcon />
              <div className={styles.text}>
                <span className={styles.name}>{nameOf(d)}</span>
                <span className={styles.hint}>
                  <time
                    dateTime={machineDate(d.lastSeenAt ?? d.createdAt)}
                    title={formatFullDate(d.lastSeenAt ?? d.createdAt, locale)}
                  >
                    {d.current
                      ? t("devices.current")
                      : d.lastSeenAt === undefined
                        ? format("devices.neverSeen", when(d.createdAt))
                        : format("devices.lastSeen", when(d.lastSeenAt))}
                  </time>
                  {d.clientName !== "" && ` · ${format("devices.app", d.clientName)}`}
                </span>
              </div>
              <button
                type="button"
                className={styles.button}
                disabled={isBusy}
                aria-label={format("devices.closeNamed", nameOf(d))}
                onClick={() => {
                  ask(d);
                }}
              >
                {t("devices.close")}
              </button>
            </li>
          ))}
        </ul>
      )}

      {open.length > 1 && (
        <button
          type="button"
          className={styles.button}
          disabled={isBusy}
          onClick={() => {
            ask("all");
          }}
        >
          {t("devices.closeAll")}
        </button>
      )}

      {/* Always there, so that a screen reader hears it change. */}
      <p className={outcome === "devices.closeFailed" ? styles.error : styles.hint} role="status">
        {outcome !== undefined && t(outcome)}
      </p>

      {wiped.length > 0 && (
        <>
          <h4 className={styles.subtitle}>{t("devices.erasing")}</h4>
          <ul className={styles.list} aria-label={t("devices.erasing")}>
            {wiped.map((d) => (
              <li key={d.id} className={styles.item}>
                <PhoneIcon />
                <div className={styles.text}>
                  <span className={styles.name}>{nameOf(d)}</span>
                  <span className={styles.hint}>
                    {d.wipeSignaledAt === undefined
                      ? t("devices.wipePending")
                      : format("devices.wipeSignaled", formatFullDate(d.wipeSignaledAt, locale))}
                  </span>
                </div>
              </li>
            ))}
          </ul>
        </>
      )}

      {open.length > 0 && devices.canWipe && (
        <div className={styles.lost}>
          <strong>{t("devices.lost")}</strong>
          <p>{t("devices.lostBody")}</p>
        </div>
      )}
    </div>
  );
}

function PhoneIcon(): React.JSX.Element {
  return (
    <svg
      className={styles.icon}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <rect x="7" y="2.5" width="10" height="19" rx="2.5" />
      <path d="M11 18.5h2" />
    </svg>
  );
}
