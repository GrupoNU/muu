import { pause } from "@muu/core/api/patience";

import type { AccountKey } from "../state/accounts";
import type { AccountRuntime, MailStore } from "../state/mailStore";
import { readEvents } from "./eventStream";

/** Seconds between pings. A stream that misses two of them is dead, whatever the socket says. */
const PING_S = 30;
const SILENCE_MS = 2.5 * PING_S * 1000;
/** Several changes come together: one message moves three folders. */
const SETTLE_MS = 400;
const LONGEST_PAUSE_MS = 60_000;

interface Stream {
  readonly source: AccountRuntime;
  readonly stop: AbortController;
  /** The last state it told. The server repeats it at every connection. */
  told?: string;
}

/**
 * Keeps an event stream open to each server while the app is in front, and
 * tells the mail store what changed. One stream serves every account of a
 * sign-in (RFC 8620 §7.1).
 *
 * With the app behind there is none: the system would cut it, and waking the
 * radio for it costs battery. Notifications are for that (epic M11).
 */
export class LiveMail {
  private readonly streams = new Map<string, Stream>();
  private readonly timers = new Map<AccountKey, ReturnType<typeof setTimeout>>();
  private front = false;
  private readonly unsubscribe: () => void;

  constructor(
    private readonly store: MailStore,
    private readonly pauseImpl: typeof pause = pause,
  ) {
    this.unsubscribe = store.subscribe(() => {
      this.follow();
    });
  }

  /**
   * The app came to the front, or left it. What was missed needs no asking: the
   * server tells its state as soon as a stream opens.
   */
  setFront(front: boolean): void {
    if (front === this.front) return;
    this.front = front;
    this.follow();
    if (front) void this.store.reopen();
  }

  close(): void {
    this.unsubscribe();
    this.front = false;
    this.follow();
  }

  private follow(): void {
    const wanted = new Map<string, AccountRuntime>();
    if (this.front) {
      for (const source of this.store.liveAccounts()) {
        if (!wanted.has(source.account.ref.signInId)) wanted.set(source.account.ref.signInId, source);
      }
    }
    for (const [id, stream] of this.streams) {
      if (wanted.get(id)?.client === stream.source.client) continue;
      this.streams.delete(id);
      stream.stop.abort();
    }
    for (const [id, source] of wanted) {
      if (this.streams.has(id)) continue;
      const stream: Stream = { source, stop: new AbortController() };
      this.streams.set(id, stream);
      void this.listen(id, stream);
    }
    if (!this.front) {
      for (const timer of this.timers.values()) clearTimeout(timer);
      this.timers.clear();
    }
  }

  private async listen(id: string, stream: Stream): Promise<void> {
    const { source, stop } = stream;
    const url = source.account.ref.server + source.client.eventSourceUrlFor({ types: "*", ping: PING_S });
    for (let failures = 0; !stop.signal.aborted; ) {
      const attempt = new AbortController();
      const cut = (): void => {
        attempt.abort();
      };
      let watchdog = setTimeout(cut, SILENCE_MS);
      stop.signal.addEventListener("abort", cut);
      try {
        await readEvents(
          source.fetchImpl,
          url,
          attempt.signal,
          ({ type, data }) => {
            clearTimeout(watchdog);
            watchdog = setTimeout(cut, SILENCE_MS);
            if (type === "state") this.heard(id, stream, data);
          },
          () => {
            failures = 0;
          },
        );
      } catch {
        // Closed by us, by the network or by the server. If the session is over,
        // the request said so and the store has let go of this stream.
      } finally {
        clearTimeout(watchdog);
        stop.signal.removeEventListener("abort", cut);
      }
      if (stop.signal.aborted) return;
      failures += 1;
      await this.pauseImpl(Math.min(1000 * 2 ** failures, LONGEST_PAUSE_MS), stop.signal);
    }
  }

  private heard(id: string, stream: Stream, data: string): void {
    if (data === stream.told) return;
    stream.told = data;
    let ids: readonly string[];
    try {
      const { changed } = JSON.parse(data) as { readonly changed?: Readonly<Record<string, unknown>> };
      ids = Object.keys(changed ?? {});
    } catch {
      return;
    }
    for (const { account } of this.store.liveAccounts()) {
      if (account.ref.signInId === id && ids.includes(account.ref.accountId)) this.changed(account.key);
    }
  }

  private changed(key: AccountKey): void {
    clearTimeout(this.timers.get(key));
    this.timers.set(
      key,
      setTimeout(() => {
        this.timers.delete(key);
        void this.store.hear(key);
      }, SETTLE_MS),
    );
  }
}
