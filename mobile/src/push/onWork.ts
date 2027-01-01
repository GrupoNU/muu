import type { NativeNotices } from "./native";

/**
 * Does `work` each time that iOS asks for it, one after another, also what it asked before this was
 * here to hear it: what wakes the app is what starts JavaScript.
 */
export function onWork(native: Pick<NativeNotices, "takeWork" | "workDone" | "addListener">, work: () => Promise<void>): void {
  const { takeWork, workDone } = native;
  if (takeWork === undefined || workDone === undefined) return;
  let line: Promise<unknown> = Promise.resolve();
  const look = (): void => {
    line = line.then(async () => {
      if (!(await takeWork())) return;
      await work().catch(() => undefined);
      await workDone();
    }).catch(() => undefined);
  };
  native.addListener("onWork", look);
  look();
}
