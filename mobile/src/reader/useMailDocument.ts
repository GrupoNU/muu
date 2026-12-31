import { ApiError, apiErrorFromThrown } from "@muu/core/api/errors";
import { signImageProxyUrls } from "@muu/core/mail/api";
import { partsToInline } from "@muu/core/mail/html/inlineImages";
import { splitQuotedTail } from "@muu/core/mail/html/quotedTail";
import type { EmailBodyPart } from "@muu/core/mail/types";
import { useEffect, useState } from "react";

import { pageAddress } from "../net/wire";
import { download, safe, type PartSource } from "./files";
import { sanitizeInPieces, type ImageSource, type PhoneHtml } from "./html/sanitize";

/** Pictures the message brought. They go to files, so only the screen limits them. */
const INLINE_LIMITS = { image: 15 * 1024 * 1024, total: 60 * 1024 * 1024 };
/** What the server signs in one request. */
const SIGN_AT_ONCE = 100;
const DOWNLOADS_AT_ONCE = 2;

export interface MailDocumentInput {
  readonly html: string;
  readonly attachments: readonly EmailBodyPart[];
  /** Whether images from outside may be shown now. */
  readonly remoteImages: boolean;
  readonly dark: boolean;
  /** Without it there are no pictures, and the message still reads. */
  readonly source: PartSource | undefined;
  /** The account's server. */
  readonly server: string;
  /** The message is near the screen. Away from it, nothing is asked for. */
  readonly near: boolean;
}

export type MailDocument =
  | { readonly status: "working" }
  /** Nothing safe can be drawn. */
  | { readonly status: "failed" }
  | {
      readonly status: "ready";
      readonly visible: string;
      readonly quoted: string;
      readonly text: string;
      readonly blockedImages: number;
      /** Where each picture is, as MailWebView wants it. */
      readonly places: Readonly<Record<string, string>>;
      /** Those from outside. "offline": there was nobody to ask. */
      readonly imagesFailed: "offline" | "failed" | undefined;
      /** Parts already drawn in the message, by content-id. */
      readonly drawn: ReadonlySet<string>;
      readonly links: PhoneHtml["links"];
    };

interface Prepared extends PhoneHtml {
  readonly visible: string;
  readonly quoted: string;
}

/** The only address a remote image of an account can start with. */
export const proxyOf = (server: string): string => pageAddress(`${server}/jmap/imgproxy?`);

/**
 * From the HTML of a message to what the WebView is given: the clean document,
 * and apart from it, as they are found, the places of its pictures.
 */
export function useMailDocument(input: MailDocumentInput): MailDocument {
  const { html, attachments, remoteImages, dark, source, server, near } = input;
  const [prepared, setPrepared] = useState<Prepared | "failed">();
  const [places, setPlaces] = useState<Readonly<Record<string, string>>>({});
  const [imagesFailed, setImagesFailed] = useState<"offline" | "failed">();

  useEffect(() => {
    let left = false;
    // The first pause is also the frame that shows the message's head.
    const pause = (): Promise<void> =>
      new Promise((resolve, reject) => {
        setTimeout(() => {
          if (left) reject(new Error("Nobody is looking any more."));
          else resolve();
        }, 0);
      });
    const work = async (): Promise<void> => {
      await pause();
      setPlaces({});
      setImagesFailed(undefined);
      const hasInline = (cid: string): boolean =>
        source !== undefined && partsToInline([cid], attachments, INLINE_LIMITS).length > 0;
      const result = await sanitizeInPieces(html, { remoteImages, dark, hasInline }, pause);
      setPrepared(result.html.trim() === "" ? "failed" : { ...result, ...splitQuotedTail(result.html) });
    };
    work().catch(() => {
      if (!left) setPrepared("failed");
    });
    return () => {
      left = true;
    };
  }, [html, attachments, remoteImages, dark, source]);

  useEffect(() => {
    if (!near || prepared === undefined || prepared === "failed" || prepared.images.length === 0) return undefined;
    // Again each time the message comes back to the screen: the signatures of the
    // server last an hour, and the files are already here.
    const cancel = new AbortController();
    const put = (found: Readonly<Record<string, string>>): void => {
      if (!cancel.signal.aborted) setPlaces((before) => ({ ...before, ...found }));
    };
    void findRemote(prepared.images, source, server, cancel.signal).then(
      put,
      (error: unknown) => {
        if (cancel.signal.aborted) return;
        put(nowhere(prepared.images, (image) => "remote" in image));
        setImagesFailed(apiErrorFromThrown(error).kind === "network" ? "offline" : "failed");
      },
    );
    void findInline(prepared.images, attachments, source, put, cancel.signal);
    return () => {
      cancel.abort();
    };
  }, [prepared, near, source, server, attachments]);

  if (prepared === undefined) return { status: "working" };
  if (prepared === "failed") return { status: "failed" };
  return {
    status: "ready",
    visible: prepared.visible,
    quoted: prepared.quoted,
    text: prepared.text,
    blockedImages: prepared.blockedImages,
    places,
    imagesFailed,
    links: prepared.links,
    drawn: new Set(prepared.images.flatMap((image) => ("cid" in image ? [image.cid] : []))),
  };
}

const nowhere = (images: readonly ImageSource[], which: (image: ImageSource) => boolean): Record<string, string> =>
  Object.fromEntries(images.flatMap((image, index) => (which(image) ? [[String(index), ""]] : [])));

/** Signed by the account's server, that is the only one they are asked of. */
async function findRemote(
  images: readonly ImageSource[],
  source: PartSource | undefined,
  server: string,
  signal: AbortSignal,
): Promise<Readonly<Record<string, string>>> {
  const urls = images.flatMap((image) => ("remote" in image ? [image.remote] : []));
  if (urls.length === 0) return {};
  const client = source?.client;
  if (client === undefined) throw new ApiError("network", "There is no server to ask.");
  const signed = new Map<string, string>();
  for (let at = 0; at < urls.length; at += SIGN_AT_ONCE) {
    for (const [url, path] of await signImageProxyUrls(client, urls.slice(at, at + SIGN_AT_ONCE), signal)) {
      signed.set(url, path);
    }
  }
  return Object.fromEntries(
    images.flatMap((image, index) => {
      if (!("remote" in image)) return [];
      const path = signed.get(image.remote);
      // The server refused this one. It stays without a picture.
      return [[String(index), path === undefined ? "" : pageAddress(`${server}${path}`)]];
    }),
  );
}

let kept = 0;

/** A picture written in the message, as a file: there its size is looked at like any other's. */
async function keep(data: string, source: PartSource | undefined): Promise<string> {
  const base64 = /;base64,(.*)$/is.exec(data)?.[1];
  if (base64 === undefined || source === undefined) return "";
  const bytes = Uint8Array.from(atob(base64.replace(/\s+/g, "")), (char) => char.charCodeAt(0));
  const path = `${safe(source.signInId)}/data/${Date.now().toString(36)}-${(kept += 1)}`;
  await source.files.write(path, bytes, false);
  source.drawn?.add(path);
  return path;
}

async function findInline(
  images: readonly ImageSource[],
  parts: readonly EmailBodyPart[],
  source: PartSource | undefined,
  put: (found: Readonly<Record<string, string>>) => void,
  signal: AbortSignal,
): Promise<void> {
  for (const [index, image] of images.entries()) {
    if ("data" in image) put({ [String(index)]: await keep(image.data, source).catch(() => "") });
  }
  const wanted = images.flatMap((image, index) => ("cid" in image ? [{ cid: image.cid, index }] : []));
  const chosen = new Map(
    partsToInline(wanted.map(({ cid }) => cid), parts, INLINE_LIMITS).map(({ cid, part }) => [cid, part]),
  );
  const next = async (): Promise<void> => {
    for (let item = wanted.shift(); item !== undefined; item = wanted.shift()) {
      const part = chosen.get(item.cid);
      const path =
        part === undefined || source === undefined
          ? ""
          : await download(part, source, undefined, signal).catch(() => "");
      if (path !== "") source?.drawn?.add(path);
      put({ [String(item.index)]: path });
    }
  };
  await Promise.all(Array.from({ length: DOWNLOADS_AT_ONCE }, next));
}
