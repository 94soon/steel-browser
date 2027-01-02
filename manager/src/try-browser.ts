import { pino } from "pino";
import { loadConfig } from "./config.js";
import { runCommands } from "./mcp/commands.js";
import { dockerRunner } from "./runners/from-config.js";
import { SessionManager } from "./sessions.js";

/**
 * Opens one browser the way the server does, uses it and closes it. update-chrome.sh runs this
 * with a new image before any session gets that image. Prints the version of Chrome.
 */
const config = loadConfig({ ...process.env, INSTANCE_NAME: "trial" });
const runner = await dockerRunner(config);
// What a trial that was interrupted has left.
for (const { sessionId } of await runner.list()) await runner.stop(sessionId);

const sessions = new SessionManager(runner, config, pino({ level: "silent" }));
/** Any page that needs no internet. */
const PAGE = "http://localhost:3000/v1/health";
const FORM = `document.body.innerHTML = "<input onchange=\\"document.title = 'Hello ' + value\\">"`;
try {
  const session = await sessions.create({ ownerId: "trial" }, {}, { via: "api" });
  const { results, page } = await runCommands(sessions.liveEndpoints(session).api, session.id, {
    commands: [
      { command: "navigate", url: PAGE },
      { command: "eval", script: FORM },
      { command: "fill", target: "input", value: "Chrome" },
      { command: "press", key: "Tab" },
      { command: "screenshot", format: "jpeg" },
    ],
  });
  const failed = results.find(({ ok }) => !ok);
  if (failed) throw new Error(`${failed.command}: ${failed.error?.message}`);
  if (page?.title !== "Hello Chrome" || !results.at(-1)?.data) {
    throw new Error("The page didn't react as it should");
  }
  console.log(session.chromeVersion);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await sessions.close();
}
