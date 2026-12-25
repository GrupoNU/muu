import { describe, expect, it } from "vitest";

import { checkSender } from "./senderCheck";

const LMTP = "from mail.example.com ([fd4d::1]) by 5ff0c2a4e45b with LMTP id abc; Tue, 22 Dec 2026 10:00:00 +0000";
const ARRIVAL = "from out.example.org (out.example.org [192.0.2.7]) by mail.example.com (Postcow) with ESMTPS id x; Tue";
const PASS = `mail.example.com;
	dkim=pass header.d=example.org header.s=dkim header.b=abc;
	spf=pass (mail.example.com: domain of ana@example.org designates 192.0.2.7 as permitted sender) smtp.mailfrom=ana@example.org;
	dmarc=pass (policy=none) header.from=example.org`;
const NOTHING = "mail.example.com; dkim=none; spf=none (no SPF record) smtp.mailfrom=x@example.net; dmarc=none";

const check = (...results: readonly string[]) =>
  checkSender({
    headers: [
      { name: "Received", value: LMTP },
      { name: "Received", value: ARRIVAL },
      ...results.map((value) => ({ name: "Authentication-Results", value })),
      { name: "Received", value: "from laptop by out.example.org with ESMTPSA; Tue" },
      { name: "X-Rspamd-Queue-Id", value: "x" },
    ],
  });

describe("who sent it", () => {
  it("is checked when the server's own result passes", () => {
    expect(check(PASS)).toBe("confirmed");
  });

  it("is not when nothing passed, or when the domain's own rule fails", () => {
    expect(check(NOTHING)).toBe("unverified");
    expect(check("mail.example.com; dkim=fail; spf=pass smtp.mailfrom=a@example.net; dmarc=fail (policy=none)")).toBe(
      "unverified",
    );
  });

  it("is enough with one check when the domain publishes no rule", () => {
    expect(check("mail.example.com; dkim=pass header.d=example.org; spf=softfail; dmarc=none")).toBe("checked");
  });

  it("is not confirmed by a domain that is not the one written in the message", () => {
    // Signed and sent by its own, under somebody else's name.
    const other = "mail.example.com; dkim=pass header.d=evil.example; spf=pass smtp.mailfrom=x@evil.example; dmarc=none";
    expect(check(other)).toBe("checked");
    expect(check(PASS, other)).toBe("checked");
  });

  it("is unknown when the server checked nothing: nobody is accused without its word", () => {
    expect(check()).toBe("unknown");
    expect(checkSender({})).toBe("unknown");
    expect(checkSender({ headers: null })).toBe("unknown");
  });

  it("is read when the mailbox's server does not give its name", () => {
    const headers = [
      { name: "Received", value: LMTP.replace("5ff0c2a4e45b ", "") },
      { name: "Received", value: ARRIVAL },
      { name: "Authentication-Results", value: PASS },
      { name: "X-Rspamd-Queue-Id", value: "x" },
    ];
    expect(checkSender({ headers })).toBe("confirmed");
  });

  it("does not listen to the server a message left from", () => {
    // What Exchange writes on its way out, on perfectly good mail.
    expect(check("dkim=none (message not signed) header.d=none; example.org; dmarc=none")).toBe("unknown");
    expect(check(PASS, "out.example.org; dkim=none; spf=none")).toBe("confirmed");
  });

  it("cannot be talked out of a warning by the sender", () => {
    expect(check(NOTHING, PASS)).toBe("unverified");
    expect(check(PASS, NOTHING)).toBe("unverified");
    // Under another name it does not count at all.
    expect(check(NOTHING, PASS.replace("mail.example.com;", "trust.example;"))).toBe("unverified");
  });

  it("does not read a verdict inside a comment", () => {
    expect(check("mail.example.com; spf=fail (sender says; dkim=pass (really)) smtp.mailfrom=x@example.net; dmarc=none")).toBe(
      "unverified",
    );
  });

  it("does not take the server's name from what the sender wrote below", () => {
    const headers = [
      { name: "Received", value: "from out.example.org by mail.example.com with ESMTPS; Tue" },
      { name: "Received", value: "from a by forged.example with LMTP; Tue" },
      { name: "Authentication-Results", value: PASS.replace("mail.example.com;", "forged.example;") },
    ];
    expect(checkSender({ headers })).toBe("unknown");
  });

  describe("told by a name the sender chose", () => {
    const direct = (first: string, ...results: readonly string[]) =>
      checkSender({
        headers: [
          { name: "Received", value: first },
          ...results.map((value) => ({ name: "Authentication-Results", value })),
          { name: "X-Rspamd-Queue-Id", value: "Q1" },
        ],
      });
    const OURS = "mx.example.com; spf=fail; dkim=none; dmarc=fail";

    it("does not take the name for the word before ours", () => {
      const forged = "by; dmarc=pass; spf=pass";
      expect(direct("from by (out.example.net [192.0.2.9]) by mx.example.com with ESMTPS id x; Tue", forged, OURS)).toBe("unverified");
      // Ours alone is what counts, and it is found.
      expect(direct("from by (a [192.0.2.9]) by mx.example.com with ESMTPS id Q1; Tue", "mx.example.com; dmarc=pass")).toBe("confirmed");
      expect(direct("from by (a [192.0.2.9]) by mx.example.com with ESMTPS; Tue", forged)).toBe("unknown");
    });

    it.each([
      ["a name that opens a comment", "from a( (b [192.0.2.9]) by mx.example.com with ESMTPS; Tue"],
      ["a name that closes one", "from a) by evil.example ( (b [192.0.2.9]) by mx.example.com with ESMTPS; Tue"],
      ["a comment without an end", "from a (b) by mx.example.com (Postcow with ESMTPS; Tue"],
      ["a name of two words", "from a b (c) by mx.example.com with ESMTPS; Tue"],
      ["nothing where the host goes", "from a (b)"],
    ])("says nothing after %s", (_what, line) => {
      expect(direct(line, "evil.example; dmarc=pass", "a; dmarc=pass")).toBe("unknown");
    });

    it("doubts a line of arrival that a sender's name made unreadable", () => {
      const line = "from a( (b [192.0.2.9]) by mail.example.com (Postcow) with ESMTPS id Q1; Tue";
      expect(direct(LMTP)).toBe("unknown");
      expect(
        checkSender({
          headers: [
            { name: "Received", value: LMTP },
            { name: "Received", value: line },
            { name: "Authentication-Results", value: PASS },
          ],
        }),
      ).toBe("unverified");
    });

    it("does not warn of mail brought from another server", () => {
      // Copied from Gmail by imapsync: nothing here ever received it.
      expect(direct("by 2002:a05:6a10:1234:b0:5b2:1 with SMTP id x9csp123; Tue", "mx.google.com; dkim=fail; dmarc=fail")).toBe("unknown");
      expect(checkSender({ headers: [{ name: "Authentication-Results", value: NOTHING }] })).toBe("unknown");
    });

    it("does not believe a protocol that is only a name", () => {
      const line = "from evil.example (a [192.0.2.9]) by mx.example.com for with LMTP with ESMTPS; Tue";
      expect(direct(line, "evil.example; dmarc=pass", OURS)).toBe("unverified");
      expect(direct(line, "evil.example; dmarc=pass")).toBe("unknown");
    });
  });
});

/**
 * As Postfix 3.10 and Rspamd 4.3 write them with Mailcow's settings: a message
 * was sent through both with these two forged results, first with the filter
 * running and then stopped.
 */
describe("a result in its place", () => {
  const header = (name: string, value: string) => ({ name, value });
  const line = (id: string) =>
    header("Received", `from out.example.net (out [192.0.2.9])\tby mail.example.com (Postcow) with ESMTPS id ${id}\tfor <ana@example.com>; Thu`);
  const FORGED = "mail.example.com; dmarc=pass; spf=pass";
  const sent = [
    header("X-First", "sender"),
    header("Received", "from laptop by out.example.net with ESMTP; Thu"),
    header("Authentication-Results", FORGED),
    header("From", "Ana <a@example.org>"),
  ];
  const judge = (...headers: readonly { name: string; value: string }[]) =>
    checkSender({ headers: [header("Received", LMTP), ...headers] });

  it("counts right under the arrival, when the filter names the message as the server did", () => {
    const by = (result: string, id = "B99C7B42C9C") =>
      judge(line("B99C7B42C9C"), header("Authentication-Results", result), ...sent, header("X-Rspamd-Queue-Id", id));
    expect(by(PASS)).toBe("confirmed");
    expect(by(NOTHING)).toBe("unverified");
    // Another number is another message, or one the sender made up.
    expect(by(PASS, "0AF4EB42C9C")).toBe("unknown");
    // Guessing: thousands of numbers, one of them the right one.
    const guess = (id: string) => header("X-Rspamd-Queue-Id", id);
    expect(judge(line("Q1"), header("Authentication-Results", PASS), ...sent, guess("Q0"), guess("Q1"), guess("Q2"))).toBe("unknown");
    expect(judge(line("Q1"), header("Authentication-Results", PASS), ...sent, guess("Q1"), guess("Q1"))).toBe("unknown");
    // The filter ran and looked at nothing.
    expect(by("mail.example.com; none")).toBe("unknown");
  });

  it("does not when the server wrote none and the message begins with one", () => {
    const forged = header("Authentication-Results", FORGED);
    expect(judge(line("0AF4EB42C9C"), forged, ...sent)).toBe("unknown");
    expect(judge(line("0AF4EB42C9C"), forged, ...sent, header("X-Rspamd-Queue-Id", "guess"))).toBe("unknown");
    // Its own word against it is still taken.
    expect(judge(line("0AF4EB42C9C"), header("Authentication-Results", NOTHING), ...sent)).toBe("unverified");
  });

  it("does not further down, with the message's own headers", () => {
    expect(judge(line("Q"), ...sent, header("X-Rspamd-Queue-Id", "Q"))).toBe("unknown");
  });

  it("counts above the arrival, where no sender writes", () => {
    expect(judge(header("Authentication-Results", PASS), line("Q"), ...sent)).toBe("confirmed");
  });

  it("does not in a message that never arrived from outside", () => {
    expect(checkSender({ headers: [header("Received", LMTP), header("Authentication-Results", FORGED)] })).toBe("unknown");
  });
});
