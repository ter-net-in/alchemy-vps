import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { Connection, type SshTarget } from "../connection.ts";
import type { OldSite, TakeOverCommand, TakeOverView } from "../protocol.ts";
import { name, operate } from "./apps.ts";
import { bundlePath } from "./init.ts";
import { BUN } from "./server-files.ts";
import { remote } from "./ssh.ts";
import { confirm, Stop } from "./terminal.ts";

/** Runs hostd's own code on the server as root. A deploy key cannot do this. */
async function onServer(target: SshTarget, command: TakeOverCommand): Promise<{ view?: TakeOverView; found?: OldSite }> {
  const hash = createHash("sha256").update(readFileSync(bundlePath)).digest("hex");
  // Another version of hostd may not know this command, and would start as a second server.
  const script = `[ "$(id -u)" = 0 ] && R= || R="sudo -n"; $R true 2>/dev/null || { echo "take-over needs an account that is root or may use sudo without a password" >&2; exit 1; }
[ "$($R sha256sum /opt/avps/hostd.js 2>/dev/null | cut -d" " -f1)" = ${hash} ] || { echo "hostd on this server is missing or has another version. Run \\\`alchemy-vps init\\\` first." >&2; exit 1; }
exec $R /opt/avps/bun-${BUN} /opt/avps/hostd.js take-over`;
  const text = await remote(target, `sh -c '${script.replaceAll("'", `'\\''`)}'`, JSON.stringify(command)).catch((e: Error) => { throw new Stop(e.message); });
  const answer = JSON.parse(text.trim().split("\n").at(-1)!) as { error?: string; view?: TakeOverView; found?: OldSite };
  if (answer.error) throw new Stop(`Nothing was changed: ${answer.error}.`.replace(/\.\.$/, "."));
  return answer;
}
const indented = (text: string) => text.replace(/^/gm, "    ").replaceAll("\t", "  ");
const ask = async (yes: boolean, question: string) => { if (!yes && !(await confirm(question))) throw new Stop("Nothing was changed."); };

export async function takeOver(target: SshTarget, domain: string, o: { action: "start" | "undo" | "finish"; leave: string[]; oldData: boolean; yes: boolean }) {
  if (!existsSync(bundlePath)) throw new Stop("dist/hostd.js is missing. Run `bun run build` first.");
  const { view, found } = await onServer(target, { action: o.action === "start" ? "look" : "view", domain, leave: o.leave });
  if (o.action === "undo") return undo(target, domain, view, o.oldData, o.yes);
  if (o.action === "finish") return finish(target, domain, view, o.yes);
  if (view?.state === "waiting") return console.log(`${domain} is already handed over, and still runs in its old container. The next deploy of an app with this domain moves it.`);
  if (view?.state === "preparing") {
    await ask(o.yes, `An earlier take-over of ${domain} was interrupted. Finish it?`);
    await onServer(target, { action: "prepare", domain });
    return console.log(`Done. ${domain} is handed over, and still runs in its old container.`);
  }
  if (view) throw new Stop(`${domain} was already moved${view.ref ? ` to ${name(view.ref)}` : ""}.`);

  const site = found!;
  console.log(`${domain} today\n  container  ${site.container}\n  data       ${site.volumes.map((v) => `${v.path} (Docker volume ${v.volume})`).join(", ") || "none"}\n  settings   ${site.env.join(", ") || "none"}\n  Caddy      ${site.file}\n${indented(site.block)}\n`);
  console.log(`Your app needs:
  domain: "${domain}", port: ${site.port}${site.volumes.length ? `,\n  volumes: [${site.volumes.map((v, i) => `{ name: "${i ? `data-${i + 1}` : "data"}", path: "${v.path}" }`).join(", ")}]` : ""}
  and the settings listed above, in env.\n`);
  if (site.extras.length) console.log(`Not taken along: ${site.extras.join(", ")}. Our route only passes requests on, so the app has to do this itself, or do without.\n`);
  console.log(`take-over will now replace this block by one import line with the same content. Nothing moves yet.
The first deploy of an app with this domain does the move: maintenance page, stop the old container,${site.volumes.length ? " copy its data," : ""}
start the app, check it, open. If something fails, the old container comes back.\n`);
  await ask(o.yes, "Hand it over?");
  await onServer(target, { action: "prepare", domain, leave: o.leave });
  console.log(`Done. ${domain} still runs in ${site.container}.\n\n1. Turn off what deploys the old container today.\n2. Run \`alchemy deploy\`.\n\nTo go back, before or after that: alchemy-vps take-over ${target.destination} ${domain} --undo`);
}

async function undo(target: SshTarget, domain: string, view: TakeOverView | undefined, oldData: boolean, yes: boolean) {
  if (!view) throw new Stop(`${domain} was not handed over. There is nothing to undo.`);
  if (view.state === "finishing") throw new Stop("The old site was already cleaned up. There is nothing to go back to.");
  if (view.state === "moved") {
    const ref = view.ref!;
    console.log(`${domain} goes back from ${name(ref)} to its old container, ${view.container}. The site is down for a moment.\n`);
    if (view.volumes!.length) console.log(oldData
      ? "The old container continues with its data from before the move. Everything that changed since then stays in the app's volume, but the site no longer shows it.\n"
      : "The current data goes back with it. If the new version changed the structure of its data, the old one may not understand it. If it does not start, the app stays where it is.\n");
    await ask(yes, "Go back?");
    const connection = new Connection(target);
    try {
      const op = await operate(connection, ref, "/apps/return", { oldData });
      if (op.phase !== "deleted") throw new Stop(`Going back failed, so ${name(ref)} is still in place: ${op.error}`);
      if (view.volumes!.length && !oldData) console.log(`The data from before the move is kept on the server in /var/lib/avps/returned/${op.id}. Delete it when you no longer need it.`);
    } finally { connection.close(); }
  } else await ask(yes, `Put the block of ${domain} back in ${view.file}?`);
  await onServer(target, { action: "restore", domain });
  console.log(`Done: ${domain} runs in its old container, and its block is back in ${view.file}.`);
}

async function finish(target: SshTarget, domain: string, view: TakeOverView | undefined, yes: boolean) {
  if (!view) throw new Stop(`${domain} was not handed over, or this was done already.`);
  if (view.state !== "moved" && view.state !== "finishing") throw new Stop(`${domain} has not moved yet.`);
  console.log(`This removes the last line about the old site from ${view.file}. After that, --undo is no longer possible.\n`);
  await ask(yes, "Finish?");
  await onServer(target, { action: "finish", domain });
  console.log(`Done. The old container and its data are still there, stopped. To delete them for good, run this on the server:\n\n  docker rm ${view.container}${view.volumes!.map((v) => `\n  docker volume rm ${v}`).join("")}`);
}
