import { db } from "./db.ts";
import { requireStage, visible } from "./grants.ts";
import type { Stage } from "./grant-policy.ts";
import { step } from "./failpoints.ts";
import { acquire, release, underLease } from "./leases.ts";
import type { Handler } from "./requests.ts";
import { checkOwner, checkProject, ownerOf } from "./stack-names.ts";
import { Refused } from "./util.ts";

// The confirmation concerns exactly the registration the person saw. A handover never leaves a lease with its old owner.
function transfer(body: any, client: string) {
  const { stack, stage, from, registration, to } = body ?? {};
  requireStage({ stack, stage });
  checkProject(from);
  checkProject(to);
  if (!Number.isSafeInteger(registration) || registration < 1 || from === to)
    throw new Refused(400, "Give the current registration and a different project.");
  return db
    .transaction(() => {
      const owner = ownerOf(stack, stage);
      if (owner?.project === to) return; // the answer was lost
      if (owner?.project !== from || owner.registration !== registration)
        throw new Refused(409, "The registration changed. Run `alchemy-vps stacks` again.");
      const lease = { ...acquire(stack, stage, client, from), project: from };
      underLease([lease], stack, stage, () => {
        db.query("UPDATE stack_owners SET project=?, since=?, registration=? WHERE stack=? AND stage=?").run(
          to,
          new Date().toISOString(),
          lease.number,
          stack,
          stage,
        );
      });
      release(lease);
    })
    .immediate();
}

export const stacks: Handler = async ({ method, path, query, body, held, client, project }) => {
  switch (`${method} ${path}`) {
    case "GET /stacks":
      return Response.json(
        (db.query("SELECT * FROM stack_owners ORDER BY stack, stage").all() as Stage[]).filter(visible()),
      );
    case "GET /stacks/check":
      checkOwner(query.get("stack") ?? "", query.get("stage") ?? "", project);
      return Response.json({});
    case "POST /stacks/claim":
      await step("claim-stack", () => underLease(held, body?.stack, body?.stage, () => {}));
      return Response.json({});
    case "POST /stacks/transfer":
      await step("transfer-stack", () => transfer(body, client));
      return Response.json({});
  }
  return new Response(null, { status: 404 });
};
