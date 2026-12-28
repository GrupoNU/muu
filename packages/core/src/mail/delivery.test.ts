import { describe, expect, it } from "vitest";

import type { JmapInvocation } from "../api/jmap";
import { FakeMail } from "../testing/fakeMail";
import { cancelSubmissionOf, createMessage, fetchPending, fetchSubmissions, findByMessageId, ownSubmission, readSubmission, sendNow, submitOnce } from "./delivery";
import type { DraftSpec } from "./write";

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
const REQUEST = { emailId: "e1", messageId: "one@example.com", identityId: "primary", sentMailboxId: "sent" };

async function withMessage(): Promise<FakeMail> {
  const server = new FakeMail();
  await createMessage(server.client, "a1", SPEC);
  return server;
}

describe("making the message", () => {
  it("carries the Message-ID the client chose, and can be found by it", async () => {
    const server = await withMessage();
    expect(await findByMessageId(server.client, "a1", "drafts", "one@example.com")).toEqual([{ id: "e1", isDraft: true }]);
    expect(await findByMessageId(server.client, "a1", "drafts", "other@example.com")).toEqual([]);
  });

  it("is looked for under newer ones when it has to be there", async () => {
    const server = await withMessage();
    for (let more = 0; more < 700; more += 1) server.emails.set(`n${String(more)}`, { messageId: `n${String(more)}@example.com`, draft: true, mailbox: "drafts" });
    expect(await findByMessageId(server.client, "a1", "drafts", "one@example.com")).toEqual([]);
    expect(await findByMessageId(server.client, "a1", "drafts", "one@example.com", { far: true })).toEqual([{ id: "e1", isDraft: true }]);
    server.calls.length = 0;
    expect(await findByMessageId(server.client, "a1", "drafts", "none@example.com", { far: true })).toEqual([]);
    expect(server.calls.filter(([name]) => name === "Email/query")).toHaveLength(4);
  });

  it("tells a refusal from not knowing", async () => {
    const server = new FakeMail();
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

  it("asks for one with a date to be filed too: when the date has passed, it is a message like any other", async () => {
    const server = await withMessage();
    await submitOnce(server.client, "a1", { ...REQUEST, sendAt: "2026-12-25T10:00:00Z" });
    expect(server.calls.at(-1)?.[1]).toHaveProperty("onSuccessUpdateEmail");
  });

  it("leaves no draft behind in a mailbox without a Sent folder", async () => {
    const server = await withMessage();
    await submitOnce(server.client, "a1", { ...REQUEST, sentMailboxId: undefined });
    expect(server.calls.at(-1)?.[1].onSuccessUpdateEmail).toEqual({ "#send": { "keywords/$draft": null } });
  });

  it("takes the server's word that it was submitted, however long ago", async () => {
    const server = await withMessage();
    server.submissions.push({ id: "s1", emailId: "e1", undoStatus: "pending" }, { id: "s2", emailId: "e7", undoStatus: "final" });
    server.most = 1;
    expect(await submitOnce(server.client, "a1", REQUEST)).toMatchObject({ kind: "submitted", submission: { id: "s1" } });
    expect(server.submissions).toHaveLength(2);
  });

  describe("when it made the message before, and forgot", () => {
    const again = async () => {
      const server = await withMessage();
      server.submissions.push({ id: "s1", emailId: "e1", undoStatus: "final" });
      const made = await createMessage(server.client, "a1", SPEC);
      return { server, request: { ...REQUEST, emailId: made.kind === "created" ? made.emailId : "" } };
    };

    it("finds the submission of the first one", async () => {
      const { server, request } = await again();
      expect(request.emailId).toBe("e2");
      expect(await submitOnce(server.client, "a1", request)).toMatchObject({ kind: "submitted", submission: { id: "s1", emailId: "e1" } });
      expect(server.submissions).toHaveLength(1);
    });

    it("knows it by the copy in Sent when its email is gone, and says nothing when there is none", async () => {
      const { server, request } = await again();
      server.emails.delete("e1");
      server.emails.set("copy", { messageId: "one@example.com", draft: false, mailbox: "sent" });
      expect(await submitOnce(server.client, "a1", request)).toMatchObject({ kind: "submitted", submission: { id: "s1" } });
      server.emails.delete("copy");
      expect(await submitOnce(server.client, "a1", request)).toEqual({ kind: "lost" });
      server.emails.set("e1", { messageId: "another@example.com", draft: true, mailbox: "drafts" });
      expect(await submitOnce(server.client, "a1", request)).toEqual({ kind: "lost" });
      expect(server.submissions).toHaveLength(1);
    });
  });

  // The server was restored from a backup, and gives its numbers out again.
  it("submits nothing under an id that is another message's now", async () => {
    const server = await withMessage();
    server.emails.set("e1", { messageId: "another@example.com", draft: true, mailbox: "drafts" });
    expect(await submitOnce(server.client, "a1", REQUEST)).toEqual({ kind: "lost" });
    server.submissions.push({ id: "s1", emailId: "e1", undoStatus: "pending" });
    expect(await submitOnce(server.client, "a1", REQUEST)).toEqual({ kind: "lost" });
    expect(server.submissions).toHaveLength(1);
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

  it("asks once more before submitting, and never about one that was", async () => {
    const server = await withMessage();
    let asked = 0;
    const request = { ...REQUEST, allow: () => Promise.resolve((asked += 1) > 1) };
    expect(await submitOnce(server.client, "a1", request)).toEqual({ kind: "held" });
    expect(server.submissions).toHaveLength(0);
    expect(await submitOnce(server.client, "a1", request)).toMatchObject({ kind: "submitted" });
    expect(await submitOnce(server.client, "a1", request)).toMatchObject({ kind: "submitted" });
    expect(asked).toBe(2);
  });

  it("passes on what the server refused", async () => {
    const server = await withMessage();
    server.refuse = { type: "tooManyRecipients", description: "at most 5" };
    expect(await submitOnce(server.client, "a1", REQUEST)).toEqual({ kind: "refused", error: server.refuse });
  });
});

describe("sending in one request, with the button pressed again", () => {
  const options = { identityId: "primary", sentMailboxId: "sent" };

  it("gets the submission there was, and leaves no second draft", async () => {
    const server = new FakeMail();
    server.weather = (names, before) => {
      if (!before && names.includes("EmailSubmission/set")) throw new Error("lost");
    };
    await expect(sendNow(server.client, "a1", SPEC, options)).rejects.toThrow();
    server.weather = () => undefined;
    const again = await sendNow(server.client, "a1", { ...SPEC, text: "y" }, options);
    expect(again).toMatchObject({ already: true, emailId: "e1", submission: { id: "s1", undoStatus: "pending" } });
    expect(server.submissions).toHaveLength(1);
    expect([...server.emails.keys()]).toEqual(["e1"]);
  });

  it("is an ordinary send when nothing got there", async () => {
    const server = new FakeMail();
    server.weather = (_names, before) => {
      if (before) throw new Error("lost");
    };
    await expect(sendNow(server.client, "a1", SPEC, options)).rejects.toThrow();
    server.weather = () => undefined;
    expect(await sendNow(server.client, "a1", SPEC, options)).toMatchObject({ already: false, submission: { id: "s1" } });
  });

  it("does not take somebody else's submission for this one", async () => {
    const server = new FakeMail();
    await sendNow(server.client, "a1", SPEC, options);
    server.emails.set("e1", { messageId: "another@example.com", draft: false, mailbox: "sent" });
    expect(await sendNow(server.client, "a1", SPEC, options)).toMatchObject({ already: false, submission: undefined });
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

  it("is that of the message that was sent, and of no other", async () => {
    const server = await withMessage();
    const { emails, submissions, client } = server;
    const made = { submissionId: "s1", emailId: "e1", messageId: "one@example.com" };
    submissions.push({ id: "s1", emailId: "e1", undoStatus: "pending" });
    expect(await ownSubmission(client, "a1", made)).toMatchObject({ id: "s1" });
    // Both numbers given out again: the submission and the email, of somebody else's.
    emails.set("e1", { messageId: "another@example.com", draft: true, mailbox: "drafts" });
    expect(await ownSubmission(client, "a1", made)).toBeUndefined();
    submissions[0]!.emailId = "e2";
    expect(await ownSubmission(client, "a1", made)).toBeUndefined();
    submissions.pop();
    expect(await ownSubmission(client, "a1", made)).toBeUndefined();
  });

  it("is still known when its email is gone, as the draft of a dated one is once it left", async () => {
    const server = await withMessage();
    server.submissions.push({ id: "s1", emailId: "e1", undoStatus: "final" });
    server.emails.clear();
    const made = { submissionId: "s1", emailId: "e1", messageId: "one@example.com" };
    expect(await ownSubmission(server.client, "a1", made)).toMatchObject({ id: "s1" });
    expect(await submitOnce(server.client, "a1", REQUEST)).toMatchObject({ kind: "submitted", submission: { id: "s1" } });
  });

  it("finds what is waiting under any number of sent ones", async () => {
    const server = new FakeMail();
    server.most = 2;
    server.submissions.push({ id: "s1", emailId: "e1", undoStatus: "pending" });
    for (let more = 2; more < 6; more += 1) server.submissions.push({ id: `s${String(more)}`, emailId: `e${String(more)}`, undoStatus: "final" });
    expect((await fetchPending(server.client, "a1")).map(({ id }) => id)).toEqual(["s1"]);
  });

  it("is called back only if it still is the one of that message", async () => {
    const server = new FakeMail();
    server.submissions.push({ id: "s1", emailId: "e1", undoStatus: "pending" });
    expect(await cancelSubmissionOf(server.client, "a1", "s1", "e2")).toBe(false);
    expect(await cancelSubmissionOf(server.client, "a1", "s9", "e2")).toBe(false);
    expect(server.submissions[0]?.undoStatus).toBe("pending");
    expect(await cancelSubmissionOf(server.client, "a1", "s1", "e1")).toBe(true);
    expect(server.submissions[0]?.undoStatus).toBe("canceled");
  });

  it("is asked for by id", async () => {
    const server = await withMessage();
    await submitOnce(server.client, "a1", REQUEST);
    const { submissions, state } = await fetchSubmissions(server.client, "a1", ["s1"]);
    expect(state).toBe("1");
    expect(submissions).toHaveLength(1);
  });
});
