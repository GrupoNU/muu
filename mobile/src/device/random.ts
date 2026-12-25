import { requireOptionalNativeModule } from "expo";

const native = requireOptionalNativeModule<{ random(bytes: number): string }>("MuuDevice");

/** A name that nothing else has, for a draft, a file or a message. Not a secret: those come from keys.ts. */
export const newName = (): string =>
  native?.random(16) ?? Array.from({ length: 4 }, () => Math.random().toString(36).slice(2, 8)).join("");
