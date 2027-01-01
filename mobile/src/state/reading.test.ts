import { ApiError, type ApiErrorKind } from "@muu/core/api/errors";
import type { JmapClient } from "@muu/core/api/jmap";
import type { Email } from "@muu/core/mail/types";

import type { MailRows } from "../store/mail";
import { KeptReading, NotWholeError } from "./reading";

const HERE = [{ id: "m1", subject: "On the phone" }] as unknown as readonly Email[];

const WHOLE: Partial<Email> = { from: [], to: [], cc: null, replyTo: null, messageId: null, references: null, sentAt: null, textBody: [], htmlBody: [], attachments: [], bodyValues: {} };

function reading({ isSound, answer, isOpen = true, isShut = false }: { readonly isShut?: boolean; readonly isSound: boolean; readonly answer: ApiErrorKind | "gone"; readonly isOpen?: boolean }): KeptReading {
  return new KeptReading({
    ref: { server: "https://mail.example.com", signInId: "s1", accountId: "a1" },
    sync: { isSound, isShut, onRenewed: () => () => undefined, folders: [], read: () => Promise.reject(new Error("not asked")), kept: (some) => Promise.resolve(new Map(some.map((email) => [email.id, { ...WHOLE, ...email }]))) },
    copy: () => (isOpen ? Promise.resolve({ conversationOf: (id: string) => Promise.resolve(id === "m1" ? HERE : []) } as unknown as MailRows) : Promise.reject(new Error("closed"))),
    client: {
      call: () =>
        answer === "gone"
          ? Promise.resolve({ sessionState: "s", methodResponses: [["Email/get", { accountId: "a1", list: [], notFound: ["m1"] }, "e"], ["Thread/get", { accountId: "a1", list: [] }, "t"]] })
          : Promise.reject(new ApiError(answer, "no")),
    } as unknown as JmapClient,
    files: undefined,
  });
}

it("a conversation of the phone needs nobody when nothing is left to hear", async () => {
  expect(await reading({ isSound: true, answer: "invalid-credentials" }).conversation("m1")).toBe(HERE);
});

it.each<ApiErrorKind>(["network", "server-error", "rate-limited"])("with something to hear and no answer (%s), it is the best there is", async (answer) => {
  expect(await reading({ isSound: false, answer }).conversation("m1")).toBe(HERE);
  await expect(reading({ isSound: false, answer }).conversation("m2")).rejects.toMatchObject({ kind: answer });
  await expect(reading({ isSound: false, answer, isOpen: false }).conversation("m1")).rejects.toMatchObject({ kind: answer });
});

it("once the session ended, no answer is no reason to show it", async () => {
  await expect(reading({ isSound: false, answer: "network", isShut: true }).conversation("m1")).rejects.toMatchObject({ kind: "network" });
});

it("an answer that says no is an answer: what is on the phone is not shown", async () => {
  for (const answer of ["invalid-credentials", "not-provisioned"] as const) await expect(reading({ isSound: false, answer }).conversation("m1")).rejects.toMatchObject({ kind: answer });
  expect(await reading({ isSound: false, answer: "gone" }).conversation("m1")).toBeUndefined();
});

it("one that is whole on the phone is answered from there, and its server is asked only when it may say something else", async () => {
  expect(await reading({ isSound: true, answer: "invalid-credentials" }).original("m1")).toMatchObject({ subject: "On the phone" });
  expect(await reading({ isSound: false, answer: "network" }).original("m1")).toMatchObject({ subject: "On the phone" });
  expect(await reading({ isSound: false, answer: "gone" }).original("m1")).toBeUndefined();
  await expect(reading({ isSound: false, answer: "invalid-credentials" }).original("m1")).rejects.toMatchObject({ kind: "invalid-credentials" });
  for (const nothing of [reading({ isSound: true, answer: "network" }).original("m2"), reading({ isSound: false, answer: "network", isShut: true }).original("m1")]) await expect(nothing).rejects.toBeInstanceOf(NotWholeError);
});
