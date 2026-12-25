import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { host, TestApp } from "./box.ts";

const env = process.env;
const box = host({ url: env.SERVER ?? "http://192.168.64.3:8791", serverId: env.SERVER_ID ?? "vps_test1", token: "test-token" });
// Only for the "two servers in one stack" test
const other = env.OTHER_SERVER ? host({ url: env.OTHER_SERVER, serverId: "vps_other", token: "test-token" }) : box;

export default Alchemy.Stack(
  "Lease",
  { providers: other.providers(), state: box.state() },
  Effect.gen(function* () {
    const app = yield* TestApp("api", { version: env.APP_VERSION ?? "v1", secret: Redacted.make("planted-secret-4242") });
    return { version: app.version };
  }),
);
