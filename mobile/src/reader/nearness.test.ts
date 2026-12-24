import { MAX_WEB_VIEWS, Nearness, type Place } from "./nearness";

/** Messages of 500 one under the other, on a screen of 800. */
class Conversation {
  scroll = 0;
  readonly nearness = new Nearness();
  readonly near = new Map<number, boolean>();
  most = 0;
  readonly leave: (() => void)[] = [];

  constructor(count: number) {
    this.nearness.resize(800);
    for (let i = 0; i < count; i += 1) {
      const measureInWindow = (tell: (x: number, y: number, width: number, height: number) => void): void => {
        tell(0, i * 500 - this.scroll, 360, 500);
      };
      const place: Place = { current: { measureInWindow } };
      this.leave.push(
        this.nearness.watch(place, (near) => {
          this.near.set(i, near);
          this.most = Math.max(this.most, this.count());
        }),
      );
    }
  }

  readonly count = (): number => [...this.near.values()].filter(Boolean).length;
  readonly shown = (): number[] => [...this.near].filter(([, near]) => near).map(([index]) => index);

  scrollTo(y: number): void {
    this.scroll = y;
    this.nearness.changed();
    jest.runAllTimers();
  }
}

describe("a conversation of thirty open messages", () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it("never holds more than three, and always those on the screen", () => {
    const conversation = new Conversation(30);
    for (const y of [0, 700, 5200, 14_000, 9000, 0]) {
      conversation.scrollTo(y);
      const first = Math.floor(y / 500);
      expect(conversation.shown()).toEqual(expect.arrayContaining([first, Math.min(29, first + 1)]));
    }
    expect(conversation.most).toBe(MAX_WEB_VIEWS);
  });

  it("gives the place of one that is folded to another", () => {
    const conversation = new Conversation(4);
    expect(conversation.shown()).toEqual([0, 1, 2]);
    conversation.near.delete(0);
    conversation.leave[0]?.();
    conversation.scrollTo(600);
    expect(conversation.shown()).toEqual([1, 2, 3]);
  });
});
