import { JmapClient, type JmapInvocation } from "../api/jmap";

type Args = Record<string, unknown>;

/** The part of a Muu that sending touches, with the checks of the real one. */
export class FakeMail {
  readonly emails = new Map<string, { messageId: string; draft: boolean; mailbox: string }>();
  readonly submissions: { id: string; emailId: string; undoStatus: string; deliveryStatus?: Args }[] = [];
  /** Run on each request, before (true) or after (false) it is handled. */
  weather: (names: readonly string[], before: boolean) => void = () => undefined;
  readonly calls: JmapInvocation[] = [];
  /** The error for whatever is created from now on. */
  refuse: Args | undefined;
  /** The Message-ID of every email there ever was, as the submissions remember it. */
  readonly messages = new Map<string, string>();
  /** The most it lists, newest first. The real one says 500. */
  most = 500;

  /** One tab, or one phone. Several can ask at the same time. */
  readonly client = this.connect();

  connect(): JmapClient {
    return new JmapClient(undefined, {
      baseUrl: "https://mail.example.com",
      fetchImpl: async (_input, init) => {
        const { methodCalls } = JSON.parse(init?.body as string) as { methodCalls: JmapInvocation[] };
        const names = methodCalls.map(([name]) => name);
        await Promise.resolve();
        try {
          this.weather(names, true);
          const body = JSON.stringify({ methodResponses: this.handle(methodCalls), sessionState: "1" });
          this.weather(names, false);
          return new Response(body, { status: 200 });
        } catch {
          throw new TypeError("connection lost");
        }
      },
    });
  }

  get state(): string {
    return String(this.submissions.length);
  }

  handle(calls: readonly JmapInvocation[]): JmapInvocation[] {
    const done: JmapInvocation[] = [];
    const made = new Map<string, string>();
    for (const call of calls) done.push(this.answer(call, done, made));
    return done;
  }

  private answer([name, args, id]: JmapInvocation, done: readonly JmapInvocation[], made: Map<string, string>): JmapInvocation {
    this.calls.push([name, args, id]);
    // The query before it, when it takes its ids from there.
    const asked = (): string[] | null => (args.ids === undefined ? (done.at(-1)?.[1] as { ids: string[] }).ids : (args.ids as string[] | null));
    switch (name) {
      case "Email/set":
        return [name, this.setEmails(args, made), id];
      case "Email/query": {
        const { inMailbox } = args.filter as { inMailbox: string };
        const newest = [...this.emails].filter(([, email]) => email.mailbox === inMailbox).map(([one]) => one).reverse();
        const position = args.position as number;
        return [name, { ids: newest.slice(position, position + (args.limit as number)) }, id];
      }
      case "Email/get": {
        const list = (asked() ?? []).flatMap((one) => {
          const email = this.emails.get(one);
          return email === undefined
            ? []
            : [{ id: one, messageId: email.messageId === "" ? null : [email.messageId], keywords: email.draft ? { $draft: true } : {} }];
        });
        return [name, { list }, id];
      }
      case "EmailSubmission/query":
        return [name, { ids: this.submissions.filter(({ undoStatus }) => undoStatus === "pending").map((one) => one.id) }, id];
      case "EmailSubmission/get": {
        const ids = asked();
        const list = ids === null ? this.submissions.slice(-this.most) : this.submissions.filter((one) => ids.includes(one.id));
        return [name, { state: this.state, list }, id];
      }
      case "EmailSubmission/set":
        if (args.ifInState !== undefined && args.ifInState !== this.state) return ["error", { type: "stateMismatch" }, id];
        return [name, this.setSubmissions(args, made), id];
      default:
        return ["error", { type: "unknownMethod" }, id];
    }
  }

  private setEmails(args: Args, made: Map<string, string>): Args {
    const created: Args = {};
    const notCreated: Args = {};
    for (const [key, raw] of Object.entries((args.create ?? {}) as Record<string, { messageId?: string[]; mailboxIds: Args }>)) {
      if (this.refuse !== undefined) {
        notCreated[key] = this.refuse;
        continue;
      }
      const emailId = `e${String(this.messages.size + 1)}`;
      const messageId = raw.messageId?.[0] ?? `${emailId}@server`;
      this.messages.set(emailId, messageId);
      this.emails.set(emailId, { messageId, draft: true, mailbox: Object.keys(raw.mailboxIds)[0] ?? "" });
      made.set(key, emailId);
      created[key] = { id: emailId };
    }
    // Into Trash the first time, and gone the second.
    const destroyed = (args.destroy ?? []) as string[];
    for (const one of destroyed) {
      const email = this.emails.get(one);
      if (email === undefined) continue;
      if (email.mailbox === "trash") this.emails.delete(one);
      else email.mailbox = "trash";
    }
    return { created, notCreated, destroyed };
  }

  private setSubmissions(args: Args, made: ReadonlyMap<string, string>): Args {
    for (const [one, { undoStatus }] of Object.entries((args.update ?? {}) as Record<string, { undoStatus: string }>)) {
      const found = this.submissions.find((submission) => submission.id === one);
      if (found !== undefined) found.undoStatus = undoStatus;
    }
    const created: Args = {};
    const notCreated: Args = {};
    for (const [key, raw] of Object.entries((args.create ?? {}) as Record<string, { emailId: string; sendAt?: string }>)) {
      if (this.refuse !== undefined) {
        notCreated[key] = this.refuse;
        continue;
      }
      const emailId = raw.emailId.startsWith("#") ? (made.get(raw.emailId.slice(1)) ?? "") : raw.emailId;
      const email = this.emails.get(emailId);
      if (email === undefined) {
        notCreated[key] = { type: "invalidProperties", properties: ["emailId"] };
        continue;
      }
      const messageId = this.messages.get(emailId);
      const earlier = this.submissions.find((one) => (one.emailId === emailId || this.messages.get(one.emailId) === messageId) && one.undoStatus !== "canceled");
      if (earlier !== undefined) {
        notCreated[key] = { type: "alreadyExists", existingId: earlier.id };
        continue;
      }
      const submission = { id: `s${String(this.submissions.length + 1)}`, emailId, undoStatus: "pending" };
      this.submissions.push(submission);
      if (raw.sendAt === undefined) {
        email.draft = false;
        const filed = (args.onSuccessUpdateEmail as Record<string, { mailboxIds?: Args }> | undefined)?.[`#${key}`]?.mailboxIds;
        if (filed !== undefined) email.mailbox = Object.keys(filed)[0] ?? email.mailbox;
      }
      created[key] = { id: submission.id, undoStatus: "pending", sendAt: "2026-12-24T10:00:10Z" };
    }
    return { created, notCreated, updated: args.update ?? null };
  }
}
