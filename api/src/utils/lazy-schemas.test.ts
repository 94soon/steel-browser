import fastify from "fastify";
import { expect, it } from "vitest";
import { lazySchemas } from "./lazy-schemas.js";

const person = (properties: object) => ({ type: "object", required: ["name"], properties });

it("checks requests and answers like Fastify does without it", async () => {
  const answers = await Promise.all(
    [undefined, lazySchemas].map(async (schemaController) => {
      const app = fastify({ schemaController });
      app.addSchema({ $id: "Person", ...person({ name: { type: "string" } }) });
      app.post(
        "/",
        { schema: { body: { $ref: "Person#" }, response: { 200: { $ref: "Person#" } } } },
        async ({ body }) => ({ ...(body as object), secret: "not in the schema" }),
      );
      const send = async (payload: object) => {
        const { statusCode, body } = await app.inject({ method: "POST", url: "/", payload });
        return [statusCode, JSON.parse(body)];
      };
      return [await send({ name: "Ada" }), await send({}), await send({ name: 1 })];
    }),
  );

  expect(answers[1]).toEqual(answers[0]);
  expect(answers[1]![0]).toEqual([200, { name: "Ada" }]);
  expect(answers[1]![1]).toMatchObject([400, { message: expect.stringContaining("name") }]);
});
