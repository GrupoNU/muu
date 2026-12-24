/**
 * Where a link goes, as one string, and whether its text says otherwise.
 *
 * The decision and the destination come from the same reading of the address.
 * What {@link approveLink} returns is what has to be opened, and never the text
 * it was given: a second program may read that one in another way.
 */

import { linkKind } from "./elementRules";

export interface ApprovedLink {
  /** A page, or something for the system: mail, a telephone. */
  readonly kind: "web" | "app";
  readonly address: string;
  /** The host of a page, the domain of a mail address, or "" for a telephone. */
  readonly host: string;
  /** It carries a name before the host, as in https://bank.example@evil.example/ */
  readonly hasUser: boolean;
}

export function approveLink(href: string): ApprovedLink | undefined {
  const kind = linkKind(href);
  if (kind === "none") return undefined;
  const { href: address, protocol, hostname, username, password, pathname } = new URL(href);
  // Read again it has to be the same, or somebody else may read a third thing.
  if (linkKind(address) !== kind || new URL(address).href !== address) return undefined;
  // eslint-disable-next-line no-control-regex -- none has a place in an address that was already written out.
  if (/[\u0000-\u0020\u007f\\]/.test(kind === "web" ? address : "")) return undefined;
  return {
    kind,
    address,
    host: kind === "web" ? hostname : protocol === "mailto:" ? mailHost(pathname) : "",
    hasUser: username !== "" || password !== "",
  };
}

const mailHost = (path: string): string => {
  let addresses = path;
  try {
    addresses = decodeURIComponent(path);
  } catch {
    // Compared as it is.
  }
  return hostOf(addresses.split("@").pop() ?? "") ?? "";
};

const hostOf = (name: string): string | undefined => {
  try {
    return new URL(`https://${name}/`).hostname || undefined;
  } catch {
    return undefined;
  }
};

/** Characters that are not seen, and could keep an address from being recognized. */
const UNSEEN = /[\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g;

/**
 * An address with its scheme, or a name with dots. What comes before an @ is not
 * the host. Everything has a limit: the text of a link can be the whole message.
 */
const ADDRESS =
  /(?:([a-z][a-z0-9+.-]{0,20}):\/\/)?(?:[^\s/?#@]{0,64}@)?([\p{L}\p{N}_-]{1,63}(?:[.\u3002\uff0e\uff61][\p{L}\p{N}_-]{1,63}){1,10})/giu;

/** Without a scheme, "informe.pdf" is a file and "example.com" is not. */
const ENDINGS = new Set(["com", "net", "org", "gov", "edu", "mil", "int", "info", "biz", "app", "dev", "online", "site", "shop", "store", "cloud", "xyz", "example"]);

/** The hosts a text shows, as a browser writes them. */
export function shownHosts(text: string): readonly string[] {
  const hosts: string[] = [];
  for (const [, scheme, name = ""] of text.replace(UNSEEN, "").matchAll(ADDRESS)) {
    const host = hostOf(name);
    const ending = host?.split(".").pop() ?? "";
    const looksLikeOne =
      scheme !== undefined || /^www\./i.test(name) || ENDINGS.has(ending) || /^(?:[a-z]{2}|xn--.+)$/.test(ending);
    if (host !== undefined && looksLikeOne) hosts.push(host);
  }
  return hosts;
}

/**
 * The host a link shows when it goes to another one; undefined when its text
 * makes no promise, or keeps it. A name inside the other is the same place:
 * "example.com" may well go to "www.example.com".
 */
export function misleadingHost(text: string, link: ApprovedLink): string | undefined {
  const bare = (host: string): string => host.replace(/^www\./, "").replace(/\.$/, "");
  const real = bare(link.host);
  return shownHosts(text).find((shown) => {
    const host = bare(shown);
    return host !== real && !real.endsWith(`.${host}`) && !host.endsWith(`.${real}`);
  });
}
