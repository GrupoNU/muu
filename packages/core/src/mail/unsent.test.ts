import { describe, expect, it, vi } from "vitest";

import { JmapClient } from "../api/jmap";
import { CAP_TRIAGE } from "./triage";
import { fetchUnsent } from "./unsent";

const NOW = Date.UTC(2026, 8, 1, 10, 0, 0);
const at = (seconds: number): string => `${new Date(NOW + seconds * 1000).toISOString().slice(0, 19)}Z`;
const DAY = 86_400;

type Row = Record<string, unknown>;

/** A server with these submissions, and these emails still in the mailbox. */
function server(final: readonly Row[], pending: readonly Row[], emails: readonly Row[] | "error", triage = true) {
  const client = new JmapClient({ username: "u", password: "p" });
  vi.spyOn(client, "currentSession", "get").mockReturnValue({
    accounts: { a1: { accountCapabilities: triage ? { [CAP_TRIAGE]: {} } : {} } },
    capabilities: triage ? { [CAP_TRIAGE]: {} } : {},
  } as never);
  const call = vi.spyOn(client, "call").mockImplementation((invocations) =>
    Promise.resolve({
      methodResponses: (invocations as [string, Row, string][]).map(([name, args, id]) => {
        if (name === "Email/get" && emails === "error") return ["error", { type: "serverFail" }, id];
        if (name === "Email/get" && emails !== "error") return [name, { list: emails.filter((email) => (args.ids as unknown[]).includes(email.id)) }, id];
        return [name, id === "f" ? { list: final } : id === "p" ? { list: pending } : { ids: [] }, id];
      }),
    } as never),
  );
  return { client, call };
}

const ask = (client: JmapClient) => fetchUnsent(client, "a1", { now: NOW, undoWindowSeconds: 10 });
const refused = (id: string, sendAt: string): Row => ({
  id,
  emailId: `e${id}`,
  undoStatus: "final",
  sendAt,
  deliveryStatus: { "ana@example.test": { delivered: "no", smtpReply: "550 no" } },
});

describe("fetchUnsent", () => {
  it("asks once, and says nothing, when everything left", async () => {
    const left = { id: "1", emailId: "e1", undoStatus: "final", sendAt: at(-60), deliveryStatus: { "a@example.test": { delivered: "unknown" } } };
    const { client, call } = server([left], [{ id: "2", emailId: "e2", undoStatus: "pending", sendAt: at(8), scheduled: false }], []);
    expect(await ask(client)).toEqual([]);
    expect(call).toHaveBeenCalledTimes(1);
  });

  it("tells one that was given up, and one that is tried again", async () => {
    const { client } = server(
      [refused("1", at(-60))],
      [
        { id: "2", emailId: "e2", undoStatus: "pending", sendAt: at(300), scheduled: false },
        { id: "3", emailId: "e3", undoStatus: "pending", sendAt: at(300), scheduled: true },
      ],
      [
        { id: "e1", subject: "One", to: [{ name: null, email: "ana@example.test" }, { name: null, email: "eva@example.test" }] },
        { id: "e2", subject: "Two", to: [{ name: null, email: "leo@example.test" }] },
      ],
    );
    expect(await ask(client)).toEqual([
      { id: "1", emailId: "e1", kind: "failed", subject: "One", recipients: ["ana@example.test"] },
      { id: "2", emailId: "e2", kind: "retrying", subject: "Two", recipients: ["leo@example.test"] },
    ]);
  });

  it("tells one that may have left before a restore, whatever its date, and does not say that it is tried", async () => {
    const held = (id: string, sendAt: string, scheduled: boolean): Row => ({
      id,
      emailId: `e${id}`,
      undoStatus: "pending",
      sendAt,
      scheduled,
      deliveryStatus: { "ana@example.test": { delivered: "unknown", smtpReply: "restored" } },
    });
    const { client } = server([], [held("1", at(-30 * DAY), false), held("2", at(300), false), held("3", at(DAY), true)], []);
    expect(await ask(client)).toEqual(
      ["1", "2", "3"].map((id) => ({ id, emailId: `e${id}`, kind: "undecided", subject: "", recipients: ["ana@example.test"] })),
    );
  });

  it("does not bring up an old failure", async () => {
    const { client } = server([refused("1", at(-15 * DAY)), refused("2", at(-13 * DAY))], [], []);
    expect((await ask(client)).map(({ id }) => id)).toEqual(["2"]);
  });

  it("tells it also when the message cannot be read", async () => {
    const { client } = server([refused("1", at(-60))], [], "error");
    expect(await ask(client)).toEqual([{ id: "1", emailId: "e1", kind: "failed", subject: "", recipients: ["ana@example.test"] }]);
  });

  it("asks an older server only for what it can say", async () => {
    const { client, call } = server([refused("1", at(-60))], [], [], false);
    expect((await ask(client)).map(({ kind }) => kind)).toEqual(["failed"]);
    expect(call.mock.calls[0]?.[0]).toHaveLength(2);
    expect(call.mock.calls[0]?.[1]).not.toContain(CAP_TRIAGE);
  });
});
