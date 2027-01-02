import type { CDPSession, Page, TargetType } from "puppeteer-core";
import { BrowserEventType } from "../../../types/index.js";
import type { BrowserLogger } from "./browser-logger.js";
import { createBrowserInteractionScript } from "./browser-interaction-script.js";
import {
  BROWSER_INTERACTION_SOURCE,
  sanitizeInteractionPayload,
  TYPED_TEXT_SOURCE,
  toRecord,
} from "./browser-interaction-sanitize.js";

export const BROWSER_INTERACTION_BINDING = "__steelBrowserInteractionLog";
export const BROWSER_INTERACTION_WORLD = "__steel_browser_interactions__";

export async function attachBrowserInteractionEvents(
  session: CDPSession,
  /** Not given for a frame from another site, which has a session of its own. */
  page: Page | undefined,
  logger: BrowserLogger,
  targetType: TargetType,
  pageId: string,
  installation?: Promise<void>,
): Promise<void> {
  const emitNavigate = (url: string) => {
    logger.record({
      type: BrowserEventType.BrowserInteraction,
      timestamp: new Date().toISOString(),
      pageId,
      targetType,
      interaction: {
        action: "navigate",
        eventType: "framenavigated",
        navigation: { url },
        page: { url },
      },
    });
  };

  page?.on("framenavigated", (frame) => {
    if (frame.parentFrame()) return;
    emitNavigate(frame.url());
  });

  if (page) emitNavigate(page.url());

  session.on("Runtime.bindingCalled", (event: any) => {
    if (event?.name !== BROWSER_INTERACTION_BINDING || typeof event.payload !== "string") return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(event.payload);
    } catch {
      return;
    }

    const payload = toRecord(parsed);
    if (payload?.source === TYPED_TEXT_SOURCE && typeof payload.text === "string") {
      logger.errors?.addTyped(payload.text, payload.sensitive === true);
      if (logger.control?.isPerson) logger.control.values.addChange(payload.text);
      return;
    }
    if (payload?.source !== BROWSER_INTERACTION_SOURCE) return;

    const interaction = sanitizeInteractionPayload(payload);
    if (!interaction) return;

    logger.record({
      type: BrowserEventType.BrowserInteraction,
      timestamp:
        typeof payload.timestamp === "string" ? payload.timestamp : new Date().toISOString(),
      pageId,
      targetType,
      interaction,
    });
  });

  await (installation ?? installBrowserInteractionScript(session));
}

export async function installBrowserInteractionScript(session: CDPSession): Promise<void> {
  const source = createBrowserInteractionScript(BROWSER_INTERACTION_BINDING);
  // Both are sent at once, because a frame only waits for what was sent before it starts.
  const [binding, script] = await Promise.allSettled([
    session.send("Runtime.addBinding" as any, {
      name: BROWSER_INTERACTION_BINDING,
      executionContextName: BROWSER_INTERACTION_WORLD,
    }),
    session.send("Page.addScriptToEvaluateOnNewDocument" as any, {
      source,
      worldName: BROWSER_INTERACTION_WORLD,
      runImmediately: true,
    }),
  ]);
  // Interaction logging is best-effort and should not block target instrumentation.
  if (binding.status === "rejected") return;
  if (script.status === "rejected") {
    try {
      await session.send("Page.addScriptToEvaluateOnNewDocument" as any, {
        source,
        worldName: BROWSER_INTERACTION_WORLD,
      });
    } catch {
      // Older browsers may not support isolated-world script injection.
    }
  }
}
