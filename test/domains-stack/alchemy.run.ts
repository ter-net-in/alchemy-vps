import * as Alchemy from "alchemy";
import * as Output from "alchemy/Output";
import * as Effect from "effect/Effect";
import * as Vps from "../../src/index.ts";

const env = process.env;

const box = Vps.host({
  ssh: { destination: env.SERVER!, identityFile: env.SSH_KEY, knownHostsFile: env.KNOWN_HOSTS },
  serverId: env.SERVER_ID!,
});

export default Alchemy.Stack(
  "Names",
  { providers: box.providers(), state: box.state() },
  Effect.gen(function* () {
    const app = yield* Vps.App("app", {
      source: { image: env.IMAGE! },
      ...(env.PRIVATE
        ? { domain: undefined }
        : { domain: "Main.test", alsoAt: ["Alias.test"], redirectFrom: ["Www.test"] }),
      port: 3000,
      strategy: "replace",
      health: "/health",
      env: { APP: "app", VERSION: "one", BEHAVIOR: "good" },
    });
    return { release: app.release, url: app.url, domain: app.domain, address: app.url.pipe(Output.map((url) => url!)) };
  }),
);
