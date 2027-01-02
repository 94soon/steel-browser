import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import { personInput } from "../../services/human-control/person-control.js";

const holderBody = z.object({ holder: z.enum(["anyone", "ai", "person"]) });
const changedBody = z.object({ change: z.literal("paused") });
const inputBody = z.object({
  target: z.string().min(1),
  events: z.array(personInput).min(1).max(200),
  confirmed: z.object({ origin: z.string(), pageOrigin: z.string() }).optional(),
});

const refuse = (reply: FastifyReply, status: number, code: string) =>
  reply.code(status).send({ error: { code } });

/** For the program that runs this browser for an AI. Pages and the AI can't call these. */
async function routes(server: FastifyInstance) {
  const person = server.personControl;
  const hide = { schema: { hide: true } };
  // What a person typed is in these requests, so an error never quotes them.
  server.setErrorHandler((error, request, reply) => {
    request.log.error(`The control route failed: ${(error as Error).name}`);
    return refuse(reply, 500, "internal_error");
  });

  server.get("/control", hide, async () => person.state());

  server.post("/control", hide, async (request, reply) => {
    const holder = holderBody.safeParse(request.body);
    if (holder.success) await person.switchTo(holder.data.holder);
    else if (changedBody.safeParse(request.body).success) person.control.changed("paused");
    else return refuse(reply, 400, "invalid_request");
    return person.state();
  });

  server.get<{ Querystring: { target?: string } }>(
    "/control/focus",
    hide,
    async (request, reply) =>
      person.control.isPerson
        ? person.focus(request.query.target ?? "")
        : refuse(reply, 409, "not_in_control"),
  );

  server.post("/control/input", hide, async (request, reply) => {
    const body = inputBody.safeParse(request.body);
    if (!body.success) return refuse(reply, 400, "invalid_request");
    if (!person.control.isPerson) return refuse(reply, 409, "not_in_control");
    const { target, events, confirmed } = body.data;
    const done = await person.input(target, events, confirmed);
    return { done, dialog: person.state().dialog };
  });
}

export default routes;
