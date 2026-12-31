import type { Doing, Listener } from "./keys";
import { useKeys } from "./useKeys";

/** {@link useKeys}, for a screen that knows what they do only at the end. */
export function KeysOf({ doing, writing }: { readonly doing: Doing; readonly writing?: Listener["writing"] }) {
  useKeys(doing, writing);
  return null;
}
