// Independent record of when Docker started and ended each app container. The tests use it to prove
// that two versions of one app never ran at the same time.
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, writeSync } from "node:fs";
const out = "/var/lib/avps-witness.jsonl";
/** Flushed at once, so a power cut cannot lose or damage what was seen. */
function record(line: unknown) {
  const fd = openSync(out, "a");
  writeSync(fd, JSON.stringify(line) + "\n");
  fsyncSync(fd);
  closeSync(fd);
}
const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
const bootedAt = readFileSync("/proc/stat", "utf8").match(/btime (\d+)/)![1]!;
// Docker replays its recent events. Skip those from before the last reset: they belong to another test.
const reset = existsSync("/var/lib/avps-reset-at") ? readFileSync("/var/lib/avps-reset-at", "utf8").trim() : "0";
const since = Number(reset) > Number(bootedAt) ? reset : bootedAt;
record({ boot });
const p = Bun.spawn(["docker", "events", "--since", since, "--filter", "type=container", "--filter", "label=avps.app", "--format", "{{json .}}"], { stdout: "pipe" });
let rest = "";
for await (const chunk of p.stdout.pipeThrough(new TextDecoderStream())) {
  const lines = (rest + chunk).split("\n");
  rest = lines.pop()!;
  for (const line of lines) {
    const e = JSON.parse(line);
    if (e.Action === "start" || e.Action === "die")
      record({ boot, at: e.timeNano, action: e.Action, app: e.Actor.Attributes["avps.app"], op: e.Actor.Attributes["avps.op"] });
  }
}
process.exit(1);
