import { writeFileSync } from "node:fs";

// The document describes every route, also those that are off unless someone turns them on.
Object.assign(process.env, {
  ENABLE_COMMANDS_API: "true",
  DOMAIN: "localhost:3000",
  USE_SSL: "false",
  LOG_LEVEL: "warn",
});
const { server } = await import("../src/index.js");

await server.ready();
const file = new URL("./schemas.json", import.meta.url);
writeFileSync(file, `${JSON.stringify(server.swagger(), null, 2)}\n`);
await server.close();
process.exit(0);
