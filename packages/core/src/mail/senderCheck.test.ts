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
    ],
  });

describe("who sent it", () => {
  it("is checked when the server's own result passes", () => {
    expect(check(PASS)).toBe("verified");
  });

  it("is not when nothing passed, or when the domain's own rule fails", () => {
    expect(check(NOTHING)).toBe("unverified");
    expect(check("mail.example.com; dkim=fail; spf=pass smtp.mailfrom=a@example.net; dmarc=fail (policy=none)")).toBe(
      "unverified",
    );
  });

  it("is enough with one check when the domain publishes no rule", () => {
    expect(check("mail.example.com; dkim=pass header.d=example.org; spf=softfail; dmarc=none")).toBe("verified");
  });

  it("is unknown when the server checked nothing: nobody is accused without its word", () => {
    expect(check()).toBe("unknown");
    expect(checkSender({})).toBe("unknown");
    expect(checkSender({ headers: null })).toBe("unknown");
  });

  it("does not listen to the server a message left from", () => {
    // What Exchange writes on its way out, on perfectly good mail.
    expect(check("dkim=none (message not signed) header.d=none; example.org; dmarc=none")).toBe("unknown");
    expect(check(PASS, "out.example.org; dkim=none; spf=none")).toBe("verified");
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
});
