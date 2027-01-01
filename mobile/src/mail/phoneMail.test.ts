import type { SignIns } from "../accounts/signIns";
import { PhoneMail } from "./phoneMail";

/** Sign-ins of a phone that answers when it is told to, without any account. */
function phoneOf(): { readonly mail: PhoneMail; readonly answer: () => Promise<void>; readonly isOpen: () => boolean; readonly loads: jest.Mock } {
  let go: () => void = () => undefined;
  const loads = jest.fn(() => new Promise<void>((resolve) => { go = resolve; }));
  const listeners = new Set<() => void>();
  const signIns = {
    load: loads,
    keepMail: () => undefined,
    drafts: undefined,
    getState: () => ({ loaded: true, signIns: [] }),
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as SignIns;
  return {
    mail: new PhoneMail(signIns),
    answer: async () => {
      go();
      await new Promise((resolve) => setImmediate(resolve));
    },
    isOpen: () => listeners.size === 1,
    loads,
  };
}

it("opens the accounts before there is a screen, and the first screen takes them as they are", async () => {
  const { mail, answer, isOpen, loads } = phoneOf();
  mail.begin();
  expect(isOpen()).toBe(false);
  await answer();
  expect(isOpen()).toBe(true);
  const release = mail.use();
  const other = mail.use();
  release();
  expect(isOpen()).toBe(true);
  // Whoever began it is not counted: with the last one it closes.
  other();
  expect(isOpen()).toBe(false);
  expect(loads).toHaveBeenCalledTimes(1);
});

it("does nothing when somebody was there first", async () => {
  const { mail, answer, isOpen } = phoneOf();
  mail.begin();
  const release = mail.use();
  await answer();
  release();
  expect(isOpen()).toBe(false);
});

it("leaves the demonstration alone", async () => {
  const { mail, answer, isOpen } = phoneOf();
  mail.lend();
  mail.begin();
  await answer();
  expect(isOpen()).toBe(false);
});
