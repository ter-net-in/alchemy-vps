import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Vps from "../../src/index.ts";

const env = process.env;

const server = (destination: string, serverId: string) =>
  Vps.host({
    ssh: { destination, identityFile: env.SSH_KEY, knownHostsFile: env.KNOWN_HOSTS },
    serverId,
    project: env.PROJECT,
  });

const box = server(env.SERVER!, env.SERVER_ID!);
// Only for the "two servers in one stack" test
const other = env.OTHER_SERVER ? server(env.OTHER_SERVER, env.OTHER_SERVER_ID!) : box;

export default Alchemy.Stack(
  "Test",
  { providers: other.providers(), state: box.state() },
  Effect.gen(function* () {
    if (env.NO_APP) return {};
    const app = yield* Vps.App("api", {
      source: { image: env.IMAGE! },
      domain: env.DOMAIN ?? "api.test",
      port: 3000,
      health: "/health",
      healthSeconds: Number(env.HEALTH_SECONDS ?? 20),
      strategy: "replace",
      volumes: env.NO_VOLUME ? [] : [{ name: "data", path: "/data", sqlite: ["app.sqlite"] }],
      env: {
        APP: "api",
        VERSION: env.APP_VERSION ?? "v1",
        BEHAVIOR: env.BEHAVIOR ?? "good",
        SCHEMA: "1",
        START_MS: env.START_MS ?? "0",
        SECRET: Redacted.make(env.PLANTED ?? "planted-secret-4242"),
      },
    });
    if (env.SECOND)
      // a second app, without data or secrets, released at the same time
      yield* Vps.App("web", {
        source: { image: env.IMAGE! },
        domain: env.SECOND,
        port: 3000,
        health: "/health",
        healthSeconds: 5,
        strategy: "replace",
        env: { APP: "web", VERSION: env.APP_VERSION ?? "v1", BEHAVIOR: env.SECOND_BEHAVIOR ?? "good", SCHEMA: "1" },
      });
    if (!env.NO_OUTPUT) return { url: app.url, release: app.release };
  }),
);
