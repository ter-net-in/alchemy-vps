import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Vps from "../../src/index.ts";

const env = process.env;

const box = Vps.host({
  ssh: { destination: env.SERVER!, identityFile: env.SSH_KEY, knownHostsFile: env.KNOWN_HOSTS },
  serverId: env.SERVER_ID!,
});

const app = (name: string, context: string, domain: string) =>
  Vps.App(name, {
    source: {
      context,
      dockerfile: env.DOCKERFILE,
      target: env.TARGET,
      args: env.FLAVOR ? { FLAVOR: env.FLAVOR } : undefined,
    },
    domain,
    port: 3000,
    health: "/health",
    healthSeconds: 20,
    strategy: "replace",
    volumes: [{ name: "data", path: "/data", sqlite: ["app.sqlite"] }],
    env: {
      APP: name,
      BEHAVIOR: env.BEHAVIOR ?? "good",
      SCHEMA: "1",
      START_MS: "0",
      SECRET: Redacted.make("planted-secret-4242"),
    },
  });

export default Alchemy.Stack(
  "Source",
  { providers: box.providers(), state: box.state() },
  Effect.gen(function* () {
    const api = yield* app("api", env.CONTEXT!, env.DOMAIN!);
    if (env.SECOND_CONTEXT) yield* app("web", env.SECOND_CONTEXT, "web.test");
    return { url: api.url, release: api.release };
  }),
);
