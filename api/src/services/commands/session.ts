import type { Browser, CDPSession } from "puppeteer-core";
import type { HumanControl } from "../human-control/human-control.js";
import type { Command, CommandRequest } from "./commands.js";
import type { Dialog } from "./dialogs.js";
import { Downloads } from "./downloads.js";
import { DEFAULT_RECORD_LIMITS, Records, type Execution, type RecordLimits } from "./records.js";
import { PdfTabs } from "./pdf-tabs.js";
import { RefTable } from "./refs.js";
import {
  TabRegistry,
  type BrowserHost,
  type OpenDialogs,
  type Tab,
  type TabEvents,
} from "./tabs.js";

export interface EngineHost extends BrowserHost {
  endSession(id: string): Promise<void>;
  filesRoot(): string;
  /** The session that Chrome sends its download events to. */
  downloadEvents(): CDPSession | null;
  released(id: string): boolean;
  quickActionsDone(): Promise<void>;
  /** Who uses the browser. Without it, only the callers of this API do. */
  control?: HumanControl;
}

export interface EngineLimits extends RecordLimits {
  responseDeadlineMs: number;
  executionLimitMs: number;
  navigationTimeoutMs: number;
  interruptGraceMs: number;
  inputTimeoutMs: number;
  maxQueued: number;
  maxDialogs: number;
  maxRefs: number;
  frameReadMs: number;
}

export const DEFAULT_ENGINE_LIMITS: EngineLimits = {
  ...DEFAULT_RECORD_LIMITS,
  responseDeadlineMs: 20_000,
  executionLimitMs: 60_000,
  navigationTimeoutMs: 15_000,
  interruptGraceMs: 2_000,
  inputTimeoutMs: 10_000,
  maxQueued: 16,
  maxDialogs: 256,
  maxRefs: 50_000,
  frameReadMs: 5_000,
};

export const STEP_MS = 1_000;

export const KEPT_SNAPSHOTS = 32;

export type Observe = NonNullable<CommandRequest["observe"]>;

export interface Job {
  execution: Execution;
  commands: Command[];
  observe?: Observe;
  expiresAt: number;
  limitAt: number;
  tab?: string;
  interrupting?: Promise<boolean>;
  current: Command | null;
  inflight: Promise<unknown> | null;
  touched: boolean;
  /** Tabs that did not answer when looking for what a person typed, with their page then. */
  hanging: Map<Tab, unknown>;
  answering: boolean;
  cancelled: boolean;
}

interface KeptSnapshot {
  tab: string;
  options: string;
  text: string;
}

export class Counters {
  executions = 0;
  refs = 1;
  tabs = 0;
  snapshots = 0;
  dialogs = 0;
  downloads = 0;
}

export class ActiveSession {
  readonly records: Records;
  readonly refs: RefTable;
  readonly tabs: TabRegistry;
  readonly queue: Job[] = [];
  readonly dialogs = new Map<string, Dialog>();
  readonly kept = new Map<string, KeptSnapshot>();
  readonly latest = new Map<string, string>();
  readonly downloads = new Downloads(
    () => `f-${++this.counters.downloads}`,
    (download) => this.pdfs.show(download),
  );
  readonly pdfs: PdfTabs;
  running: Job | null = null;
  browser: Browser | null = null;
  pumping = false;
  ended = false;
  ending = false;

  constructor(
    readonly id: string,
    host: EngineHost,
    limits: EngineLimits,
    now: () => number,
    events: TabEvents,
    private readonly counters: Counters,
    dialogs: OpenDialogs,
  ) {
    this.records = new Records(limits, now, counters);
    this.refs = new RefTable(limits.maxRefs, counters);
    this.tabs = new TabRegistry(host, events, counters, dialogs);
    this.pdfs = new PdfTabs(this.tabs, host);
  }

  get snapshots(): number {
    return this.counters.snapshots;
  }

  set snapshots(value: number) {
    this.counters.snapshots = value;
  }

  get dialogSequence(): number {
    return this.counters.dialogs;
  }

  set dialogSequence(value: number) {
    this.counters.dialogs = value;
  }
}
