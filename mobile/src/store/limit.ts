/** Sets off after a time, and can be put off. Tests bring their own. */
export type Timer = (work: () => void, ms: number) => unknown;

/** The answer, or `late` when it takes longer than this. What was asked goes on by itself. */
export function within<T, L>(work: Promise<T>, ms: number, late: L, timer: Timer = setTimeout): Promise<T | L> {
  return new Promise((resolve, reject) => {
    const alarm = timer(() => {
      resolve(late);
    }, ms);
    // A timer that is not the system's ends by itself, and nobody hears it by then.
    const stop = (): void => {
      if (timer === setTimeout) clearTimeout(alarm as ReturnType<typeof setTimeout>);
    };
    work.then(
      (value) => {
        stop();
        resolve(value);
      },
      (error: unknown) => {
        stop();
        reject(error instanceof Error ? error : new Error("failed"));
      },
    );
  });
}
