import { expect } from "vitest";

/** What an AI app sends to call a tool. Works with both fetch and Fastify's inject. */
export function toolRequest(apiKey: string, name: string, args: object) {
  return {
    method: "POST",
    headers: {
      host: "localhost:3001",
      authorization: `Bearer ${apiKey}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  } as const;
}

export async function callTool(address: string, apiKey: string, name: string, args: object) {
  const response = await fetch(`${address}/mcp`, toolRequest(apiKey, name, args));
  return ((await response.json()) as any).result;
}

export const textOf = (result: any): string => result.content[0].text;

/** The key in an answer of open_browser. */
export function browserKeyOf(result: any): string {
  const key = /^browser_key: (\S+)$/m.exec(textOf(result))?.[1];
  expect(key, textOf(result)).toBeDefined();
  return key!;
}
