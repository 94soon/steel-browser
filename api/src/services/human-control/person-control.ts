import type { CDPSession, Protocol } from "puppeteer-core";
import { z } from "zod";
import type { CommandEngine } from "../commands/engine.js";
import { chordStroke, strokeEvent } from "../commands/keyboard.js";
import { watchBlocking } from "../commands/handlers/context.js";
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
  z.object({ type: z.literal("dialog"), id: z.string(), accept: z.boolean() }),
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
  /** Where the mouse is while its button is down, as when dragging. */
  private pressed?: { x: number; y: number };
  /** Whether the fields were noted since the person got the browser. */
  private remembered = false;

  constructor(
    readonly control: HumanControl,
    private readonly engine: CommandEngine | null,
  ) {}

  state() {
    return {
      holder: this.control.holder,
      unread: this.control.unread,
      needs: this.control.needs,
      dialog: this.control.isPerson ? this.engine?.openDialog() : undefined,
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
        // Later the fields can already hold what the person typed.
        if (!this.remembered) await this.inTabs(rememberFields);
        this.remembered = true;
        return;
      }
      if (this.control.isPerson) {
        this.pressed = undefined;
        this.remembered = false;
        const { values, unchecked } = this.control;
        const missed = await this.inTabs((tab) => noteChangedFields(tab, values));
        for (const tab of missed) unchecked.add(tab);
      }
      this.control.give(holder);
    });
  }

  /** Which site would get what the person types now. */
  async focus(targetId: string): Promise<Omit<Focus, "session"> & { safe: boolean }> {
    const found = await within(focusOf(this.tab(targetId)), FIELDS_MS);
    if (!found) throw new Error("The page does not answer");
    const { session: _, ...focus } = found;
    return { ...focus, safe: isSafeOrigin(focus.origin) && isSafeOrigin(focus.pageOrigin) };
  }

  /** Stops at the first text that would go to another site than the confirmed one. */
  input(targetId: string, events: PersonInput[], confirmed?: ConfirmedSites): Promise<boolean> {
    return this.inTurn(async () => {
      const tab = this.tab(targetId);
      for (const event of events) {
        if (!this.control.isPerson) return false;
        if (event.type === "dialog") {
          const { id, accept } = event;
          if (!(await within(this.engine!.answerDialog(tab, id, accept), STOP_MS))) return false;
          await this.letGo(tab);
          continue;
        }
        // What was meant for the page must not answer the dialog, or wait for it.
        if (tab.blocking) return false;
        const session = await tab.session();
        if (event.type === "text" || event.type === "key") {
          const focus = await within(focusOf(tab), STOP_MS);
          if (
            !focus ||
            !confirmed ||
            focus.origin !== confirmed.origin ||
            focus.pageOrigin !== confirmed.pageOrigin ||
            !isSafeOrigin(focus.origin) ||
            !isSafeOrigin(focus.pageOrigin)
          ) {
            return false;
          }
          await this.type(tab, focus.session, event);
        } else if ("x" in event) {
          if (!(await this.point(tab, session, event))) return false;
        } else {
          const expression = {
            back: "history.back()",
            forward: "history.forward()",
            reload: "location.reload()",
          }[event.type];
          await this.sent(tab, session.send("Runtime.evaluate", { expression }));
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

  /** Resolves with the tabs where it was not possible. */
  private async inTabs(run: (tab: Tab) => Promise<void>): Promise<Tab[]> {
    const missed = await Promise.all(
      (this.engine?.tabs() ?? []).map(async (tab) => {
        if (tab.crashed) return [];
        // A dialog stops every script of a page.
        if (tab.blocking) return [tab];
        const running = run(tab).then(
          () => true,
          () => false,
        );
        return (await within(running, FIELDS_MS)) ? [] : [tab];
      }),
    );
    return missed.flat();
  }

  /** Waits for an input, but not while a dialog that it opened holds back the answer. */
  private async sent(tab: Tab, input: Promise<unknown>): Promise<void> {
    const blocked = watchBlocking(tab);
    await within(Promise.race([input, blocked.promise]), STOP_MS).finally(() => blocked.stop());
  }

  /** The dialog opened while the button was down, so the page was not told that it is up. */
  private async letGo(tab: Tab): Promise<void> {
    if (!this.pressed || tab.blocking) return;
    const at = this.pressed;
    this.pressed = undefined;
    const up = { type: "mouseReleased", ...at, button: "left", clickCount: 1 } as const;
    await this.sent(tab, (await tab.session()).send("Input.dispatchMouseEvent", up));
  }

  /** False when the page does not answer. */
  private async point(
    tab: Tab,
    session: CDPSession,
    event: Extract<PersonInput, { x: number }>,
  ): Promise<boolean> {
    const metrics = await within(session.send("Page.getLayoutMetrics"), STOP_MS);
    if (!metrics) return false;
    const view = metrics.cssVisualViewport;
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
      this.pressed = event.type === "down" ? { x: params.x, y: params.y } : undefined;
      if (this.pressed) {
        params.buttons = 1;
        this.control.values.endKeys();
      }
    }
    if (event.type === "move" && this.pressed) {
      this.pressed = { x: params.x, y: params.y };
      Object.assign(params, { button: "left", buttons: 1 });
    }
    if (event.type === "wheel") Object.assign(params, { deltaX: event.dx, deltaY: event.dy });
    await this.sent(tab, session.send("Input.dispatchMouseEvent", params));
    return true;
  }

  private async type(
    tab: Tab,
    session: CDPSession,
    event: Extract<PersonInput, { type: "text" | "key" }>,
  ): Promise<void> {
    const { values } = this.control;
    if (event.type === "key") {
      noteKey(values, event);
      return this.press(tab, session, event.key, event.modifiers);
    }
    values.key(event.text);
    if (event.text.length <= MAX_KEYS && /^[\x20-\x7e]+$/.test(event.text)) {
      for (const letter of event.text) {
        if (!tab.blocking) await this.press(tab, session, letter, 0);
      }
    } else {
      await this.sent(tab, session.send("Input.insertText", { text: event.text }));
    }
  }

  private async press(tab: Tab, session: CDPSession, key: string, held: number): Promise<void> {
    const { stroke, modifiers } = chordStroke(key, held);
    const common = strokeEvent(stroke, modifiers);
    const down = session.send("Input.dispatchKeyEvent", {
      ...common,
      ...(stroke.text === undefined
        ? { type: "rawKeyDown" }
        : { type: "keyDown", text: stroke.text, unmodifiedText: stroke.text }),
    });
    await this.sent(tab, down);
    if (tab.blocking) return;
    await this.sent(tab, session.send("Input.dispatchKeyEvent", { ...common, type: "keyUp" }));
  }

  /** One after the other, so that nothing typed arrives after the browser was handed back. */
  private inTurn<T>(run: () => Promise<T>): Promise<T> {
    const result = this.queue.then(run);
    this.queue = result.catch(() => undefined);
    return result;
  }
}
