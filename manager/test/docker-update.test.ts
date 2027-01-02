import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { afterAll, describe, expect, it } from "vitest";
import { browserKeyOf, callTool, textOf } from "./mcp-client.js";

const KEY = "docker-test-key-0123";
const instanceName = `u-${randomUUID().slice(0, 8)}`;
const image = process.env.BROWSER_IMAGE ?? "steel-session-browser:local";
const label = `label=dev.steel-browser.manager=${instanceName}`;

/** The manager as compose.yml runs it. Needs its image too. */
describe.runIf(process.env.DOCKER_TESTS)("a manager in its own container", () => {
  const name = `steel-manager-${instanceName}`;
  const run = async (...args: string[]) =>
    (await promisify(execFile)("docker", args)).stdout.trim();
  const leftovers = async () =>
    (
      await Promise.all([
        run("ps", "-aq", "--filter", label),
        run("network", "ls", "-q", "--filter", label),
        run("volume", "ls", "-q", "--filter", label),
      ])
    ).join("");
  let api: string;
  let mcp: string;

  const ready = async () => {
    const address = async (port: number) => `http://${await run("port", name, String(port))}`;
    [api, mcp] = [await address(3000), await address(3001)];
    const healthy = () =>
      fetch(`${mcp}/health`).then(
        ({ ok }) => ok,
        () => false,
      );
    await expect.poll(healthy, { timeout: 30_000, interval: 100 }).toBe(true);
  };
  const startManager = async () => {
    await run(
      ...["run", "-d", "--init", "--name", name, "--network", name, "--stop-timeout", "40"],
      ...["-p", "127.0.0.1::3000", "-p", "127.0.0.1::3001", "-v", `${name}:/data`],
      ...["-v", "/var/run/docker.sock:/var/run/docker.sock"],
      ...Object.entries({
        API_KEY: KEY,
        HOST: "0.0.0.0",
        INSTANCE_NAME: instanceName,
        BROWSER_IMAGE: image,
        BROWSER_MEMORY_MB: "1024",
        MANAGER_IN_DOCKER: "true",
        MCP_ALLOW_SCRIPTS: "true",
        STATE_DIR: "/data",
      }).flatMap(([key, value]) => ["-e", `${key}=${value}`]),
      "steel-session-manager:local",
    );
    await ready();
  };
  const tool = async (name: string, args: object) => {
    const result = await callTool(mcp, KEY, name, args);
    return { text: textOf(result), isError: result.isError === true };
  };
  const request = async (method: string, path: string) =>
    (await (await fetch(api + path, { method, headers: { "steel-api-key": KEY } })).json()) as any;
  const open = async () =>
    browserKeyOf(
      await callTool(mcp, KEY, "open_browser", { url: "http://localhost:3000/ui-test" }),
    );
  const script = (key: string, script: string) => tool("run_script", { browser_key: key, script });
  /** Without what changes all the time. */
  const sessionsNow = async () =>
    (await request("GET", "/v1/sessions")).sessions.map(
      ({ duration, lastUsedAt, closesAt, remaining, ...rest }: any) => rest,
    );

  afterAll(async () => {
    await run("rm", "-fv", name).catch(() => {});
    for (const kind of ["container", "network", "volume"]) {
      const ids = await run(
        kind,
        "ls",
        "-q",
        "--filter",
        label,
        ...(kind === "container" ? ["-a"] : []),
      );
      if (ids) await run(kind, "rm", "-f", ...ids.split("\n"));
    }
    await run("network", "rm", name).catch(() => {});
    await run("volume", "rm", "-f", name);
  });

  it("is replaced while the browsers stay open", { timeout: 180_000 }, async () => {
    await run("network", "create", name);
    await startManager();
    const key = await open();
    const revoked = await open();
    const { sessions: opened } = await request("GET", "/v1/sessions");
    await request("POST", `/v1/sessions/${opened[0].id}/revoke`);
    // Like a form that is filled in halfway: it's gone if the page or Chrome starts again.
    await script(key, `document.cookie = "user=me"; document.body.dataset.draft = "half a"; 1`);
    const before = await sessionsNow();
    const containers = () => run("ps", "-q", "--no-trunc", "--filter", label);
    const running = await containers();

    const check = async () => {
      expect(await sessionsNow()).toEqual(before);
      expect(await containers()).toBe(running);
      const read = await script(key, "document.cookie + ', ' + document.body.dataset.draft");
      expect(read.text).toContain("user=me, half a");
      expect((await script(revoked, "1")).text).toContain("turned off your access");
      const next = await tool("navigate", { browser_key: key, url: "about:blank" });
      expect(next.isError, next.text).toBe(false);
      await script(key, "history.back()");
      await script(key, `document.body.dataset.draft = "half a"; 1`);
    };

    // The browser goes on with long steps, and the next manager gets their result.
    const shown = (await tool("read_page", { browser_key: key })).text;
    const act = {
      browser_key: key,
      after: /after: (\S+)/.exec(shown)![1],
      steps: [{ do: "wait", ms: 8000 }],
    };
    const acting = tool("act", act);
    await new Promise((resolve) => setTimeout(resolve, 500));
    const stoppedAt = Date.now();
    await run("stop", name);
    expect(Date.now() - stoppedAt).toBeLessThan(6000);
    expect((await acting).text).toContain("with the same after value");
    await run("rm", name);
    await startManager();
    const again = await tool("act", act);
    expect(again.isError, again.text).toBe(false);
    expect(again.text).toContain("nothing ran again");
    await check();

    // The same container starts again after a crash, and is still in the browsers' networks.
    await run("kill", name);
    await run("start", name);
    await ready();
    await check();

    // stop.sh sends this. It closes the browsers too.
    await run("kill", "-s", "SIGINT", name);
    await run("wait", name);
    expect(await leftovers()).toBe("");
  });
});
