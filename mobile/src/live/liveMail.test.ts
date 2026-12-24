import { demoConnections } from "../demo/connections";
import { addressOf } from "../net/fetchAdapter";
import { MailStore, type Connection } from "../state/mailStore";
import { EventParser, type StreamEvent } from "./eventStream";
import { LiveMail } from "./liveMail";

describe("reading server-sent events", () => {
  const read = (...chunks: string[]): StreamEvent[] => {
    const events: StreamEvent[] = [];
    const parser = new EventParser((event) => events.push(event));
    for (const chunk of chunks) parser.push(chunk);
    return events;
  };

  it("does not depend on where the network cuts", () => {
    const text = 'event: state\r\nid: 4\r\ndata: {"a":1}\r\n\r\n: comment\n\nevent: ping\ndata: {}\n\ndata: x\ndata: y\n\n';
    const whole = read(text);
    expect(whole).toEqual([
      { type: "state", data: '{"a":1}' },
      { type: "ping", data: "{}" },
      { type: "message", data: "x\ny" },
    ]);
    expect(read(...Array.from(text))).toEqual(whole);
  });

  it("says nothing of an event that did not finish", () => {
    expect(read("event: state\ndata: {}\n")).toEqual([]);
  });
});

/** A server that keeps a stream open and lets a test speak on it. */
async function liveStore(): Promise<{
  store: MailStore;
  say: (data: string) => void;
  cut: () => void;
  opened: () => number;
  asked: () => number;
}> {
  let speak: ReadableStreamDefaultController<Uint8Array> | undefined;
  let opened = 0;
  let asked = 0;
  const [demo] = demoConnections(Date.now(), 0) as [Connection];
  const store = new MailStore();
  await store.start([
    {
      ...demo,
      live: true,
      fetchImpl: (input, init) => {
        if (!addressOf(input).includes("/jmap/eventsource")) {
          asked += 1;
          return demo.fetchImpl(input, init);
        }
        opened += 1;
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            speak = controller;
            init?.signal?.addEventListener("abort", () => {
              controller.error(new Error("aborted"));
            });
          },
        });
        return Promise.resolve(new Response(body));
      },
    },
  ]);
  return {
    store,
    say: (data) => speak?.enqueue(new TextEncoder().encode(`event: state\ndata: ${data}\n\n`)),
    cut: () => speak?.close(),
    opened: () => opened,
    asked: () => asked,
  };
}

const settle = (ms = 700): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe("live mail", () => {
  it("asks again when the server says something changed, and only then", async () => {
    const { store, say, cut, opened, asked } = await liveStore();
    const live = new LiveMail(store, () => Promise.resolve());
    const { accountId } = store.getState().accounts[0]!.ref;
    const news = (state: string): string => JSON.stringify({ changed: { [accountId]: { Email: state } } });
    expect(opened()).toBe(0);
    live.setFront(true);
    await settle(20);
    expect(opened()).toBe(1);

    const before = asked();
    say(news("2"));
    say(news("3"));
    await settle();
    const after = asked();
    expect(after).toBeGreaterThan(before);

    // Another account's news, and the state repeated after reconnecting.
    say(JSON.stringify({ changed: { someone: { Email: "9" } } }));
    say(news("3"));
    cut();
    await settle(50);
    expect(opened()).toBe(2);
    await settle();
    live.setFront(false);
    await settle(50);
    // Closed by us, and not opened again behind.
    expect(() => { say("{}"); }).toThrow();
    expect(opened()).toBe(2);
    live.close();
  });
});
