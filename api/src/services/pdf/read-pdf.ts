import { Worker } from "node:worker_threads";

const MAX_HEAP_MB = 256;

/** A small file can unpack to gigabytes, in buffers that the heap limit doesn't count. */
const MAX_MEMORY_MB = 384;

const MEMORY_POLL_MS = 25;

const TOO_MUCH_MEMORY = "The PDF needs too much memory to read.";

export interface PdfRequest {
  path: string;
  /** The first page to read, from 1. */
  page: number;
  /** Stops before the page that would go over it. The first page is always whole. */
  maxChars: number;
  password?: string;
}

export interface PdfText {
  text: string;
  pages: number;
  firstPage: number;
  lastPage: number;
  /** Whether any of these pages had text. Scanned pages have none. */
  hasText: boolean;
}

export type PdfProblem = "too_large" | "password" | "invalid" | "no_page";

/** What the worker answers. */
export type PdfAnswer = { result: PdfText } | { problem: PdfProblem; message: string };

export class PdfError extends Error {
  constructor(
    readonly problem: PdfProblem,
    message: string,
  ) {
    super(message);
    this.name = "PdfError";
  }
}

/**
 * Reads the text of a PDF. Any website can hand one over, so it is parsed in a thread of its own:
 * a broken or huge file can't block the server, and aborting stops it at once.
 */
export function readPdf(
  request: PdfRequest,
  signal: AbortSignal,
  maxMemoryMb = MAX_MEMORY_MB,
): Promise<PdfText> {
  // The tests and the dev server run the TypeScript files as they are.
  const extension = import.meta.url.endsWith(".ts") ? "ts" : "js";
  const worker = new Worker(new URL(`./pdf-worker.${extension}`, import.meta.url), {
    workerData: request,
    env: {},
    resourceLimits: { maxOldGenerationSizeMb: MAX_HEAP_MB },
  });
  const stop = () => void worker.terminate();
  signal.addEventListener("abort", stop, { once: true });
  if (signal.aborted) {
    stop();
  }
  let watch: NodeJS.Timeout | undefined;
  return new Promise<PdfText>((resolve, reject) => {
    const limit = process.memoryUsage.rss() + maxMemoryMb * 1024 * 1024;
    watch = setInterval(() => {
      if (process.memoryUsage.rss() > limit) {
        reject(new PdfError("too_large", TOO_MUCH_MEMORY));
      }
    }, MEMORY_POLL_MS);
    worker.once("message", (answer: PdfAnswer) => {
      if ("result" in answer) {
        resolve(answer.result);
      } else {
        reject(new PdfError(answer.problem, answer.message));
      }
    });
    worker.once("error", (error: NodeJS.ErrnoException) => {
      reject(
        error.code === "ERR_WORKER_OUT_OF_MEMORY"
          ? new PdfError("too_large", TOO_MUCH_MEMORY)
          : error,
      );
    });
    worker.once("exit", () => reject(new Error("Reading the PDF was stopped.")));
  }).finally(() => {
    clearInterval(watch);
    signal.removeEventListener("abort", stop);
    stop();
  });
}
