import { BrowserEventUnion } from "./types.js";
import { ErrorLog } from "./error-log.js";
import { LogStorage } from "./storage/index.js";
import type { HumanControl } from "../../human-control/human-control.js";
import { EventEmitter } from "events";
import { BrowserEventType, EmitEvent } from "../../../types/enums.js";

export type Context = Record<string, any>;

/**
 * Logger interface compatible with both pino.Logger and FastifyBaseLogger.
 * This avoids type conflicts between different pino versions (v9 vs v10).
 */
export interface Logger {
  info(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

export interface BrowserLogger {
  record(event: BrowserEventUnion): void;
  resetContext(): void;
  setContext(
    update: Partial<Context> | ((prev: Readonly<Context>) => Partial<Context> | Context),
  ): void;
  getContext(): Readonly<Context>;
  flush?(): Promise<void>;
  getStorage?(): LogStorage | null;
  readonly errors?: ErrorLog;
  readonly control?: HumanControl;
  on?(event: EmitEvent.Log, listener: (event: BrowserEventUnion, context: Context) => void): this;
  off?(event: EmitEvent.Log, listener: (event: BrowserEventUnion, context: Context) => void): this;
}

export interface CreateBrowserLoggerOptions {
  baseLogger: Logger;
  initialContext?: Context;
  storage?: LogStorage;
  enableConsoleLogging?: boolean;
  /** While a person uses the browser, only that they started and stopped is logged. */
  control?: HumanControl;
}

export function createBrowserLogger(options: CreateBrowserLoggerOptions): BrowserLogger {
  let context: Context = options.initialContext ?? {};
  const storage = options.storage || null;
  const enableConsoleLogging = options.enableConsoleLogging ?? true;
  const eventEmitter = new EventEmitter();
  const errors = new ErrorLog();

  // The next session must not see the errors of this one.
  const resetContext = () => {
    errors.clear();
    context = options.initialContext ?? {};
  };

  const setContext = (
    update: Partial<Context> | ((prev: Readonly<Context>) => Partial<Context> | Context),
  ) => {
    if (typeof update === "function") {
      const result = update(context);
      context = { ...context, ...result };
    } else {
      context = { ...context, ...update };
    }
  };

  if (options.control) {
    options.control.onSwitch = (holder) =>
      record({
        type: BrowserEventType.Control,
        timestamp: new Date().toISOString(),
        control: { holder },
      });
  }

  const getContext = (): Readonly<Context> => context;

  const { control } = options;
  const record = (event: BrowserEventUnion) => {
    if (event.type === BrowserEventType.RequestFailed && "error" in event) {
      if (!event.error.canceled) control?.warnings.failed(event.error.url);
    }
    if (control?.isPerson && event.type !== BrowserEventType.Control) {
      // Later errors name the page that they happened on.
      if (event.type === BrowserEventType.Navigation) errors.add(event);
      return;
    }
    const mergedEvent = { ...context, ...event };

    if (enableConsoleLogging) {
      options.baseLogger.info(mergedEvent, event.type);
    }

    errors.add(event);

    if (storage) {
      storage.write(event, context).catch((err) => {
        options.baseLogger.error({ err }, "Failed to write event to storage");
      });
    }

    if (event.type !== BrowserEventType.Recording) eventEmitter.emit(EmitEvent.Log, event, context);
  };

  const flush = async () => {
    if (storage) {
      await storage.flush();
    }
  };

  const getStorage = () => storage;

  const on = (
    event: EmitEvent.Log,
    listener: (event: BrowserEventUnion, context: Context) => void,
  ) => {
    eventEmitter.on(event, listener);
    return logger;
  };

  const off = (
    event: EmitEvent.Log,
    listener: (event: BrowserEventUnion, context: Context) => void,
  ) => {
    eventEmitter.off(event, listener);
    return logger;
  };

  const logger: BrowserLogger = {
    record,
    resetContext,
    setContext,
    getContext,
    flush,
    getStorage,
    errors,
    control,
    on,
    off,
  };

  return logger;
}
