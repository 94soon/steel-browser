import type { FastifyServerOptions } from "fastify";
import ajvCompiler from "@fastify/ajv-compiler";
import serializerCompiler from "@fastify/fast-json-stringify-compiler";

type SchemaController = NonNullable<FastifyServerOptions["schemaController"]>;
type Compilers = NonNullable<SchemaController["compilersFactory"]>;
type Validator = ((data: unknown) => unknown) & { errors?: unknown };

/** Runs the factory at the first call, and only then. */
function once<T>(make: () => T): () => T {
  let made: { value: T } | undefined;
  return () => (made ??= { value: make() }).value;
}

/**
 * Fastify turns the schema of every route into code before it starts to listen, which takes longer
 * than most of the rest of the start. This does it for a route when its first request comes, with
 * the same compilers. A mistake in a schema then shows up only at that request, so use it where a
 * quick start matters and the schemas have already been tried.
 */
export const lazySchemas: SchemaController = {
  compilersFactory: {
    buildValidator: ((...options: Parameters<ReturnType<typeof ajvCompiler>>) => {
      const compiler = once(() => ajvCompiler()(...options));
      return (route: never) => {
        const compiled = once(() => compiler()(route) as Validator);
        const validate: Validator = (data) => {
          const result = compiled()(data);
          // Fastify reads the reasons from the function that it called.
          validate.errors = compiled().errors;
          return result;
        };
        return validate;
      };
    }) as unknown as Compilers["buildValidator"],
    buildSerializer: ((...options: Parameters<ReturnType<typeof serializerCompiler>>) => {
      const compiler = once(() => serializerCompiler()(...options));
      return (route: never) => {
        const serialize = once(() => compiler()(route) as (data: unknown) => string);
        return (data: unknown) => serialize()(data);
      };
    }) as unknown as Compilers["buildSerializer"],
  },
};
