// Independent record of when each app container started and ended. The tests use it to prove that two versions of
// one app never ran at the same time. It reads systemd's log, not Docker's events: each container is a systemd
// scope, and a killed Docker forgets events it had not sent yet, which gives false alarms and could hide an overlap.
import { closeSync, existsSync, fsyncSync, openSync, readdirSync, readFileSync, watch, writeSync } from "node:fs";
const out = "/var/lib/avps-witness.jsonl";

/** Flushed at once, so a power cut cannot lose or damage what was seen. */
function record(line: unknown) {
  const fd = openSync(out, "a");
  writeSync(fd, JSON.stringify(line) + "\n");
  fsyncSync(fd);
  closeSync(fd);
}

// systemd's fixed message ids: "started", "ended", "ended with an error".
const STARTED = "39f53479d3a045ac8e11786248231fbf";
const ENDED = ["7ad2d189f7e94e70a38c781354912448", "d9b373ed55a64feb8242e02dbe79a49c"];
/** Written when the log service itself starts. If that happens while containers run, messages from that moment are missing. */
const LOG_STARTED = "f77379a8490b408bbe5f6940505a777b";
const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();

// Skip what happened before the last reset: it belongs to another test. Counted from when the machine started, because
// some tests change the clock. After a reboot, everything in this boot is newer than the reset.
const [resetBoot, resetUptime] = existsSync("/var/lib/avps-reset-uptime")
  ? readFileSync("/var/lib/avps-reset-uptime", "utf8").trim().split(" ")
  : [];

const reset = resetBoot === boot ? Number(resetUptime) * 1e6 : 0;

// Which app a container belongs to, from Docker's own files: that also works while Docker is down. Read as soon as the
// container is created, because one that crashes at once can be gone before its start shows up in the log.
const containers = "/var/lib/docker/containers";
type Name = { app?: string; op?: string };
const names = new Map<string, Name>();

function learn(id: string): Name | undefined {
  if (!names.has(id))
    try {
      const labels = JSON.parse(readFileSync(`${containers}/${id}/config.v2.json`, "utf8")).Config.Labels ?? {};
      names.set(id, { app: labels["avps.app"], op: labels["avps.op"] });
    } catch {}
  return names.get(id);
}

async function created(id: string) {
  for (let i = 0; i < 200 && !learn(id) && existsSync(`${containers}/${id}`); i++) await Bun.sleep(5);
}

watch(containers, (_, id) => {
  if (id) void created(id);
});

for (const id of readdirSync(containers)) learn(id);

// A restarted witness reads the whole boot again, also about containers that are gone.
if (existsSync(out))
  for (const line of readFileSync(out, "utf8").replaceAll("\0", "").split("\n").filter(Boolean)) {
    const { id, app, op } = JSON.parse(line);
    if (id && app) names.set(id, { app, op });
  }

// Containers that a test itself replaced before the witness ran.
if (existsSync("/var/lib/avps-no-apps"))
  for (const id of readFileSync("/var/lib/avps-no-apps", "utf8").split("\n")) names.set(id, {});

record({ boot });
const match = [STARTED, ...ENDED].map((id) => `MESSAGE_ID=${id}`);

const p = Bun.spawn(
  [
    "journalctl",
    "--boot",
    "--follow",
    "--lines=all",
    "--output=json",
    "_PID=1",
    ...match,
    "+",
    `MESSAGE_ID=${LOG_STARTED}`,
  ],
  { stdout: "pipe" },
);

let rest = "";
let containersSeen = false;

for await (const chunk of p.stdout.pipeThrough(new TextDecoderStream())) {
  const lines = (rest + chunk).split("\n");
  rest = lines.pop()!;
  for (const line of lines) {
    const e = JSON.parse(line);
    if (e.MESSAGE_ID === LOG_STARTED) {
      if (containersSeen && Number(e.__MONOTONIC_TIMESTAMP) >= reset)
        record({ boot, at: Number(e.__REALTIME_TIMESTAMP), action: "gap", id: "log" });
      continue;
    }
    const id = /^docker-([0-9a-f]{64})\.scope$/.exec(e.UNIT ?? "")?.[1];
    const at = Number(e.__REALTIME_TIMESTAMP);
    if (id) containersSeen = true;
    if (!id || Number(e.__MONOTONIC_TIMESTAMP) < reset) continue;
    if (e.MESSAGE_ID === STARTED && e.JOB_RESULT !== "done") continue;
    const name = learn(id);
    if (name && !name.app) continue; // not an app
    // A container it cannot name is recorded too, and fails the test: it must not hide an overlap.
    record({ boot, at, action: e.MESSAGE_ID === STARTED ? "start" : "die", id, ...name });
  }
}

process.exit(1);
