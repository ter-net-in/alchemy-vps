import { Connection, type SshTarget } from "../connection.ts";
import { validProject, type StackOwner } from "../protocol.ts";
import { stackOwners } from "./apps.ts";
import { confirm, Stop } from "./terminal.ts";

export async function stacks(
  target: SshTarget,
  options: { stack?: string; stage?: string; to?: string; yes: boolean },
) {
  const { stack, stage, to, yes } = options;
  const list = stack === undefined && stage === undefined && to === undefined;
  if (!list && (!stack || !stage || !validProject(to)))
    throw new Stop("To hand over a name, give --stack, --stage and --to with the new public project name.");

  const connection = new Connection(target);
  try {
    const owners = await stackOwners(connection);
    if (!owners) throw new Stop("This server cannot reserve stack names yet. Run `alchemy-vps init` again.");
    const line = (o: StackOwner) => `${o.stack}/${o.stage}  ${o.project}  since ${o.since}`;
    if (list) {
      if (!owners.length) console.log("No stack names registered yet.");
      for (const owner of owners) console.log(line(owner));
      return;
    }
    const owner = owners.find((o) => o.stack === stack && o.stage === stage);
    if (!owner) throw new Stop("This stack and stage are not registered. Check `alchemy-vps stacks`.");
    if (owner.project === to) throw new Stop("That project already owns this name.");
    console.log(
      `${line(owner)}\nHanding this name to ${to} gives it the existing state and data. Its next deploy can replace or delete apps.`,
    );
    if (!yes && !(await confirm("Hand it over?"))) throw new Stop("Nothing was changed.");
    await connection.call("POST", "/stacks/transfer", {
      stack,
      stage,
      from: owner.project,
      registration: owner.registration,
      to,
    });
    console.log(`${stack}/${stage} now belongs to ${to}.`);
  } finally {
    connection.close();
  }
}
