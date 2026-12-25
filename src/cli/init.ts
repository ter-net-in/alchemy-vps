import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Connection, type SshTarget } from "../connection.ts";
import { lastMessage } from "../messages.ts";
import type { Identity } from "../protocol.ts";
import {
  BUILD_SLICE,
  BUN,
  BUN_PACKAGES,
  CADDY,
  CHECK_PORT,
  hostdUnit,
  IMPORT,
  installScript,
  PROBE,
  type Machine,
} from "./server-files.ts";
import { prepareBlank } from "./blank.ts";
import { withHostKey, remote } from "./ssh.ts";
import { confirm, Stop } from "./terminal.ts";

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

const atLeast = (version: string, major: number, minor: number) => {
  const [a = 0, b = 0] = version.replace(/^v/, "").split(".").map(Number);
  return a > major || (a === major && b >= minor);
};

type Facts = Record<string, string>;

async function probe(target: SshTarget): Promise<Facts> {
  const read = async () =>
    Object.fromEntries(
      (await remote(target, "bash -s", PROBE))
        .split("\n")
        .filter((l) => l.includes("="))
        .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).trimEnd()]),
    );

  return withHostKey(target, read);
}

/** Reasons not to touch this server. */
function problems(f: Facts, hostCaddy: boolean): string[] {
  const found: string[] = [];

  const no = (when: boolean, why: string) => {
    if (when) found.push(why);
  };

  no(f.systemd !== "yes", "it does not run systemd");
  no(!(f.machine! in BUN_PACKAGES), `its processor type (${f.machine}) is not supported`);
  no(!!f.missing, `these commands are missing: ${f.missing}`);
  no(
    /allowstreamlocalforwarding (no|remote)|disableforwarding yes/.test(f.forwarding ?? ""),
    "its SSH server does not allow socket forwarding (AllowStreamLocalForwarding)",
  );
  no(!f.docker, "Docker is not installed or not running");
  no(!!f.docker && !atLeast(f.docker, 28, 0), `Docker ${f.docker} is too old; 28 or newer is needed`);
  no(
    !!f.dockerRoot && f.dockerRoot !== "/var/lib/docker",
    `Docker keeps its data in ${f.dockerRoot}; only /var/lib/docker is supported`,
  );
  if (f.caddyContainers && f.caddyActive !== "active")
    found.push(
      `Caddy seems to run in a container (${f.caddyContainers.trim()}) with its own network; it has to use the server's network (network_mode: host)`,
    );
  else if (f.caddyContainer && !f.caddyFile)
    found.push(
      `the Caddyfile of the container ${f.caddyContainer} is not a file on this server; mount it at /etc/caddy/Caddyfile`,
    );
  else if (!f.caddyContainer && !f.caddy && !hostCaddy) {
    // init starts one. It must not get in the way of what is there.
    const others = (f.webUsers ?? "").trim();
    no(
      !!others,
      `the ports of Caddy (80, 443 or 2019) are used by ${others.split(" ").join(" and ")}. alchemy-vps works with Caddy only`,
    );
    const stopped = f.stopped?.trim();
    if (stopped)
      found.push(
        `Caddy seems to belong in a container that does not run now (${stopped}). Start it, or remove it to let init start a new one`,
      );
    else
      no(
        f.caddyfileThere === "yes",
        "there is a Caddyfile in /etc/caddy, but no Caddy runs. Start your Caddy, or move that file away to begin with an empty one",
      );
  } else {
    no(!f.caddy, "Caddy is not installed. Without --host-caddy, init starts one in a container");
    no(
      !f.caddyContainer && !!f.caddy && !hostCaddy,
      "Caddy is installed on the server itself. alchemy-vps expects it in a container. To use this one as it is, add --host-caddy",
    );
    no(
      !!f.caddyContainer && hostCaddy,
      `Caddy runs in the container ${f.caddyContainer}, so --host-caddy does not fit`,
    );
    no(
      !!f.caddy && f.caddyActive !== "active",
      `Caddy is installed, but its service is not running (it is "${f.caddyActive}"). \`journalctl -u caddy\` says why`,
    );
    no(!!f.caddy && !atLeast(f.caddy, 2, 8), `Caddy ${f.caddy} is too old; 2.8 or newer is needed`);
    if (f.caddyActive === "active") {
      no(/--resume/.test(f.caddyStart!), "Caddy starts with --resume, so it ignores its Caddyfile");
      no(
        !/--config \/etc\/caddy\/Caddyfile( |$)/.test(f.caddyStart!),
        "Caddy does not start from /etc/caddy/Caddyfile",
      );
      no(
        f.caddySame === "no",
        `Caddy still reads an older ${f.caddyFile}, because that file was replaced after its container started. Restart ${f.caddyContainer} first`,
      );
      no(!!f.adaptError, `its Caddyfile has an error: ${lastMessage(f.adaptError ?? "")}`);
      no(
        !f.adaptError && differs(f.adapted!, f.running!),
        `Caddy runs with other settings than its Caddyfile gives. Every release makes Caddy load that file, so your sites could change. Either the file was edited and not loaded yet, or it uses variables that are set in an unusual way. Run \`caddy reload\` as you always do, and check your sites`,
      );
      let admin: { disabled?: boolean; listen?: string } | undefined;
      try {
        admin = JSON.parse(f.adapted || "{}").admin;
      } catch {
        /* the error above says it */
      }
      no(
        admin?.disabled === true || (!!admin?.listen && !/^(localhost|127\.0\.0\.1):2019$/.test(admin.listen)),
        "Caddy's admin interface is off or moved; hostd needs it on localhost:2019",
      );
      if (f.caddyContainer && f.caddyFolder !== ROUTES_FOLDER) found.push(needsFolder(f));
    }
  }
  no(!!f.portUsers && (f.portUsers !== "caddy" || f.imported === "0"), `port ${CHECK_PORT} is used by ${f.portUsers}`);
  return found;
}

/** Also false when Caddy did not say what it runs with: another problem explains that. */
function differs(adapted: string, running: string): boolean {
  const sorted = (text: string) =>
    JSON.stringify(JSON.parse(text), (_k, v) =>
      v && typeof v === "object" && !Array.isArray(v)
        ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)))
        : v,
    );

  try {
    return sorted(adapted) !== sorted(running);
  } catch {
    return false;
  }
}

const ROUTES_FOLDER = "/etc/caddy/avps";

/** We do not edit somebody's Compose file, and only the owner can say when all sites may be away. */
const needsFolder = (
  f: Facts,
) => `Caddy runs in the container ${f.caddyContainer}, which cannot see our routes yet. Add this to ${f.composeService ? `the service "${f.composeService}" in ${f.compose}` : "it"}:

      ${f.caddyRestart === "always" ? "" : "restart: always   # comes back after a crash of Docker, too\n      "}volumes:
        - ${ROUTES_FOLDER}:${ROUTES_FOLDER}:ro   # next to the ones that are there

    Then ${f.composeService ? `run \`docker compose up -d ${f.composeService}\` in ${f.compose!.split(",")[0]!.replace(/\/[^/]*$/, "")}` : "start it again"}, and run init again. All sites of this Caddy are away for a few seconds while it restarts.`;

/** Does one of the owner's sites pass requests on without `stream_close_delay`? */
function losesWebSockets(adapted: string): boolean {
  let found = false;
  JSON.parse(adapted, (_key, value) => {
    if (value?.handler === "reverse_proxy" && !value.stream_close_delay) found = true;
    return value;
  });
  return found;
}

export const bundlePath = fileURLToPath(new URL("../../dist/hostd.js", import.meta.url));

export async function init(
  target: SshTarget,
  { yes, hostCaddy, blank }: { yes: boolean; hostCaddy: boolean; blank?: boolean },
) {
  if (!existsSync(bundlePath)) throw new Stop("dist/hostd.js is missing. Run `bun run build` first.");
  const bundle = readFileSync(bundlePath, "utf8");
  console.log(`Looking at ${target.destination}. Nothing is changed yet.\n`);
  if (blank && hostCaddy) throw new Stop("Choose either --blank or --host-caddy.");
  const setup = blank ? await prepareBlank(target, yes) : undefined;
  const f = await probe(target);
  if (setup) {
    if (f.user !== "root") throw new Stop("The administrator connection must be root.");
    if (setup.finish) f.caddyfileThere = "no"; // checked against our exact starter file by prepareBlank
    f.groups = await remote(target, "id -Gn deploy", "");
  }
  if (f.root !== "yes") throw new Stop("init needs an account that is root or may use sudo without a password.");
  console.log(
    `  ${f.os}, ${f.machine}\n  Docker ${f.docker || "not found"}\n  Caddy ${f.caddy || "not found"}${f.caddyContainer ? `, in the container ${f.caddyContainer}` : ""}\n`,
  );
  const settings = f.config
    ? (JSON.parse(f.config) as { serverId: string; caddy?: { container: string; file: string } })
    : undefined;
  // The choice was made the first time.
  const onHost = hostCaddy || (!!settings && !settings.caddy && !f.caddyContainer);
  const found = problems(f, onHost);
  if (found.length)
    throw new Stop(
      `This server is not supported yet:\n${found.map((p) => `  - ${p}`).join("\n")}\nNothing was changed.`,
    );

  const fresh = !f.caddyContainer && !onHost;
  const outdated = !!f.caddyOurs && f.caddyOurs !== CADDY.version;
  const caddy = fresh
    ? { container: CADDY.container, file: "/etc/caddy/Caddyfile" }
    : f.caddyContainer
      ? { container: f.caddyContainer, file: f.caddyFile! }
      : undefined;
  const existing = settings?.serverId;
  if (existing !== undefined && !/^\w{1,40}$/.test(existing))
    throw new Stop("/etc/avps/config.json on this server has a serverId that init did not write."); // it is printed as code to copy
  const serverId = existing ?? `vps_${randomBytes(4).toString("hex")}`;
  const user = setup ? "deploy" : f.user!;
  const inGroup = (group: string) => f.groups!.trim().split(" ").includes(group);
  const changes = [
    fresh &&
      `start Caddy ${CADDY.version} in the container ${CADDY.container}. It uses ports 80 and 443, and /etc/caddy for its Caddyfile`,
    outdated &&
      `replace Caddy ${f.caddyOurs} by ${CADDY.version} in the container ${CADDY.container}. All sites are away for a moment`,
    f.bun !== "yes" && `install Bun ${BUN} in /opt/avps, for hostd only (about 100 MB, from registry.npmjs.org)`,
    f.hostd !== sha256(bundle) && `${f.hostd ? "update" : "install"} hostd in /opt/avps`,
    (f.unit !== sha256(hostdUnit(!caddy)) || f.hostdActive !== "active") &&
      "run hostd as a system service (avps-hostd). It runs as root, because it controls Docker and Caddy",
    f.slice !== sha256(BUILD_SLICE) && "add low-priority limits for image builds (avpsbuild.slice)",
    !existing && "create /etc/avps for its settings and /var/lib/avps for its data",
    settings &&
      JSON.stringify(settings.caddy) !== JSON.stringify(caddy) &&
      `tell hostd that Caddy now runs ${caddy ? `in the container ${caddy.container}` : "on the server itself"}`,
    user !== "root" &&
      !inGroup("avps") &&
      `create the group "avps" and add ${user} to it. Members can deploy; they do not get root or Docker access`,
    f.caddyRestart !== "always" && onHost && "let systemd restart Caddy if it crashes",
    !fresh &&
      f.imported === "0" &&
      `add one line to ${f.caddyFile ?? "/etc/caddy/Caddyfile"}: ${IMPORT}\n    (your file is kept as Caddyfile.before-avps; Caddy reloads once, which can close open WebSockets)`,
  ].filter((c) => typeof c === "string");

  if (!f.buildx)
    console.log(
      "Note: Docker's buildx plugin is missing, so this server cannot build Dockerfiles. Prebuilt images work. To add it: apt install docker-buildx-plugin\n",
    );
  if (changes.length === 0) console.log("Everything is in place already.");
  else {
    console.log(
      `init will:\n${changes.map((c) => `  - ${c}`).join("\n")}\n\nYour sites, containers and firewall stay as they are.`,
    );
    if (inGroup("docker"))
      console.log(
        `\nNote: ${user} is in the group "docker", which is as powerful as root. Deploying does not need it.`,
      );
    if (f.caddyContainer && f.caddyRestart !== "always")
      console.log(
        `\nNote: give ${f.caddyContainer} the restart policy "always". With "${f.caddyRestart}", a crash of Docker itself leaves Caddy down, and with it every site.`,
      );
    if (!fresh && f.imported === "0" && losesWebSockets(f.adapted!))
      console.log(
        "\nTip: every release reloads Caddy, which closes open WebSockets on your other sites. Adding `stream_close_delay 5m` to their reverse_proxy blocks prevents that. init does not change your sites.",
      );
    console.log("");
    if (!setup?.finish && !yes && !(await confirm("Make these changes?"))) throw new Stop("Nothing was changed.");
    const script = installScript({
      machine: f.machine as Machine,
      serverId,
      bundle,
      user,
      caddy,
      startCaddy: fresh || outdated,
    });
    await remote(
      target,
      f.user === "root" ? "bash -s" : "sudo -n bash -s",
      setup ? `{\n${script}\n} </dev/null\n` : script,
    ).catch((e: Error) => {
      const why = lastMessage(e.message);
      throw new Stop(
        why === "the import line does not fit"
          ? `Your Caddyfile does not accept our import line. Nothing was changed.\nThis happens when it holds one site without curly braces: put { } around that site and run init again.`
          : `init stopped: ${why}\nYou can run it again.`,
      );
    });
  }

  // The real proof: reach hostd the way a deploy does.
  const connection = new Connection(setup?.deploy ?? target);
  try {
    let identity: Identity | undefined;
    for (let i = 0; !identity; i++) {
      try {
        identity = await connection.call<Identity>("GET", "/identity");
      } catch (e) {
        if (i >= 5) throw e;
        connection.close();
        await new Promise((ok) => setTimeout(ok, 1000));
      }
    }
    if (identity.serverId !== serverId) throw new Error(`hostd says it is ${identity.serverId}, expected ${serverId}`);
    if (setup) {
      await setup.finish?.();
      console.log(`\nUse ${setup.deploy.destination} for deployments from now on.`);
    }
    const ssh =
      setup && (target.port || target.identityFile || target.knownHostsFile)
        ? setup.deploy
        : connection.target.destination;
    console.log(
      `\nhostd ${identity.version} answers. In your alchemy.run.ts:\n\n  const box = Vps.host({ ssh: ${JSON.stringify(ssh)}, serverId: "${serverId}" });\n`,
    );
  } finally {
    connection.close();
  }
}
