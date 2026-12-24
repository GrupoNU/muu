import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";

import { PairingError, type NewPairing, type Pairing, type PairingClient } from "@muu/core/signin/pairing";
import { encodeQr, qrPath } from "@muu/core/signin/qr";

import { ConfirmDialog } from "../../components/ModalDialog";
import { useTranslation } from "../../i18n/I18nProvider";
import styles from "./PairPhone.module.css";

/**
 * "Add a phone" (docs/specs/L2-device-sessions.md §5.17): the code to scan, and then
 * the number to copy from the phone.
 *
 * The number is asked for and never shown here: whoever is told one over the phone, by
 * somebody who has a picture of this code, is being robbed. That is what the sentence
 * under it is for.
 */
export interface PairPhoneProps {
  readonly client: PairingClient;
  /** `paired` when a phone was let in. */
  readonly onClose: (paired: boolean) => void;
  /** How often to ask how it is going, in milliseconds. */
  readonly pollEvery?: number;
}

export function PairPhone({ client, onClose, pollEvery = 2000 }: PairPhoneProps): React.JSX.Element {
  const { t, format } = useTranslation();
  const [made, setMade] = useState<NewPairing | undefined>(undefined);
  const [deadline, setDeadline] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const [pairing, setPairing] = useState<Pairing | undefined>(undefined);
  const [failure, setFailure] = useState<string | undefined>(undefined);
  const [number, setNumber] = useState("");
  const [isSending, setIsSending] = useState(false);
  const inputId = useId();
  /** Answers to an older code, or after closing, count for nothing. */
  const round = useRef(0);

  const state = pairing?.state ?? "waiting";
  const isOpen = made !== undefined && (state === "waiting" || state === "claimed");
  const left = Math.max(0, Math.ceil((deadline - now) / 1000));

  const begin = useCallback(async (): Promise<void> => {
    round.current += 1;
    const mine = round.current;
    setMade(undefined);
    setPairing(undefined);
    setFailure(undefined);
    setNumber("");
    try {
      const next = await client.create();
      if (mine !== round.current) {
        // Closed meanwhile: the code that nobody will see must not stay good.
        client.cancel(next.id).catch(() => undefined);
        return;
      }
      setNow(Date.now());
      setDeadline(Date.now() + next.expiresIn * 1000);
      setMade(next);
    } catch (error) {
      if (mine === round.current) setFailure(error instanceof PairingError ? error.code : "failed");
    }
  }, [client]);

  useEffect(() => {
    void begin();
    return () => {
      round.current += 1;
    };
  }, [begin]);

  useEffect(() => {
    if (!isOpen) return undefined;
    const mine = round.current;
    const timer = setInterval(() => {
      setNow(Date.now());
      if (isSending) return;
      client.get(made.id).then(
        (next) => {
          if (mine === round.current) setPairing((old) => (old?.state === "approved" ? old : next));
        },
        // The network: it is asked again, and the deadline is the server's.
        () => undefined,
      );
    }, pollEvery);
    return () => {
      clearInterval(timer);
    };
  }, [client, isOpen, isSending, made, pollEvery]);

  const send = async (): Promise<void> => {
    if (made === undefined || isSending || !/^\d\d$/.test(number)) return;
    const mine = round.current;
    setIsSending(true);
    try {
      const next = await client.approve(made.id, number);
      if (mine === round.current) setPairing(next);
    } catch {
      // The same number can be sent again.
      if (mine === round.current && pairing !== undefined) setPairing({ ...pairing, problem: "failed" });
    } finally {
      setIsSending(false);
    }
  };

  const close = (): void => {
    round.current += 1;
    if (isOpen) client.cancel(made.id).catch(() => undefined);
    onClose(state === "approved");
  };

  const device = pairing === undefined || pairing.deviceName === "" ? t("devices.unnamed") : pairing.deviceName;

  if (failure !== undefined) {
    return (
      <ConfirmDialog
        isOpen
        title={t("pair.title")}
        message={t(
          failure === "recent_password"
            ? "pair.recentPassword"
            : failure === "rateLimited"
              ? "pair.tooMany"
              : "pair.failed",
        )}
        onCancel={close}
      />
    );
  }

  if (made === undefined) {
    return <ConfirmDialog isOpen title={t("pair.title")} message={t("app.loading")} onCancel={close} />;
  }

  if (state === "approved") {
    return (
      <ConfirmDialog
        isOpen
        title={t("pair.done")}
        message={format("pair.doneBody", device)}
        confirmLabel={t("pair.close")}
        onConfirm={close}
        onCancel={close}
        hidesCancel
      />
    );
  }

  if (state === "denied" || state === "expired" || left === 0) {
    return (
      <ConfirmDialog
        isOpen
        title={t(state === "denied" ? "pair.denied" : "pair.expired")}
        message={t(
          pairing?.problem === "recent_password"
            ? "pair.recentPassword"
            : state === "denied"
              ? "pair.deniedBody"
              : "pair.expiredBody",
        )}
        confirmLabel={t("pair.again")}
        onConfirm={() => {
          void begin();
        }}
        onCancel={close}
      />
    );
  }

  if (state === "claimed") {
    return (
      <ConfirmDialog
        isOpen
        title={format("pair.wants", device)}
        message={t("pair.typeNumber")}
        confirmLabel={t("pair.connect")}
        confirmDisabled={isSending || !/^\d\d$/.test(number)}
        onConfirm={() => {
          void send();
        }}
        onCancel={close}
      >
        <form
          className={styles.numberForm}
          onSubmit={(event) => {
            event.preventDefault();
            void send();
          }}
        >
          <label className="visually-hidden" htmlFor={inputId}>
            {t("pair.number")}
          </label>
          <input
            id={inputId}
            className={styles.number}
            inputMode="numeric"
            autoComplete="off"
            maxLength={2}
            value={number}
            // eslint-disable-next-line jsx-a11y/no-autofocus
            autoFocus
            onChange={(event) => {
              setNumber(event.target.value.replace(/\D/g, ""));
            }}
          />
        </form>
        <p className={styles.warning}>
          {t("pair.with")}
          {pairing?.introducesItselfAsMuu === true ? (
            t("pair.asMuu")
          ) : (
            <>
              <strong>{t("pair.unknownApp")}</strong>
              {format("pair.claims", pairing?.clientName ?? "")}
            </>
          )}
        </p>
        {pairing?.introducesItselfAsMuu !== true && <p className={styles.caution}>{t("pair.caution")}</p>}
        <p className={styles.warning}>
          <strong>{t("pair.ownPhone")}</strong> {t("pair.neverDictated")}
        </p>
        {pairing?.problem !== undefined && (
          <p className={styles.error} role="alert">
            {t(pairing.problem === "too_many_devices" ? "pair.tooManyDevices" : "pair.notNow")}
          </p>
        )}
        <TimeLeft seconds={left} />
      </ConfirmDialog>
    );
  }

  return (
    <ConfirmDialog isOpen title={t("pair.title")} message={t("pair.scan")} onCancel={close}>
      <Code text={made.qr} label={t("pair.code")} />
      <TimeLeft seconds={left} />
    </ConfirmDialog>
  );
}

/** Dark on light whatever the theme: cameras read it so. */
function Code({ text, label }: { readonly text: string; readonly label: string }): React.JSX.Element {
  const { t } = useTranslation();
  const drawing = useMemo(() => {
    try {
      return qrPath(encodeQr(text));
    } catch {
      return undefined; // the name of the host is too long for it
    }
  }, [text]);
  if (drawing === undefined) {
    return (
      <p className={styles.error} role="alert">
        {t("pair.cannotDraw")}
      </p>
    );
  }
  const { size, d } = drawing;
  return (
    <svg
      className={styles.code}
      viewBox={`0 0 ${String(size)} ${String(size)}`}
      shapeRendering="crispEdges"
      role="img"
      aria-label={label}
    >
      <rect width={size} height={size} fill="#ffffff" />
      <path d={d} fill="#000000" />
    </svg>
  );
}

function TimeLeft({ seconds }: { readonly seconds: number }): React.JSX.Element {
  const { format } = useTranslation();
  const clock = `${String(Math.floor(seconds / 60))}:${String(seconds % 60).padStart(2, "0")}`;
  return <p className={styles.left}>{format("pair.left", clock)}</p>;
}
