import { mailDomainOf, type MuuServer } from "@muu/core/signin/discovery";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { ActivityIndicator, BackHandler, Share, StyleSheet, TextInput, View } from "react-native";

import { APP_NAME, APP_SOURCE_URL } from "../build/appInfo";
import { useStrings } from "../i18n/useStrings";
import { useDemo, useOffline, useResumed, useSignIns } from "../mail/MailProvider";
import { Banner } from "../mail/notices";
import { useTheme } from "../theme/ThemeProvider";
import { Button } from "../ui/Button";
import { Cow, Lockup } from "../ui/Cow";
import { Icon } from "../ui/Icon";
import { Screen } from "../ui/Screen";
import { DetailBox, StatementScreen } from "../ui/StatementScreen";
import { Text } from "../ui/Text";
import { wordsFor } from "./problems";
import type { Found, SignInOutcome, SignInProblem } from "./signIns";

export interface AddAccountProps {
  /** Undefined on the very first screen, which has nowhere to go back to. */
  readonly onClose?: () => void;
  readonly onDone?: () => void;
}

type Step =
  | { readonly kind: "address"; readonly invalid?: boolean; readonly offline?: boolean }
  | { readonly kind: "looking" }
  /** `closed`: the page was open and nobody signed in. */
  | { readonly kind: "found"; readonly found: Found; readonly closed?: boolean }
  | { readonly kind: "opening"; readonly server: MuuServer; readonly found: Found }
  | { readonly kind: "problem"; readonly problem: SignInProblem };

const stepAfter = (outcome: SignInOutcome | undefined): Step =>
  outcome?.kind === "failed" ? { kind: "problem", problem: outcome.problem } : { kind: "address" };

/**
 * Adding an account: an address, the server it leads to, and that server's own
 * page. The app asks for nothing else, and a password least of all (P3).
 *
 * The host is always on screen before the page opens, and opening it always
 * takes a tap: a mistyped domain vouches for itself as well as the right one.
 */
export function AddAccount({ onClose, onDone }: AddAccountProps) {
  const signIns = useSignIns();
  const resumed = useResumed();
  const [address, setAddress] = useState("");
  const [step, setStep] = useState<Step>(() => stepAfter(resumed));
  const search = useRef<AbortController>(undefined);
  const { t, format } = useStrings();
  const domain = mailDomainOf(address) ?? "";

  // The page answered after the system had closed the app.
  const [seen, setSeen] = useState(resumed);
  if (resumed !== seen) {
    setSeen(resumed);
    setStep(stepAfter(resumed));
  }

  useEffect(() => () => search.current?.abort(), []);

  const back = (): void => {
    search.current?.abort();
    signIns?.cancel();
    setStep({ kind: "address" });
  };
  const atStart = step.kind === "address";
  useEffect(() => {
    if (atStart) return undefined;
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      search.current?.abort();
      signIns?.cancel();
      setStep({ kind: "address" });
      return true;
    });
    return () => {
      subscription.remove();
    };
  }, [atStart, signIns]);

  const look = async (): Promise<void> => {
    if (domain === "") {
      setStep({ kind: "address", invalid: true });
      return;
    }
    search.current?.abort();
    const controller = new AbortController();
    search.current = controller;
    setStep({ kind: "looking" });
    const found = await signIns?.discover(address.trim(), controller.signal);
    if (controller.signal.aborted || found === undefined) return;
    if (found.status === "invalidAddress") setStep({ kind: "address", invalid: true });
    else if (found.status === "cancelled") setStep({ kind: "address" });
    else if (found.status === "unreachable" && found.host === undefined) setStep({ kind: "address", offline: true });
    else setStep({ kind: "found", found });
  };

  const open = async (server: MuuServer, found: Found): Promise<void> => {
    setStep({ kind: "opening", server, found });
    const outcome = await signIns?.signIn(server, address.trim());
    if (outcome?.kind === "done") onDone?.();
    // Not where the person already went back to.
    else {
      setStep((now) =>
        now.kind !== "opening"
          ? now
          : outcome?.kind === "failed"
            ? { kind: "problem", problem: outcome.problem }
            : { kind: "found", found, closed: true },
      );
    }
  };

  const other = <Button outlined label={t("phone.otherAddress")} onPress={back} />;
  const again = <Button outlined label={t("phone.tryAgain")} onPress={() => void look()} />;

  switch (step.kind) {
    case "address":
    case "looking":
      return (
        <AddressForm
          address={address}
          onAddress={(value) => {
            setAddress(value);
            if (step.kind === "address" && step.invalid === true) setStep({ kind: "address" });
          }}
          looking={step.kind === "looking"}
          invalid={step.kind === "address" && step.invalid === true}
          offline={step.kind === "address" && step.offline === true}
          onSubmit={() => void look()}
          onClose={onClose}
        />
      );

    case "opening":
      return (
        <StatementScreen
          icon="shield"
          title={t("phone.opening")}
          paragraphs={[t("phone.foundBody2"), t("phone.openAgainNote")]}
          onBack={back}
          buttons={
            <Button
              outlined
              label={t("phone.openAgain")}
              onPress={() => {
                signIns?.openAgain();
              }}
            />
          }
        >
          <DetailBox label={t("phone.pageAt")} strong={step.server.host} />
          <ActivityIndicator accessibilityLabel={t("phone.opening")} style={styles.busy} />
        </StatementScreen>
      );

    case "problem": {
      const words = wordsFor(step.problem);
      return (
        <StatementScreen
          icon="error"
          title={t(words.title)}
          paragraphs={[t(words.body)]}
          onBack={back}
          buttons={
            <Button
              label={t("phone.tryAgain")}
              onPress={() => {
                if (domain === "") back();
                else void look();
              }}
            />
          }
        >
          {words.code !== undefined && (
            <DetailBox label={t("phone.forAdmin")} strong={format("phone.code", words.code)} />
          )}
        </StatementScreen>
      );
    }

    case "found": {
      const { found, closed = false } = step;
      const notIn = closed && (
        <View style={styles.wide}>
          <Banner icon="error" title={t("phone.notIn")} body={t("phone.notInBody")} />
        </View>
      );
      switch (found.status) {
        case "found":
          return (
            <StatementScreen
              icon="shield"
              title={t("phone.foundTitle")}
              paragraphs={[format("phone.foundBody", domain)]}
              onBack={back}
              buttons={
                <>
                  <Button label={t("phone.openPage")} onPress={() => void open(found.server, found)} />
                  {other}
                </>
              }
            >
              {notIn}
              <DetailBox label={t("phone.pageAt")} strong={found.server.host} />
              <Text size="note" color="muted">
                {t("phone.notMine")}
              </Text>
            </StatementScreen>
          );

        // A question. No brand, because that server chooses it; no button that
        // looks like the answer; and "the domain says so" does not look like
        // "nobody could prove it".
        case "confirm": {
          const unverified = found.reason !== "delegated" && found.reason !== "guessed";
          return (
            <StatementScreen
              icon={unverified ? "gpp_maybe" : found.reason === "delegated" ? "apartment" : "search"}
              title={t(unverified ? "phone.confirmUnverifiedTitle" : "phone.confirmTitle")}
              paragraphs={[
                format(
                  unverified
                    ? "phone.confirmUnverified"
                    : found.reason === "delegated"
                      ? "phone.confirmDelegated"
                      : "phone.confirmGuessed",
                  domain,
                ),
              ]}
              onBack={back}
              buttons={
                <>
                  <Button outlined label={t("phone.confirmNo")} onPress={back} />
                  <Button outlined label={t("phone.confirmYes")} onPress={() => void open(found.server, found)} />
                </>
              }
            >
              {notIn}
              <DetailBox label={t("phone.pageAt")} strong={found.server.host} warn={unverified} />
            </StatementScreen>
          );
        }

        case "none":
        case "notServed": {
          const elsewhere = found.status === "notServed";
          const message = format("phone.inviteBody", domain, APP_NAME, APP_SOURCE_URL);
          const subject = format("phone.inviteSubject", APP_NAME);
          return (
            <StatementScreen
              mark={<CompanyAndApp />}
              title={elsewhere ? t("phone.notServedTitle") : format("phone.noneTitle", APP_NAME)}
              paragraphs={
                elsewhere
                  ? [format("phone.notServedBody", found.host, domain)]
                  : [format("phone.noneBody", domain, APP_NAME), t("phone.noneBody2")]
              }
              onBack={back}
              buttons={
                <>
                  {!elsewhere && (
                    <Button icon="share" label={t("phone.sendMessage")} onPress={() => void send(subject, message)} />
                  )}
                  {other}
                </>
              }
            />
          );
        }

        case "insecure": {
          const detail = `${t("phone.insecureDetail")}: ${found.host}`;
          return (
            <StatementScreen
              icon="shield"
              title={t("phone.insecureTitle")}
              paragraphs={[format("phone.insecureBody", domain), t("phone.insecureBody2")]}
              onBack={back}
              buttons={
                <>
                  <Button
                    icon="share"
                    label={t("phone.sendDetail")}
                    onPress={() => void send(t("phone.insecureDetail"), detail)}
                  />
                  {again}
                </>
              }
            >
              <DetailBox label={t("phone.forAdmin")} strong={t("phone.insecureDetail")} detail={found.host} />
            </StatementScreen>
          );
        }

        case "unreachable":
          return (
            <StatementScreen
              icon="cloud_off"
              title={t("phone.silentTitle")}
              paragraphs={[format("phone.silentBody", found.host ?? domain)]}
              onBack={back}
              buttons={
                <>
                  <Button label={t("phone.tryAgain")} onPress={() => void look()} />
                  {other}
                </>
              }
            />
          );

        default:
          return null;
      }
    }
  }
}

/** Through whatever the person uses to write to whoever runs their mail. */
async function send(title: string, message: string): Promise<void> {
  await Share.share({ title, message }, { subject: title, dialogTitle: title }).catch(() => undefined);
}

interface AddressFormProps {
  readonly address: string;
  readonly onAddress: (value: string) => void;
  readonly looking: boolean;
  readonly invalid: boolean;
  readonly offline: boolean;
  readonly onSubmit: () => void;
  readonly onClose: (() => void) | undefined;
}

function AddressForm({ address, onAddress, looking, invalid, offline, onSubmit, onClose }: AddressFormProps) {
  const { colors } = useTheme();
  const { t } = useStrings();
  const demo = useDemo();
  const noNetwork = useOffline();
  const cut = offline || noNetwork;
  const form: ReactNode = (
    <View style={styles.form}>
      <View style={styles.mark}>
        <Lockup />
      </View>
      <Text accessibilityRole="header" size="headline" weight="bold" color="strong" style={styles.centred}>
        {t("phone.addTitle")}
      </Text>
      <Text color="muted" style={styles.centred}>
        {t("phone.addBody")}
      </Text>
      <TextInput
        accessibilityLabel={t("phone.addressLabel")}
        value={address}
        onChangeText={onAddress}
        onSubmitEditing={onSubmit}
        editable={!looking}
        placeholder={t("phone.addressPlaceholder")}
        placeholderTextColor={colors.muted}
        keyboardType="email-address"
        inputMode="email"
        autoComplete="email"
        textContentType="username"
        autoCapitalize="none"
        autoCorrect={false}
        spellCheck={false}
        returnKeyType="go"
        style={[
          styles.field,
          { color: colors.strong, borderColor: invalid ? colors.danger : colors.outline },
        ]}
      />
      {invalid && (
        <View accessibilityLiveRegion="polite" style={styles.wrong}>
          <Icon name="error" size={20} color="danger" />
          <Text size="small" color="danger" style={styles.fill}>
            {t("phone.addressInvalid")}
          </Text>
        </View>
      )}
      {cut && !looking && (
        <View style={styles.wide}>
          <Banner icon="wifi_off" title={t("phone.noInternet")} body={t("phone.noInternetBody")} />
        </View>
      )}
      {looking ? (
        <View accessibilityLiveRegion="polite" style={styles.looking}>
          <ActivityIndicator color={colors.accent} />
          <Text color="muted">{t("phone.looking")}</Text>
        </View>
      ) : (
        <Button label={t(cut ? "phone.tryAgain" : "phone.continue")} onPress={onSubmit} />
      )}
      {!demo.on && !looking && (
        <Button
          outlined
          label={t("phone.seeDemo")}
          onPress={() => {
            demo.enter();
            onClose?.();
          }}
        />
      )}
    </View>
  );
  if (onClose !== undefined) {
    return (
      <Screen title="" close>
        {form}
      </Screen>
    );
  }
  return <Screen title={undefined}>{form}</Screen>;
}

/** The company, and the app it is not joined to yet. */
function CompanyAndApp() {
  const { colors } = useTheme();
  return (
    <View style={styles.pair} importantForAccessibility="no-hide-descendants" accessibilityElementsHidden>
      <View style={[styles.tile, { backgroundColor: colors.field }]}>
        <Icon name="apartment" size={32} color="strong" />
      </View>
      <View style={[styles.dots, { borderColor: colors.outline }]} />
      <View style={[styles.tile, styles.outlined, { borderColor: colors.outline }]}>
        <Cow width={44} />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  form: { paddingHorizontal: 24, gap: 14 },
  mark: { alignItems: "center", paddingTop: 14, paddingBottom: 16 },
  centred: { textAlign: "center" },
  field: { minHeight: 56, borderWidth: 1.5, borderRadius: 14, paddingHorizontal: 16, paddingVertical: 12, fontSize: 16, marginTop: 6 },
  wrong: { flexDirection: "row", gap: 8, alignItems: "center" },
  wide: { marginHorizontal: -16 },
  looking: { minHeight: 52, flexDirection: "row", gap: 12, alignItems: "center", justifyContent: "center" },
  busy: { marginTop: 24 },
  pair: { flexDirection: "row", alignItems: "center" },
  tile: { width: 68, height: 68, borderRadius: 20, alignItems: "center", justifyContent: "center" },
  outlined: { borderWidth: 1 },
  dots: { width: 44, borderTopWidth: 2, borderStyle: "dotted" },
});
