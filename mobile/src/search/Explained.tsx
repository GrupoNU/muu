import type { FilterProblem } from "@muu/core/mail/searchFilter";
import { TEXT_FIELDS, parseSearchQuery, type TextField, type UnsupportedTerm } from "@muu/core/mail/searchQuery";
import { StyleSheet, View } from "react-native";

import { useStrings, type Translator } from "../i18n/useStrings";
import { formatMailbox } from "../mail/labels";
import { Banner, Empty, NotUpdatedBanner } from "../mail/notices";
import type { OnPhone } from "../state/foundHere";
import type { ListState } from "../state/mailStore";
import { canIncludeEverything, type SearchPlan, type SearchView } from "../state/search";
import { MARGIN } from "../theme/tokens";
import { Button } from "../ui/Button";
import { Text } from "../ui/Text";
import type { Mailbox } from "@muu/core/mail/types";

/** Where it was looked for, and what of the search is not as it was written. */
export function SearchNotes({ view, plan, mailboxes, list, onServer }: { readonly view: SearchView; readonly plan: SearchPlan; readonly mailboxes: readonly Mailbox[]; readonly list: ListState; readonly onServer: () => void }) {
  const strings = useStrings();
  const { t, format } = strings;
  const { onPhone, isPartlyOnPhone } = list;
  const folder = mailboxes.find(({ id }) => id === plan.scopedMailboxId);
  const refused = plan.unsupported.filter(({ reason }) => reason !== "incomplete");
  // The server has one index for all the words of a message.
  const wide = [...new Set(parseSearchQuery(view.text).groups.flatMap(({ fields }) => TEXT_FIELDS.filter((field) => fields[field] !== undefined && field !== "cc" && field !== "bcc")))];
  return (
    <View accessibilityLiveRegion="polite">
      {list.error !== undefined && list.rows.length > 0 && <NotUpdatedBanner />}
      {onPhone !== undefined && list.rows.length > 0 && (
        <View>
          <Banner icon="cloud_off" title={t(isPartlyOnPhone === true ? "phone.search.herePartly" : "phone.search.here")} body={whereItLooked(onPhone, strings)} />
          <View style={styles.ask}>
            <Button outlined label={t("phone.search.hereAsk")} onPress={onServer} />
          </View>
        </View>
      )}
      {plan.inboxOnly && <Banner icon="inbox" title={t("phone.search.inboxOnly")} body={t("phone.search.inboxOnlyBody")} />}
      {refused.length > 0 && <Banner icon="error" title={t("search.refused.title")} body={refused.map((term) => whyNot(term, strings)).join("\n")} />}
      {!plan.inboxOnly && (
        <Text accessibilityRole="header" size="section" weight="medium" color="muted" style={styles.where}>
          {plan.includesEverything ? t("phone.search.withEverything") : folder !== undefined ? format("phone.search.inFolder", formatMailbox(folder, strings)) : t(view.everyAccount ? "phone.search.everyAccount" : "phone.search.everywhere")}
        </Text>
      )}
      {wide.length > 0 && (
        <Text size="note" color="muted" style={styles.wide}>
          {format("phone.search.wide", wide.map((field) => t(FIELDS[field])).join(", "))}
        </Text>
      )}
    </View>
  );
}

const FIELDS: Record<TextField, Parameters<Translator["t"]>[0]> = {
  from: "search.options.from",
  to: "search.options.to",
  cc: "search.options.to",
  bcc: "search.options.to",
  subject: "search.options.subject",
};

/** Since when, with or without the text, and what else was left out. */
function whereItLooked({ since, textSince, leavesSpamOut }: OnPhone, { t, format, region }: Translator): string {
  const day = (second: number): string => new Intl.DateTimeFormat(region, { day: "numeric", month: "short", year: "numeric" }).format(new Date(second * 1000));
  const isTextWhole = textSince === null || (textSince !== undefined && typeof since === "number" && textSince <= since);
  return [
    since === undefined ? t("phone.search.hereFilling") : since === null ? t("phone.search.hereAll") : format("phone.search.hereSince", day(since)),
    ...(isTextWhole ? [] : [textSince === undefined ? t("phone.search.hereNoText") : format("phone.search.hereTextSince", day(textSince))]),
    ...(leavesSpamOut ? [t("phone.search.hereNoSpam")] : []),
  ].join(" ");
}

function whyNotHere({ cannot }: OnPhone, { t }: Translator): string {
  return [
    ...(cannot.includes("cc") || cannot.includes("bcc") ? [t("phone.search.hereCannotCopied")] : []),
    ...(cannot.includes("spam") ? [t("phone.search.hereCannotSpam")] : []),
    ...(cannot.includes("other") ? [t("phone.search.hereCannotOther")] : []),
  ].join(" ");
}

function whyNot({ operator, raw, reason }: UnsupportedTerm, { format }: Translator): string {
  switch (reason) {
    case "deferredOperator":
      return format("search.refused.deferred", operator);
    case "negationUnanswerable":
      return format("search.refused.negation", raw);
    case "badValue":
    case "incomplete":
      return format("search.refused.badValue", operator);
  }
}

/** Instead of results: there are none, or nobody could look. Each says what to do. */
export function NoResults({ list, plan, view, onRetry, onMore, onEverything }: {
  /** Undefined: it waits for a connection. */
  readonly list: ListState | undefined;
  readonly plan: SearchPlan;
  readonly view: SearchView;
  readonly onRetry?: () => void;
  readonly onMore?: () => void;
  readonly onEverything?: () => void;
}) {
  const strings = useStrings();
  const { t } = strings;
  const [problem] = plan.problems;
  if (problem !== undefined) return <Said title={t("phone.search.cannot")} body={whatIsWrong(problem, strings)} />;
  if (plan.filter === undefined) return <Said title={t("phone.search.cannot")} body={plan.unsupported.map((term) => whyNot(term, strings)).join("\n")} />;
  if (list === undefined || (list.status === "failed" && list.error === "network")) {
    return <Said title={t("phone.search.needsConnection")} body={t("phone.search.needsConnectionBody")} button={list === undefined ? undefined : t("phone.tryAgain")} onPress={onRetry} />;
  }
  if (list.status === "failed") {
    return list.refused === true ? <Said title={t("search.unsupported")} body={t("phone.search.refusedBody")} /> : <Said title={t("phone.search.failed")} body={t(list.isPhoneBroken === true ? "phone.search.hereFailedBody" : "phone.search.failedBody")} button={t("phone.tryAgain")} onPress={onRetry} />;
  }
  const { onPhone } = list;
  if (onPhone !== undefined && !list.more) {
    const isAnswered = onPhone.cannot.length === 0;
    return <Said title={t(isAnswered ? "phone.search.hereNone" : "phone.search.hereCannot")} body={isAnswered ? whereItLooked(onPhone, strings) : whyNotHere(onPhone, strings)} button={t("phone.search.hereAsk")} onPress={onRetry} />;
  }
  if (list.more) return <Said title={t("phone.search.soFar")} body={t("phone.search.soFarBody")} button={t("phone.search.goOn")} onPress={onMore} />;
  const wider = canIncludeEverything(view);
  return <Said title={t("search.zeroResults")} body={t(wider ? "phone.search.noneBody" : "phone.search.noneAnywhereBody")} button={wider ? t("phone.search.include") : undefined} onPress={onEverything} />;
}

function Said({ title, body, button, onPress }: { readonly title: string; readonly body: string; readonly button?: string | undefined; readonly onPress?: (() => void) | undefined }) {
  return (
    <View accessibilityLiveRegion="polite">
      <Empty title={title} body={body} />
      {button !== undefined && (
        <View style={styles.button}>
          <Button outlined label={button} {...(onPress && { onPress })} />
        </View>
      )}
    </View>
  );
}

function whatIsWrong({ code, detail = "" }: FilterProblem, { t, format }: Translator): string {
  switch (code) {
    case "unknownMailbox":
      return format("search.problem.unknownMailbox", detail);
    case "tooManyBranches":
      return format("search.problem.tooManyBranches", Number(detail));
    case "branchNotAnswerable":
      return format("search.problem.branchNotAnswerable", Number(detail));
    case "labelNeedsText":
    case "needsTextOrFolder":
      return t(`search.problem.${code}`);
  }
}

/** After the last result: what was left out, and how to have it. */
export function IncludeEverything({ onPress }: { readonly onPress: () => void }) {
  const { t } = useStrings();
  return (
    <View style={styles.foot}>
      <Text size="note" color="muted" style={styles.centred}>
        {t("phone.search.leftOut")}
      </Text>
      <Button outlined label={t("phone.search.include")} onPress={onPress} />
    </View>
  );
}

const styles = StyleSheet.create({
  where: { paddingTop: 10, paddingBottom: 6, paddingHorizontal: MARGIN },
  wide: { paddingHorizontal: MARGIN, paddingBottom: 6 },
  ask: { alignSelf: "center", marginBottom: 8 },
  button: { alignSelf: "center", marginTop: -92, marginBottom: 40 },
  foot: { alignItems: "center", gap: 12, paddingVertical: 24, paddingHorizontal: 32 },
  centred: { textAlign: "center" },
});
