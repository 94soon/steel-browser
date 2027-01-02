import type { Config } from "./config.js";
import type { SessionRecord } from "./session-store.js";

/** How long a pause by a person lasts when PAUSE_TIMEOUT_MS is 0. */
const PERSON_PAUSE_MS = 60 * 60_000;

export type SessionTimesConfig = Pick<
  Config,
  "MAX_SESSION_TIMEOUT_MS" | "IDLE_TIMEOUT_MS" | "PAUSE_TIMEOUT_MS"
>;

/** When a session pauses and closes, and why. Changes nothing but what it is given. */
export class SessionTimes {
  constructor(private readonly config: SessionTimesConfig) {}

  /** What happens when nobody uses a browser, in words. */
  describeIdle(): string {
    const minutes = (time: number) => `${Math.round(time / 60_000)} minutes`;
    const { IDLE_TIMEOUT_MS: idle, PAUSE_TIMEOUT_MS: pause } = this.config;
    return pause > 0
      ? `It pauses when it isn't used for ${minutes(
          idle,
        )} and goes on with your next call, but it closes after ${minutes(pause)} of pause.`
      : `It closes when it isn't used for ${minutes(idle)}.`;
  }

  maxExpiresAt(session: SessionRecord): number {
    return session.maxExpiresAt ?? session.createdAt + this.config.MAX_SESSION_TIMEOUT_MS;
  }

  /** When the session is paused or ends because of no use, if nobody uses it from now on. */
  private idleAt({ lastUsedAt, keepUntil = 0 }: SessionRecord): number {
    return Math.max(lastUsedAt + this.config.IDLE_TIMEOUT_MS, keepUntil);
  }

  /** When the session ends if nobody uses it from now on. */
  closesAt(session: SessionRecord): number {
    const { endedAt, expiresAt, pausedAt, switchAt = Infinity } = session;
    if (!endedAt && pausedAt) {
      // Without pauses for browsers that nobody uses, a person can still pause one.
      const pauseEnd = pausedAt + (this.config.PAUSE_TIMEOUT_MS || PERSON_PAUSE_MS);
      return Math.min(pauseEnd, switchAt, this.maxExpiresAt(session));
    }
    return endedAt ?? Math.min(expiresAt, switchAt, this.idleAt(session));
  }

  private closesBecause(session: SessionRecord): "chrome_update" | "idle" | "timeout" | "paused" {
    const closesAt = this.closesAt(session);
    if (closesAt === session.switchAt) return "chrome_update";
    if (session.pausedAt) return "paused";
    return closesAt === session.expiresAt ? "timeout" : "idle";
  }

  /** Computed here, because the clock of whoever looks may be wrong. */
  timeLeft(session: SessionRecord) {
    return {
      remaining: Math.max(0, this.closesAt(session) - Date.now()),
      closesBecause: this.closesBecause(session),
    };
  }

  /** The time that it stood still doesn't count, except toward the longest time. */
  addPause(session: SessionRecord, pausedFor: number): void {
    session.expiresAt = Math.min(session.expiresAt + pausedFor, this.maxExpiresAt(session));
  }
}
