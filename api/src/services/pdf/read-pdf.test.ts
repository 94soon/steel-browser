import { appendFile, mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { deflateSync } from "node:zlib";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { pdf, SEIKYUSHO } from "./fixtures.js";
import { readPdf, type PdfRequest } from "./read-pdf.js";

describe("readPdf", () => {
  let folder: string;
  let path: string;

  beforeAll(async () => {
    folder = await mkdtemp(join(tmpdir(), "steel-pdf-"));
    path = join(folder, "file.pdf");
  });
  afterAll(() => rm(folder, { recursive: true, force: true }));

  async function read(file: Buffer, request: Partial<PdfRequest> = {}) {
    await writeFile(path, file);
    return readPdf({ path, page: 1, maxChars: 1000, ...request }, new AbortController().signal);
  }

  test("returns the lines of each page", async () => {
    expect(await read(pdf([["Invoice (1)", "Total 1,234"], ["Terms"]]))).toEqual({
      text: "[Page 1]\nInvoice (1)\nTotal 1,234\n\n[Page 2]\nTerms",
      pages: 2,
      firstPage: 1,
      lastPage: 2,
      hasText: true,
    });
  });

  test("reads Japanese text whose font is not in the file", async () => {
    expect((await read(pdf([[SEIKYUSHO]]))).text).toBe(`[Page 1]\n${SEIKYUSHO.text}`);
  });

  test("stops between pages at the limit, and goes on from any page", async () => {
    const file = pdf([["a".repeat(60)], ["b".repeat(60)], ["c".repeat(60)]]);
    expect(await read(file, { maxChars: 150 })).toMatchObject({ firstPage: 1, lastPage: 2 });
    const rest = await read(file, { maxChars: 150, page: 3 });
    expect(rest).toMatchObject({ text: `[Page 3]\n${"c".repeat(60)}`, firstPage: 3, lastPage: 3 });
    // A page that is longer than the limit on its own still comes, whole.
    const long = await read(file, { maxChars: 10, page: 2 });
    expect(long).toMatchObject({ text: `[Page 2]\n${"b".repeat(60)}`, lastPage: 2 });
  });

  test("says when pages have no text", async () => {
    expect(await read(pdf([[], []]))).toMatchObject({ hasText: false, lastPage: 2 });
  });

  test.each([
    ["password", pdf([["Secret"]], { password: "open" }), 1],
    ["invalid", Buffer.from("<html>Please sign in</html>"), 1],
    ["no_page", pdf([["Only page"]]), 2],
  ])("names the problem: %s", async (problem, file, page) => {
    await expect(read(file, { page })).rejects.toMatchObject({ name: "PdfError", problem });
  });

  test("opens a locked file with its password", async () => {
    const { text } = await read(pdf([["Secret"]], { password: "open" }), { password: "open" });
    expect(text).toBe("[Page 1]\nSecret");
  });

  test("reads a file that is larger than the memory it may use", async () => {
    const file = pdf([["Far away"]]);
    const head = "%PDF-1.4\n1 0 obj 0 endobj 2 0 obj 0 endobj\n";
    await writeFile(path, head);
    const gap = 400 * 1024 * 1024;
    await truncate(path, gap);
    // Every address in the file moves by the gap that was put in front.
    const moved = file
      .toString("latin1")
      .replace(
        /^(\d{10}) 00000 n/gm,
        (_, at) => `${String(Number(at) + gap).padStart(10, "0")} 00000 n`,
      )
      .replace(/startxref\n(\d+)/, (_, at) => `startxref\n${Number(at) + gap}`);
    await appendFile(path, Buffer.from(moved, "latin1"));
    const reading = readPdf({ path, page: 1, maxChars: 1000 }, new AbortController().signal, 128);
    expect((await reading).text).toBe("[Page 1]\nFar away");
  });

  test("refuses a file that is too large without reading it", async () => {
    await writeFile(path, "%PDF-1.4");
    await truncate(path, 1025 * 1024 * 1024);
    const reading = readPdf({ path, page: 1, maxChars: 1000 }, new AbortController().signal);
    await expect(reading).rejects.toMatchObject({ problem: "too_large" });
  });

  test("stops a small file that unpacks to more memory than allowed", async () => {
    await writeFile(path, pdf([deflateSync(Buffer.alloc(300 * 1024 * 1024, " "), { level: 1 })]));
    const request = { path, page: 1, maxChars: 1000 };
    const reading = readPdf(request, new AbortController().signal, 128);
    await expect(reading).rejects.toMatchObject({ problem: "too_large" });
  });

  test("returns the pages before a damaged one", async () => {
    const { text, lastPage } = await read(pdf([["One"], null]));
    expect(text).toMatch(/^\[Page 1\]\nOne\n\n\[Page 2\]\n\(This page is damaged/);
    expect(lastPage).toBe(2);
  });

  test("stops when it is aborted", async () => {
    await writeFile(path, pdf([["Text"]]));
    const abort = new AbortController();
    const reading = readPdf({ path, page: 1, maxChars: 1000 }, abort.signal);
    abort.abort();
    await expect(reading).rejects.toThrow("stopped");
  });
});
