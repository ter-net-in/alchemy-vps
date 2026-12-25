// Every way in which a connection to hostd can end must end the request too.  bun test/connection.ts; also under Node.
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Connection } from "../src/connection.ts";

const LIMIT = 1500,
  BIG = "x".repeat(3_000_000);

const head = (length: number | string) =>
  `HTTP/1.1 200 OK\r\ncontent-type: application/json\r\n${typeof length === "number" ? `content-length: ${length}` : length}\r\n\r\n`;

const reset = (s: Socket) => s.destroy();

const later = (f: () => void) => void setTimeout(f, 50);

// What the server does after it has read the request, and what must come of it.
type Case = { does: (s: Socket) => void; gives: RegExp | "answer"; abort?: number; size?: number };

const cases: Record<string, Case> = {
  answers: { does: (s) => s.end(head(4) + "true"), gives: "answer", size: 4 },
  "answers and resets": {
    does: (s) => {
      s.write(head(4) + "true");
      later(() => reset(s));
    },

    gives: "answer",
    size: 4,
  },
  "answers in chunks": {
    does: (s) => s.end(head("transfer-encoding: chunked") + "4\r\ntrue\r\n0\r\n\r\n"),
    gives: "answer",
    size: 4,
  },
  "gives a large answer": { does: (s) => s.end(head(BIG.length) + BIG), gives: "answer", size: BIG.length },
  "answers slowly": {
    does: (s) => {
      s.write(head(4) + "tr");
      setTimeout(() => s.end("ue"), 1100);
    },

    gives: "answer",
    size: 4,
  },
  "answers slowly, in chunks": {
    does: (s) => {
      s.write(head("transfer-encoding: chunked") + "2\r\ntr\r\n");
      setTimeout(() => s.end("2\r\nue\r\n0\r\n\r\n"), 1100);
    },

    gives: "answer",
    size: 4,
  },
  closes: { does: (s) => s.end(), gives: /./ },
  "closes later": { does: (s) => later(() => s.end()), gives: /./ },
  resets: { does: reset, gives: /./ },
  "resets later": { does: (s) => later(() => reset(s)), gives: /./ },
  "half the headers, closes": { does: (s) => s.end(head(4).slice(0, 30)), gives: /./ },
  "half the headers, resets": {
    does: (s) => {
      s.write(head(4).slice(0, 30));
      later(() => reset(s));
    },

    gives: /./,
  },
  "half the answer, closes": { does: (s) => s.end(head(8) + "true"), gives: /./ },
  "half the answer, resets": {
    does: (s) => {
      s.write(head(8) + "true");
      later(() => reset(s));
    },

    gives: /./,
  },
  "half the chunks, closes": { does: (s) => s.end(head("transfer-encoding: chunked") + "4\r\ntrue\r\n"), gives: /./ },
  "half the chunks, resets": {
    does: (s) => {
      s.write(head("transfer-encoding: chunked") + "4\r\ntrue\r\n");
      later(() => reset(s));
    },

    gives: /./,
  },
  "stays silent": { does: () => {}, gives: /no answer within/ },
  "half the answer, stays silent": { does: (s) => s.write(head(8) + "true"), gives: /no answer within/ },
  "stays silent, we give up": { does: () => {}, gives: /abort/i, abort: 200 },
  "half the answer, we give up": { does: (s) => s.write(head(8) + "true"), gives: /abort/i, abort: 200 },
};

const folder = mkdtempSync(join(tmpdir(), "avps-test-"));

let failures = 0,
  n = 0;

async function against(does: (s: Socket, nth: number) => void, use: (c: Connection) => Promise<void>) {
  const socket = join(folder, String(n++));
  let nth = 0;
  const server = createServer((s) => {
    s.on("error", () => {});
    s.once("data", () => does(s, nth++));
  });
  await new Promise<void>((ok) => server.listen(socket, ok));
  const connection = new Connection({ destination: "nowhere" }, "test", LIMIT);
  Object.assign(connection, { tunnel: Promise.resolve({ socket, ended: false }) }); // no SSH here
  try {
    await use(connection);
  } finally {
    server.close();
  }
}

const hung = (ms: number) =>
  new Promise<never>((_, no) => void setTimeout(() => no(new Error("STILL WAITING")), ms).unref());

async function check(name: string, f: () => Promise<string>) {
  let said: string,
    ok = true;
  try {
    said = await f();
  } catch (e) {
    [ok, said] = [false, (e as Error).message];
    failures++;
  }
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: ${said}`);
}

for (const [name, { does, gives, abort, size }] of Object.entries(cases))
  await check(name, async () => {
    let said = "";
    await against(does, async (c) => {
      const signal = abort ? AbortSignal.timeout(abort) : undefined;
      const began = performance.now();
      const got = await Promise.race([
        c.fetch("http://hostd/x", { signal }).then(
          async (r) => (await r.text()).length,
          (e) => e as Error,
        ),
        hung(LIMIT + 1500),
      ]);
      said = `${got instanceof Error ? got.message : `${got} bytes`} after ${Math.round(performance.now() - began)} ms`;
      if (
        gives === "answer"
          ? got !== size
          : !(got instanceof Error) || !(gives.test(got.message) || (abort && /timed out/i.test(got.message)))
      )
        throw new Error(said);
    });
    return said;
  });

await check("a request that got lost is sent again", async () => {
  let asked = 0;
  await against(
    (s, nth) => {
      asked++;
      if (nth === 0) reset(s);
      else if (nth === 1) s.end(head(8) + "true");
      else s.end(head(4) + "true");
    },
    async (c) => {
      Object.assign(c, { everAnswered: true });
      if ((await Promise.race([c.call("GET", "/x"), hung(8000)])) !== true) throw new Error("wrong answer");
    },
  );
  if (asked !== 3) throw new Error(`asked ${asked} times`);
  return "third time lucky";
});

rmSync(folder, { recursive: true, force: true });
console.log(failures ? `${failures} FAILED` : "all passed");
process.exit(failures ? 1 : 0);
