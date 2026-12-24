import { describe, expect, it } from "vitest";

import { JmapClient, type JmapInvocation } from "../api/jmap";
import { createMessage, fetchSubmissions, findByMessageId, readSubmission, submitOnce } from "./delivery";
import type { DraftSpec } from "./write";

type Args = Record<string, unknown>;

/** The part of a Muu that sending touches, with the checks of the real one. */
class FakeServer {
  readonly emails = new Map<string, { messageId: string; draft: boolean; mailbox: string }>();
  readonly submissions: { id: string; emailId: string; undoStatus: string }[] = [];
  /** Run on each request, before (true) or after (false) it is handled. */
  weather: (names: readonly string[], before: boolean) => void = () => undefined;
  readonly calls: JmapInvocation[] = [];
  refuse: Args | undefined;

  readonly client = new JmapClient(undefined, {
    baseUrl: "https://mail.example.com",
    fetchImpl: (_input, init) => {
      const { methodCalls } = JSON.parse(init?.body as string) as { methodCalls: JmapInvocation[] };
      const names = methodCalls.map(([name]) => name);
      try {
        this.weather(names, true);
        const body = JSON.stringify({ methodResponses: this.handle(methodCalls), sessionState: "1" });
        this.weather(names, false);
        return Promise.resolve(new Response(body, { status: 200 }));
      } catch {
        return Promise.reject(new TypeError("connection lost"));
      }
    },
  });

  get state(): string {
    return String(this.submissions.length);
  }

  handle(calls: readonly JmapInvocation[]): JmapInvocation[] {
    return calls.map(([name, args, id]): JmapInvocation => {
      this.calls.push([name, args, id]);
      switch (name) {
        case "Email/set": {
          const { message } = args.create as { message: { messageId: string[]; mailboxIds: Args } };
          if (this.refuse !== undefined) return [name, { notCreated: { message: this.refuse } }, id];
          const emailId = `e${String(this.emails.size + 1)}`;
          this.emails.set(emailId, {
            messageId: message.messageId[0] ?? "",
            draft: true,
            mailbox: Object.keys(message.mailboxIds)[0] ?? "",
          });
          return [name, { created: { message: { id: emailId } } }, id];
        }
        case "Email/query":
          return [name, { ids: [...this.emails.keys()] }, id];
        case "Email/get": {
          const ids = (args.ids as string[] | undefined) ?? [...this.emails.keys()];
          const list = ids.flatMap((one) => {
            const email = this.emails.get(one);
            return email === undefined
              ? []
              : [{ id: one, messageId: [email.messageId], keywords: email.draft ? { $draft: true } : {} }];
          });
          return [name, { list }, id];
        }
        case "EmailSubmission/get":
          return [name, { state: this.state, list: this.submissions }, id];
        case "EmailSubmission/set": {
          if (args.ifInState !== undefined && args.ifInState !== this.state) return ["error", { type: "stateMismatch" }, id];
          if (this.refuse !== undefined) return [name, { notCreated: { send: this.refuse } }, id];
          const { send } = args.create as { send: { emailId: string; sendAt?: string } };
          const submission = { id: `s${String(this.submissions.length + 1)}`, emailId: send.emailId, undoStatus: "pending" };
          this.submissions.push(submission);
          const email = this.emails.get(send.emailId);
          if (email !== undefined && send.sendAt === undefined) email.draft = false;
          return [name, { created: { send: { id: submission.id, undoStatus: "pending", sendAt: "2026-12-24T10:00:10Z" } } }, id];
        }
        default:
          return ["error", { type: "unknownMethod" }, id];
      }
    });
  }
}

const SPEC: DraftSpec & { readonly messageId: string } = {
  messageId: "one@example.com",
  mailboxId: "drafts",
  from: [{ name: null, email: "ana@example.com" }],
  to: [{ name: null, email: "bea@example.org" }],
  cc: [],
  bcc: [],
  subject: "x",
  text: "x",
  attachments: [],
};
const REQUEST = { emailId: "e1", identityId: "primary", sentMailboxId: "sent" };

async function withMessage(): Promise<FakeServer> {
  const server = new FakeServer();
  await createMessage(server.client, "a1", SPEC);
  return server;
}

describe("making the message", () => {
  it("carries the Message-ID the client chose, and can be found by it", async () => {
    const server = await withMessage();
    expect(await findByMessageId(server.client, "a1", "drafts", "one@example.com")).toEqual([{ id: "e1", isDraft: true }]);
    expect(await findByMessageId(server.client, "a1", "drafts", "other@example.com")).toEqual([]);
  });

  it("tells a refusal from not knowing", async () => {
    const server = new FakeServer();
    server.refuse = { type: "tooLarge" };
    expect(await createMessage(server.client, "a1", SPEC)).toEqual({ kind: "refused", error: { type: "tooLarge" } });
    server.weather = () => {
      throw new Error("lost");
    };
    await expect(createMessage(server.client, "a1", SPEC)).rejects.toThrow();
  });
});

describe("submitting once", () => {
  it("submits and files the message", async () => {
    const server = await withMessage();
    const result = await submitOnce(server.client, "a1", REQUEST);
    expect(result).toMatchObject({ kind: "submitted", submission: { id: "s1", emailId: "e1", outcome: "waiting" } });
    const args = server.calls.at(-1)?.[1];
    expect(args?.onSuccessUpdateEmail).toEqual({ "#send": { mailboxIds: { sent: true }, "keywords/$draft": null } });
  });

  it("leaves one with a date in Drafts", async () => {
    const server = await withMessage();
    await submitOnce(server.client, "a1", { ...REQUEST, sendAt: "2026-12-25T10:00:00Z" });
    expect(server.calls.at(-1)?.[1]).not.toHaveProperty("onSuccessUpdateEmail");
  });

  it("does not send again when the answer was lost", async () => {
    const server = await withMessage();
    server.weather = (names, before) => {
      if (!before && names.includes("EmailSubmission/set")) throw new Error("lost");
    };
    await expect(submitOnce(server.client, "a1", REQUEST)).rejects.toThrow();
    expect(server.submissions).toHaveLength(1);
    server.weather = () => undefined;
    expect(await submitOnce(server.client, "a1", REQUEST)).toMatchObject({ kind: "submitted", submission: { id: "s1" } });
    expect(server.submissions).toHaveLength(1);
  });

  it("does not send again when the first request arrives late", async () => {
    const server = await withMessage();
    // Kept in some buffer on the way, and handled between our question and our second try.
    let held: JmapInvocation[] | undefined;
    server.weather = (names, before) => {
      if (before && names.includes("EmailSubmission/set")) {
        held = [["EmailSubmission/set", { ifInState: "0", create: { send: { emailId: "e1" } } }, "s"]];
        throw new Error("lost");
      }
    };
    await expect(submitOnce(server.client, "a1", REQUEST)).rejects.toThrow();
    server.weather = (names, before) => {
      if (before && names.includes("EmailSubmission/set") && held !== undefined) {
        const late = held;
        held = undefined;
        server.handle(late);
      }
    };
    expect(await submitOnce(server.client, "a1", REQUEST)).toMatchObject({ kind: "submitted", submission: { id: "s1" } });
    expect(server.submissions).toHaveLength(1);
    // And the other way round: ours first, then the late one.
    server.handle([["EmailSubmission/set", { ifInState: "0", create: { send: { emailId: "e1" } } }, "s"]]);
    expect(server.submissions).toHaveLength(1);
  });

  it("goes on when it was another message that was submitted meanwhile", async () => {
    const server = await withMessage();
    let once = true;
    server.weather = (names, before) => {
      if (before && once && names.includes("EmailSubmission/set")) {
        once = false;
        server.submissions.push({ id: "s0", emailId: "e9", undoStatus: "pending" });
      }
    };
    expect(await submitOnce(server.client, "a1", REQUEST)).toMatchObject({ kind: "submitted", submission: { emailId: "e1" } });
    expect(server.submissions).toHaveLength(2);
  });

  it("does not submit what is no longer a draft, nor what is gone", async () => {
    const server = await withMessage();
    const email = server.emails.get("e1");
    if (email !== undefined) email.draft = false;
    expect(await submitOnce(server.client, "a1", REQUEST)).toEqual({ kind: "lost" });
    server.emails.clear();
    expect(await submitOnce(server.client, "a1", REQUEST)).toEqual({ kind: "lost" });
    expect(server.submissions).toHaveLength(0);
  });

  it("does not take up again one that was canceled", async () => {
    const server = await withMessage();
    server.submissions.push({ id: "s1", emailId: "e1", undoStatus: "canceled" });
    expect(await submitOnce(server.client, "a1", REQUEST)).toMatchObject({ submission: { outcome: "canceled" } });
    expect(server.submissions).toHaveLength(1);
  });

  it("passes on what the server refused", async () => {
    const server = await withMessage();
    server.refuse = { type: "tooManyRecipients", description: "at most 5" };
    expect(await submitOnce(server.client, "a1", REQUEST)).toEqual({ kind: "refused", error: server.refuse });
  });
});

describe("what became of it", () => {
  const read = (undoStatus: unknown, delivered: Record<string, string> = {}) =>
    readSubmission({
      id: "s1",
      undoStatus,
      deliveryStatus: Object.fromEntries(Object.entries(delivered).map(([who, one]) => [who, { delivered: one, smtpReply: "250 ok" }])),
    }).outcome;

  it("is only good news when the server gave it", () => {
    expect(read("pending")).toBe("waiting");
    expect(read("final")).toBe("waiting");
    expect(read("final", { a: "unknown", b: "queued" })).toBe("accepted");
    expect(read("final", { a: "unknown", b: "no" })).toBe("refused");
    expect(read("canceled")).toBe("canceled");
  });

  it("is unknown when it says something new", () => {
    expect(read("paused")).toBe("unknown");
    expect(read(undefined)).toBe("unknown");
    expect(read("final", { a: "elsewhere" })).toBe("unknown");
  });

  it("is asked for by id", async () => {
    const server = await withMessage();
    await submitOnce(server.client, "a1", REQUEST);
    const { submissions, state } = await fetchSubmissions(server.client, "a1", ["s1"]);
    expect(state).toBe("1");
    expect(submissions).toHaveLength(1);
  });
});
