import {
  mobileLocales,
  type MobileFormatKey,
  type MobilePlainKey,
  type MobileStrings,
} from "@muu/core/i18n/mobileStrings";
import {
  locales,
  resolveLocale,
  type FormatKey,
  type Locale,
  type PlainKey,
  type Strings,
} from "@muu/core/i18n/strings";
import { createTranslation } from "@muu/core/i18n/translation";
import { useCalendars, useLocales } from "expo-localization";
import { useMemo } from "react";

import { APP_NAME } from "../build/appInfo";
import type { RowWords } from "../state/rows";

type Params<F> = F extends (...args: infer A) => string ? A : never;

export interface Translator {
  /** The language of the words. */
  readonly locale: Locale;
  /**
   * The phone's own region and clock, for dates and numbers: "es-AR-u-hc-h23",
   * not just "es". The 12 or 24 hour clock is a setting of its own on a phone,
   * and the language alone gets it wrong.
   */
  readonly region: string;
  readonly t: (key: PlainKey | MobilePlainKey) => string;
  readonly format: <K extends FormatKey | MobileFormatKey>(
    key: K,
    ...args: K extends MobileFormatKey
      ? Params<MobileStrings[K]>
      : K extends FormatKey
        ? Params<Strings[K]>
        : never
  ) => string;
  readonly rowWords: RowWords;
}

/** Both tables of @muu/core, the shared one and the phone's, behind one `t`. */
export function createTranslator(
  languageTags: readonly string[],
  uses24hourClock?: boolean | null,
): Translator {
  const locale = resolveLocale(languageTags);
  const shared = createTranslation(locale, locales[locale], APP_NAME);
  const phone = mobileLocales[locale];
  const isPhone = (key: string): key is keyof MobileStrings => key in phone;

  const t: Translator["t"] = (key) => (isPhone(key) ? phone[key] : shared.t(key));
  const tag = languageTags.find((candidate) => candidate.toLowerCase().startsWith(locale)) ?? locale;
  const region =
    uses24hourClock == null ? tag : `${tag}-u-hc-${uses24hourClock ? "h23" : "h12"}`;
  return {
    locale,
    region,
    t,
    format: (key, ...args) =>
      isPhone(key)
        ? (phone[key] as (...values: unknown[]) => string)(...args)
        : shared.format(key, ...(args as never)),
    rowWords: {
      me: t("phone.me"),
      meAlone: t("phone.meAlone"),
      toPrefix: t("list.toPrefix"),
      noRecipients: t("list.noRecipients"),
      noSubject: t("list.noSubject"),
      unknownSender: t("list.unknownSender"),
      yesterday: t("phone.yesterday"),
    },
  };
}

export function useStrings(): Translator {
  const tags = useLocales()
    .map(({ languageTag }) => languageTag)
    .join();
  const clock = useCalendars()[0]?.uses24hourClock;
  return useMemo(() => createTranslator(tags.split(","), clock), [tags, clock]);
}
