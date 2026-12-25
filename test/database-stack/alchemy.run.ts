import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as Vps from "../../src/index.ts";

import { defaults } from "../database-settings.ts";

const env = process.env;

const box = Vps.host({
  serverId: env.SERVER_ID!,
  ssh: { destination: env.SERVER!, identityFile: env.SSH_KEY, knownHostsFile: env.KNOWN_HOSTS },
});

export default Alchemy.Stack(
  "Notes",
  { providers: box.providers(), state: box.state() },
  Effect.gen(function* () {
    // Exercise old numeric projects as well as invalid input through the real planner.
    const version = env.DB_INPUT ? JSON.parse(env.DB_INPUT) : defaults.version;
    const db = yield* Vps.Database(env.NAME ?? "notes", { ...defaults, version, memory: env.MEMORY });
    const app = yield* Vps.App("api", {
      source: { image: env.IMAGE! },
      domain: "notes.test",
      port: 3000,
      health: "/health",
      strategy: "replace",
      databases: { DATABASE_URL: db.name },
      env: { APP: "notes", VERSION: env.APP_VERSION!, BEHAVIOR: "good" },
    });
    return { url: app.url, database: db.name };
  }),
);
