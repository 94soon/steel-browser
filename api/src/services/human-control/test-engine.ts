import type { Browser } from "puppeteer-core";
import { CommandEngine } from "../commands/engine.js";
import { HumanControl } from "./human-control.js";

/** For the tests: an engine with session "s1" in a browser that is already open. */
export function startEngine(browser: Browser, control = new HumanControl()): CommandEngine {
  const engine = new CommandEngine({
    browser: () => browser,
    waitForPageSetup: async () => undefined,
    endSession: async () => undefined,
    filesRoot: () => "/tmp",
    downloadEvents: () => null,
    released: () => false,
    quickActionsDone: async () => undefined,
    control,
  });
  engine.prepare("s1");
  engine.browserLaunched(browser);
  engine.browserReady();
  return engine;
}
