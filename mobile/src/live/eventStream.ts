/**
 * Server-sent events over `fetch` (WHATWG HTML §9.2), for a runtime without
 * EventSource, and with each request signed, which EventSource could not do
 * anyway.
 */

export interface StreamEvent {
  readonly type: string;
  readonly data: string;
}

/** Splits text that arrives in any pieces into events. */
export class EventParser {
  private rest = "";
  private type = "";
  private data: string[] = [];

  constructor(private readonly onEvent: (event: StreamEvent) => void) {}

  push(chunk: string): void {
    const lines = (this.rest + chunk).split(/\r\n|\n|\r(?!$)/);
    this.rest = lines.pop() ?? "";
    for (const line of lines) this.line(line);
  }

  private line(line: string): void {
    if (line === "") {
      if (this.data.length > 0) this.onEvent({ type: this.type || "message", data: this.data.join("\n") });
      this.type = "";
      this.data = [];
      return;
    }
    const at = line.indexOf(":");
    const field = at < 0 ? line : line.slice(0, at);
    const value = at < 0 ? "" : line.slice(at + 1).replace(/^ /, "");
    if (field === "event") this.type = value;
    if (field === "data") this.data.push(value);
  }
}

/** Reads a stream to its end. Rejects when it could not be opened or broke. */
export async function readEvents(
  fetchImpl: typeof fetch,
  url: string,
  signal: AbortSignal,
  onEvent: (event: StreamEvent) => void,
  onOpen?: () => void,
): Promise<void> {
  const response = await fetchImpl(url, { headers: { Accept: "text/event-stream" }, signal });
  if (!response.ok || response.body === null) throw new Error(`HTTP ${response.status}`);
  onOpen?.();
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const parser = new EventParser(onEvent);
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    parser.push(decoder.decode(value, { stream: true }));
  }
}
