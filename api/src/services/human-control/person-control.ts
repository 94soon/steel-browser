import type { CDPSession, Protocol } from "puppeteer-core";
import { z } from "zod";
import type { CommandEngine } from "../commands/engine.js";
import { chordStroke, strokeEvent } from "../commands/keyboard.js";
import { within } from "../commands/results.js";
import type { Tab } from "../commands/tabs.js";
import { focusOf, noteChangedFields, rememberFields, type Focus } from "./fields.js";
import type { Holder, HumanControl } from "./human-control.js";
import type { PersonValues } from "./person-values.js";

const STOP_MS = 3000;
/** For one tab. A page that hangs must not keep a person from getting the browser. */
const FIELDS_MS = 2000;
const MAX_TEXT = 10_000;
/** Typed key by key, as pages with one box per digit expect. Longer text goes in at once. */
const MAX_KEYS = 64;
const MODIFIERS = { ctrl: 2, meta: 4 };

const share = z.number().min(0).max(1);
const modifiers = z.number().int().min(0).max(15).default(0);
const mouse = { x: share, y: share, modifiers };

/** Positions are parts of the picture's width and height. */
export const personInput = z.discriminatedUnion("type", [
  z.object({ type: z.literal("move"), ...mouse }),
  z.object({ type: z.literal("down"), ...mouse, clicks: z.number().int().min(1).max(3) }),
  z.object({ type: z.literal("up"), ...mouse, clicks: z.number().int().min(1).max(3) }),
  z.object({ type: z.literal("wheel"), ...mouse, dx: z.number(), dy: z.number() }),
  z.object({ type: z.literal("key"), key: z.string().min(1).max(30), modifiers }),
  z.object({ type: z.literal("text"), text: z.string().min(1).max(MAX_TEXT) }),
  z.object({ type: z.enum(["back", "forward", "reload"]) }),
]);
export type PersonInput = z.infer<typeof personInput>;

/** The sites that the person saw and confirmed before typing. */
export interface ConfirmedSites {
  origin: string;
  pageOrigin: string;
}

/** Notes what a key adds to or takes from what the person is typing. */
export function noteKey(
  values: PersonValues,
  { key, modifiers = 0 }: { key: string; modifiers?: number },
): void {
  if (modifiers & (MODIFIERS.ctrl | MODIFIERS.meta)) return;
  if ([...key].length === 1) values.key(key);
  else if (key === "Backspace") values.erase();
  else if (!["Shift", "Alt", "Control", "Meta", "CapsLock"].includes(key)) values.endKeys();
}

const isSafeOrigin = (origin: string) => /^https:\/\/[^/]+$/.test(origin);

/** Switches the browser between a person and the AI, and passes on what the person does. */
export class PersonControl {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    readonly control: HumanControl,
    private readonly engine: CommandEngine | null,
  ) {}

  state() {
    return {
      holder: this.control.holder,
      unread: this.control.unread,
      needs: this.control.needs,
      warnings: this.control.warnings.list(),
      working: this.engine?.busy() ?? false,
      downloading: this.engine?.downloading() ?? false,
    };
  }

  /** From the moment this is called with "person", the AI gets nothing more. */
  switchTo(holder: Holder): Promise<void> {
    if (holder === "person") this.control.give("person");
    return this.inTurn(async () => {
      if (holder === "person") {
        // Someone may have handed it back in the meantime.
        this.control.give("person");
        await this.engine?.stopWork(STOP_MS);
        await this.inTabs(rememberFields);
        return;
      }
      if (this.control.isPerson) {
        await this.inTabs((tab) => noteChangedFields(tab, this.control.values));
      }
      this.control.give(holder);
    });
  }

  /** Which site would get what the person types now. */
  async focus(targetId: string): Promise<Omit<Focus, "session"> & { safe: boolean }> {
    const { session: _, ...focus } = await focusOf(this.tab(targetId));
    return { ...focus, safe: isSafeOrigin(focus.origin) && isSafeOrigin(focus.pageOrigin) };
  }

  /** Stops at the first text that would go to another site than the confirmed one. */
  input(targetId: string, events: PersonInput[], confirmed?: ConfirmedSites): Promise<boolean> {
    return this.inTurn(async () => {
      const tab = this.tab(targetId);
      const session = await tab.session();
      for (const event of events) {
        if (!this.control.isPerson) return false;
        if (event.type === "text" || event.type === "key") {
          const focus = await focusOf(tab);
          if (
            !confirmed ||
            focus.origin !== confirmed.origin ||
            focus.pageOrigin !== confirmed.pageOrigin ||
            !isSafeOrigin(focus.origin) ||
            !isSafeOrigin(focus.pageOrigin)
          ) {
            return false;
          }
          await this.type(focus.session, event);
        } else if ("x" in event) {
          await this.point(session, event);
        } else {
          await session.send("Runtime.evaluate", {
            expression: {
              back: "history.back()",
              forward: "history.forward()",
              reload: "location.reload()",
            }[event.type],
          });
        }
      }
      return true;
    });
  }

  private tab(targetId: string): Tab {
    const tab = this.engine?.tabs().find((candidate) => candidate.targetId === targetId);
    if (!tab) throw new Error("This tab is closed");
    return tab;
  }

  private async inTabs(run: (tab: Tab) => Promise<void>): Promise<void> {
    await Promise.all(
      (this.engine?.tabs() ?? [])
        // A dialog or a crash stops every script of a page.
        .filter((tab) => !tab.blocking && !tab.crashed)
        .map((tab) =>
          within(
            run(tab).catch(() => undefined),
            FIELDS_MS,
          ),
        ),
    );
  }

  private async point(
    session: CDPSession,
    event: Extract<PersonInput, { x: number }>,
  ): Promise<void> {
    const { cssVisualViewport: view } = await session.send("Page.getLayoutMetrics");
    const params: Protocol.Input.DispatchMouseEventRequest = {
      type: (
        {
          move: "mouseMoved",
          down: "mousePressed",
          up: "mouseReleased",
          wheel: "mouseWheel",
        } as const
      )[event.type],
      x: event.x * view.clientWidth,
      y: event.y * view.clientHeight,
      modifiers: event.modifiers,
    };
    if (event.type === "down" || event.type === "up") {
      Object.assign(params, { button: "left", clickCount: event.clicks });
      if (event.type === "down") {
        params.buttons = 1;
        this.control.values.endKeys();
      }
    }
    if (event.type === "wheel") Object.assign(params, { deltaX: event.dx, deltaY: event.dy });
    // A dialog that it opens holds back the answer until it is closed.
    await within(session.send("Input.dispatchMouseEvent", params), STOP_MS);
  }

  private async type(
    session: CDPSession,
    event: Extract<PersonInput, { type: "text" | "key" }>,
  ): Promise<void> {
    const { values } = this.control;
    if (event.type === "key") {
      noteKey(values, event);
      return this.press(session, event.key, event.modifiers);
    }
    values.key(event.text);
    if (event.text.length <= MAX_KEYS && /^[\x20-\x7e]+$/.test(event.text)) {
      for (const letter of event.text) await this.press(session, letter, 0);
    } else {
      await within(session.send("Input.insertText", { text: event.text }), STOP_MS);
    }
  }

  private async press(session: CDPSession, key: string, held: number): Promise<void> {
    const { stroke, modifiers } = chordStroke(key, held);
    const common = strokeEvent(stroke, modifiers);
    const down = session.send("Input.dispatchKeyEvent", {
      ...common,
      ...(stroke.text === undefined
        ? { type: "rawKeyDown" }
        : { type: "keyDown", text: stroke.text, unmodifiedText: stroke.text }),
    });
    await within(down, STOP_MS);
    await within(session.send("Input.dispatchKeyEvent", { ...common, type: "keyUp" }), STOP_MS);
  }

  /** One after the other, so that nothing typed arrives after the browser was handed back. */
  private inTurn<T>(run: () => Promise<T>): Promise<T> {
    const result = this.queue.then(run);
    this.queue = result.catch(() => undefined);
    return result;
  }
}
