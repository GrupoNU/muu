import type { ArrivedFile, Arrival, Door } from "../compose/arrivals";

/** The phone's list of what other apps asked for (modules/muu-write, Arrivals.kt), in memory. */
export class FakeDoor implements Door {
  private held: Arrival[] = [];
  private readonly listeners = new Set<() => void>();
  readonly closed: string[] = [];

  constructor(private readonly disk: { readonly held: Map<string, string> }) {}

  arrivals(): string {
    return JSON.stringify(this.held);
  }

  closeArrival(id: string): void {
    this.held = this.held.filter((one) => one.id !== id);
    this.closed.push(id);
    for (const path of [...this.disk.held.keys()]) if (path.startsWith(`arrived/${id}/`)) this.disk.held.delete(path);
    this.tell();
  }

  /** How many times all of it was let go. */
  cleared = 0;

  closeArrivals(but: readonly string[]): void {
    this.cleared += 1;
    this.held = this.held.filter(({ id }) => but.includes(id));
    for (const path of [...this.disk.held.keys()]) if (path.startsWith("arrived/") && !but.includes(path.split("/")[1] ?? "")) this.disk.held.delete(path);
    this.tell();
  }

  private away = 0;

  arrivalsTurnedAway(): number {
    return this.away;
  }

  /** One too many. */
  turnAway(): void {
    this.away += 1;
    this.tell();
  }

  addListener(_event: "onArrivals", listener: () => void): void {
    this.listeners.add(listener);
  }

  private tell(): void {
    for (const listener of this.listeners) listener();
  }

  /** Another app shares something. */
  ask(id: string, { files = [], ...asked }: Partial<Omit<Arrival, "files">> & { readonly files?: readonly Partial<ArrivedFile>[] } = {}): void {
    this.held.push({
      id, link: "", to: [], cc: [], bcc: [], subject: "", text: "", refused: 0, cut: false,
      ...asked,
      files: files.map((file, at) => ({ state: "coming", name: "", type: "", size: -1, path: `arrived/${id}/${at}`, ...file })),
    });
    this.tell();
  }

  /** One of its files is here, or it is known that it will not be. */
  bring(id: string, at: number, file: Partial<ArrivedFile> & { readonly text?: string } = {}): void {
    const { text = "bytes", ...change } = file;
    this.held = this.held.map((one) =>
      one.id !== id ? one : { ...one, files: one.files.map((other, index) => (index === at ? { ...other, state: "here", size: text.length, ...change } : other)) },
    );
    if (change.state === undefined) this.disk.held.set(`arrived/${id}/${at}`, text);
    this.tell();
  }

  /** The app was closed: what had not finished will not. */
  restart(): void {
    this.listeners.clear();
    this.held = this.held.map((one) => ({ ...one, files: one.files.map((file) => (file.state === "coming" ? { ...file, state: "unreadable" as const } : file)) }));
  }
}
