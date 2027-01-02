import { PersonValues } from "./person-values.js";

/**
 * Who uses the browser. "anyone" is how it always was: a browser without an AI, or one whose owner
 * never said. With "ai", the live view only watches. With "person", everything of the AI is refused.
 */
export type Holder = "anyone" | "ai" | "person";

/** Why what the AI knows about the page may be wrong. */
export type Change = "person" | "paused";

/**
 * Kept inside the browser's own container, so that a new manager process can neither let the AI
 * back in nor forget what has to stay hidden from it.
 */
export class HumanControl {
  readonly values = new PersonValues();
  private current: Holder = "anyone";
  private change?: Change;
  /** Told when the person starts and stops. Nothing between the two is logged. */
  onSwitch?: (holder: Holder) => void;

  get holder(): Holder {
    return this.current;
  }

  get isPerson(): boolean {
    return this.current === "person";
  }

  /** What the AI has to read again before it may change anything. */
  get unread(): Change | undefined {
    return this.change;
  }

  give(holder: Holder): void {
    if (holder === this.current) return;
    const wasPerson = this.isPerson;
    this.current = holder;
    if (wasPerson) {
      this.values.endKeys();
      this.change = "person";
    }
    if (wasPerson || this.isPerson) this.onSwitch?.(holder);
  }

  changed(change: Change): void {
    // That a person used it says more than that it stood still.
    this.change ??= change;
  }

  pageRead(): void {
    if (!this.isPerson) this.change = undefined;
  }

  clear(): void {
    this.current = "anyone";
    this.change = undefined;
    this.values.clear();
  }
}
