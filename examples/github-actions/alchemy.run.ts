import * as Alchemy from "alchemy";
import * as Vps from "@ternetin/alchemy-vps";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";

const box = Vps.host({
  ssh: process.env.VPS_SSH ?? "deploy@example.com", // CI has its own user
  serverId: "vps_00000000", // printed by `alchemy-vps init`
});

export default Alchemy.Stack(
  "Hello",
  { providers: box.providers(), state: box.state() },
  Effect.gen(function* () {
    const web = yield* Vps.App("web", {
      source: { context: "." }, // built on the server
      domain: "hello.example.com",
      port: 3000,
      health: "/health",
      strategy: "replace",
      volumes: [{ name: "data", path: "/data", sqlite: ["hello.sqlite"] }],
      env: { TOKEN: yield* Config.Redacted("GREETING_TOKEN") },
    });
    return { url: web.url };
  }),
);
