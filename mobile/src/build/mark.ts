import { IS_OPEN_BUILD } from "./appInfo";

/** What the person sees, and when it is there: tools/speed-check reads it from the log of a phone. */
export type Mark = "first" | "list" | "asked" | "found";

/** Only in a build for tests, and never with anything of anybody's in it. */
export const mark: (what: Mark) => void = IS_OPEN_BUILD
  ? (what) => {
      console.log(`muu-mark ${what}`);
    }
  : () => undefined;
