import { OUTSIDE_MOST, outsideMessage, parseMailto, type OutsideMessage } from "@muu/core/mail/mailto";

import type { MuuWriteModule } from "../../modules/muu-write";
import { newName } from "../device/random";
import { fileName } from "../reader/files";
import type { AccountKey } from "../state/accounts";
import type { FileProblem, LocalDraft } from "./draft";
import type { DraftFolder } from "./draftFiles";
import type { Writing } from "./writing";

/** A file that another app lent, on its way to a copy of ours. */
export interface ArrivedFile {
  readonly state: "coming" | "here" | "tooLarge" | "noRoom" | "unreadable";
  /** What the other app says. */
  readonly name: string;
  readonly type: string;
  /** In bytes, of the copy once it is here. */
  readonly size: number;
  readonly path: string;
}

/** Something that another app, or a link, asked to be written. Its words are as they came. */
export interface Arrival {
  readonly id: string;
  readonly link: string;
  readonly to: readonly string[];
  readonly cc: readonly string[];
  readonly bcc: readonly string[];
  readonly subject: string;
  readonly text: string;
  readonly files: readonly ArrivedFile[];
  /** Files that were named and could not be taken. */
  readonly refused: number;
  readonly cut: boolean;
  /** Of a link in a message: the account that reads it is the one that writes. */
  readonly account?: AccountKey;
}

/** What the phone keeps of them (modules/muu-write, Arrivals.kt). */
export type Door = Pick<MuuWriteModule, "arrivals" | "closeArrival" | "closeArrivals" | "arrivalsTurnedAway"> & {
  readonly addListener: (event: "onArrivals", listener: () => void) => unknown;
};

/** What it says, fit to be in a draft. */
export function messageOf({ link, to, cc, bcc, subject, text, cut }: Arrival): OutsideMessage {
  const linked = parseMailto(link);
  const all = outsideMessage({
    to: [...(linked?.to ?? []), ...to],
    cc: [...(linked?.cc ?? []), ...cc],
    bcc: [...(linked?.bcc ?? []), ...bcc],
    // The link says it, and the fields are for what it does not.
    subject: linked?.subject || subject,
    body: linked?.body || text,
  });
  return { ...all, cut: all.cut || cut || linked?.cut === true };
}

type Folder = Pick<DraftFolder, "move" | "size">;

/** With no room on the phone, how often it is tried again. */
const AGAIN_MS = 15_000;

const CODES: Readonly<Record<"tooLarge" | "noRoom" | "unreadable", string>> = { tooLarge: "ERR_TOO_LARGE", noRoom: "ERR_NO_ROOM", unreadable: "" };

/**
 * What came from outside and is not a draft yet, in the order it came.
 *
 * Each one becomes one draft, with its own name: when the app is closed in the
 * middle, the same one is found and finished, and never made again. It leaves the
 * phone's list only when everything of it is in the draft, on the disk.
 */
export class Arrivals {
  private known: readonly Arrival[] = [];
  /** Links of the messages that are read here. They are in memory only: the message is still there. */
  private own: readonly Arrival[] = [];
  private state: readonly Arrival[] = [];
  private turnedAway = 0;
  private readonly opened = new Set<string>();
  private readonly filling = new Set<string>();
  /** Those with every file in its draft, or named there as lost. */
  private readonly whole = new Set<string>();
  private readonly listeners = new Set<() => void>();

  constructor(private readonly door: Door | undefined) {
    door?.addListener("onArrivals", () => {
      this.read();
    });
    this.read();
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly getState = (): readonly Arrival[] => this.state;

  /** How many were not even taken: too many wait. */
  readonly getTurnedAway = (): number => this.turnedAway;

  private read(): void {
    this.turnedAway = this.door?.arrivalsTurnedAway() ?? 0;
    try {
      this.known = JSON.parse(this.door?.arrivals() ?? "[]") as readonly Arrival[];
    } catch {
      this.known = [];
    }
    this.tell();
  }

  private tell(): void {
    this.state = [...this.known, ...this.own];
    for (const listener of this.listeners) listener();
  }

  /** A link that writes a mail, touched in a message. */
  begin(link: string, account: AccountKey): void {
    // One more than is read: then it is known that there was more.
    const read = link.slice(0, OUTSIDE_MOST.link + 1);
    this.own = [...this.own, { id: newName(), link: read, to: [], cc: [], bcc: [], subject: "", text: "", files: [], refused: 0, cut: false, account }];
    this.tell();
  }

  find(id: string): Arrival | undefined {
    return this.state.find((one) => one.id === id);
  }

  /** The next one that nobody was shown, and that it was. */
  next(): Arrival | undefined {
    return this.state.find(({ id }) => !this.opened.has(id));
  }

  show(id: string): void {
    this.opened.add(id);
    this.tell();
  }

  /** How many are on the screen: drafts that came from here, among the open ones, and those about to be one. */
  countShown(open: ReadonlySet<string>): number {
    return [...this.opened].filter((id) => open.has(id) || this.find(id) !== undefined).length;
  }

  /** Its files are still coming: the message is not whole, and must not leave. */
  isComing(id: string): boolean {
    return !this.whole.has(id) && (this.find(id)?.files.length ?? 0) > 0;
  }

  /** It is a draft now, or it is not wanted. */
  close(id: string): void {
    this.own = this.own.filter((one) => one.id !== id);
    if (this.known.some((one) => one.id === id)) {
      this.known = this.known.filter((one) => one.id !== id);
      this.door?.closeArrival(id);
    }
    this.tell();
  }

  /** Whoever these were shared for has no account here any more, or its server said to erase. All but the ones that are a draft of somebody who stays. */
  clear(but: readonly string[]): void {
    const isKept = ({ id }: Arrival): boolean => but.includes(id);
    this.own = this.own.filter(isKept);
    this.known = this.known.filter(isKept);
    this.door?.closeArrivals(but);
    this.tell();
  }

  /** Puts it in the draft that has its name, which is empty, or was left halfway when the app was closed. */
  async fill(id: string, writing: Writing, folder: Folder): Promise<void> {
    const arrival = this.find(id);
    if (arrival === undefined || this.filling.has(id)) return;
    this.filling.add(id);
    try {
      const { cut, body, subject, ...people } = messageOf(arrival);
      if (writing.find(id)?.edits === 0) {
        const named = (list: readonly string[]): LocalDraft["to"] => list.map((email) => ({ name: null, email }));
        writing.edit(id, (draft) => ({
          ...draft,
          to: named(people.to),
          cc: named(people.cc),
          bcc: named(people.bcc),
          subject,
          body: { text: body, spans: [] },
          outside: { refused: arrival.refused, isCut: cut },
        }));
      }
      // The words are on the disk before the first file leaves its place.
      await writing.flush();
      for (let at = 0; at < arrival.files.length; at += 1) {
        const file = await this.settled(id, at);
        // Thrown away, or its account left the phone.
        if (file === undefined || writing.find(id) === undefined) break;
        await this.attach(id, `${id}-${at}`, file, writing, folder);
      }
      this.whole.add(id);
      this.tell();
      await this.stored(id, writing);
    } catch {
      // Its account left the phone in the middle, and took the draft with it.
    } finally {
      this.filling.delete(id);
      this.close(id);
    }
  }

  private async attach(id: string, fileId: string, { state, name, type, size, path }: ArrivedFile, writing: Writing, folder: Folder): Promise<void> {
    const before = writing.find(id)?.files.find((one) => one.id === fileId);
    if (before !== undefined) {
      // It was put here before the app was closed. Or it was about to.
      if (before.copy !== undefined || before.blobId !== undefined || state !== "here") return;
      writing.detach(id, fileId);
    }
    const problem: FileProblem | undefined = state === "here" || state === "coming" ? undefined : state;
    await writing.attach(id, { id: fileId, name: fileName({ name, type }), type, size }, async (to, most) => {
      if (problem !== undefined || size > most) {
        const code = problem === undefined ? CODES.tooLarge : CODES[problem];
        throw Object.assign(new Error("The file did not come"), { code });
      }
      // It may be there already, if the app was closed before it could write that down. Or nowhere.
      await folder.move(path, to).catch(() => undefined);
      if ((await folder.size(to)) !== size) throw new Error("The file is gone");
      return size;
    });
  }

  /**
   * Resolves when the draft is on the disk, or there is none any more. While there is no room
   * for it, what came stays on the list: if the app is closed, that is all there is.
   */
  private async stored(id: string, writing: Writing): Promise<void> {
    await writing.flush();
    const isOver = (): boolean => writing.find(id) === undefined || !writing.getState().unstored.has(id);
    if (isOver()) return;
    await new Promise<void>((resolve) => {
      const again = setInterval(() => void writing.flush(), AGAIN_MS);
      const stop = writing.subscribe(() => {
        if (!isOver()) return;
        clearInterval(again);
        stop();
        resolve();
      });
    });
  }

  /** Resolves when nobody is bringing it any more. Undefined when nobody wants it. */
  private settled(id: string, at: number): Promise<ArrivedFile | undefined> {
    return new Promise((resolve) => {
      const look = (): boolean => {
        const file = this.find(id)?.files[at];
        if (file?.state === "coming") return false;
        resolve(file);
        return true;
      };
      if (look()) return;
      const stop = this.subscribe(() => {
        if (look()) stop();
      });
    });
  }
}
