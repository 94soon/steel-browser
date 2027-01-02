import { open } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import {
  getDocument,
  PDFDataRangeTransport,
  VerbosityLevel,
  type PDFDocumentProxy,
} from "pdfjs-dist/legacy/build/pdf.mjs";
import type { PdfAnswer, PdfProblem, PdfRequest } from "./read-pdf.js";

// Node runs the TypeScript files as they are in the tests, and only types vanish from an import.
const layout = `./layout.${import.meta.url.endsWith(".ts") ? "ts" : "js"}`;
const { layOut } = (await import(layout)) as typeof import("./layout.js");

/** pdf.js sets aside as much memory as the file is long, and uses what it reads of it. */
const MAX_BYTES = 1024 * 1024 * 1024;

const CHUNK_BYTES = 256 * 1024;

const PDFJS = dirname(createRequire(import.meta.url).resolve("pdfjs-dist/package.json"));

/** Without these tables, text in many Japanese, Chinese and Korean PDFs can't be read. */
const CHARACTER_MAPS = join(PDFJS, "cmaps", "/");

const STANDARD_FONTS = join(PDFJS, "standard_fonts", "/");

const DAMAGED = "(This page is damaged and can't be read.)";

const CONTROL_CHARACTERS = /[\u0000-\u0008\u000b-\u001f\u007f]/g;

const UNREADABLE = new Set(["InvalidPDFException", "FormatError", "UnknownErrorException"]);

const problem = (name: PdfProblem, message: string): PdfAnswer => ({ problem: name, message });

async function textOf(document: PDFDocumentProxy, number: number): Promise<string> {
  const page = await document.getPage(number);
  const { items } = await page.getTextContent();
  page.cleanup();
  return layOut(items.filter((item) => "str" in item))
    .replace(CONTROL_CHARACTERS, "")
    .trim();
}

async function read(request: PdfRequest): Promise<PdfAnswer> {
  const { path, page: firstPage, maxChars, password } = request;
  const file = await open(path);
  const { size } = await file.stat();
  if (size > MAX_BYTES) {
    return problem("too_large", `The PDF is larger than ${MAX_BYTES / 1024 ** 3} GB.`);
  }
  // Only the parts that the pages need are read, so a long file costs no more than a short one.
  const range = new PDFDataRangeTransport(size, null);
  range.requestDataRange = (begin, end) => {
    const bytes = new Uint8Array(end - begin);
    void file.read(bytes, 0, bytes.length, begin).then(() => range.onDataRange(begin, bytes));
  };
  const document = await getDocument({
    range,
    password,
    rangeChunkSize: CHUNK_BYTES,
    disableAutoFetch: true,
    disableStream: true,
    cMapUrl: CHARACTER_MAPS,
    standardFontDataUrl: STANDARD_FONTS,
    disableFontFace: true,
    useSystemFonts: false,
    verbosity: VerbosityLevel.ERRORS,
  }).promise;
  const pages = document.numPages;
  if (firstPage > pages) {
    return problem("no_page", `The PDF has ${pages} pages, so there is no page ${firstPage}.`);
  }
  let text = "";
  let hasText = false;
  let lastPage = firstPage;
  for (let number = firstPage; number <= pages; number++) {
    // One damaged page doesn't take the others with it.
    const body = await textOf(document, number).catch(() => null);
    const section = `${text ? "\n\n" : ""}[Page ${number}]\n${body ?? DAMAGED}`;
    if (number > firstPage && text.length + section.length > maxChars) {
      break;
    }
    text += section;
    hasText ||= body !== "";
    lastPage = number;
  }
  return { result: { text, pages, firstPage, lastPage, hasText } };
}

function explain(error: unknown): PdfAnswer {
  const { name } = error as Error;
  if (name === "PasswordException") {
    return problem("password", "The PDF is locked with a password.");
  }
  if (UNREADABLE.has(name)) {
    return problem("invalid", "The file is not a PDF, or it is damaged.");
  }
  throw error;
}

parentPort!.postMessage(await read(workerData as PdfRequest).catch(explain));
