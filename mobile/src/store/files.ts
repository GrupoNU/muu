import type { AccountStore } from "./stores";
import type { Conditions } from "./bodies";
import type { MailRows } from "./mail";

/** The files of an account, sealed. What modules/muu-store has of it (folder/SealedFiles.kt). */
export interface SealedFiles {
  /** Adds the next block. Number 0 makes the file. Rejects when it, or its account, is not there any more. */
  sealBlock(folder: string, name: string, key: string, about: string, number: number, bytes: Uint8Array, last: boolean): Promise<void>;
  /** 0: it is not here, or was cut. */
  sealedBlocks(folder: string, name: string): Promise<number>;
  /** Text with one character for each byte. Rejects for anything that is not what was sealed. */
  openBlock(folder: string, name: string, key: string, about: string, number: number): Promise<string>;
  eraseSealed(folder: string, name: string): Promise<boolean>;
  sealedNames(folder: string): Promise<string[]>;
  conditions(): Promise<Conditions>;
}

export const BLOCK = 64 * 1024;
const MB = 1024 * 1024;
/** Of each account (docs/specs/L2-mobile-store.md §7.7). The least used leave first. */
export const MOST_FILES = 500 * MB;
/** One alone does not take the place of all the others. */
const MOST_ONE = MOST_FILES / 4;
/** What the phone has to have left after keeping one (§10.2). */
const LEFT_FREE = 500 * MB;

export interface KeptFilesOptions {
  readonly sealed: SealedFiles;
  /** The copy of the account and its folder, open. Rejects while they cannot be used. */
  readonly open: () => Promise<{ readonly rows: MailRows; readonly account: Pick<AccountStore, "folder" | "files"> }>;
  readonly random: () => string;
  readonly now: () => number;
  /** Nothing of what is here is to be given: {@link MailSync.isShut}. */
  readonly isShut?: () => boolean;
}

/** A file on its way here. Nothing of it rejects: keeping it is not what the person asked for. */
export interface Keeping {
  add(bytes: Uint8Array): Promise<void>;
  /** The last byte arrived. */
  end(): Promise<void>;
  cancel(): Promise<void>;
}

/** What messages brought and somebody opened, to open it again without a connection. */
export class KeptFiles {
  /** Not in the list yet. */
  private readonly arriving = new Set<string>();

  constructor(private readonly options: KeptFilesOptions) {}

  /** Its bytes, whole and as they were sealed, or undefined. When reading it rejects, it is not here any more. */
  async read(blob: string): Promise<AsyncGenerator<Uint8Array> | undefined> {
    const { sealed, open, now, isShut } = this.options;
    if (isShut?.() === true) return undefined;
    try {
      const { rows, account } = await open();
      const file = await rows.contents.file(blob);
      if (file === undefined) return undefined;
      const count = await sealed.sealedBlocks(account.folder, file.name);
      if (count === 0) {
        await this.forget(file.name);
        return undefined;
      }
      await rows.contents.openedFile(blob, Math.floor(now() / 1000));
      return this.blocks(account, file.name, blob, count);
    } catch {
      return undefined;
    }
  }

  private async *blocks({ folder, files }: Pick<AccountStore, "folder" | "files">, name: string, blob: string, count: number): AsyncGenerator<Uint8Array> {
    for (let number = 0; number < count; number += 1) {
      let text: string;
      try {
        text = await this.options.sealed.openBlock(folder, name, files, blob, number);
      } catch (error) {
        await this.forget(name);
        throw error;
      }
      yield Uint8Array.from(text, (char) => char.charCodeAt(0));
    }
  }

  private async forget(name: string): Promise<void> {
    const { rows, account } = await this.options.open();
    await rows.contents.dropFile(name);
    await this.options.sealed.eraseSealed(account.folder, name);
  }

  /** To keep one while it is downloaded. Undefined: it is too large, or there is no room. */
  async keep(blob: string, owner: string, size: number): Promise<Keeping | undefined> {
    const { sealed, open, random, now } = this.options;
    let opened: Awaited<ReturnType<KeptFilesOptions["open"]>>;
    try {
      // What the message says that it has. What arrives is counted too. It is written twice: here, and in clear for who opens it.
      if (size > MOST_ONE || (await sealed.conditions()).free - 2 * size < LEFT_FREE) return undefined;
      opened = await open();
    } catch {
      return undefined;
    }
    const { rows, account } = opened;
    const name = random();
    let held = new Uint8Array(0);
    let number = 0;
    let written = 0;
    let isOver = false;
    this.arriving.add(name);
    const cancel = async (): Promise<void> => {
      if (isOver) return;
      isOver = true;
      await sealed.eraseSealed(account.folder, name).catch(() => false);
      this.arriving.delete(name);
    };
    const seal = async (bytes: Uint8Array, last: boolean): Promise<void> => {
      await sealed.sealBlock(account.folder, name, account.files, blob, number, bytes, last);
      number += 1;
      written += bytes.length;
      if (written > MOST_ONE) throw new Error("It is larger than it said");
    };
    const attempt = async (work: () => Promise<void>): Promise<void> => {
      if (isOver) return;
      try {
        await work();
      } catch {
        await cancel();
      }
    };
    return {
      add: (bytes) =>
        attempt(async () => {
          const all = new Uint8Array(held.length + bytes.length);
          all.set(held);
          all.set(bytes, held.length);
          let at = 0;
          // The last block says that it is, so one always waits.
          for (; all.length - at > BLOCK; at += BLOCK) await seal(all.subarray(at, at + BLOCK), false);
          held = all.slice(at);
        }),
      end: () =>
        attempt(async () => {
          await seal(held, true);
          // Only now it can be found: one that was cut is nobody's, and goes when things are put in order.
          if (!(await rows.contents.addFile({ blob, owner, name, size: written }, Math.floor(now() / 1000)))) throw new Error("Its message is not here");
          isOver = true;
          this.arriving.delete(name);
          await this.tidy().catch(() => undefined);
        }),
      cancel,
    };
  }

  /** The least used leave, those whose message is gone, and what was cut. */
  async tidy(): Promise<void> {
    const { sealed, open } = this.options;
    const { rows, account } = await open();
    // In this order: one that is added after looking is not in this list.
    const there = await sealed.sealedNames(account.folder);
    const arriving = new Set(this.arriving);
    const listed = await rows.contents.tidyFiles(MOST_FILES);
    for (const name of there) if (!listed.has(name) && !arriving.has(name)) await sealed.eraseSealed(account.folder, name);
  }
}
