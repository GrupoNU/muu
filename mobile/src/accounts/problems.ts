import type { MobilePlainKey } from "@muu/core/i18n/mobileStrings";

import { BUSY, INSECURE, NO_BROWSER, OFFLINE, type SignInProblem } from "./signIns";

export interface ProblemWords {
  readonly title: MobilePlainKey;
  readonly body: MobilePlainKey;
  /** Shown when somebody else has to look at it. */
  readonly code?: string;
}

const LOST: ProblemWords = { title: "phone.problem.lostTitle", body: "phone.problem.lostBody" };
const BUSY_NOW: ProblemWords = { title: "phone.problem.busyTitle", body: "phone.problem.busyBody" };
const AGAIN: ProblemWords = { title: "phone.problem.againTitle", body: "phone.problem.againBody" };
const APP: ProblemWords = { title: "phone.problem.appTitle", body: "phone.problem.appBody" };
const CLOCK: ProblemWords = { title: "phone.problem.clockTitle", body: "phone.problem.clockBody" };

/** Every code of docs/specs/app-sign-in-contract.md §4 that has words of its own. */
const WORDS: Readonly<Record<string, ProblemWords>> = {
  [OFFLINE]: LOST,
  [BUSY]: BUSY_NOW,
  [NO_BROWSER]: { title: "phone.problem.browserTitle", body: "phone.problem.browserBody" },
  [INSECURE]: { title: "phone.insecureTitle", body: "phone.insecureBody2", code: INSECURE },
  temporarily_unavailable: BUSY_NOW,
  server_error: BUSY_NOW,
  clock_skew: CLOCK,
  code_invalid: AGAIN,
  client_unknown: AGAIN,
  dpop_key_mismatch: AGAIN,
  not_ours: AGAIN,
  key_lost: AGAIN,
  name_taken: APP,
  metadata_invalid: APP,
  redirect_not_allowed: APP,
};

const REASONS: Readonly<Record<string, ProblemWords>> = {
  suspended: { title: "phone.suspendedTitle", body: "phone.suspendedBody2" },
  disabled: { title: "phone.blockedTitle", body: "phone.blockedBody" },
  deleting: { title: "phone.blockedTitle", body: "phone.blockedBody" },
  not_provisioned: { title: "phone.blockedTitle", body: "phone.blockedBody" },
  credential_revoked: { title: "phone.blockedTitle", body: "phone.blockedBody" },
  wrong_host: { title: "phone.problem.elsewhereTitle", body: "phone.problem.elsewhereBody" },
  too_many_devices: { title: "phone.problem.devicesTitle", body: "phone.problem.devicesBody" },
};

/**
 * What to tell the person. A code this app has never heard of gets words too,
 * and is shown: whoever runs the server knows what it means.
 */
export function wordsFor({ code, reason }: SignInProblem): ProblemWords {
  const known = code === "account_unavailable" && reason !== undefined ? REASONS[reason] : WORDS[code];
  const shown = reason === undefined ? code : `${code}/${reason}`;
  if (known === undefined) {
    return { title: "phone.problem.unknownTitle", body: "phone.problem.unknownBody", code: shown };
  }
  return known === APP ? { ...known, code: shown } : known;
}

/** Why a session ended, in one sentence (the codes of §6 of the contract). */
export function closedWords(reason: string): MobilePlainKey {
  switch (reason) {
    case "user_revoked":
    case "admin_revoked":
    case "password_changed":
    case "account_deleted":
      return `phone.closed.${reason}`;
    case "refresh_reuse":
    case "code_reuse":
      return "phone.closed.security";
    default:
      return isOldAge(reason) ? "phone.closed.expired" : "phone.closed.other";
  }
}

/** Nobody ended it: its time was up. */
export const isOldAge = (reason: string): boolean =>
  reason === "session_expired" || reason === "idle_expired" || reason === "max_lifetime";
