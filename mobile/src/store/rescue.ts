import { ActionRows, actionOf, withUntold, type Action, type Untold } from "./actions";
import { StoreError, type Command, type Connection } from "./db";
import { prepareOwn } from "./own";

/** More than anybody does on a phone before one database takes the place of another. */
const MOST = 20_000;
/** Where to begin when nobody can say which is the first. */
const UNDER = 1_000;

const [RESCUED, TRIED] = ["rescued:", "tried:"];
/** How many times one that does not open for a moment is tried, no more than once in this time. After them it is told as lost. */
const TRIES = 5;
const TRY_EVERY_MS = 60_000;

/** An `own.db` that was damaged and set aside. */
export interface Damaged {
  readonly name: string;
  readonly since: number;
  /** `broken`: nothing of it opens. `other`: it is of nobody here. Rejects when it may open another time. */
  readonly open: () => Promise<Connection | "broken" | "other">;
}

/**
 * What was done to the mail and waited in the `own.db` that were damaged, to the one in their place,
 * **before anybody has that one**: each row by itself, as it was, with its proof and whether it was
 * asked for, so that nothing is done twice nor to another message. What cannot be read is told as
 * such: how much it was, nobody knows. All of it is in one transaction, and each one is taken once:
 * the marks that say it go on with what waits, or an older one would be taken again when the newer
 * ones are gone.
 *
 * Rejects while one of them does not open for a reason that may pass: then nobody has the new one
 * either, and nothing that is done meanwhile gets ahead of what waits.
 */
export async function rescueActions(to: Connection, damaged: readonly Damaged[], now: number, shut: (from: Connection) => Promise<unknown>): Promise<void> {
  if (damaged.length === 0) return;
  await prepareOwn(to);
  const taken = await rescuedIn(to);
  const left = damaged.filter(({ name }) => !taken.has(name));
  if (left.length === 0) return;
  const here = new ActionRows(to);
  const found: { readonly one: Damaged; readonly from: Connection | "broken"; readonly marks: ReadonlySet<string> | undefined }[] = [];
  try {
    for (const one of left) {
      const from = await opened(one, to, now);
      if (from !== "other") found.push({ one, from, marks: from === "broken" ? undefined : await rescuedIn(from).catch(() => undefined) });
    }
    if (found.length === 0) return;
    // Whatever the clock said, one that another took is the older one, and that one had all of it.
    for (const { marks } of found) for (const name of marks ?? []) taken.add(name);
    const rows = found.filter(({ one }) => !taken.has(one.name)).sort((a, b) => b.one.since - a.one.since || Number(a.from === "broken") - Number(b.from === "broken"));
    let untold = await here.untold();
    let first = (await here.all())[0]?.seq ?? Infinity;
    const put: Action[] = [];
    const more: Command[] = [];
    let isKnown = true;
    for (const { one, from, marks } of rows) {
      taken.add(one.name);
      if (from === "broken" || !isKnown) {
        // Of those before one that does not say what it took, nobody can say either whether they were
        // taken. Doing that again could undo what came after it.
        untold = withUntold(untold, unreadAt(one.since));
        isKnown = false;
        continue;
      }
      isKnown = marks !== undefined;
      const { actions, isWhole } = await readActions(from);
      // What was not seen yet of before. It is in another page, and says nothing of the actions.
      for (const told of await new ActionRows(from).untold().catch(() => [])) untold = withUntold(untold, told);
      if (!isWhole) untold = withUntold(untold, unreadAt(one.since));
      const last = actions.at(-1)?.seq ?? 0;
      // It was done before everything that is here. A number is never used again, so it may be under zero.
      const shift = last < first ? 0 : first - 1 - last;
      put.push(...actions.map((action) => ({ ...action, seq: action.seq + shift })));
      if (actions[0] !== undefined) first = actions[0].seq + shift;
      more.push(...(await marksOf(from).catch(() => [])));
    }
    await here.change({ put, ...(untold.length === 0 ? {} : { untold }) }, [...[...taken].map(markOf), ...more]);
  } finally {
    for (const { from } of found) if (from !== "broken") await shut(from);
  }
}

const unreadAt = (at: number): Untold => ({ kind: "unread", undoing: false, messages: 0, at });
const markOf = (name: string): Command => ["INSERT OR IGNORE INTO meta (key, value) VALUES (?, '1')", [RESCUED + name]];

async function rescuedIn(connection: Connection): Promise<Set<string>> {
  const rows = await connection.all("SELECT key FROM meta WHERE key >= 'rescued:' AND key < 'rescued;'");
  return new Set(rows.map(({ key }) => String(key).slice(RESCUED.length)));
}

/** Rejects while it may still open. The times are counted in the one that is to take its place. */
async function opened({ name, open }: Damaged, to: Connection, now: number): ReturnType<Damaged["open"]> {
  try {
    return await open();
  } catch (error) {
    const [row] = await to.all("SELECT value FROM meta WHERE key = ?", [TRIED + name]);
    const [times = 0, at = -Infinity] = row === undefined ? [] : (JSON.parse(String(row.value)) as readonly number[]);
    if (times >= TRIES) return "broken";
    if (Math.abs(now - at) >= TRY_EVERY_MS) await to.batch([["INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", [TRIED + name, JSON.stringify([times + 1, now])]]]);
    throw error instanceof StoreError ? error : new StoreError("unknown");
  }
}

/**
 * The letters that had been brought there from an older one, and were sent or thrown away since. That
 * one may still have them, and they do not come back. Those that are there are brought from there, and
 * so are those that cannot be read: an older state is better than none.
 */
async function marksOf(from: Connection): Promise<readonly Command[]> {
  const here = new Set((await from.all("SELECT id FROM draft ORDER BY id")).map(({ id }) => `took:${String(id)}`));
  const marks = await from.all("SELECT key, value FROM meta WHERE key >= 'took:' AND key < 'took;'");
  return marks.flatMap(({ key, value }): Command[] => (here.has(String(key)) ? [] : [["INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)", [String(key), String(value)]]]));
}

async function readActions(from: Connection): Promise<{ readonly actions: readonly Action[]; readonly isWhole: boolean }> {
  const actions: Action[] = [];
  let isWhole = true;
  // How far the numbers go, also of those that are gone.
  const last = await from.all("SELECT seq FROM sqlite_sequence WHERE name = 'action'").then(([row]) => Number(row?.seq ?? 0), () => MOST);
  const take = (row: Parameters<typeof actionOf>[0]): void => {
    const action = actionOf(row);
    if (action === undefined) isWhole = false;
    else actions.push(action);
  };
  // Some may have gone before others that were there (above).
  const lowest = await from.all("SELECT min(seq) AS n FROM action").then(([row]) => Number(row?.n ?? 1), () => 1 - UNDER);
  for (let at = lowest - 1; at < last; ) {
    try {
      const [row] = await from.all("SELECT * FROM action WHERE seq > ? ORDER BY seq LIMIT 1", [at]);
      if (row === undefined) break;
      take(row);
      at = Number(row.seq);
      continue;
    } catch {
      isWhole = false;
    }
    // The next one is where nothing can be read: from there on, number by number until something answers.
    for (let isLost = true; isLost && at < last; ) {
      at += 1;
      isLost = await from.all("SELECT * FROM action WHERE seq = ?", [at]).then(
        ([row]) => {
          if (row !== undefined) take(row);
          return false;
        },
        () => true,
      );
    }
  }
  return { actions, isWhole };
}
