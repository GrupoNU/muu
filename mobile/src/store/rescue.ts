import { ActionRows, actionOf, withUntold, type Action, type Untold } from "./actions";
import type { Connection } from "./db";
import { prepareOwn } from "./own";

/** More than anybody does on a phone before one database takes the place of another. */
const MOST = 20_000;

const markOf = (name: string): string => `rescued:${name}`;

/** Whether what waited in that one, that was set aside, is here already. */
export async function wasRescued(to: Connection, name: string): Promise<boolean> {
  await prepareOwn(to);
  return (await to.all("SELECT 1 AS here FROM meta WHERE key = ?", [markOf(name)])).length > 0;
}

/**
 * What was done to the mail and waited in an `own.db` that is damaged, to the one in its place:
 * each row by itself, as it was, with its number, its proof and whether it was asked for, so that
 * nothing is done twice nor to another message. What cannot be read is told as such: how much it
 * was, nobody knows. `from` undefined: it does not open. All of it is in one transaction, once.
 */
export async function rescueActions(from: Connection | undefined, to: Connection, { name, since }: { readonly name: string; readonly since: number }): Promise<void> {
  await prepareOwn(to);
  const { actions, isWhole } = from === undefined ? { actions: [], isWhole: false } : await readActions(from);
  // What was not seen yet of before. It is in another page, and says nothing of the actions.
  const told: readonly Untold[] = from === undefined ? [] : await new ActionRows(from).untold().catch(() => []);
  const untold = isWhole ? told : withUntold(told, { kind: "unread", undoing: false, messages: 0, at: since });
  await new ActionRows(to).change({ put: actions, ...(untold.length === 0 ? {} : { untold }) }, [["INSERT INTO meta (key, value) VALUES (?, '1')", [markOf(name)]]]);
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
  for (let at = 0; at < last; ) {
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
