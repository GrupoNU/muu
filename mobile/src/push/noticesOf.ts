import { getCalendars, getLocales } from "expo-localization";

import { createTranslator } from "../i18n/useStrings";
import type { PhoneMail } from "../mail/phoneMail";
import type { PhoneSettingsStore } from "../settings/phoneSettings";
import { Notices } from "./notices";

const made = new WeakMap<PhoneMail, Notices>();

/** The one there is for this mail: with two, each would do what was done from a notice. */
export function noticesOf(mail: PhoneMail, settings: PhoneSettingsStore): Notices | undefined {
  const known = made.get(mail);
  const { notices: native } = mail.signIns;
  if (known !== undefined || native === undefined) return known;
  const strings = () => createTranslator(getLocales().map(({ languageTag }) => languageTag), getCalendars()[0]?.uses24hourClock);
  const notices = new Notices(mail, native, { strings, settings });
  made.set(mail, notices);
  return notices;
}
