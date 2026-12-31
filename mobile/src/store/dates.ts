const LAST_SECOND = 2 ** 33 - 1;

/** The second of a message, for its number. A date that is absurd or missing goes to the edge. */
export function secondOf(receivedAt: string | undefined): number {
  const time = Date.parse(receivedAt ?? "");
  return Number.isNaN(time) ? 0 : Math.min(Math.max(Math.floor(time / 1000), 0), LAST_SECOND);
}
