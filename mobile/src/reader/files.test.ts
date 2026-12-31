import { JmapClient } from "@muu/core/api/jmap";
import { NEVER_OPENED, OPENED_FAMILIES, OPENED_TYPES } from "@muu/core/mail/openingFiles";
import type { EmailBodyPart } from "@muu/core/mail/types";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openDatabase, type Connection } from "../store/db";
import { KeptFiles } from "../store/files";
import { MailRows, prepareMail } from "../store/mail";
import { nodeDriver } from "../test/database";
import { MemoryFiles } from "../test/files";
import { DiskSealed } from "../test/sealed";
import { download, fileName, isBlocked, isOnlyShared, safe } from "./files";

const part = (change: Partial<EmailBodyPart> = {}): EmailBodyPart => ({
  partId: "1", blobId: "b1", size: 6, name: "planta.pdf", type: "application/pdf", charset: null,
  disposition: "attachment", cid: null, language: null, location: null, ...change,
});

function server(answer: () => Response): { readonly client: JmapClient; readonly asked: string[] } {
  const asked: string[] = [];
  const client = new JmapClient(undefined, {
    baseUrl: "https://correo.example.com",
    fetchImpl: (input) => {
      asked.push(input as string);
      return Promise.resolve(answer());
    },
  });
  return { client, asked };
}

const saying = (headers: Record<string, string>, ...chunks: readonly string[]): Response => new Response(chunked(...chunks).body, { headers });

const chunked = (...chunks: readonly (string | Error)[]): Response => {
  const left = [...chunks];
  return new Response(
    new ReadableStream<Uint8Array>({
      pull: (controller) => {
        const next = left.shift();
        if (next === undefined) controller.close();
        else if (typeof next === "string") controller.enqueue(new TextEncoder().encode(next));
        else controller.error(next);
      },
    }),
  );
};

describe("downloading a part", () => {
  it("writes the bytes as they come, in the folder of the sign-in, and only once", async () => {
    const files = new MemoryFiles();
    const { client, asked } = server(() => chunked("abc", "def"));
    const source = { client, files, signInId: "s1", accountId: "a1" };
    const seen: number[] = [];
    const path = await download(part(), source, (bytes) => seen.push(bytes));
    expect(path).toMatch(/^s1\/[^/]+\/planta\.pdf$/);
    expect(files.text(path)).toBe("abcdef");
    expect(seen).toEqual([3, 6]);
    expect(await download(part(), source)).toBe(path);
    expect(asked).toEqual(["https://correo.example.com/jmap/download/a1/b1/planta.pdf?type=application%2Fpdf"]);
  });

  it("leaves nothing behind when it is cut short, and starts again", async () => {
    const files = new MemoryFiles();
    let tries = 0;
    const { client } = server(() => (tries++ === 0 ? chunked("abc", new Error("reset")) : chunked("abcdef")));
    const source = { client, files, signInId: "s1", accountId: "a1" };
    await expect(download(part(), source)).rejects.toThrow();
    expect(files.paths()).toEqual([]);
    expect(files.text(await download(part(), source))).toBe("abcdef");
  });

  it("opens a whole file whose size is not the one of its message", async () => {
    for (const [answer, text] of [
      [() => chunked("abc"), "abc"],
      [() => saying({ "Content-Length": "8" }, "abcd", "efgh"), "abcdefgh"],
      // The length of what traveled, and not of what it is.
      [() => saying({ "Content-Length": "3", "Content-Encoding": "gzip" }, "abcdef"), "abcdef"],
    ] as const) {
      const files = new MemoryFiles();
      expect(files.text(await download(part(), { client: server(answer).client, files, signInId: "s1", accountId: "a1" }))).toBe(text);
    }
  });

  it("takes no file that is not as large as its answer said, and stops one that does not end", async () => {
    const files = new MemoryFiles();
    let sent = 0;
    const endless = (): Response =>
      new Response(new ReadableStream<Uint8Array>({ pull: (controller) => { sent += 1; controller.enqueue(new Uint8Array(300_000)); } }));
    for (const answer of [endless, () => saying({ "Content-Length": "6" }, "abc"), () => saying({ "Content-Length": "6" }), () => saying({ "Content-Length": "2" }, "abc")]) {
      await expect(download(part(), { client: server(answer).client, files, signInId: "s1", accountId: "a1" })).rejects.toThrow();
    }
    expect(files.paths()).toEqual([]);
    expect(sent).toBeLessThan(8);
    const empty = part({ blobId: "b0", size: 0 });
    expect(files.text(await download(empty, { client: server(() => chunked()).client, files, signInId: "s1", accountId: "a1" }))).toBe("");
  });

  it("the same picture twice in a message, at the same instant, is not mixed", async () => {
    jest.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
    const files = new MemoryFiles();
    const { client } = server(() => chunked("abc", "def"));
    const paths = await Promise.all([1, 2].map(() => download(part(), { client, files, signInId: "s1", accountId: "a1" })));
    jest.restoreAllMocks();
    expect(paths.map(files.text)).toEqual(["abcdef", "abcdef"]);
    expect(files.paths()).toHaveLength(1);
  });

  it("stops when the person says so", async () => {
    const files = new MemoryFiles();
    const { client } = server(() => chunked("abc", "def"));
    const cancel = new AbortController();
    const work = download(part(), { client, files, signInId: "s1", accountId: "a1" }, () => { cancel.abort(); }, cancel.signal);
    await expect(work).rejects.toThrow();
    expect(files.paths()).toEqual([]);
  });

  it("never mixes two accounts, nor two parts with one name", async () => {
    const files = new MemoryFiles();
    const { client } = server(() => chunked("abcdef"));
    const paths = [
      await download(part(), { client, files, signInId: "s1", accountId: "a1" }),
      await download(part(), { client, files, signInId: "s2", accountId: "a1" }),
      await download(part(), { client, files, signInId: "s1", accountId: "a2" }),
      await download(part({ blobId: "b2" }), { client, files, signInId: "s1", accountId: "a1" }),
    ];
    expect(new Set(paths).size).toBe(4);
    expect(safe("a/../b")).not.toMatch(/[/.]/);
  });
});

describe("a part that the phone keeps", () => {
  const FOLDER = mkdtempSync(join(tmpdir(), "muu-parts-"));
  let mail: Connection;
  afterAll(async () => {
    await mail.close();
    rmSync(FOLDER, { recursive: true, force: true });
  });
  const keeping = async (): Promise<KeptFiles> => {
    mail = await openDatabase(nodeDriver(), { folder: FOLDER, key: "cd".repeat(32), kind: "mail" });
    await prepareMail(mail);
    const rows = new MailRows(mail);
    await rows.write({ emails: [{ id: "m1", blobId: "message", mailboxIds: { inbox: true }, receivedAt: "2026-12-29T12:00:00Z" }] });
    return new KeptFiles({ sealed: new DiskSealed(), open: () => Promise.resolve({ rows, account: { folder: FOLDER, files: "11".repeat(32) } }), random: () => `f${Math.random().toString(36).slice(2)}`, now: Date.now });
  };

  it("is opened later without its server, and only what came whole is kept", async () => {
    const kept = await keeping();
    const whole = server(() => chunked("abc", "def"));
    const here = { signInId: "s1", accountId: "a1", kept, message: "message" };
    await download(part(), { ...here, client: whole.client, files: new MemoryFiles() });
    const files = new MemoryFiles();
    expect(files.text(await download(part(), { ...here, client: undefined, files }))).toBe("abcdef");
    // Its message says six bytes, and they are three: it is shown, and not kept.
    const short = part({ blobId: "b2" });
    const shown = new MemoryFiles();
    expect(shown.text(await download(short, { ...here, client: server(() => chunked("abc")).client, files: shown }))).toBe("abc");
    await expect(download(short, { ...here, client: undefined, files })).rejects.toMatchObject({ kind: "network" });
    // One that is of no message, as in Spam.
    const loose = part({ blobId: "b3" });
    await download(loose, { ...here, message: undefined, client: whole.client, files: new MemoryFiles() });
    await expect(download(loose, { ...here, client: undefined, files })).rejects.toMatchObject({ kind: "network" });
    // Damaged on the disk: the server has it, and nothing in clear is left of the first try.
    for (const name of readdirSync(join(FOLDER, "files"))) writeFileSync(join(FOLDER, "files", name), Buffer.alloc(200));
    const again = new MemoryFiles();
    expect(again.text(await download(part(), { ...here, client: whole.client, files: again }))).toBe("abcdef");
    expect(again.paths()).toHaveLength(1);
  });
});

describe("the name the sender gave it", () => {
  it.each([
    ["../../databases/tokens.db", "tokens.db"],
    ["C:\\Windows\\a.txt", "a.txt"],
    [".hidden", "hidden"],
    ["foto\u202egnp.exe", "fotognp.exe"],
    ["a\u0000b\nc.pdf", "abc.pdf"],
    ["informe.pdf. . ", "informe.pdf"],
    ['a<b>:"|?*.txt', "a_b______.txt"],
    ["", "file.pdf"],
    ["..", "file.pdf"],
  ])("%j is written %j", (name, expected) => {
    expect(fileName({ name, type: "application/pdf" })).toBe(expected);
  });

  it("keeps its end when it is too long", () => {
    const name = fileName({ name: `${"a".repeat(300)}.docx`, type: "" });
    expect(name).toHaveLength(100);
    expect(name.endsWith(".docx")).toBe(true);
  });

  it("does not hide what it is", () => {
    for (const name of ["factura.pdf.exe", "a.APK", "x.exe\u200b", "x.exe. .", "a/b.js", "foto\u202egnp.exe"]) {
      expect(isBlocked(part({ name }))).toBe(true);
    }
    expect(isBlocked(part({ name: "nota.exe.txt" }))).toBe(false);
  });
});

describe("what is shared and not opened", () => {
  it("is known by its name, or by what the sender calls it", () => {
    expect(isOnlyShared(part({ name: "factura.HTML", type: "application/pdf" }))).toBe(true);
    expect(isOnlyShared(part({ name: "logo\u200b.svg. ", type: "image/png" }))).toBe(true);
    expect(isOnlyShared(part({ name: "factura", type: "text/html" }))).toBe(true);
    expect(isOnlyShared(part({ name: "planta.pdf" }))).toBe(false);
    expect(isOnlyShared(part({ name: "a.docx", type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" }))).toBe(false);
  });

  it.each([
    ["android/src/main/java/expo/modules/muumail/webview/OpenableFiles.kt", /= (?:setOf|listOf)\(([^)]*)\)/, ["NEVER_OPENED", "OPENED_TYPES", "OPENED_FAMILIES"]],
    ["ios/reader/OpenableFiles.swift", /[^=\n]*= \[([^\]]*)\]/, ["neverOpened", "openedTypes", "openedFamilies"]],
  ])("is the same in the half that hands the file over: %s", (file, list, names) => {
    const source = readFileSync(join(__dirname, "../../modules/muu-mail", file), "utf8");
    const listed = (name = ""): string[] =>
      [...(new RegExp(`${name} ?${list.source}`).exec(source)?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((match) => match[1] ?? "");
    expect(listed(names[0])).toEqual(NEVER_OPENED);
    expect(listed(names[1])).toEqual(OPENED_TYPES);
    expect(listed(names[2])).toEqual(OPENED_FAMILIES);
  });
});
