// Another project that reads the outputs of the test stack.
import * as Alchemy from "alchemy";
import * as Output from "alchemy/Output";
import * as Effect from "effect/Effect";
import * as Vps from "../../src/index.ts";

const env = process.env;

const box = Vps.host({
  ssh: { destination: env.SERVER!, identityFile: env.SSH_KEY, knownHostsFile: env.KNOWN_HOSTS },
  serverId: env.SERVER_ID!,
  project: env.PROJECT,
});

export default Alchemy.Stack(
  "Frontend",
  { providers: box.providers(), state: box.state() },
  Effect.gen(function* () {
    const backend = yield* Output.stackRef<{ url: string }>("Test", { stage: env.REFERS_TO! });
    return { backend: backend.pipe(Output.map((b) => b.url)) };
  }),
);
