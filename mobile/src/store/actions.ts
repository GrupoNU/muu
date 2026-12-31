import type { Wish } from "@muu/core/mail/wishes";

import type { Command, Connection, Row } from "./db";

/** A message that a wish is about, with what says that it is the one the person saw, whatever its server calls it now. */
export interface Target {
  readonly id: string;
  /** Its bytes. Empty: nobody knew them. */
  readonly blob: string;
  /** When it arrived, in seconds. */
  readonly second: number;
  /** The folders it was in. */
  readonly folders: readonly string[];
  /** Its conversation, for a wish about conversations. */
  readonly thread?: string | undefined;
}

/** Something that was done on this phone, until its server has it and the copy shows it. */
export interface Action {
  readonly seq: number;
  readonly wish: Wish;
  readonly targets: readonly Target[];
  /** Every folder it names, by its id: what it is called, or its role (`folderKey` of sync.ts). */
  readonly folders: Readonly<Record<string, string>>;
  /** Only the sign-in that made it sends it. */
  readonly signIn: string;
  /** Under which epoch its ids were true. Null: nobody knows, and they are looked for. */
  readonly epoch: string | null;
  readonly made: number;
  /** A request may have left. Without it, none did. */
  readonly asked?: number | undefined;
  /** Its server did what it wanted to of this. It stays until the copy has it. */
  readonly answered?: number | undefined;
  /** The names of the wish that its server did already, when it could not do the others: only those are asked for again. */
  readonly did?: readonly string[] | undefined;
  /** It takes back something that was done before. */
  readonly undoes: boolean;
}

export interface ActionChange {
  readonly put?: readonly Action[];
  readonly drop?: readonly number[];
  /** Everything that the person did not see yet, and not only the last. */
  readonly untold?: readonly Untold[];
}

/** Something that did not go well, until the person says that they saw it. */
export interface Untold {
  /**
   * `refused`: the server said no. `folderGone`: and it was because the folder is not there.
   * `unknown`: nobody could tell whether it was done. `lost`: let go, because the message is not
   * to be found after its server was another one, or because the phone could not read what it was.
   * `unread`: the database was damaged, and there may have been more. How many, nobody knows.
   */
  readonly kind: "refused" | "folderGone" | "unknown" | "lost" | "unread";
  readonly undoing: boolean;
  readonly messages: number;
  /** When it was done. */
  readonly at: number;
}

const UNTOLD = "untold";

/** The actions in `own.db` (docs/specs/L2-mobile-store.md §4.4, §8). */
export class ActionRows {
  constructor(private readonly connection: Connection) {}

  /** In the order in which they were made. One that does not parse is passed over. */
  async all(): Promise<readonly Action[]> {
    return (await this.connection.all("SELECT * FROM action ORDER BY seq")).flatMap((row) => actionOf(row) ?? []);
  }

  /** The numbers of those that do not parse. */
  async unreadable(): Promise<readonly number[]> {
    return (await this.connection.all("SELECT * FROM action ORDER BY seq")).flatMap((row) => (actionOf(row) === undefined ? [Number(row.seq)] : []));
  }

  /** The number after every one that there was, also of those that are gone. */
  async next(): Promise<number> {
    const [row] = await this.connection.all("SELECT max(seq) AS n FROM (SELECT seq FROM sqlite_sequence WHERE name = 'action' UNION ALL SELECT max(seq) FROM action)");
    return Math.max(Number(row?.n ?? 0), 0) + 1;
  }

  async untold(): Promise<readonly Untold[]> {
    const [row] = await this.connection.all("SELECT value FROM meta WHERE key = ?", [UNTOLD]);
    const said: unknown = row === undefined ? [] : JSON.parse(String(row.value));
    return Array.isArray(said) ? (said as readonly Untold[]) : [];
  }

  /** All of it or nothing, and on the disk when it resolves (`synchronous=FULL`). */
  change({ put = [], drop = [], untold }: ActionChange, more: readonly Command[] = []): Promise<void> {
    const commands: Command[] = [
      ...drop.map((seq): Command => ["DELETE FROM action WHERE seq = ?", [seq]]),
      ...put.map(({ seq, wish, targets, folders, signIn, epoch, made, asked, answered, did, undoes }): Command => [
        "INSERT OR REPLACE INTO action (seq, kind, targets, change, made, asked, undoes, signin, epoch, answered) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [seq, wish.kind, JSON.stringify(targets), JSON.stringify({ wish, folders, did }), made, asked ?? null, undoes ? 1 : null, signIn, epoch, answered ?? null],
      ]),
      ...(untold === undefined ? [] : [untold.length === 0 ? (["DELETE FROM meta WHERE key = ?", [UNTOLD]] as const) : (["INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", [UNTOLD, JSON.stringify(untold)]] as const)]),
      ...more,
    ];
    return commands.length === 0 ? Promise.resolve() : this.connection.batch(commands);
  }
}

export function actionOf(row: Row): Action | undefined {
  try {
    const { wish, folders, did } = JSON.parse(String(row.change)) as Pick<Action, "wish" | "folders" | "did">;
    const numberOf = (value: Row[string] | undefined): number | undefined => (value === null || value === undefined ? undefined : Number(value));
    return {
      seq: Number(row.seq), wish, folders, did, targets: JSON.parse(String(row.targets)) as readonly Target[], signIn: String(row.signin),
      epoch: row.epoch === null ? null : String(row.epoch), made: Number(row.made), asked: numberOf(row.asked), answered: numberOf(row.answered), undoes: row.undoes !== null,
    };
  } catch {
    return undefined;
  }
}

const DAY = 86_400_000;

/** The same thing of the same day is said once, with all of its messages. */
export function withUntold(before: readonly Untold[], now: Untold): readonly Untold[] {
  const at = Math.floor(now.at / DAY) * DAY;
  const isIt = (one: Untold): boolean => one.kind === now.kind && one.undoing === now.undoing && Math.floor(one.at / DAY) * DAY === at;
  if (!before.some(isIt)) return [...before, now];
  return before.map((one) => (isIt(one) ? { ...one, messages: one.messages + now.messages } : one));
}
