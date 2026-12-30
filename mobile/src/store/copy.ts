import { StoreError, type Connection } from "./db";
import type { Keeper } from "./keeper";
import { MailRows, prepareMail } from "./mail";

const rows = new WeakMap<Connection, MailRows>();

/**
 * The copy of the mail of an account, ready to be read. One of another version, or damaged,
 * is erased and begins from nothing: once, and whatever fails after that is for the next start.
 */
export async function openCopy(keeper: Pick<Keeper, "openMail" | "eraseMail">, signInId: string, accountId: string): Promise<MailRows> {
  try {
    return await openOnce(keeper, signInId, accountId);
  } catch (error) {
    // Nobody knows what any other is, and nothing is erased for it.
    if (!(error instanceof StoreError) || (error.trouble !== "newer" && error.trouble !== "damaged")) throw error;
    await keeper.eraseMail(signInId, accountId);
    return openOnce(keeper, signInId, accountId);
  }
}

async function openOnce(keeper: Pick<Keeper, "openMail">, signInId: string, accountId: string): Promise<MailRows> {
  const { writer, reader } = await keeper.openMail(signInId, accountId);
  const known = rows.get(writer);
  if (known !== undefined) return known;
  await prepareMail(writer);
  // Two may have waited for the same.
  const made = rows.get(writer) ?? new MailRows(writer, reader);
  rows.set(writer, made);
  return made;
}
