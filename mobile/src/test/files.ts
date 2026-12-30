import type { MailFiles } from "../reader/files";

/** The private folder, in memory. */
export class MemoryFiles implements MailFiles {
  private readonly held = new Map<string, Uint8Array>();
  readonly opened: string[] = [];
  readonly shared: string[] = [];
  /** Another app may be using them. The real rule is in ClearFiles.kt. */
  readonly lent = new Set<string>();
  readonly cleaned: number[] = [];
  /** Erasing fails, as with a file another program holds. */
  stuck = false;

  readonly paths = (): string[] => [...this.held.keys()];
  readonly text = (path: string): string => new TextDecoder().decode(this.held.get(path));

  write(path: string, bytes: Uint8Array, append: boolean): Promise<void> {
    if (append && !this.held.has(path)) return Promise.reject(new Error("The file is gone"));
    const before = append ? (this.held.get(path) ?? new Uint8Array(0)) : new Uint8Array(0);
    const after = new Uint8Array(before.length + bytes.length);
    after.set(before);
    after.set(bytes, before.length);
    this.held.set(path, after);
    return Promise.resolve();
  }

  use(path: string): Promise<number> {
    return Promise.resolve(this.held.get(path)?.length ?? -1);
  }

  release(path: string): Promise<void> {
    if (!this.lent.has(path)) this.held.delete(path);
    return Promise.resolve();
  }

  move(from: string, to: string): Promise<void> {
    this.held.set(to, this.held.get(from) ?? new Uint8Array(0));
    this.held.delete(from);
    return Promise.resolve();
  }

  erase(path: string): Promise<boolean> {
    if (this.stuck) return Promise.resolve(false);
    for (const held of this.paths()) if (held === path || held.startsWith(`${path}/`)) this.held.delete(held);
    return Promise.resolve(true);
  }

  names(): Promise<string[]> {
    return Promise.resolve([...new Set(this.paths().map((path) => path.split("/")[0] ?? ""))]);
  }

  clean(olderThanMs: number): Promise<void> {
    this.cleaned.push(olderThanMs);
    if (olderThanMs === 0) for (const path of this.paths()) if (!this.lent.has(path)) this.held.delete(path);
    return Promise.resolve();
  }

  open(path: string): Promise<void> {
    this.opened.push(path);
    this.lent.add(path);
    return Promise.resolve();
  }

  share(path: string): Promise<void> {
    this.shared.push(path);
    this.lent.add(path);
    return Promise.resolve();
  }
}
