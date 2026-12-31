import { StoreError, type Connection } from "./db";
import type { Keeper } from "./keeper";
import { MailRows, prepareMail } from "./mail";

const rows = new WeakMap<Connection, MailRows>();

export type CopyKeeper = Pick<Keeper, "openMail" | "eraseMail" | "refillMail">;

/**
 * The copy of the mail of an account, ready to be read. One of another version, or damaged,
 * is erased and begins from nothing: once, and whatever fails after that is for the next start.
 */
export async function openCopy(keeper: CopyKeeper, signInId: string, accountId: string): Promise<MailRows> {
  try {
    return await openOnce(keeper, signInId, accountId);
  } catch (error) {
    // Nobody knows what any other is, and nothing is erased for it.
    if (!(error instanceof StoreError) || (error.trouble !== "newer" && error.trouble !== "damaged")) throw error;
    // One that is damaged is counted: not for ever, on a memory that is dying.
    if (error.trouble === "damaged") await keeper.refillMail(signInId, accountId);
    else await keeper.eraseMail(signInId, accountId);
    return openOnce(keeper, signInId, accountId);
  }
}

async function openOnce(keeper: CopyKeeper, signInId: string, accountId: string): Promise<MailRows> {
  const { writer, reader } = await keeper.openMail(signInId, accountId);
  const known = rows.get(writer);
  if (known !== undefined) return known;
  await prepareMail(writer);
  // Two may have waited for the same.
  const made = rows.get(writer) ?? new MailRows(writer, reader);
  rows.set(writer, made);
  return made;
}
