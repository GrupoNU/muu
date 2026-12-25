import type { WritingFiles } from "./draftFiles";

/**
 * The private folder, in memory: for the demonstration, that leaves nothing on the
 * phone, for tests, and for a phone without the native half. There, what somebody
 * writes is kept in Drafts on the server, and not here.
 */
export class MemoryWriting implements WritingFiles {
  readonly held = new Map<string, string>();
  /** No room, or no key. */
  broken = false;

  seal(path: string, text: string): Promise<void> {
    if (this.broken) return Promise.reject(new Error("no space left"));
    this.held.set(path, text);
    return Promise.resolve();
  }

  unseal(path: string): Promise<string | null> {
    return Promise.resolve(this.held.get(path) ?? null);
  }

  list(folder: string): Promise<string[]> {
    const start = folder === "" ? "" : `${folder}/`;
    const names = [...this.held.keys()].filter((path) => path.startsWith(start)).map((path) => path.slice(start.length).split("/")[0] ?? "");
    return Promise.resolve([...new Set(names)]);
  }

  erase(path: string): Promise<boolean> {
    for (const held of [...this.held.keys()]) if (held === path || held.startsWith(`${path}/`)) this.held.delete(held);
    return Promise.resolve(true);
  }

  move(from: string, to: string): Promise<void> {
    for (const [path, value] of [...this.held]) {
      if (path !== from && !path.startsWith(`${from}/`)) continue;
      this.held.delete(path);
      this.held.set(to + path.slice(from.length), value);
    }
    return Promise.resolve();
  }

  size(path: string): Promise<number> {
    return Promise.resolve(this.held.get(path)?.length ?? -1);
  }
}
