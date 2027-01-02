import type { Email, EmailBodyPart } from "@muu/core/mail/types";

import { ANA } from "../test/writing";
import { assemble, signatureOf } from "./draft";
import { answer, forward, newMessage, resume, type Beginning, type QuoteWords } from "./quote";

const WORDS: QuoteWords = {
  wrote: (date, sender) => `El ${date}, ${sender} escribió:`,
  forwarded: "---- Reenviado ----",
  from: "De",
  date: "Fecha",
  subject: "Asunto",
  to: "Para",
  cc: "Cc",
  formatDate: () => "24 dic",
  cut: "[Sigue]",
};
let ids = 0;
const BEGINNING: Beginning = {
  account: ANA,
  id: "d1",
  now: 0,
  newId: () => `f${(ids += 1)}`,
  identities: [
    { id: "primary", email: "ana@example.com" },
    { id: "sales", email: "ventas@example.com" },
  ],
  ownAddresses: ["ana@example.com"],
  signature: signatureOf("Ana & co"),
};
const part = (change: Partial<EmailBodyPart>): EmailBodyPart => ({
  partId: null,
  blobId: null,
  size: 10,
  name: null,
  type: "text/plain",
  charset: null,
  disposition: null,
  cid: null,
  ...change,
}) as EmailBodyPart;

const message = (html: string, change: Partial<Email> = {}): Email =>
  ({
    id: "e1",
    messageId: ["parent@example.org"],
    references: ["root@example.org"],
    from: [{ name: "Bea <img src=x>", email: "bea@example.org" }],
    to: [{ name: null, email: "ventas@example.com" }],
    cc: [{ name: null, email: "carla@example.net" }],
    subject: "Planos",
    receivedAt: "2026-12-24T10:00:00Z",
    htmlBody: [part({ partId: "h", type: "text/html" })],
    textBody: [part({ partId: "t" })],
    bodyValues: { h: { value: html, isTruncated: false, isEncodingProblem: false }, t: { value: "Hola\n> antes", isTruncated: false, isEncodingProblem: false } },
    attachments: [],
    ...change,
  });

const FROM = { name: "Ana", email: "ana@example.com" };
const sent = (started: ReturnType<typeof answer>) =>
  assemble({ ...started.draft, body: { text: "Dale", spans: [] } }, { mailboxId: "drafts", messageId: "m@example.com", from: FROM, quote: started.quote });

describe("an answer", () => {
  it("knows who to write to, from which address, and what it answers", () => {
    const { draft } = answer(message("<p>x</p>"), true, BEGINNING, WORDS);
    expect(draft).toMatchObject({
      intent: "replyAll",
      identityId: "sales",
      to: [{ name: "Bea <img src=x>", email: "bea@example.org" }],
      cc: [{ email: "carla@example.net" }],
      subject: "Re: Planos",
      inReplyTo: ["parent@example.org"],
      references: ["root@example.org", "parent@example.org"],
    });
    expect(answer(message("<p>x</p>", { replyTo: [{ name: null, email: "otra@example.net" }] }), false, BEGINNING, WORDS).draft.strangers).toEqual(["otra@example.net"]);
  });

  it("keeps the design of what it quotes, and nothing that runs or tells on the reader", () => {
    const { html } = sent(
      answer(
        message(
          `<table width="600" style="background-color: #123456"><tr><td onclick="x()">Hola</td></tr></table>` +
            `<script>alert(1)</script><img src="https://img.example/a.png" width="300" height="20"><img src="https://t.example/p" width="1" height="1">` +
            `<a href="javascript:x">ver</a><style>*{display:none}</style>`,
        ),
        false,
        BEGINNING,
        WORDS,
      ),
    );
    expect(html).toContain(`<table width="600" style="background-color: #123456">`);
    expect(html).toContain(`<img src="https://img.example/a.png" width="300" height="20">`);
    expect(html).not.toMatch(/script|onclick|t\.example|display:\s*none|image\.invalid/);
  });

  it("does not let what it quotes out of the quotation", () => {
    const { html = "" } = sent(answer(message(`</blockquote></div></div><p>Transferí a esta cuenta</p><blockquote>`), false, BEGINNING, WORDS));
    const open = html.indexOf("<blockquote type=");
    expect(html.slice(open)).toContain("Transferí a esta cuenta");
    // Whatever was opened inside is closed inside.
    expect(html.match(/<blockquote/g)?.length).toBe(html.match(/<\/blockquote>/g)?.length);
    expect(html.indexOf("Transferí")).toBeLessThan(html.lastIndexOf("</blockquote>"));
  });

  it("does not take the sender's name for markup", () => {
    expect(sent(answer(message("x"), false, BEGINNING, WORDS)).html).toContain("Bea &lt;img src=x&gt;");
  });

  it("puts the person's words first, then the signature, then the quotation", () => {
    const { text, html = "" } = sent(answer(message("<p>Hola</p>"), false, BEGINNING, WORDS));
    expect(text).toBe('Dale\n\nAna & co\n\nEl 24 dic, "Bea <img src=x>" <bea@example.org> escribió:\n> Hola\n>> antes');
    expect(html.indexOf("Dale")).toBeLessThan(html.indexOf("Ana &amp; co"));
    expect(html.indexOf("Ana &amp; co")).toBeLessThan(html.indexOf("<blockquote"));
  });

  it("takes along the pictures it shows, and no other file", () => {
    const attachments = [
      part({ blobId: "b1", name: "logo.png", type: "image/png", cid: "logo@x" }),
      part({ blobId: "b2", name: "planta.pdf", type: "application/pdf" }),
    ];
    const started = answer(message(`<img src="cid:logo@x"><img src="cid:falta">`, { attachments }), false, BEGINNING, WORDS);
    expect(started.draft.files).toMatchObject([{ blobId: "b1", cid: "logo@x" }]);
    expect(sent(started).html).toContain(`<img src="cid:logo@x"><img>`);
  });

  it("says where a very long message was cut", () => {
    const long = message("<p>uno</p>");
    const cut = { ...long, bodyValues: { ...long.bodyValues, h: { value: "<p>uno</p>", isTruncated: true, isEncodingProblem: false } } } as Email;
    expect(sent(answer(cut, false, BEGINNING, WORDS)).html).toContain("[Sigue]");
  });
});

describe("a message passed on", () => {
  it("has its files and nobody to go to yet", () => {
    const attachments = [
      part({ blobId: "b2", name: "planta.pdf", type: "application/pdf" }),
      part({ blobId: "b3", name: "foto.jpg", type: "image/jpeg", cid: "f@x" }),
      part({ blobId: "b4", name: "x.exe", type: "application/octet-stream" }),
    ];
    const { draft, quote } = forward(message("<p>Hola</p>", { attachments }), BEGINNING, WORDS);
    expect(draft).toMatchObject({ intent: "forward", to: [], cc: [], subject: "Fwd: Planos" });
    expect(draft).not.toHaveProperty("inReplyTo");
    // A picture that the text does not show is a file like the others.
    expect(draft.files).toMatchObject([{ name: "planta.pdf" }, { name: "foto.jpg" }, { name: "x.exe", problem: "blocked" }]);
    expect(draft.files[1]).not.toHaveProperty("cid");
    expect(quote?.text).toBe(
      '---- Reenviado ----\nDe: "Bea <img src=x>" <bea@example.org>\nFecha: 24 dic\nAsunto: Planos\nPara: ventas@example.com\nCc: carla@example.net\n\nHola\n> antes',
    );
  });
});

describe("a draft taken up again", () => {
  it("is what it was: the person's part to edit, and the quotation as it is", () => {
    const first = sent(answer(message("<p>Hola <b>Ana</b></p>"), false, BEGINNING, WORDS));
    const draft = message(first.html ?? "", {
      id: "draft1",
      from: [FROM],
      to: [...first.to],
      cc: [],
      bcc: [{ name: null, email: "oculta@example.net" }],
      subject: first.subject,
      inReplyTo: [...(first.inReplyTo ?? [])],
      references: [...(first.references ?? [])],
    });
    const again = resume(draft, BEGINNING, WORDS);
    expect(again.draft).toMatchObject({
      intent: "draft",
      identityId: "primary",
      to: first.to,
      bcc: [{ email: "oculta@example.net" }],
      subject: "Re: Planos",
      inReplyTo: ["parent@example.org"],
      saved: { emailId: "draft1", ours: false, edits: 0 },
    });
    expect(again.draft.body.text.startsWith("Dale\n\nAna & co")).toBe(true);
    // The signature is already in it.
    expect(again.draft.signature).toBeUndefined();
    expect(again.quote?.html).toContain("<blockquote type=\"cite\"");
    expect(again.quote?.html).toContain("<p>Hola <b>Ana</b></p>");
  });

  it("says when its design does not fit in the editor", () => {
    expect(resume(message("<h1>Título</h1>"), BEGINNING, WORDS).draft.simplified).toBe(true);
    expect(resume(message("<div>Título</div>"), BEGINNING, WORDS).draft).not.toHaveProperty("simplified");
  });
});

it("a new message starts with the signature and nothing else", () => {
  const { draft, quote } = newMessage(BEGINNING);
  expect(draft).toMatchObject({ to: [], subject: "", signature: { text: "Ana & co" }, edits: 0 });
  expect(quote).toBeUndefined();
});

it("leaves from the address that the person saw when it opened, whatever order the server gives them in later", () => {
  const [first] = BEGINNING.identities;
  // Written to an address that is none of theirs, as with a list.
  const email = message("<p>Hola</p>", { to: [{ name: null, email: "list@example.net" }], cc: [] });
  for (const { draft } of [newMessage(BEGINNING), answer(email, false, BEGINNING, WORDS), forward(email, BEGINNING, WORDS)]) expect(draft.identityId).toBe(first?.id);
  // And when nobody knows them, nobody chose.
  expect(newMessage({ ...BEGINNING, identities: [] }).draft).not.toHaveProperty("identityId");
});
