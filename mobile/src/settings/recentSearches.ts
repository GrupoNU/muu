import { withRecentSearch } from "@muu/core/mail/searchSuggestions";

import { accountKey, type AccountKey, type AccountRef } from "../state/accounts";

/** A small private place that keeps text between two runs. */
export interface PrivatePlace {
  readonly read: () => Promise<string | null>;
  readonly write: (text: string) => Promise<void>;
  readonly erase: () => Promise<void>;
}

/** By sign-in, because they go with it, and in it by account. */
type Kept = Readonly<Record<string, Readonly<Record<AccountKey, readonly string[]>>>>;

/** Longer than this, nobody would choose it from a list. */
const LONGEST = 200;

/**
 * The last searches of each account. What somebody looks for is private: it is here
 * and in the body of the request that asks for it, and nowhere else.
 */
export class RecentSearches {
  private state: Kept = {};
  private readonly listeners = new Set<() => void>();
  /** One thing after another, so that nothing is written over an erasure. */
  private line: Promise<void>;

  constructor(private readonly place: PrivatePlace) {
    this.line = place.read().then(
      (text) => {
        this.state = parse(text);
        this.tell();
      },
      // What cannot be read cannot be erased one by one either.
      () => place.erase().catch(() => undefined),
    );
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  readonly getState = (): Kept => this.state;

  /** The newest first, each one once. */
  of(accounts: readonly AccountRef[]): readonly string[] {
    const lists = accounts.map((ref) => this.state[ref.signInId]?.[accountKey(ref)] ?? []);
    if (lists.length === 1) return lists[0] ?? [];
    const longest = Math.max(0, ...lists.map((list) => list.length));
    const mixed = Array.from({ length: longest }, (_, at) => lists.flatMap((list) => list[at] ?? [])).flat();
    return [...new Set(mixed)];
  }

  add(accounts: readonly AccountRef[], text: string): void {
    if (text.length > LONGEST) return;
    this.change((state) =>
      accounts.reduce<Kept>((all, ref) => {
        const mine = all[ref.signInId] ?? {};
        const key = accountKey(ref);
        return { ...all, [ref.signInId]: { ...mine, [key]: withRecentSearch(mine[key] ?? [], text) } };
      }, state),
    );
  }

  clear(accounts: readonly AccountRef[]): void {
    this.change((state) =>
      accounts.reduce<Kept>((all, ref) => {
        const { [accountKey(ref)]: _gone, ...others } = all[ref.signInId] ?? {};
        return { ...all, [ref.signInId]: others };
      }, state),
    );
  }

  /** Those of any other sign-in are erased: it left, or its server said to erase. */
  keepOnly(signIns: readonly string[]): void {
    this.change((state) => Object.fromEntries(Object.entries(state).filter(([id]) => signIns.includes(id))));
  }

  private change(next: (state: Kept) => Kept): void {
    this.line = this.line.then(async () => {
      const before = JSON.stringify(this.state);
      const state = Object.fromEntries(Object.entries(next(this.state)).filter(([, accounts]) => Object.keys(accounts).length > 0));
      const text = JSON.stringify(state);
      if (text === before) return;
      this.state = state;
      this.tell();
      // It holds until the app is closed. The next start erases again what had to go.
      await (text === "{}" ? this.place.erase() : this.place.write(text)).catch(() => undefined);
    });
  }

  private tell(): void {
    for (const listener of this.listeners) listener();
  }
}

/** For the demonstration, and for tests. */
export function inMemory(text: string | null = null): PrivatePlace {
  let kept = text;
  return {
    read: () => Promise.resolve(kept),
    write: (next) => {
      kept = next;
      return Promise.resolve();
    },
    erase: () => {
      kept = null;
      return Promise.resolve();
    },
  };
}

function parse(text: string | null): Kept {
  try {
    const all = JSON.parse(text ?? "{}") as Record<string, Record<string, unknown>>;
    return Object.fromEntries(
      Object.entries(all).map(([id, accounts]) => [
        id,
        Object.fromEntries(Object.entries(accounts).map(([key, list]) => [key, Array.isArray(list) ? list.filter((one): one is string => typeof one === "string") : []])),
      ]),
    ) as Kept;
  } catch {
    return {};
  }
}
