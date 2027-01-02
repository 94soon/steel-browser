import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HumanControl } from "../../services/human-control/human-control.js";
import type { PersonControl } from "../../services/human-control/person-control.js";
import controlRoutes from "./control.routes.js";

async function start(input = vi.fn(async () => true)) {
  const control = new HumanControl();
  const server = Fastify();
  const person = {
    control,
    state: () => ({ holder: control.holder, unread: control.unread }),
    switchTo: async (holder: "anyone" | "ai" | "person") => control.give(holder),
    focus: vi.fn(async () => ({ origin: "https://shop.example" })),
    input,
  };
  server.decorate("personControl", person as unknown as PersonControl);
  await server.register(controlRoutes, { prefix: "/v1" });
  servers.push(server);
  return { server, control, person };
}
const servers: ReturnType<typeof Fastify>[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

const typing = { target: "t1", events: [{ type: "text", text: "my secret" }] };

describe("control routes", () => {
  it("hands the browser over and back", async () => {
    const { server } = await start();
    const give = (holder: string) =>
      server.inject({ method: "POST", url: "/v1/control", payload: { holder } });
    expect((await give("person")).json()).toMatchObject({ holder: "person" });
    expect((await give("ai")).json()).toMatchObject({ holder: "ai", unread: "person" });
    expect((await give("nobody")).statusCode).toBe(400);
  });

  it("takes input only while the person is in control", async () => {
    const { server, control, person } = await start();
    const send = (payload: object) =>
      server.inject({ method: "POST", url: "/v1/control/input", payload });
    expect((await send(typing)).statusCode).toBe(409);
    expect((await server.inject("/v1/control/focus?target=t1")).statusCode).toBe(409);
    expect(person.input).not.toHaveBeenCalled();

    control.give("person");
    expect((await send(typing)).json()).toEqual({ done: true });
  });

  it("never repeats what was typed in an error", async () => {
    const failing = vi.fn(async () => {
      throw new Error("could not type my secret");
    });
    const { server, control } = await start(failing);
    control.give("person");
    const failed = await server.inject({
      method: "POST",
      url: "/v1/control/input",
      payload: typing,
    });
    expect(failed.statusCode).toBe(500);
    expect(failed.body).not.toContain("my secret");
    const wrong = { ...typing, events: [{ type: "my secret" }] };
    const refused = await server.inject({
      method: "POST",
      url: "/v1/control/input",
      payload: wrong,
    });
    expect(refused.statusCode).toBe(400);
    expect(refused.body).not.toContain("my secret");
  });
});
