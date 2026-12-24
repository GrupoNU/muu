import { useId, useState } from "react";

import { formatFullDate, formatListDate, machineDate } from "@muu/core/mail/format";
import { closedDevices, openDevices, wipedDevices, type DeviceSession } from "@muu/core/signin/devices";
import type { PairingClient } from "@muu/core/signin/pairing";

import { ConfirmDialog } from "../../components/ModalDialog";
import { useTranslation } from "../../i18n/I18nProvider";
import styles from "./DevicesRow.module.css";
import { PairPhone } from "./PairPhone";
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
export interface DevicesRowProps extends DevicesState {
  /** For adding a phone. The button is there if the server says that it can. */
  readonly pairing?: PairingClient | undefined;
}

export function DevicesRow({ state, devices, reload, close, pairing }: DevicesRowProps): React.JSX.Element {
  const { t, format, locale } = useTranslation();
  const wipeId = useId();
  /** What is being asked about: one device, or all of them. */
  const [asking, setAsking] = useState<DeviceSession | "all" | undefined>(undefined);
  const [wipe, setWipe] = useState(true);
  /** A closed device that is about to be told to erase its mail. */
  const [erasing, setErasing] = useState<DeviceSession | undefined>(undefined);
  const [isBusy, setIsBusy] = useState(false);
  const [isPairing, setIsPairing] = useState(false);
  const [outcome, setOutcome] = useState<
    | "devices.closed"
    | "devices.closedNotWiped"
    | "devices.closeFailed"
    | "devices.ordered"
    | "devices.eraseFailed"
    | undefined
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
  const closed = closedDevices(devices);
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
    const done = await close(asking === "all" ? undefined : asking.id, asked);
    setIsBusy(false);
    setOutcome(
      done === undefined
        ? "devices.closeFailed"
        : asked && !done.wipe
          ? "devices.closedNotWiped"
          : "devices.closed",
    );
  };

  const erase = async (): Promise<void> => {
    if (erasing === undefined || isBusy) return;
    setErasing(undefined);
    setIsBusy(true);
    const done = await close(erasing.id, true);
    setIsBusy(false);
    setOutcome(done?.wipe === true ? "devices.ordered" : "devices.eraseFailed");
  };

  return (
    <div className={styles.wrap}>
      {erasing !== undefined && (
        <ConfirmDialog
          isOpen
          destructive
          title={format("devices.eraseTitle", nameOf(erasing))}
          message={t("devices.eraseMessage")}
          confirmLabel={t("devices.erase")}
          onConfirm={() => {
            void erase();
          }}
          onCancel={() => {
            setErasing(undefined);
          }}
        >
          <p className={styles.hint}>{t("devices.wipeNote")}</p>
        </ConfirmDialog>
      )}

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

      {isPairing && pairing !== undefined && (
        <PairPhone
          client={pairing}
          onClose={(paired) => {
            setIsPairing(false);
            if (paired) reload();
          }}
        />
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

      {devices.canPair && pairing !== undefined && (
        <button
          type="button"
          className={styles.button}
          onClick={() => {
            setOutcome(undefined);
            setIsPairing(true);
          }}
        >
          {t("pair.add")}
        </button>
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
      <p
        className={
          outcome === "devices.closeFailed" || outcome === "devices.eraseFailed" ? styles.error : styles.hint
        }
        role="status"
      >
        {outcome !== undefined && t(outcome)}
      </p>

      {/*
        Whoever loses a phone changes the password first, and that closes every
        session without erasing anything: the phone is here by then.
      */}
      {closed.length > 0 && (
        <>
          <h4 className={styles.subtitle}>{t("devices.closedList")}</h4>
          <ul className={styles.list} aria-label={t("devices.closedList")}>
            {closed.map((d) => (
              <li key={d.id} className={styles.item}>
                <PhoneIcon />
                <div className={styles.text}>
                  <span className={styles.name}>{nameOf(d)}</span>
                  <span className={styles.hint}>
                    {d.revokedAt === undefined
                      ? t("devices.closedSome")
                      : format("devices.closedOn", when(d.revokedAt))}
                  </span>
                </div>
                {devices.canWipe && (
                  <button
                    type="button"
                    className={styles.button}
                    disabled={isBusy}
                    aria-label={format("devices.eraseNamed", nameOf(d))}
                    onClick={() => {
                      setOutcome(undefined);
                      setErasing(d);
                    }}
                  >
                    {t("devices.erase")}
                  </button>
                )}
              </li>
            ))}
          </ul>
        </>
      )}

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
