import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as Vps from "../../src/index.ts";

const env = process.env;

const box = Vps.host({
  ssh: { destination: env.SERVER!, identityFile: env.SSH_KEY, knownHostsFile: env.KNOWN_HOSTS },
  serverId: env.SERVER_ID!,
  project: "grant-test",
});

export default Alchemy.Stack(
  "Notes",
  { providers: box.providers(), state: box.state() },
  Effect.gen(function* () {
    const common = {
      source: { image: env.IMAGE! },
      envFrom: [env.ENV_NAME ?? "notes"],
      externalNetworks: ["owner-db"],
      readOnly: true,
      dropCapabilities: true,
      tmpfs: { "/tmp": { size: "16m" } },
    };
    const app = yield* Vps.App("web", {
      ...common,
      domain: "notes.test",
      port: 3000,
      strategy: "replace",
      command: ["bun", "server.ts"],
      health: "/health",
      maxBody: "17MB",
      compress: true,
      headers: { Server: null, "Strict-Transport-Security": "max-age=123" },
      env: { APP: "web", VERSION: env.APP_VERSION!, BEHAVIOR: "good" },
    });
    const job = yield* Vps.Job("job", {
      ...common,
      schedule: "0 0 1 1 *",
      command: ["bun", "-e", "console.log(process.env.SECRET)"],
    });
    return { web: app.url, job: job.release };
  }),
);
