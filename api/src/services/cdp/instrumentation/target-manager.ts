import { type Target, type CDPSession, TargetType } from "puppeteer-core";
import type { FastifyBaseLogger } from "fastify";

import { attachDocumentEvents, attachPageEvents } from "./page-events.js";
import type { AttachPageEventsOptions } from "./page-events.js";
import { attachCDPEvents } from "./cdp-events.js";
import {
  attachBrowserInteractionEvents,
  installBrowserInteractionScript,
} from "./browser-interaction-events.js";
import { attachExtensionEvents } from "./extension-events.js";
import { attachWorkerEvents } from "./worker-events.js";
import type { AttachWorkerEventsOptions } from "./worker-events.js";
import { BrowserLogger } from "./browser-logger.js";
import type { TargetSessionContext } from "../plugins/core/base-plugin.js";

const INTERNAL_EXTENSIONS = new Set<string>([
  // TODO: need secret manager, recorder, and capacha IDs
]);

export interface TargetInstrumentationOptions extends AttachPageEventsOptions {
  captureWorkerNetwork?: boolean;
}

/** The ID of the page that a frame is in, which can be inside other frames. */
function pageIdOf(frame: CDPSession): string | undefined {
  let session = frame as any;
  while (session?._target?.()._getTargetInfo().type === "iframe") {
    const parent = session.parentSession();
    // Puppeteer gives a session without a parent as its own parent.
    session = parent === session ? undefined : parent;
  }
  return session?._target?.()._targetId;
}

export class TargetInstrumentationManager {
  private attachedSessions = new Set<string>();
  private cdpSessions = new Map<string, CDPSession>();
  private puppeteerOwnedSessions = new Set<string>();

  private instrumentationOptions: TargetInstrumentationOptions;

  constructor(
    private logger: BrowserLogger,
    private appLogger: FastifyBaseLogger,
    instrumentationOptions?: TargetInstrumentationOptions,
    private onTargetSession?: (context: TargetSessionContext) => Promise<void>,
  ) {
    this.instrumentationOptions = instrumentationOptions ?? {};
  }

  async attach(target: Target, type: TargetType, installInteractionsEarly = false) {
    const url = target.url?.() ?? "";
    const isExtensionTarget = url.startsWith("chrome-extension://");
    const isDedicatedWorker =
      type === TargetType.OTHER && (target as any)._getTargetInfo?.().type === "worker";
    const sessionId = (target as any)._targetId;

    if (this.attachedSessions.has(sessionId)) {
      return;
    }

    this.attachedSessions.add(sessionId);

    switch (type) {
      case TargetType.PAGE:
      case TargetType.BACKGROUND_PAGE: {
        const pendingPage = target.page();
        // Puppeteer already owns this session while it initializes the blank page.
        const earlySession: CDPSession | undefined =
          installInteractionsEarly && type === TargetType.PAGE && url === "about:blank"
            ? (target as any)._session?.()
            : undefined;
        const installation = earlySession && installBrowserInteractionScript(earlySession);
        const page = await pendingPage;
        const puppeteerSession: CDPSession | undefined = (page as any)?._client?.();
        const session = puppeteerSession ?? (await target.createCDPSession());
        this.cdpSessions.set(sessionId, session);
        if (puppeteerSession) {
          this.puppeteerOwnedSessions.add(sessionId);
        } else {
          await this.enableDomainsForTarget(session, type, isExtensionTarget);
        }

        if (page) {
          await attachPageEvents(page, session, this.logger, type, this.instrumentationOptions);
          if (!isExtensionTarget) {
            await attachBrowserInteractionEvents(
              session,
              page,
              this.logger,
              type,
              sessionId,
              session === earlySession ? installation : undefined,
            );
          }
        }

        attachCDPEvents(session, this.logger, { traceCommands: !puppeteerSession });

        if (isExtensionTarget) {
          await attachExtensionEvents(target, this.logger, INTERNAL_EXTENSIONS, this.appLogger);
        }
        break;
      }

      case TargetType.SERVICE_WORKER: {
        const session = await target.createCDPSession();
        this.cdpSessions.set(sessionId, session);
        await this.enableDomainsForTarget(session, type, isExtensionTarget);
        attachCDPEvents(session, this.logger);

        if (isExtensionTarget) {
          await attachExtensionEvents(target, this.logger, INTERNAL_EXTENSIONS, this.appLogger);
        } else {
          attachWorkerEvents(target, session, this.logger, type, this.workerEventsOptions());
        }
        break;
      }

      case TargetType.SHARED_WORKER: {
        const session = await target.createCDPSession();
        this.cdpSessions.set(sessionId, session);
        await this.enableDomainsForTarget(session, type, isExtensionTarget);
        attachCDPEvents(session, this.logger);

        if (isExtensionTarget) {
          await attachExtensionEvents(target, this.logger, INTERNAL_EXTENSIONS, this.appLogger);
        } else {
          attachWorkerEvents(target, session, this.logger, type, this.workerEventsOptions());
        }
        break;
      }

      case TargetType.WEBVIEW: {
        const session = await target.createCDPSession();
        this.cdpSessions.set(sessionId, session);
        await this.enableDomainsForTarget(session, type, isExtensionTarget);
        attachCDPEvents(session, this.logger);

        if (isExtensionTarget) {
          await attachExtensionEvents(target, this.logger, INTERNAL_EXTENSIONS, this.appLogger);
        } else {
          attachWorkerEvents(target, session, this.logger, type);
        }
        break;
      }

      case TargetType.OTHER: {
        if (!isExtensionTarget && (target as any)._getTargetInfo?.().type === "iframe") {
          await this.attachFrame(target, type);
          break;
        }
        // Puppeteer pauses dedicated workers before publishing targetcreated, but resumes
        // them immediately after the event. Reuse that session so Network is enabled before
        // the worker can issue its first request instead of creating a second, late session.
        const existingSession = isDedicatedWorker ? (target as any)._session?.() : undefined;
        if (isDedicatedWorker && !existingSession) {
          this.appLogger.warn(
            "[TargetManager] Puppeteer's paused dedicated-worker session was unavailable; falling back to createCDPSession(), which may miss initial worker activity",
          );
        }
        const session = existingSession ?? (await target.createCDPSession());
        this.cdpSessions.set(sessionId, session);
        if (existingSession) this.puppeteerOwnedSessions.add(sessionId);

        if (isExtensionTarget) {
          await this.enableDomainsForTarget(session, type, isExtensionTarget, isDedicatedWorker);
          attachCDPEvents(session, this.logger, { traceCommands: !existingSession });
          await attachExtensionEvents(target, this.logger, INTERNAL_EXTENSIONS, this.appLogger);
        } else if (isDedicatedWorker) {
          const targetSessionPromise = this.onTargetSession?.({
            target,
            type,
            session,
            isDedicatedWorker,
            isPuppeteerPaused: Boolean(existingSession),
          });

          if (existingSession) {
            attachCDPEvents(session, this.logger, { traceCommands: false });
            attachWorkerEvents(target, session, this.logger, type, this.workerEventsOptions());

            // Queue network capture before yielding. Puppeteer's target
            // manager sends Runtime.runIfWaitingForDebugger after targetcreated returns.
            const networkEnabled =
              this.instrumentationOptions.captureWorkerNetwork === true
                ? session.send("Network.enable").catch((err) => {
                    this.appLogger.error(
                      { err },
                      `[TargetManager] Failed to enable Network for ${type}:`,
                    );
                  })
                : Promise.resolve();
            await Promise.all([
              networkEnabled,
              this.enableDomainsForTarget(
                session,
                type,
                false,
                isDedicatedWorker,
                this.instrumentationOptions.captureWorkerNetwork === true,
              ),
              targetSessionPromise,
            ]);
            break;
          }

          await Promise.all([
            targetSessionPromise,
            this.enableDomainsForTarget(session, type, false, isDedicatedWorker),
          ]);
          attachCDPEvents(session, this.logger);
          attachWorkerEvents(target, session, this.logger, type, this.workerEventsOptions());
        } else {
          await this.enableDomainsForTarget(session, type, false, isDedicatedWorker);
          attachCDPEvents(session, this.logger);
        }
        break;
      }

      case TargetType.BROWSER:
      default: {
        const session = await target.createCDPSession();
        this.cdpSessions.set(sessionId, session);
        await this.enableDomainsForTarget(session, type, isExtensionTarget);
        attachCDPEvents(session, this.logger);

        if (isExtensionTarget) {
          await attachExtensionEvents(target, this.logger, INTERNAL_EXTENSIONS, this.appLogger);
        }
        break;
      }
    }
  }

  /** A frame from another site. Its page doesn't get its events. */
  private async attachFrame(target: Target, type: TargetType): Promise<void> {
    // Puppeteer enables Runtime, Network and Page on its own session.
    const session: CDPSession | undefined = (target as any)._session?.();
    if (!session) return;
    const targetId = (target as any)._targetId;
    this.cdpSessions.set(targetId, session);
    this.puppeteerOwnedSessions.add(targetId);

    const pageId = pageIdOf(session) ?? targetId;
    attachDocumentEvents(session, this.logger, pageId, type, this.instrumentationOptions);
    attachCDPEvents(session, this.logger, { traceCommands: false });
    // The frame starts once this function yields, so everything is sent before that.
    await Promise.all([
      attachBrowserInteractionEvents(session, undefined, this.logger, type, pageId),
      session.send("Log.enable").catch((err) => {
        this.appLogger.error({ err }, `[TargetManager] Failed to enable Log for ${type}:`);
      }),
    ]);
  }

  detach(targetId: string) {
    this.attachedSessions.delete(targetId);
    const session = this.cdpSessions.get(targetId);
    if (session) {
      this.cdpSessions.delete(targetId);
      if (this.puppeteerOwnedSessions.delete(targetId)) return;
      session.detach().catch(() => {
        // Session may already be closed if the target was destroyed
      });
    }
  }

  private async enableDomainsForTarget(
    session: CDPSession,
    type: TargetType,
    isExtension: boolean,
    isDedicatedWorker = false,
    networkAlreadyEnabled = false,
  ): Promise<void> {
    const enabledDomains = new Set<string>();

    const enable = async (domain: string) => {
      if (enabledDomains.has(domain)) return;
      try {
        await session.send(`${domain}.enable` as any);
        enabledDomains.add(domain);
      } catch (err) {
        this.appLogger.error({ err }, `[TargetManager] Failed to enable ${domain} for ${type}:`);
      }
    };

    switch (type) {
      case TargetType.PAGE:
      case TargetType.BACKGROUND_PAGE:
        await enable("Runtime");
        await enable("Page");
        await enable("Log");
        await enable("Network");
        break;

      case TargetType.SERVICE_WORKER:
      case TargetType.SHARED_WORKER:
        await enable("Runtime");
        await enable("Log");
        if (
          !networkAlreadyEnabled &&
          (isExtension || this.instrumentationOptions.captureWorkerNetwork === true)
        ) {
          await enable("Network");
        }
        break;

      case TargetType.WEBVIEW:
      case TargetType.OTHER:
        if (isExtension || isDedicatedWorker) {
          await enable("Runtime");
          await enable("Log");
          if (
            !networkAlreadyEnabled &&
            (isExtension || this.instrumentationOptions.captureWorkerNetwork === true)
          ) {
            await enable("Network");
          }
        }
        break;

      default:
        break;
    }
  }

  private workerEventsOptions(): AttachWorkerEventsOptions {
    return {
      dangerouslyLogRequestDetails: this.instrumentationOptions.dangerouslyLogRequestDetails,
      captureNetwork: this.instrumentationOptions.captureWorkerNetwork === true,
    };
  }
}
