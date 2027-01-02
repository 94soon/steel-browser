import { setTimeout as sleep } from "node:timers/promises";
import type { FastifyBaseLogger } from "fastify";
import { z } from "zod";
import type { Actor, Principal } from "../auth.js";
import { ApiError } from "../errors.js";
import type { BrowserEndpoints } from "../runners/runner.js";
import type { SessionRecord } from "../session-store.js";
import type { SessionManager } from "../sessions.js";
import { focusOf } from "../worker.js";
import { LiveFrames } from "./live-frames.js";
import { BadMessage, ViewChannel, type SigningKeys } from "./view-channel.js";

const FRAME_WAIT_MS = 8000;
const PAUSE_POLL_MS = 200;
/** A view that was silent for this long is probably closed. */
const SILENT_MS = 20_000;

export const openSchema = z.object({
  browser_key: z.string(),
  key_id: z.string().max(40),
  view_key: z.string().max(200),
  previous: z.string().max(40).optional().describe("The channel that this one replaces."),
  here: z.boolean().optional().describe("Also when another view has control."),
});

export const messageSchema = z.object({
  browser_key: z.string(),
  channel: z.string().max(40),
  lane: z.enum(["watch", "act"]),
  number: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  data: z.string().max(200_000),
});

const sites = z.object({ origin: z.string(), pageOrigin: z.string() });
/** What a view sends, once it is decrypted. The browser checks the events themselves. */
const watchMessage = z.object({ version: z.string().optional(), state: z.string().optional() });
const actMessage = z.discriminatedUnion("do", [
  z.object({ do: z.enum(["take", "hand_back", "pause", "resume"]) }),
  z.object({ do: z.literal("focus"), target: z.string() }),
  z.object({
    do: z.literal("input"),
    target: z.string(),
    events: z.array(z.looseObject({ type: z.string() })).min(1),
    confirmed: sites.optional(),
  }),
]);

async function untilPaused(session: SessionRecord, signal: AbortSignal): Promise<undefined> {
  while (!session.pausedAt && !signal.aborted) await sleep(PAUSE_POLL_MS);
}

interface OpenView {
  channel: ViewChannel;
  /** Channels of other views, which were cut off by this one. */
  replaced: Set<string>;
}

/**
 * The live views in chats. Each browser has one at a time, and what it sends and gets is
 * encrypted. What is sent without encryption only says whether and where to go on.
 */
export class LiveViews {
  private readonly frames = new LiveFrames();
  private readonly views = new WeakMap<SessionRecord, OpenView>();
  /** The page each browser's last call ended on, so the view shows the same tab. */
  private readonly lastUrl = new WeakMap<BrowserEndpoints, string>();

  constructor(
    private readonly options: {
      sessions: SessionManager;
      signing: SigningKeys;
      allowTyping: boolean;
      log: FastifyBaseLogger;
    },
  ) {}

  close(): void {
    this.frames.close();
  }

  aiUsed(endpoints: BrowserEndpoints, url: string): void {
    this.lastUrl.set(endpoints, url);
  }

  async open(principal: Principal, args: z.infer<typeof openSchema>): Promise<object> {
    return this.within(principal, args.browser_key, async (session) => {
      const { channel, replaced } = this.views.get(session) ?? {};
      const isOther = channel !== undefined && channel.id !== args.previous;
      const isCut = args.previous !== undefined && replaced?.has(args.previous);
      const isBusy = session.personSince && isOther && Date.now() - channel.usedAt < SILENT_MS;
      if (!args.here && (isCut || isBusy)) return { status: "elsewhere" };

      const opened = await ViewChannel.open(this.options.signing, {
        keyId: args.key_id,
        viewKey: args.view_key,
        browserKey: args.browser_key,
      });
      if (!opened) return { status: "outdated" };
      // Read again, because another view may have been opened meanwhile.
      const before = this.views.get(session);
      const cut = before?.replaced ?? new Set<string>();
      if (before && before.channel.id !== args.previous) cut.add(before.channel.id);
      this.views.set(session, { channel: opened.channel, replaced: cut });
      return { status: "open", ...opened.offer };
    });
  }

  async message(
    principal: Principal,
    by: Actor,
    args: z.infer<typeof messageSchema>,
  ): Promise<object> {
    const { browser_key: key, lane, number } = args;
    return this.within(principal, key, async (session) => {
      const where = () => {
        const view = this.views.get(session);
        if (view?.channel.id === args.channel && !view.channel.isOld) return view.channel;
        return view?.replaced.has(args.channel) ? "elsewhere" : "reopen";
      };
      const channel = where();
      if (typeof channel === "string") return { status: channel };
      const message = await channel.read(lane, number, args.data);
      const answer =
        lane === "watch"
          ? await this.watch(session, message)
          : { value: await this.act(session, message, by) };
      // Showing it can take a while, and the access or the view may be another one by then.
      this.options.sessions.byKey(principal, key);
      const now = where();
      if (typeof now === "string") return { status: now };
      return { data: await channel.answer(lane, number, answer.value, answer.picture) };
    });
  }

  /** Turns what can go wrong into what the view has to do. */
  private async within(
    principal: Principal,
    key: string,
    run: (session: SessionRecord) => Promise<object>,
  ): Promise<object> {
    const { sessions, log } = this.options;
    if (sessions.isClosing) return { status: "retry" };
    let session: SessionRecord | undefined;
    try {
      session = sessions.byKey(principal, key);
      if (!session.pausedAt) sessions.liveEndpoints(session);
      return await run(session);
    } catch (error) {
      if (error instanceof BadMessage) return { status: "reopen" };
      if (error instanceof ApiError && error.code === "access_revoked") {
        return { status: "ended", reason: "revoked" };
      }
      if (session?.status === "live" || session?.status === "idle") {
        // Only the kind of error, because a message could hold what was typed.
        if (!(error instanceof ApiError)) log.warn(`Live view: ${(error as Error).name}`);
        return { status: "retry" };
      }
      if (error instanceof ApiError) return { status: "ended", reason: session?.endReason };
      throw error;
    }
  }

  /** Watching doesn't count as use. Otherwise a chat left open would keep its browser open. */
  private async watch(
    session: SessionRecord,
    message: unknown,
  ): Promise<{ value: object; picture?: Uint8Array }> {
    const { sessions, allowTyping } = this.options;
    const { version, state } = watchMessage.parse(message);
    const control = () => sessions.controlOf(session);
    const stateNow = () => JSON.stringify(control());
    const isNews = () => state !== undefined && stateNow() !== state;
    if (session.pausedAt) {
      // Nothing moves, and looking doesn't wake it up.
      this.frames.stop(session.id);
      const deadline = Date.now() + (version || state ? FRAME_WAIT_MS : 0);
      while (session.pausedAt && !isNews() && Date.now() < deadline && !sessions.isClosing) {
        await sleep(PAUSE_POLL_MS);
      }
      const now = { ...control(), ...sessions.times.timeLeft(session), typing: allowTyping };
      return { value: { status: "live", state: stateNow(), ...now } };
    }
    const endpoints = sessions.liveEndpoints(session);
    const looking = this.frames.next(session.id, endpoints.cdp, {
      after: version,
      waitMs: FRAME_WAIT_MS,
      tabUrl: session.personSince ? undefined : this.lastUrl.get(endpoints),
      // A person sees the tab that a click of theirs opened.
      followNew: session.personSince !== undefined,
      isNews,
    });
    // A browser that is paused while it is asked never answers.
    const pause = new AbortController();
    const frame = await Promise.race([looking, untilPaused(session, pause.signal)]).finally(() =>
      pause.abort(),
    );
    if (session.pausedAt) {
      looking.catch(() => undefined);
      return this.watch(session, { state });
    }
    const { image, ...page } = frame ?? {};
    return {
      value: {
        status: "live",
        state: stateNow(),
        ...control(),
        ...sessions.times.timeLeft(session),
        typing: allowTyping,
        ...page,
      },
      ...(image && { picture: Buffer.from(image, "base64") }),
    };
  }

  private async act(session: SessionRecord, message: unknown, by: Actor): Promise<object> {
    const { sessions, allowTyping } = this.options;
    try {
      const action = actMessage.parse(message);
      if (action.do === "input" || action.do === "focus") {
        const endpoints = sessions.liveEndpoints(session);
        if (!session.personSince) return { problem: "not_in_control" };
        if (action.do === "input") {
          const { target, events, confirmed } = action;
          const types = events.some(({ type }) => type === "text" || type === "key");
          if (types && !allowTyping) return { problem: "typing_off" };
          const { done, dialog } = await sessions.input(session, { target, events, confirmed }, by);
          // A page that shows a dialog can't say where the focus is.
          const mayMoveFocus = types || events.some(({ type }) => type === "up");
          if (!allowTyping || !mayMoveFocus || dialog) return { done };
          // What the person did has arrived, also when this fails.
          return { done, focus: await focusOf(endpoints, target).catch(() => undefined) };
        }
        sessions.touch(session, by);
        return { done: true, focus: await focusOf(endpoints, action.target) };
      }
      // Everything here comes from a person, also in an app for AI.
      const person: Actor = { ...by, via: "link" };
      if (action.do === "pause") await sessions.pause(session, "person");
      else await sessions.wake(session, person);
      if (action.do === "take") await sessions.takeControl(session, by);
      if (action.do === "hand_back") await sessions.handBack(session, by);
      return { done: true, holder: sessions.controlOf(session).holder };
    } catch (error) {
      return { problem: error instanceof ApiError ? error.code : "internal_error" };
    }
  }
}
