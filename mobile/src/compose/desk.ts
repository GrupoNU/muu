import { newName } from "../device/random";
import { accountKey } from "../state/accounts";
import type { MailStore } from "../state/mailStore";
import type { DraftFolder } from "./draftFiles";
import { fileBody } from "./fileBody";
import { forgetPlaceOf } from "./phoneFiles";
import type { Desk } from "./writing";

/** What the engine needs of the phone, with what is written in this folder. */
export const deskFor = (store: Pick<MailStore, "reach" | "account">, files: DraftFolder): Desk => ({
  files,
  reach: (ref) => {
    const { address } = store.account(accountKey(ref)) ?? {};
    // After a restore an id can name another mailbox: nothing written for one leaves from the other.
    return address === undefined || files.isOf?.(ref, address) !== false ? store.reach(ref) : undefined;
  },
  random: newName,
  upload: fileBody,
  forgetPlace: forgetPlaceOf,
});
