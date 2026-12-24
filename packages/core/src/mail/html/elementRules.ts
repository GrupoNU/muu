/**
 * What happens to one link and to one image, whatever parsed the message.
 *
 * The web applies these from DOMPurify's hook (web/src/mail/html/sanitize.ts)
 * and the phone from its walk over a parse5 tree
 * (mobile/src/reader/html/sanitize.ts). The lists of what may exist at all are
 * in policy.ts; here is what a kept `href` and a kept `src` may say.
 */

import { normalizeCid } from "./cid";
import { canonicalRemoteUrl, classifyUrl } from "./policy";

/**
 * What a link may do. "web" opens a page, "app" is handed to the system (mail,
 * telephone), and "none" loses its destination and keeps its text.
 *
 * Relative addresses and fragments are "none": there is nothing of ours for a
 * message to point at.
 */
export type LinkKind = "web" | "app" | "none";

export function linkKind(href: string): LinkKind {
  switch (classifyUrl(href)) {
    case "web":
      return "web";
    case "mailto":
    case "tel":
      return "app";
    default:
      return "none";
  }
}

/** `cite=` is never fetched, and still has no reason to hold anything but a web address. */
export const keepsCite = (cite: string): boolean => classifyUrl(cite) === "web";

export interface ImageRules {
  /** When false (the default posture), remote images lose their address. */
  readonly allowRemoteImages: boolean;
  /**
   * What an image shows instead of a remote address. Only asked when
   * `allowRemoteImages` is true; no answer leaves the image blocked.
   */
  readonly proxiedUrlFor?: ((canonicalUrl: string) => string | undefined) | undefined;
  /** What an image shows instead of a content-id (see {@link normalizeCid}). */
  readonly inlineImageFor?: ((cid: string) => string | undefined) | undefined;
  /**
   * Whether an answer of the two above may be written into the document. The
   * resolver's word is never enough: anything refused here blocks the image.
   */
  readonly accepts: {
    readonly proxied: (value: string) => boolean;
    readonly inline: (value: string) => boolean;
  };
}

/** The images of one message: what each may show, and what was left out. */
export class ImageLedger {
  private readonly remote = new Set<string>();
  private readonly cids = new Set<string>();
  /** Images left without an address: remote, or of a scheme nobody accepts. */
  blocked = 0;
  /** Inline images nobody could provide. */
  droppedInline = 0;

  constructor(private readonly rules: ImageRules) {}

  /** Canonical addresses, in document order and once each: what gets signed. */
  get remoteUrls(): readonly string[] {
    return [...this.remote];
  }

  /** Normalized content-ids, in document order and once each. */
  get inlineCids(): readonly string[] {
    return [...this.cids];
  }

  /**
   * The `src` an image may keep, or undefined for none. A remote address is
   * never returned as the sender wrote it.
   */
  resolve(src: string): string | undefined {
    const { rules } = this;
    switch (classifyUrl(src)) {
      case "data-image":
        return src; // Its bytes are here: no request, nobody learns anything.
      case "cid": {
        const cid = normalizeCid(src);
        this.cids.add(cid);
        const inline = rules.inlineImageFor?.(cid);
        if (inline !== undefined && rules.accepts.inline(inline)) return inline;
        this.droppedInline += 1;
        return undefined;
      }
      case "web": {
        const canonical = canonicalRemoteUrl(src);
        if (canonical !== undefined) {
          this.remote.add(canonical);
          const proxied = rules.allowRemoteImages ? rules.proxiedUrlFor?.(canonical) : undefined;
          if (proxied !== undefined && rules.accepts.proxied(proxied)) return proxied;
        }
        this.blocked += 1;
        return undefined;
      }
      default:
        this.blocked += 1;
        return undefined;
    }
  }
}
