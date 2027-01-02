import { mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { openChannel, type OpenChannel } from "../public/view-channel.js";
import { SENT_BYTES, SigningKeys, ViewChannel } from "../src/mcp/view-channel.js";

const DAY = 24 * 60 * 60_000;
const KEY = "bk_one";

let signing: SigningKeys;
beforeEach(async () => {
  signing = await SigningKeys.open();
});

interface Sent {
  lane: "watch" | "act";
  number: number;
  data: string;
}

/** Connects the view's end to the server's end, without anything between them. */
async function connect({ server = signing, change = (offer: any) => offer, viewKey = KEY } = {}) {
  let channel!: ViewChannel;
  const view = (await openChannel(await server.publicKey(), viewKey, async (keys: any) => {
    const opened = await ViewChannel.open(signing, {
      keyId: keys.key_id,
      viewKey: keys.view_key,
      browserKey: KEY,
    });
    if (!opened) return { status: "outdated" };
    channel = opened.channel;
    return change(opened.offer);
  })) as OpenChannel;
  return { view, channel };
}

describe("the encrypted channel of a live view", () => {
  it("carries messages and pictures both ways", async () => {
    const { view, channel } = await connect();
    const picture = new Uint8Array(20_000).fill(7);
    const answer = await view.send("watch", { version: "한글" }, async (sent: any) => {
      expect(await channel.read(sent.lane, sent.number, sent.data)).toEqual({ version: "한글" });
      return { data: await channel.answer(sent.lane, sent.number, { url: "x" }, picture) };
    });
    expect(answer.value).toMatchObject({ url: "x" });
    expect(Buffer.from(answer.picture!).equals(picture)).toBe(true);
  });

  it("does not show by its size what was sent", async () => {
    const { view, channel } = await connect();
    const sizes: number[] = [];
    for (const value of [
      { do: "take" },
      { text: "1" },
      { text: "a much longer password 비밀번호" },
    ]) {
      await view.send("act", value, async (sent: any) => {
        sizes.push(sent.data.length);
        expect(sent.data).not.toContain("password");
        return { data: await channel.answer("act", sent.number, { done: true }) };
      });
    }
    expect(new Set(sizes).size).toBe(1);
    expect(sizes[0]).toBeGreaterThan(SENT_BYTES);
    const small = await channel.answer("watch", 1, {}, new Uint8Array(10));
    const larger = await channel.answer("watch", 2, {}, new Uint8Array(9000));
    expect(small.length).toBe(larger.length);
  });

  it("takes every message once, in its own place", async () => {
    const { view, channel } = await connect();
    const sent: Sent[] = [];
    for (const value of [{ n: 1 }, { n: 2 }]) {
      await view.send("act", value, async (message: any) => {
        sent.push(message);
        return { status: "retry" };
      });
    }
    const [first, second] = sent as [Sent, Sent];
    const refused = (lane: "watch" | "act", number: number, data: string) =>
      expect(channel.read(lane, number, data)).rejects.toThrow();
    await refused("watch", first.number, first.data);
    await refused("act", 9, first.data);
    await refused("act", first.number, `A${first.data.slice(1, -2)}AA`);
    // Two copies at the same time
    const copies = [1, 2].map(() => channel.read("act", second.number, second.data));
    const results = await Promise.allSettled(copies);
    expect(results.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
    await refused("act", first.number, first.data);

    const other = await connect();
    await expect(other.channel.read("act", 1, first.data)).rejects.toThrow();
  });

  it("is only opened by the server whose key is in the view", async () => {
    const another = await SigningKeys.open();
    expect(await connect({ server: another })).toMatchObject({ view: { status: "outdated" } });
    const { view } = await connect();
    expect(view.id).toBeDefined();
    const pretend = async (offer: any) => ({
      ...offer,
      signature: await another.sign((await another.publicKey()).id, new Uint8Array(3)),
    });
    await expect(connect({ change: pretend })).rejects.toThrow("another server");
    // The server answered for another browser.
    await expect(connect({ viewKey: "bk_two" })).rejects.toThrow("another server");
    const changed = (offer: any) => ({ ...offer, channel: "other" });
    await expect(connect({ change: changed })).rejects.toThrow("another server");
  });
});

describe("the key that proves which server it is", () => {
  it("stays the same for the next process, and is readable by this user only", async () => {
    const dir = await mkdtemp(join(tmpdir(), "keys-"));
    const first = await (await SigningKeys.open(dir)).publicKey();
    expect(await (await SigningKeys.open(dir)).publicKey()).toEqual(first);
    const file = join(dir, "view-keys.json");
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(file, "utf8"))).toHaveLength(1);
  });

  it("is replaced after 90 days, and the old one works for one more day", async () => {
    let now = Date.now();
    const keys = await SigningKeys.open(undefined, () => now);
    const old = await keys.publicKey();
    now += 89 * DAY;
    expect(await keys.publicKey()).toEqual(old);
    now += 2 * DAY;
    const current = await keys.publicKey();
    expect(current.id).not.toBe(old.id);
    const data = new Uint8Array([1]);
    expect(await keys.sign(old.id, data)).toBeDefined();
    now += 1.1 * DAY;
    expect(await keys.sign(old.id, data)).toBeUndefined();
    expect(await keys.sign(current.id, data)).toBeDefined();
  });
});
