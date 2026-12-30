import fastify from "fastify";
import { describe, expect, it } from "vitest";
import apiToken, { API_TOKEN_HEADER } from "./api-token.js";

async function appWith(token?: string) {
  const app = fastify();
  await app.register(apiToken, { token });
  app.get("/v1/sessions", async () => ({ ok: true }));
  app.post("/v1/events", async () => ({ ok: true }));
  app.get("/v1/events", async () => ({ ok: true }));
  return app;
}

describe("api token", () => {
  it("changes nothing when no token is set", async () => {
    const app = await appWith();
    expect((await app.inject("/v1/sessions")).statusCode).toBe(200);
  });

  it("refuses requests without the right token", async () => {
    const app = await appWith("secret");
    const get = (headers = {}) => app.inject({ url: "/v1/sessions", headers });
    expect((await get()).statusCode).toBe(401);
    expect((await get({ [API_TOKEN_HEADER]: "wrong!" })).statusCode).toBe(401);
    expect((await get({ [API_TOKEN_HEADER]: "secret" })).statusCode).toBe(200);
  });

  it("only lets the recorder send events without it", async () => {
    const app = await appWith("secret");
    expect((await app.inject({ method: "POST", url: "/v1/events" })).statusCode).toBe(200);
    expect((await app.inject("/v1/events")).statusCode).toBe(401);
    expect((await app.inject({ method: "POST", url: "/v1/events?x" })).statusCode).toBe(401);
  });
});
