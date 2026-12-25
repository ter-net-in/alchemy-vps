// The test image for logs. All input here is made up.
import { writeSync } from "node:fs";

const { APP, VERSION, TOKEN, SECRET } = process.env;
const secret = TOKEN ?? SECRET!;

const write = (fd: number, data: Uint8Array) => {
  for (let at = 0; at < data.length;) at += writeSync(fd, data, at);
};

console.log(`starting ${APP} ${VERSION}`);

if (VERSION!.startsWith("bad")) {
  if (VERSION === "bad-big") write(2, Buffer.from("discard this prefix\n" + ("w".repeat(1023) + "\n").repeat(400)));
  write(2, Buffer.from(`error ${VERSION} \x1b]0;title\x07 ${secret}\nlast bytes ${VERSION}`));
  if (VERSION !== "bad-health") process.exit(1);
}

Bun.serve({
  port: 3000,

  async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === "/stdout" || path === "/stderr") write(path === "/stderr" ? 2 : 1, await req.bytes());
    if (path === "/flood") {
      const block = Buffer.from("x".repeat(16_383) + "\n");
      for (let i = 0; i < 8192; i++) write(1, block);
    }
    return new Response(`${APP} ${VERSION}`, {
      headers: { "x-app": APP!, "x-version": VERSION! },
      status: VERSION === "bad-health" ? 500 : 200,
    });
  },
});
