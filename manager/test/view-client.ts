import { expect } from "vitest";
import { openChannel } from "../public/view-channel.js";
import { SigningKeys } from "../src/mcp/view-channel.js";

type CallTool = (name: string, args: object) => Promise<any>;

/** The server's key, as the page of the view has it. */
export async function serverKey(rpc: (method: string, params: object) => Promise<any>) {
  const uri = "ui://steel-manager/live-view.html";
  const page = (await rpc("resources/read", { uri })).contents[0].text;
  const key = /const SERVER = (\{.*?\});/.exec(page)?.[1];
  expect(key).toBeDefined();
  return JSON.parse(key!);
}

/**
 * Does what the live view in a chat does, with the same code for the encryption. Returns what the
 * server said instead when it opens no channel.
 */
export async function openView(
  tool: CallTool,
  key: string,
  { server, ...options }: { server?: any; previous?: string; here?: boolean } = {},
): Promise<any> {
  const sent: any[] = [];
  const call = async (name: string, args: object) => {
    sent.push(args);
    return (await tool(name, { browser_key: key, ...args })).structuredContent;
  };
  const channel = await openChannel(
    server ?? (await (await SigningKeys.open()).publicKey()),
    key,
    (keys) => call("live_open", { ...keys, ...options }),
  );
  if (!channel.send) return channel;
  const send = (lane: "watch" | "act", value: object) =>
    channel.send(lane, value, (args) => call("live_message", args));
  return {
    id: channel.id,
    /** Everything that left the view. */
    sent,
    watch: (seen: object = {}) => send("watch", seen),
    act: async (action: object) => (await send("act", action)).value,
  };
}
