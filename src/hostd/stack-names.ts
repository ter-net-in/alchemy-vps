import { validProject, type StackOwner } from "../protocol.ts";
import { db, SETTLED } from "./db.ts";
import { requireStage } from "./grants.ts";
import { Refused } from "./util.ts";

export function checkProject(project: unknown): asserts project is string {
  if (!validProject(project)) throw new Refused(400, "Give the project a short public name such as notes-web.");
}

export function checkNames(stack: string, stage: string) {
  if (
    [stack, stage].some(
      (n) => typeof n !== "string" || !n || n.length > 200 || n === "." || n === ".." || /[\p{C}\p{Zl}\p{Zp}]/u.test(n),
    )
  )
    throw new Refused(400, "Give both the stack and stage ordinary names of up to 200 characters.");
}

export function ownerOf(stack: string, stage: string) {
  checkNames(stack, stage);
  return db.query("SELECT * FROM stack_owners WHERE stack=? AND stage=?").get(stack, stage) as StackOwner | null;
}

/** Check before reading a stage, taking its lease or writing under it. A missing project means an old client. */
export function checkOwner(stack: string, stage: string, project: string | null) {
  requireStage({ stack, stage });
  if (project !== null) checkProject(project);
  const owner = ownerOf(stack, stage);
  if (owner && owner.project !== project) {
    const who = project
      ? `This project is ${project}. If it is the same project, for example with another Git remote, set project: "${owner.project}" in Vps.host and commit that.`
      : "Update your alchemy-vps package so it identifies your project.";
    throw new Refused(
      409,
      `${stack}/${stage} belongs to project ${owner.project} since ${owner.since}. ${who} Otherwise choose another stack or stage, or use \`alchemy-vps stacks <server> --stack S --stage T --to PROJECT\` to hand it over.`,
    );
  }
  return owner;
}

/** Part of the first write, never a side effect of planning or taking a lease. */
export function claim(stack: string, stage: string, project: string | null, registration: number) {
  if (!checkOwner(stack, stage, project) && project)
    db.query("INSERT INTO stack_owners VALUES (?,?,?,?,?)").run(
      stack,
      stage,
      project,
      new Date().toISOString(),
      registration,
    );
}

// Add one SELECT here per resource. Keep data even after destroy. Finished operations alone are just history.
const contents = [
  "SELECT 1 FROM state WHERE stack=? AND stage=?",
  "SELECT 1 FROM outputs WHERE stack=? AND stage=?",
  `SELECT 1 FROM ops WHERE stack=? AND stage=? AND phase NOT IN ${SETTLED}`,
  "SELECT 1 FROM apps JOIN ops ON ops.id=apps.current WHERE stack=? AND stage=?",
  "SELECT 1 FROM jobs JOIN ops ON ops.id=jobs.current WHERE stack=? AND stage=?",
  "SELECT 1 FROM databases WHERE stack=? AND stage=?",
  "SELECT 1 FROM static_sites JOIN ops ON ops.id=static_sites.current WHERE stack=? AND stage=?",
  "SELECT 1 FROM volumes JOIN ops ON ops.id=volumes.created_by WHERE stack=? AND stage=?",
  "SELECT 1 FROM takeovers JOIN ops ON ops.app=takeovers.app WHERE stack=? AND stage=?",
];

/** Call in the transaction that removes a stage or the last piece of kept data. */
export function freeIfEmpty(stack: string, stage: string) {
  if (!contents.some((sql) => db.query(sql).get(stack, stage)))
    db.query("DELETE FROM stack_owners WHERE stack=? AND stage=?").run(stack, stage);
}
