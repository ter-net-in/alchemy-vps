import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import { previous } from "../../src/hostd/engines/versions.ts";
import * as Vps from "../../src/index.ts";

const env = process.env;

const box = Vps.host({
  ssh: { destination: env.SERVER!, identityFile: env.SSH_KEY, knownHostsFile: env.KNOWN_HOSTS },
  serverId: env.SERVER_ID!,
  project: "scheduled-tests",
});

export default Alchemy.Stack(
  "Jobs",
  { providers: box.providers(), state: box.state() },
  Effect.gen(function* () {
    const db = env.DB ? yield* Vps.Database("notes", { version: previous.postgres.version }) : undefined;
    const job = yield* Vps.Job("task", {
      schedule: env.SCHEDULE ?? "0 1 * * *",
      source: env.DIR ? { context: env.DIR } : { image: env.IMAGE! },
      command: ["bun", "-e", "console.log('hello from a job')"],
      databases: db ? { DATABASE_URL: db.name } : undefined,
    });
    return { release: job.release };
  }),
);
