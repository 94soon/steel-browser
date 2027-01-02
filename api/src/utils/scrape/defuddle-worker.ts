import { parentPort } from "node:worker_threads";
import { Defuddle } from "defuddle/node";
// Node runs this file as it is in the tests, so it may import only types from other files.
import type { DefuddleAnswer, DefuddleRequest } from "./defuddle.js";

parentPort!.on("message", async ({ html, url, options }: DefuddleRequest) => {
  let answer: DefuddleAnswer;
  try {
    answer = { result: await Defuddle(html, url, options) };
  } catch (error) {
    answer = { error: error instanceof Error ? error.message : String(error) };
  }
  parentPort!.postMessage(answer);
});
