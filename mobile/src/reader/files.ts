import { ApiError } from "@muu/core/api/errors";
import type { JmapClient } from "@muu/core/api/jmap";
import { finalExtension, isBlockedAttachment } from "@muu/core/mail/blockedExtensions";
import { NEVER_OPENED } from "@muu/core/mail/openingFiles";
import type { EmailBodyPart } from "@muu/core/mail/types";

import type { MuuMailModule } from "../../modules/muu-mail";
import type { KeptFiles, Keeping } from "../store/files";
import type { Drawn } from "./drawn";

/**
 * What a message brings, on its way to a file of the phone: private to the app,
 * apart for each sign-in, and gone with it (accounts/signIns.ts).
 */
export type MailFiles = MuuMailModule;

export interface PartSource {
  /** Undefined while its server could not be reached: there is what the phone keeps. */
  readonly client: JmapClient | undefined;
  readonly files: MailFiles;
  readonly signInId: string;
  readonly accountId: string;
  /** Sealed, with the mail that the phone keeps. */
  readonly kept?: KeptFiles | undefined;
  /** The bytes of the message that brings it. Without them nothing of it is kept. */
  readonly message?: string | undefined;
  /** Who takes away, on leaving, what was only for drawing. */
  readonly drawn?: Drawn | undefined;
}

/** The person can come back to a file for this long. The native half counts the same for what it lends (LENT_MS). */
export const KEEP_MS = 60 * 60_000;

/**
 * Downloads a part, unless it is already here, and says where it is.
 *
 * The bytes go to the file as they arrive. Until the last one has, the file has
 * another name: one that was cut short is never taken for the whole. Whether it is whole is
 * for the answer that brings it to say. The size in the message is what its server counted some
 * day, perhaps with another version: it only says when to stop one that does not end, and which
 * ones are worth keeping.
 *
 * What was opened before may be on the phone, sealed. It comes from there, and what comes from
 * the server is sealed on its way. The file that this gives is in clear, as an app that opens
 * it needs, and goes after a while.
 */
export async function download(
  part: EmailBodyPart,
  { client, files, signInId, accountId, kept, message }: PartSource,
  onProgress: (bytes: number) => void = () => undefined,
  signal?: AbortSignal,
): Promise<string> {
  if (part.blobId === null) throw new Error("The part has no content of its own.");
  const folder = `${safe(signInId)}/${safe(`${accountId} ${part.blobId}`)}`;
  const path = `${folder}/${fileName(part)}`;
  if ((await files.use(path)) >= 0) return path;
  await files.clean(KEEP_MS);

  const most = part.size + part.size / 10 + MARGIN;
  // Two of the same part can begin in the same instant.
  const unfinished = `${folder}/.${Date.now().toString(36)}-${(begun += 1)}`;
  const put = async (chunks: AsyncGenerator<Uint8Array>, length?: number, keeping?: Keeping): Promise<string> => {
    try {
      let written = 0;
      await files.write(unfinished, new Uint8Array(0), false);
      for await (const chunk of chunks) {
        if (signal?.aborted === true) throw new Error("cancelled");
        written += chunk.length;
        if (written > most) throw new Error("It is much larger than it said");
        await files.write(unfinished, chunk, true);
        await keeping?.add(chunk);
        onProgress(written);
      }
      if (length !== undefined && written !== length) throw new Error("It ended before its end");
      await files.move(unfinished, path);
      // With another size than the one it had to have, nobody can say later that it is that one.
      await (written === part.size ? keeping?.end() : keeping?.cancel());
      return path;
    } catch (error) {
      await keeping?.cancel();
      await files.erase(unfinished).catch(() => false);
      throw error;
    }
  };
  const sealed = await kept?.read(part.blobId);
  if (sealed !== undefined) {
    try {
      return await put(sealed);
    } catch (error) {
      if (signal?.aborted === true) throw error;
      // It is damaged. The server has it.
    }
  }
  if (client === undefined) throw new ApiError("network", "The file is not on the phone");
  const response = await client.download(accountId, part.blobId, fileName(part), part.type, signal);
  return put(chunksOf(response), lengthOf(response), message === undefined ? undefined : await kept?.keep(part.blobId, message, part.size));
}

/** What the answer says that it brings. Of a compressed one it is another number, and says nothing here. */
function lengthOf({ headers }: Response): number | undefined {
  const said = headers.get("Content-Length");
  const encoding = headers.get("Content-Encoding") ?? "identity";
  return said !== null && /^\d+$/.test(said) && encoding === "identity" ? Number(said) : undefined;
}

/** On top of a tenth, how much larger than its message says a file can be. */
const MARGIN = 1024 * 1024;
let begun = 0;

async function* chunksOf(response: Response): AsyncGenerator<Uint8Array> {
  const reader = response.body?.getReader();
  // The demonstration's server answers without one.
  if (reader === undefined) {
    yield new Uint8Array(await response.arrayBuffer());
    return;
  }
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      yield value;
    }
  } finally {
    // Does nothing after the end, and lets go of the connection before it.
    await reader.cancel().catch(() => undefined);
  }
}

/** One name for each text, whatever is in it. */
export const safe = (text: string): string =>
  text.replace(/[^A-Za-z0-9-]/g, (char) => `_${char.charCodeAt(0).toString(16)}_`);

/** Those that turn text around: "foto[RLO]gnp.exe" reads "fotoexe.png". And the invisible ones. */
// eslint-disable-next-line no-control-regex -- control characters are what has to go.
const TRICKS = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g;

/**
 * The name of an attachment, as it can be shown and written. The sender chose it.
 */
export function fileName({ name, type }: Pick<EmailBodyPart, "name" | "type">): string {
  const base = (name ?? "").replace(TRICKS, "").split(/[/\\]/).pop() ?? "";
  const clean = base.replace(/[<>:"|?*]/g, "_").replace(/^[\s.]+|[\s.]+$/g, "");
  if (clean === "") return `file.${/^[a-z]+\/([a-z0-9]{1,5})$/i.exec(type)?.[1]?.toLowerCase() ?? "bin"}`;
  const extension = finalExtension(clean);
  // Its end is what says how it opens.
  const end = extension === undefined ? "" : `.${extension.slice(0, 20)}`;
  return clean.length <= 100 ? clean : `${clean.slice(0, 100 - end.length)}${end}`;
}

/** Kinds that run or install something. The app does not download them. */
export const isBlocked = (part: EmailBodyPart): boolean =>
  isBlockedAttachment(part.name ?? "") || isBlockedAttachment(fileName(part));

/**
 * Pages and the like: they can be shared, and are not opened. Told before
 * downloading, by the name or by what the sender says it is. Whatever gets past
 * this is looked at again, by the type Android gives it, when it is opened.
 */
export const isOnlyShared = (part: EmailBodyPart): boolean =>
  NEVER_OPENED.includes(finalExtension(fileName(part)) ?? "") || /html|xml$|svg|multipart|rfc822|certificate|x-pkcs/i.test(part.type);
