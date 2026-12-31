import { safe } from "../reader/files";
import { readDraft, type LocalDraft, type Quote } from "./draft";

/**
 * Where what somebody is writing is kept: a folder for each sign-in, private to
 * the app, that Android does not empty by itself. Text is encrypted with a key of
 * that sign-in in the phone's own hardware (modules/muu-write). The files to
 * attach are plain, and erased as soon as the server has them.
 */
export interface WritingFiles {
  /** Replaces the whole file, or leaves the one there was. Never half of one. */
  seal(path: string, text: string): Promise<void>;
  /** Null when there is none. Rejects when it cannot be read. */
  unseal(path: string): Promise<string | null>;
  /** Names of files and folders right inside. */
  list(folder: string): Promise<string[]>;
  /** A file or a folder, and for the folder of a sign-in its key too. True when nothing is left. */
  erase(path: string): Promise<boolean>;
  move(from: string, to: string): Promise<void>;
  /** In bytes, or -1. */
  size(path: string): Promise<number>;
}

const DRAFT = ".draft";
const QUOTE = ".quote";
const SETTINGS = "settings";
const COPIES = "files";
/** The only folder another app can write to, and that one file at a time (modules/muu-write). */
const CAMERA = "camera";
/** What other apps sent, until it is in a draft. It is of nobody yet, and looks after itself (Arrivals.kt). */
const ARRIVED = "arrived";

/** What the person set for this phone and one account. */
export interface WritingSettings {
  /** By account id. Undefined: the account's own signature. */
  readonly signatures: Readonly<Record<string, string>>;
}

export type FolderEvent =
  | { readonly kind: "erased"; readonly signInId: string }
  /** It is on the phone, and closed: it cannot be shown nor sent now. */
  | { readonly kind: "closed"; readonly signInId: string; readonly accountId?: string | undefined }
  /** These can be read now, or came back. */
  | { readonly kind: "opened"; readonly drafts: readonly LocalDraft[] }
  | { readonly kind: "moved"; readonly from: string; readonly to: string };

type DraftName = Pick<LocalDraft, "account" | "id">;

/** Where the engine keeps what somebody is writing ({@link DraftFiles}, {@link OwnDrafts}). */
export interface DraftFolder {
  readonly subscribe: (listener: (event: FolderEvent) => void) => () => void;
  /** Whoever has something only in memory, for before an account is closed. */
  readonly beforeClosing?: (flush: (account: Pick<LocalDraft["account"], "signInId" | "accountId">) => Promise<void>) => void;
  /** Makes room for the first one of an account. */
  readonly prepare?: (account: LocalDraft["account"]) => Promise<void>;
  /** Resolves when it is on the disk: the promise of not sending twice rests on that. */
  save(draft: LocalDraft): Promise<void>;
  saveQuote(draft: DraftName, quote: Quote): Promise<void>;
  quote(draft: DraftName): Promise<Quote | undefined>;
  /** Throws when the account has no place here now. */
  copyPath(draft: DraftName, fileId: string): string;
  cameraPath(fileId: string): string;
  size(path: string): Promise<number>;
  move(from: string, to: string): Promise<void>;
  eraseCopy(path: string): Promise<void>;
  remove(draft: DraftName): Promise<void>;
  /** What can be read now. More may come as an event. */
  load(signInIds: readonly string[]): Promise<readonly LocalDraft[]>;
  loadOf(signInId: string): Promise<readonly LocalDraft[]>;
  settings(signInId: string): Promise<WritingSettings>;
  setSignature(signInId: string, accountId: string, text: string | undefined): Promise<void>;
  /** False for an account whose writing here is of another address (§4.1). */
  readonly isOf?: (account: LocalDraft["account"], address: string) => boolean;
}

/**
 * The drafts of every sign-in, stored. When a sign-in is erased nothing can be
 * written in its name any more: a save that was on its way would bring back what
 * was just erased.
 */
export class DraftFiles implements DraftFolder {
  private readonly gone = new Set<string>();
  private setting: Promise<void> = Promise.resolve();
  private readonly listeners = new Set<(event: FolderEvent) => void>();

  constructor(readonly files: WritingFiles) {}

  readonly subscribe = (listener: (event: FolderEvent) => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private tell(event: FolderEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  private pathOf({ account, id }: Pick<LocalDraft, "account" | "id">, end: string): string {
    if (this.gone.has(account.signInId)) throw new Error("The account is not on this phone any more.");
    return `${safe(account.signInId)}/${safe(id)}${end}`;
  }

  async save(draft: LocalDraft): Promise<void> {
    await this.files.seal(this.pathOf(draft, DRAFT), JSON.stringify(draft));
    // Erased while it was being written.
    if (this.gone.has(draft.account.signInId)) await this.files.erase(safe(draft.account.signInId));
  }

  saveQuote(draft: Pick<LocalDraft, "account" | "id">, quote: Quote): Promise<void> {
    return this.files.seal(this.pathOf(draft, QUOTE), JSON.stringify(quote));
  }

  async quote(draft: Pick<LocalDraft, "account" | "id">): Promise<Quote | undefined> {
    const text = await this.files.unseal(this.pathOf(draft, QUOTE));
    return text === null ? undefined : (JSON.parse(text) as Quote);
  }

  /** Where the copy of a file goes. */
  copyPath(draft: Pick<LocalDraft, "account" | "id">, fileId: string): string {
    return `${this.pathOf(draft, "")}.${COPIES}/${safe(fileId)}`;
  }

  /** Where the camera leaves a picture, until it is moved to {@link copyPath}. */
  cameraPath(fileId: string): string {
    return `${CAMERA}/${safe(fileId)}`;
  }

  size(path: string): Promise<number> {
    return this.files.size(path);
  }

  move(from: string, to: string): Promise<void> {
    return this.files.move(from, to);
  }

  async eraseCopy(path: string): Promise<void> {
    await this.files.erase(path).catch(() => false);
  }

  /** Everything of one draft. */
  async remove(draft: Pick<LocalDraft, "account" | "id">): Promise<void> {
    if (this.gone.has(draft.account.signInId)) return;
    // The draft first: without it, the rest is nobody's.
    for (const end of [DRAFT, QUOTE, `.${COPIES}`]) await this.files.erase(this.pathOf(draft, end));
  }

  /** The drafts of these sign-ins. What belongs to any other is erased: nobody can open it. */
  async load(signInIds: readonly string[]): Promise<readonly LocalDraft[]> {
    const wanted = new Map(signInIds.map((id) => [safe(id), id]));
    const drafts: LocalDraft[] = [];
    for (const folder of await this.files.list("")) {
      if (folder === CAMERA || folder === ARRIVED) continue;
      const id = wanted.get(folder);
      if (id === undefined) await this.files.erase(folder);
      else drafts.push(...(await this.loadOf(id)));
    }
    const awaited = new Set(drafts.flatMap(({ files }) => files.map((file) => file.awaited)));
    for (const name of await this.files.list(CAMERA)) {
      if (!awaited.has(`${CAMERA}/${name}`)) await this.eraseCopy(`${CAMERA}/${name}`);
    }
    return drafts;
  }

  /** The drafts in the folder of one sign-in. */
  async loadOf(signInId: string): Promise<readonly LocalDraft[]> {
    const folder = safe(signInId);
    const names = await this.files.list(folder);
    const drafts: LocalDraft[] = [];
    for (const name of names.filter((one) => one.endsWith(DRAFT))) {
      try {
        const draft = readDraft(JSON.parse((await this.files.unseal(`${folder}/${name}`)) ?? "null"));
        // One that names another sign-in than its folder is not believed.
        if (draft?.account.signInId === signInId) drafts.push(draft);
      } catch {
        // It stays where it is. A later build may read it.
      }
    }
    const known = new Set(names.filter((one) => one.endsWith(DRAFT)).map((one) => one.slice(0, -DRAFT.length)));
    for (const name of names) {
      const owner = [QUOTE, `.${COPIES}`].map((end) => (name.endsWith(end) ? name.slice(0, -end.length) : undefined)).find(Boolean);
      if (owner !== undefined && !known.has(owner)) await this.files.erase(`${folder}/${name}`).catch(() => false);
    }
    return drafts;
  }

  /**
   * The same person entered again, under another sign-in: what they were writing
   * goes on being theirs.
   */
  async adopt(from: string, to: string): Promise<void> {
    const drafts = await this.loadOf(from);
    const rename = (path: string): string => (path.startsWith(`${safe(from)}/`) ? safe(to) + path.slice(safe(from).length) : path);
    for (const draft of drafts) await this.adoptOne(draft, to, rename).catch(() => undefined);
    const settings = await this.settings(from);
    if (Object.keys(settings.signatures).length > 0) await this.saveSettings(to, settings);
    this.tell({ kind: "moved", from, to });
  }

  private async adoptOne(draft: LocalDraft, to: string, rename: (path: string) => string): Promise<void> {
    const next: LocalDraft = {
      ...draft,
      account: { ...draft.account, signInId: to },
      files: draft.files.map((file) => (file.copy === undefined ? file : { ...file, copy: rename(file.copy) })),
    };
    const quote = draft.quoted === true ? await this.quote(draft) : undefined;
    if (quote !== undefined) await this.saveQuote(next, quote);
    const copies = this.pathOf(draft, `.${COPIES}`);
    if (draft.files.some(({ copy }) => copy !== undefined)) await this.files.move(copies, rename(copies));
    // Last: until here the old one is whole.
    await this.save(next);
  }

  /** Everything of a sign-in, with its key. True when nothing is left. */
  async erase(signInId: string): Promise<boolean> {
    this.gone.add(signInId);
    this.tell({ kind: "erased", signInId });
    return this.files.erase(safe(signInId));
  }

  async settings(signInId: string): Promise<WritingSettings> {
    try {
      const text = await this.files.unseal(`${safe(signInId)}/${SETTINGS}`);
      const { signatures } = JSON.parse(text ?? "{}") as Partial<WritingSettings>;
      return { signatures: signatures ?? {} };
    } catch {
      return { signatures: {} };
    }
  }

  /** Undefined: the account's own again. One at a time: each letter typed is one. */
  setSignature(signInId: string, accountId: string, text: string | undefined): Promise<void> {
    this.setting = this.setting
      .catch(() => undefined)
      .then(async () => {
        const { [accountId]: _before, ...others } = (await this.settings(signInId)).signatures;
        await this.saveSettings(signInId, { signatures: text === undefined ? others : { ...others, [accountId]: text } });
      });
    return this.setting;
  }

  /** Undefined when there is none, and rejects when it cannot be read. */
  async storedSettings(signInId: string): Promise<WritingSettings | undefined> {
    const text = await this.files.unseal(`${safe(signInId)}/${SETTINGS}`);
    return text === null ? undefined : { signatures: { ...(JSON.parse(text) as Partial<WritingSettings>).signatures } };
  }

  /** The folder of a sign-in, when nothing is left in it. With it goes its key. */
  async eraseIfEmpty(signInId: string): Promise<void> {
    if ((await this.files.list(safe(signInId))).length === 0) await this.files.erase(safe(signInId));
  }

  /** How many drafts of a sign-in are there and cannot be read. */
  async unreadable(signInId: string): Promise<number> {
    const names = (await this.files.list(safe(signInId))).filter((name) => name.endsWith(DRAFT));
    let count = 0;
    for (const name of names) {
      const text = await this.files.unseal(`${safe(signInId)}/${name}`).catch(() => null);
      if (text === null) count += 1;
    }
    return count;
  }

  async forgetSettings(signInId: string): Promise<void> {
    await this.files.erase(`${safe(signInId)}/${SETTINGS}`);
  }

  saveSettings(signInId: string, settings: WritingSettings): Promise<void> {
    if (this.gone.has(signInId)) return Promise.resolve();
    return this.files.seal(`${safe(signInId)}/${SETTINGS}`, JSON.stringify(settings));
  }
}
