// One real Alchemy command line process, with or without a terminal.
import { assert, REPO, sleep, target, vm } from "./lib.ts";

const ALCHEMY = process.env.ALCHEMY_BIN ?? `${REPO}/node_modules/alchemy/bin/alchemy.js`;
const IMAGE = await vm("cd /opt/avps-test/app && docker build -q -t avps-test:one .");
export const SERVER_ID = JSON.parse(await vm("cat /etc/avps/config.json")).serverId as string;

/** One Alchemy CLI process. The environment is a person's terminal, or CI when there is no terminal. */
export class Cli {
  text = "";
  private p;

  constructor(
    readonly name: string,
    args: string[],
    o: { bin?: string; version?: string; folder?: string; env?: Record<string, string>; tty?: boolean } = {},
  ) {
    const add = (d: Uint8Array) => {
      this.text += new TextDecoder().decode(d).replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "");
    };

    this.p = Bun.spawn(["bun", o.bin ?? ALCHEMY, ...args], {
      cwd: o.folder ?? process.env.STACK_DIR ?? `${import.meta.dir}/stack`,
      env: {
        PATH: process.env.PATH!,
        HOME: process.env.HOME!,
        TERM: "xterm-256color",
        ALCHEMY_TELEMETRY_DISABLED: "1",
        ALCHEMY_STATE_PASSPHRASE: "test-pass",
        USER: name,
        APP_VERSION: o.version ?? "v1",
        SERVER: target.destination,
        SERVER_ID,
        SSH_KEY: target.identityFile,
        KNOWN_HOSTS: target.knownHostsFile,
        IMAGE,
        DOMAIN: `${args[args.indexOf("--stage") + 1]}.test`,
        ...o.env,
      },
      ...(o.tty
        ? { terminal: { cols: 120, rows: 40, data: (_t: unknown, d: Uint8Array) => add(d) } }
        : { stdout: "pipe" as const, stderr: "pipe" as const }),
    } as any) as any;
    if (!o.tty)
      for (const s of [this.p.stdout, this.p.stderr] as ReadableStream<Uint8Array>[])
        void (async () => {
          for await (const d of s as any) add(d);
        })();
  }

  async sees(pattern: RegExp, timeout = 15_000) {
    const until = Date.now() + timeout;
    while (!pattern.test(this.text)) {
      assert(Date.now() < until, `${this.name} never printed ${pattern}:\n${this.text.slice(-800)}`);
      await sleep(30);
    }
  }

  /** From now on, `sees` only looks at what is printed next. */
  clear() {
    this.text = "";
  }

  type(keys: string) {
    this.p.terminal!.write(keys);
  }

  signal(s: "SIGKILL" | "SIGTERM" | "SIGINT") {
    this.p.kill(s);
  }

  /** Uses the system's kill: Bun 1.3 on macOS does not deliver SIGSTOP. */
  freeze() {
    Bun.spawnSync(["kill", "-STOP", String(this.p.pid)]);
    const state = Bun.spawnSync(["ps", "-o", "stat=", "-p", String(this.p.pid)]).stdout.toString();
    assert(state.startsWith("T"), `${this.name} is not frozen (${state.trim()})`);
  }

  wake() {
    Bun.spawnSync(["kill", "-CONT", String(this.p.pid)]);
  }

  async exit(timeout = 180_000): Promise<number> {
    const code = await Promise.race([this.p.exited, sleep(timeout).then(() => "timeout" as const)]);
    if (code === "timeout") {
      this.p.kill("SIGKILL");
      throw new Error(`${this.name} did not exit:\n${this.text.slice(-800)}`);
    }
    await sleep(30);
    return code as number;
  }
}

export const PROMPT = /Deploy\?[\s\S]*confirm/;

export const deploy = (name: string, version: string, stage = "prod", env: Record<string, string> = {}) =>
  new Cli(name, ["deploy", "--stage", stage, "--yes"], { version, env });

export async function waiting(name: string, version: string, stage = "prod") {
  const c = new Cli(name, ["deploy", "--stage", stage], { version, tty: true });
  await c.sees(PROMPT);
  await sleep(1000); // the prompt first asks the terminal about its features
  return c;
}

export const ok = async (c: Cli) => {
  const code = await c.exit();
  assert(code === 0, `${c.name} exited ${code}:\n${c.text.replace(/^\s+at .*\n?/gm, "").slice(-900)}`);
  return c;
};

export const refused = async (c: Cli, why: RegExp) => {
  const code = await c.exit();
  assert(code !== 0, `${c.name} was not refused:\n${c.text.slice(-600)}`);
  assert(why.test(c.text), `${c.name} gave another reason:\n${c.text.slice(0, 5000)}`);
};
