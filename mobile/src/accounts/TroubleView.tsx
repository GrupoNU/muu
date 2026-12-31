import { useState } from "react";
import { Linking } from "react-native";

import { useStrings } from "../i18n/useStrings";
import { useMail, useMailStore, useOffline, useSignIns } from "../mail/MailProvider";
import { Banner } from "../mail/notices";
import type { Account, Trouble } from "../state/accounts";
import { Button } from "../ui/Button";
import { CompanyLogo } from "../ui/CompanyLogo";
import type { IconName } from "../ui/iconPaths";
import { DetailBox, Statement } from "../ui/StatementScreen";
import { closedWords, isOldAge, wordsFor } from "./problems";
import type { SignInProblem } from "./signIns";

export interface TroubleViewProps {
  readonly account: Account;
  readonly trouble: Trouble;
}

/** In the place of the list, when an account cannot be used: what happened, what is safe, how to go on. */
export function TroubleView({ account, trouble }: TroubleViewProps) {
  const { t, format } = useStrings();
  const store = useMailStore();
  const signIns = useSignIns();
  const offline = useOffline();
  const other = useMail((state) =>
    state.accounts.find(({ ref }) => ref.signInId !== account.ref.signInId && state.trouble[ref.signInId] === undefined),
  );
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<SignInProblem>();
  const [closed, setClosed] = useState(false);
  const record = signIns?.find(account.ref.signInId);

  const enter = async (): Promise<void> => {
    if (signIns === undefined || record === undefined) return;
    if (busy) {
      // Still waiting for a page that did not come up.
      signIns.openAgain();
      return;
    }
    setBusy(true);
    setProblem(undefined);
    setClosed(false);
    const outcome = await signIns.signIn(record.server, record.login);
    setBusy(false);
    if (outcome.kind === "failed") setProblem(outcome.problem);
    setClosed(outcome.kind === "closed");
  };
  const again = (
    <Button
      label={t("phone.tryAgain")}
      disabled={busy}
      onPress={() => {
        setBusy(true);
        void store.reopen(account.ref.signInId).finally(() => {
          setBusy(false);
        });
      }}
    />
  );
  const elsewhere = other !== undefined && (
    <Button
      outlined
      label={format("phone.goToAccount", other.name)}
      onPress={() => void store.switchAccount(other.key)}
    />
  );
  const mark = (icon: IconName) => <CompanyLogo account={account} size={64} badge={icon} />;

  if (problem !== undefined) {
    const words = wordsFor(problem);
    return (
      <Statement
        mark={mark("error")}
        title={t(words.title)}
        paragraphs={[t(words.body)]}
        buttons={
          <>
            <Button label={t("phone.signInAgain")} onPress={() => void enter()} />
            {elsewhere}
          </>
        }
      >
        {words.code !== undefined && (
          <DetailBox label={t("phone.forAdmin")} strong={format("phone.code", words.code)} />
        )}
      </Statement>
    );
  }

  switch (trouble.kind) {
    case "ended": {
      const { reason, erased } = trouble;
      const wipe = record?.ended?.wipe === true;
      const host = record?.server.host ?? new URL(account.ref.server).host;
      return (
        <Statement
          mark={mark("logout")}
          title={t(isOldAge(reason) ? "phone.againTitle" : "phone.closedTitle")}
          paragraphs={[
            t(closedWords(reason)),
            // Only after erasing, and only if there was an order to.
            erased ? format("phone.closedErased", account.name) : undefined,
            !erased && !wipe && signIns?.own !== undefined ? t("phone.kept.ended") : undefined,
            reason === "user_revoked" ? t("phone.closedNotYou") : undefined,
          ]}
          buttons={
            <>
              {reason !== "account_deleted" && (
                <Button label={t(busy ? "phone.openAgain" : "phone.signInAgain")} onPress={() => void enter()} />
              )}
              {elsewhere}
            </>
          }
        >
          {closed && <Banner icon="error" title={t("phone.notIn")} body={t("phone.notInBody")} />}
          {reason !== "account_deleted" && (
            <DetailBox label={account.address} strong={format("phone.goingTo", host)} />
          )}
        </Statement>
      );
    }

    case "blocked": {
      const suspended = trouble.code === "suspended";
      const { support } = account.brand;
      return (
        <Statement
          mark={mark("pause_fill")}
          title={t(suspended ? "phone.suspendedTitle" : "phone.blockedTitle")}
          paragraphs={
            suspended
              ? [format("phone.suspendedBody", account.name), t("phone.suspendedBody2")]
              : [t("phone.blockedBody")]
          }
          buttons={
            <>
              {suspended && support !== undefined && (
                <Button
                  icon="support_agent"
                  label={t("phone.askToReactivate")}
                  onPress={() => void Linking.openURL(support).catch(() => undefined)}
                />
              )}
              {again}
              {elsewhere}
            </>
          }
        >
          {!suspended && <DetailBox label={t("phone.forAdmin")} strong={format("phone.code", trouble.code)} />}
        </Statement>
      );
    }

    case "clock":
      return (
        <Statement
          mark={mark("schedule")}
          title={t("phone.problem.clockTitle")}
          paragraphs={[t("phone.problem.clockBody")]}
          buttons={again}
        />
      );

    case "unreachable":
      return (
        <Statement
          mark={mark("cloud_off")}
          title={offline ? t("phone.offline") : format("phone.accountSilentTitle", account.name)}
          paragraphs={[t("phone.accountSilentBody")]}
          buttons={
            <>
              {again}
              {elsewhere}
            </>
          }
        />
      );
  }
}
