import { FakeNative } from "../test/push";
import { onWork } from "./onWork";

const settled = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));

/** iOS, that asks for work: `asked` is how many times nobody took yet. */
function phone() {
  const native = new FakeNative();
  const state = { asked: 0, done: 0 };
  native.takeWork = () => {
    const isAsked = state.asked > 0;
    state.asked = 0;
    return Promise.resolve(isAsked);
  };
  native.workDone = () => {
    state.done += 1;
    return Promise.resolve();
  };
  const ask = (): void => {
    state.asked += 1;
    native.tell("onWork");
  };
  return { native, state, ask };
}

it("does what was asked before JavaScript was there to hear it", async () => {
  const { native, state } = phone();
  state.asked = 1;
  const work = jest.fn(() => Promise.resolve());
  onWork(native, work);
  await settled();
  expect([work.mock.calls.length, state.done]).toEqual([1, 1]);
});

it("does nothing when the app is only opened", async () => {
  const { native, state } = phone();
  const work = jest.fn(() => Promise.resolve());
  onWork(native, work);
  await settled();
  expect([work.mock.calls.length, state.done]).toEqual([0, 0]);
});

it("does one after another, and says it is done also when it fails", async () => {
  const { native, state, ask } = phone();
  const ends: (() => void)[] = [];
  const work = jest.fn(() => new Promise<void>((resolve, reject) => ends.push(ends.length === 0 ? () => { reject(new Error("offline")); } : resolve)));
  onWork(native, work);
  ask();
  await settled();
  ask();
  await settled();
  expect([work.mock.calls.length, state.done]).toEqual([1, 0]);
  ends[0]?.();
  await settled();
  expect([work.mock.calls.length, state.done]).toEqual([2, 1]);
  ends[1]?.();
  await settled();
  expect(state.done).toBe(2);
});
