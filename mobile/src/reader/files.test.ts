import { JmapClient } from "@muu/core/api/jmap";
import { NEVER_OPENED, OPENED_FAMILIES, OPENED_TYPES } from "@muu/core/mail/openingFiles";
import type { EmailBodyPart } from "@muu/core/mail/types";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { MemoryFiles } from "../test/files";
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
    const { client } = server(() => chunked("x"));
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

  it("is the same in the half that hands the file over", () => {
    const kotlin = readFileSync(join(__dirname, "../../modules/muu-mail/android/src/main/java/expo/modules/muumail/webview/OpenableFiles.kt"), "utf8");
    const listed = (name: string): string[] =>
      [...(new RegExp(`${name} = (?:setOf|listOf)\\(([^)]*)\\)`).exec(kotlin)?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((match) => match[1] ?? "");
    expect(listed("NEVER_OPENED")).toEqual(NEVER_OPENED);
    expect(listed("OPENED_TYPES")).toEqual(OPENED_TYPES);
    expect(listed("OPENED_FAMILIES")).toEqual(OPENED_FAMILIES);
  });
});
