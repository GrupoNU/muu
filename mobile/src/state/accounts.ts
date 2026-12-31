import type { ApiErrorKind } from "@muu/core/api/errors";
import type { JmapSession } from "@muu/core/api/jmap";

/**
 * Who is signed in, and which mailboxes that opens.
 *
 * Decision A-M7 of the mobile plan: a sign-in is NOT an account. One sign-in
 * (one device session on one server) can open several JMAP accounts, such as a
 * person's own mailbox and the support mailbox they share. Everything stored,
 * listed or notified is therefore keyed by server + sign-in + account id, and
 * nothing in the app may assume there is one account per sign-in.
 */

/** One device session on one server. */
export interface SignIn {
  readonly id: string;
  /** The server's origin, such as https://mail.example.com */
  readonly server: string;
  readonly status: Code<SignInStatus>;
}

/** The states this build understands. See {@link readCode}. */
export const SIGN_IN_STATUSES = ["active", "suspended", "revoked"] as const;
export type SignInStatus = (typeof SIGN_IN_STATUSES)[number];

/**
 * A state sent by a server (A-M8).
 *
 * An installed app cannot be corrected from the server, so a newer server WILL
 * send a code this build has never heard of. It becomes "unknown", which every
 * screen has to handle, and is never shown as a success or as a failure.
 */
export type Code<T extends string> = T | "unknown";

export function readCode<T extends string>(known: readonly T[], raw: unknown): Code<T> {
  return typeof raw === "string" && (known as readonly string[]).includes(raw)
    ? (raw as T)
    : "unknown";
}

/** Names one account among every account in the app. */
export interface AccountRef {
  readonly server: string;
  readonly signInId: string;
  readonly accountId: string;
}

/** The string form of a reference: a map key, a route parameter, a list key. */
export type AccountKey = string & { readonly __accountKey: true };

export function accountKey(ref: AccountRef): AccountKey {
  // Encoded one by one, so that no part can spell the separator. With "~" for
  // "%", because the key travels in routes and the router decodes percent signs.
  const encode = (part: string): string =>
    encodeURIComponent(part).replaceAll("~", "%7E").replaceAll("%", "~");
  return [ref.server, ref.signInId, ref.accountId].map(encode).join("|") as AccountKey;
}

/**
 * Why the accounts of a sign-in cannot be used right now. Codes come from the
 * server and may be new: read them with a default.
 */
export type Trouble =
  /** The session ended. `erased`: the server told this phone to erase, and it did. */
  | { readonly kind: "ended"; readonly reason: string; readonly erased: boolean }
  /** The session is good and the mailbox is not: suspended, disabled... */
  | { readonly kind: "blocked"; readonly code: string }
  /** This phone's clock is wrong. */
  | { readonly kind: "clock" }
  /** The server has not answered yet since the app started. */
  | { readonly kind: "unreachable"; readonly error: ApiErrorKind };

/** What the interface shows about an account. */
export interface Account {
  readonly key: AccountKey;
  readonly ref: AccountRef;
  /** The company's name, or the account's own when it has no brand. */
  readonly name: string;
  readonly address: string;
  /** Every address that means "me" in this account. */
  readonly ownAddresses: readonly string[];
  readonly isPersonal: boolean;
  /** The server takes no mail to send from it. Reading and tidying go on. */
  readonly readOnly: boolean;
  readonly brand: AccountBrand;
}

/** The part of the server's brand document the app paints with. */
export interface AccountBrand {
  readonly primary: string;
  readonly onPrimary?: string | undefined;
  /** The name of a drawing of the demonstration. None: the initials. */
  readonly glyph?: string | undefined;
  /** The company's picture, with its own ground, on its own server. */
  readonly picture?: string | undefined;
  /** The colour of its edge. Undefined: the server is older than that, and its picture has a margin. */
  readonly plate?: string | undefined;
  /** Where the company says to ask for help: a web or a mail address. */
  readonly support?: string | undefined;
}

/**
 * The accounts one sign-in opens, in the server's order with the primary first.
 *
 * Read from the JMAP session, which lists all of them (RFC 8620 §2); the
 * sign-in itself says nothing about how many there are.
 */
export function accountsOf(signIn: SignIn, session: JmapSession, brand: AccountBrand & { readonly name?: string }): Account[] {
  const primary = new Set(Object.values(session.primaryAccounts));
  return Object.entries(session.accounts)
    .map(([accountId, info]) => {
      const ref: AccountRef = { server: signIn.server, signInId: signIn.id, accountId };
      const isPrimary = primary.has(accountId);
      // The JMAP account name is the address for a mailbox of one's own.
      const address = info.name.includes("@") ? info.name : session.username;
      return {
        key: accountKey(ref),
        ref,
        name: isPrimary ? (brand.name ?? info.name) : info.name,
        address,
        ownAddresses: [address],
        isPersonal: info.isPersonal,
        readOnly: info.isReadOnly,
        brand: {
          primary: brand.primary,
          onPrimary: brand.onPrimary,
          glyph: brand.glyph,
          picture: brand.picture,
          plate: brand.plate,
          support: brand.support,
        },
        isPrimary,
      };
    })
    .sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary))
    .map(({ isPrimary: _isPrimary, ...account }) => account);
}
