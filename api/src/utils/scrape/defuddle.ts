import { Worker } from "node:worker_threads";
import type { DefuddleOptions, DefuddleResponse } from "defuddle";

const MAX_HEAP_MB = 512;

/** Long pages of real sites take a few seconds. */
const LIMIT_MS = 15_000;

export interface DefuddleRequest {
  html: string;
  url?: string;
  options: DefuddleOptions;
}

/** What the worker answers. */
export type DefuddleAnswer = { result: DefuddleResponse } | { error: string };

export class DefuddleError extends Error {
  constructor(message = "The page is too large or too deeply nested to turn into text.") {
    super(message);
    this.name = "DefuddleError";
  }
}

let kept: Worker | undefined;
let turn: Promise<unknown> = Promise.resolve();

/**
 * Turns a page into Markdown. Any website can make one that takes minutes, so this happens in a
 * thread of its own, which the server can stop. The thread is kept, because starting one is slow.
 */
export function defuddle(request: DefuddleRequest, limitMs = LIMIT_MS): Promise<DefuddleResponse> {
  const answer = turn.then(() => ask(request, limitMs));
  turn = answer.catch(() => undefined);
  return answer;
}

function start(): Worker {
  // The tests and the dev server run the TypeScript files as they are.
  const extension = import.meta.url.endsWith(".ts") ? "ts" : "js";
  const worker = new Worker(new URL(`./defuddle-worker.${extension}`, import.meta.url), {
    env: {},
    resourceLimits: { maxOldGenerationSizeMb: MAX_HEAP_MB },
  });
  worker.once("exit", () => {
    if (kept === worker) {
      kept = undefined;
    }
  });
  // Without a listener, an error between two requests would end the server.
  worker.on("error", () => undefined);
  return worker;
}

async function ask(request: DefuddleRequest, limitMs: number): Promise<DefuddleResponse> {
  const worker = (kept ??= start());
  worker.ref();
  let timer: NodeJS.Timeout | undefined;
  let stopped: () => void;
  let answered: (answer: DefuddleAnswer) => void;
  try {
    const answer = await new Promise<DefuddleAnswer>((resolve, reject) => {
      stopped = () => reject(new DefuddleError());
      answered = resolve;
      worker.once("message", answered);
      worker.once("exit", stopped);
      timer = setTimeout(stopped, limitMs);
      worker.postMessage(request);
    });
    if ("error" in answer) {
      throw new DefuddleError(`The page could not be turned into text. ${answer.error}`);
    }
    return answer.result;
  } catch (error) {
    kept = undefined;
    void worker.terminate();
    throw error;
  } finally {
    clearTimeout(timer);
    worker.off("message", answered!);
    worker.off("exit", stopped!);
    worker.unref();
  }
}
