import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as Vps from "../../src/index.ts";

const env = process.env;

const box = Vps.host({
  ssh: { destination: env.SERVER!, identityFile: env.SSH_KEY, knownHostsFile: env.KNOWN_HOSTS },
  serverId: env.SERVER_ID!,
});

export default Alchemy.Stack(
  "Static",
  { providers: box.providers(), state: box.state() },
  Effect.gen(function* () {
    const domain = env.DOMAIN!;
    const web = env.AS_APP
      ? yield* Vps.App("app", {
          domain,
          source: { image: env.IMAGE! },
          port: 3000,
          strategy: "replace",
          health: "/health",
          env: { APP: "app", VERSION: "app-v1", BEHAVIOR: "good" },
        })
      : yield* Vps.StaticSite("docs", { dir: env.DIR!, domain, spa: !!env.SPA, notFound: env.MISSING });
    return { url: web.url, release: web.release };
  }),
);
