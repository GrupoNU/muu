import type { MailStore } from "../state/mailStore";
import type { SignInRecord } from "./records";
import type { SignIns } from "./signIns";

/**
 * Keeps the mail store showing the sign-ins there are: opens the new ones, lets
 * go of the ones that left, and takes the mail of an ended session off the
 * screen, or out of memory when the server said to erase.
 */
export class Mailroom {
  private shown = new Map<string, SignInRecord>();
  private unsubscribe: (() => void) | undefined;

  constructor(
    private readonly signIns: SignIns,
    private readonly store: MailStore,
  ) {}

  /** Shows the real accounts, all of them, from nothing. */
  open(): void {
    this.leave();
    const { signIns } = this.signIns.getState();
    this.shown = new Map(signIns.map((item) => [item.id, item]));
    const started = this.store.start(signIns.map((item) => this.connect(item)));
    for (const item of signIns) this.end(item);
    void started;
    this.unsubscribe = this.signIns.subscribe(() => {
      this.follow();
    });
  }

  /** Stops following, for instance while the demonstration is on screen. */
  leave(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  private connect(item: SignInRecord): ReturnType<SignIns["connection"]> {
    return this.signIns.connection(item, {
      blocked: (code) => {
        this.store.setTrouble(item.id, { kind: "blocked", code });
      },
      clock: () => {
        this.store.setTrouble(item.id, { kind: "clock" });
      },
    });
  }

  private end({ id, ended }: SignInRecord): void {
    if (ended === undefined) return;
    this.store.setTrouble(id, { kind: "ended", reason: ended.reason, erased: ended.erased }, ended.wipe);
  }

  private follow(): void {
    const { signIns } = this.signIns.getState();
    const before = this.shown;
    this.shown = new Map(signIns.map((item) => [item.id, item]));
    const left = [...before.values()].filter(({ id }) => !this.shown.has(id));
    for (const item of signIns) {
      const known = before.get(item.id);
      if (known !== undefined) {
        if (known.ended !== item.ended) this.end(item);
        continue;
      }
      // Entering again: the new session takes the place of the old one.
      const old = left.find(
        ({ login, server }) =>
          server.issuer === item.server.issuer && login.toLowerCase() === item.login.toLowerCase(),
      );
      if (old !== undefined) left.splice(left.indexOf(old), 1);
      void this.store.add(this.connect(item), old?.id);
    }
    for (const { id } of left) this.store.drop(id);
  }
}
