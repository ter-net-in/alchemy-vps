import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { previous } from "../../src/hostd/engines/versions.ts";
import * as Vps from "../../src/index.ts";

const env = process.env;

const box = Vps.host({
  serverId: env.SERVER_ID!,
  project: "test-upgrade",
  ssh: { destination: env.SERVER!, identityFile: env.SSH_KEY, knownHostsFile: env.KNOWN_HOSTS },
});

const database = { version: previous.postgres.version } satisfies Vps.DatabaseProps;
const source = { image: env.IMAGE! };

export default Alchemy.Stack(
  "Upgrade",
  { providers: box.providers(), state: box.state() },
  Effect.gen(function* () {
    const db = yield* Vps.Database("notes", database);
    yield* Vps.App("api", {
      source,
      domain: "upgrade.test",
      port: 3000,
      health: "/health",
      strategy: "replace",
      volumes: [{ name: "data", path: "/data" }],
      networks: ["private"],
      memory: "128m",
      databases: { DATABASE_URL: db.name },
      env: {
        APP: "api",
        VERSION: env.APP_VERSION!,
        SCHEMA: "1",
        BEHAVIOR: "good",
        SECRET: Redacted.make(env.PLANTED!),
      },
    });
    yield* Vps.StaticSite("docs", { dir: "./site", domain: "docs.test" });
    yield* Vps.Job("cleanup", {
      source,
      schedule: "0 0 29 2 *",
      command: ["true"],
      networks: ["private"],
      databases: { DATABASE_URL: db.name },
    });
    // No output. A no-op apply still has to claim an old, unregistered stage.
  }),
);
