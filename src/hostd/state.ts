// Alchemy's own HTTP state API (its `HttpStateApi`), with every write under a lease.
import type { HeldLease } from "../protocol.ts";
import { db } from "./db.ts";
import { requireStage, visible } from "./grants.ts";
import { step } from "./failpoints.ts";
import { underLease } from "./leases.ts";
import { checkOwner, freeIfEmpty } from "./stack-names.ts";

export const STATE_API_VERSION = 5;

const none = () => new Response(null, { status: 204 });

const json = (value: string | undefined) =>
  new Response(value ?? "null", { headers: { "content-type": "application/json" } });

const stagesOf = (stack: string) =>
  (
    db.query("SELECT stage FROM state WHERE stack=?1 UNION SELECT stage FROM outputs WHERE stack=?1").all(stack) as {
      stage: string;
    }[]
  ).map((r) => r.stage);

export function stateApi(
  method: string,
  url: URL,
  held: readonly HeldLease[],
  body: string,
  project: string | null,
): Response | Promise<Response> {
  const [, , stacks, ...rest] = url.pathname.split("/").map(decodeURIComponent);
  if (stacks !== "stacks") return new Response(null, { status: 404 });
  const [stack, , stage, kind, encoded] = rest;
  if (!stack) {
    const rows = db.query("SELECT stack,stage FROM state UNION SELECT stack,stage FROM outputs").all() as {
      stack: string;
      stage: string;
    }[];
    return Response.json([...new Set(rows.filter(visible()).map((r) => r.stack))]);
  }

  if (rest.length === 1 && method === "DELETE") {
    const only = url.searchParams.get("stage");
    return step("delete-stage", () =>
      db
        .transaction(() => {
          // Deleting a whole stack needs the lease of every one of its stages.
          for (const s of only !== null ? [only] : stagesOf(stack))
            underLease(held, stack, s, () => {
              db.query("DELETE FROM state WHERE stack=? AND stage=?").run(stack, s);
              db.query("DELETE FROM outputs WHERE stack=? AND stage=?").run(stack, s);
              freeIfEmpty(stack, s);
            });
          return none();
        })
        .immediate(),
    );
  }
  if (rest.length === 2) {
    const can = visible();
    return Response.json(stagesOf(stack).filter((stage) => can({ stack, stage })));
  }
  if (!stage) return new Response(null, { status: 404 });
  requireStage({ stack, stage });
  // Another project may read: a stack can refer to the outputs of another one. Every change checks the owner again.
  if (method !== "GET" || !project) checkOwner(stack, stage, project);

  const put = (write: () => void) =>
    step("write-state", () => {
      underLease(held, stack, stage, write);
      return json(body);
    });

  if (kind === "output") {
    if (method === "GET")
      return json(
        (db.query("SELECT value FROM outputs WHERE stack=? AND stage=?").get(stack, stage) as { value: string } | null)
          ?.value,
      );
    if (method !== "PUT") return new Response(null, { status: 405 });
    return put(() => db.query("INSERT OR REPLACE INTO outputs VALUES (?,?,?)").run(stack, stage, body));
  }

  const all = () =>
    db.query("SELECT fqn, value FROM state WHERE stack=? AND stage=? ORDER BY fqn").all(stack, stage) as {
      fqn: string;
      value: string;
    }[];

  if (kind === "replaced-resources")
    return Response.json(
      all()
        .map((r) => JSON.parse(r.value))
        .filter((r) => r.status === "replaced"),
    );
  if (kind !== "resources") return new Response(null, { status: 404 });
  if (!encoded) return Response.json(all().map((r) => r.fqn));

  const fqn = decodeURIComponent(encoded); // Alchemy's client encodes it twice
  if (method === "GET")
    return json(
      (
        db.query("SELECT value FROM state WHERE stack=? AND stage=? AND fqn=?").get(stack, stage, fqn) as {
          value: string;
        } | null
      )?.value,
    );
  if (method === "PUT")
    return put(() => db.query("INSERT OR REPLACE INTO state VALUES (?,?,?,?)").run(stack, stage, fqn, body));
  if (method === "DELETE") {
    underLease(held, stack, stage, () =>
      db.query("DELETE FROM state WHERE stack=? AND stage=? AND fqn=?").run(stack, stage, fqn),
    );
    return none();
  }
  return new Response(null, { status: 405 });
}
