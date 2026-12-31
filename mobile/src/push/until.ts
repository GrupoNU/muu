/** Waits for something to be true, that is told when it may have changed. False when it took too long. */
export function until(is: () => boolean, subscribe: (listener: () => void) => () => void, ms: number): Promise<boolean> {
  if (is()) return Promise.resolve(true);
  return new Promise((resolve) => {
    const end = (value: boolean): void => {
      clearTimeout(timer);
      stop();
      resolve(value);
    };
    const timer = setTimeout(() => { end(false); }, ms);
    const stop = subscribe(() => {
      if (is()) end(true);
    });
  });
}
