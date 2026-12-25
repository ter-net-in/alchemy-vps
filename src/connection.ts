// How the laptop, CI and the command line reach hostd: one SSH process that forwards a private local socket.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GRANTS_PROTOCOL, PROTOCOL, type HeldLease } from "./protocol.ts";

export interface SshTarget {
  /** `user@host`, `ssh://user@host:2222`, or a name from your SSH config. */
  readonly destination: string;
  readonly port?: number;
  readonly identityFile?: string;
  /** For CI, where the server's key comes with the repository instead of from `~/.ssh/known_hosts`. */
  readonly knownHostsFile?: string;
}

/** hostd understood the request and refused it. */
export class HostdRefused extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export function sshArguments(target: SshTarget): string[] {
  if (!/^(ssh:\/\/)?[\w][\w.@:%\-]*$/.test(target.destination))
    throw new Error(`"${target.destination}" is not an SSH destination such as deploy@example.com`);
  return [
    "-T",
    "-o",
    "BatchMode=yes", // never ask a question that nobody can see
    "-o",
    "StrictHostKeyChecking=yes", // `init` is where the server's key gets confirmed
    "-o",
    "ConnectTimeout=10",
    "-o",
    "ServerAliveInterval=5",
    "-o",
    "ServerAliveCountMax=3",
    ...(target.port ? ["-p", String(target.port)] : []),
    ...(target.identityFile ? ["-i", target.identityFile, "-o", "IdentitiesOnly=yes"] : []),
    ...(target.knownHostsFile ? ["-o", `UserKnownHostsFile=${target.knownHostsFile}`] : []),
  ];
}

const pause = (ms: number) => new Promise<void>((ok) => setTimeout(ok, ms));

const RECONNECT_MS = 120_000; // a server that restarts during a release is back well within this
const ANSWER_MS = 30_000; // hostd answers within 7 seconds, also when it has nothing to tell yet
const SLOWEST_UPLOAD = 50; // bytes per millisecond, on top of that

interface Tunnel {
  readonly socket: string;
  readonly folder: string;
  readonly ssh: ChildProcess;
  ended: boolean;
  reason: string;
}

export class Connection {
  readonly leases = new Map<string, HeldLease>();
  project?: string;
  readonly client: string;
  private tunnel: Promise<Tunnel> | undefined;
  private live: Tunnel | undefined;
  private users = 0;
  private everAnswered = false;

  constructor(
    readonly target: SshTarget,
    client?: string,
    private readonly answerMs = ANSWER_MS,
  ) {
    sshArguments(target); // a wrong destination fails here, not in the middle of a deploy
    this.client =
      client ??
      (process.env.GITHUB_ACTIONS
        ? `GitHub Actions run ${process.env.GITHUB_RUN_ID ?? ""}`.trim()
        : (process.env.USER ?? "unknown"));
    process.on("exit", () => this.close());
  }

  /** The tunnel stays open for as long as someone uses it. */
  retain() {
    this.users++;
  }

  letGo() {
    if (--this.users <= 0) this.close();
  }

  close() {
    const tunnel = this.live;
    [this.live, this.tunnel] = [undefined, undefined];
    if (!tunnel) return;
    tunnel.ssh.kill();
    rmSync(tunnel.folder, { recursive: true, force: true });
  }

  private open(): Promise<Tunnel> {
    if (this.live?.ended) this.close();
    return (this.tunnel ??= this.start().catch((e) => {
      this.tunnel = undefined;
      throw e;
    }));
  }

  private async start(): Promise<Tunnel> {
    const folder = mkdtempSync(join(tmpdir(), "avps-")); // 0700: other users of this machine cannot reach the socket
    const socket = join(folder, "s");
    // `cat` ends when this process does, however that happens, and takes the tunnel with it. Detached: Ctrl-C must not
    // cut the tunnel before the lock is given back.
    const ssh = spawn(
      "ssh",
      [
        ...sshArguments(this.target),
        "-o",
        "ExitOnForwardFailure=yes",
        "-o",
        "ControlMaster=no",
        "-o",
        "ControlPath=none",
        "-L",
        `${socket}:/run/avps/hostd.sock`,
        this.target.destination,
        "cat",
      ],
      { stdio: ["pipe", "ignore", "pipe"], detached: true },
    );
    const tunnel: Tunnel = { socket, folder, ssh, ended: false, reason: "" };

    const end = (reason?: string) => {
      tunnel.ended = true;
      if (reason) tunnel.reason = reason;
    };

    ssh.stderr!.on("data", (d: Buffer) => {
      tunnel.reason = String(d).trim().split("\n").at(-1) ?? "";
    });
    ssh.on("error", (e) => end(e.message));
    ssh.on("exit", () => end());
    ssh.stdin!.on("error", () => {});
    ssh.unref();
    for (const s of [ssh.stdin, ssh.stderr]) (s as unknown as { unref?: () => void })?.unref?.();
    while (!existsSync(socket)) {
      if (tunnel.ended) {
        rmSync(folder, { recursive: true, force: true });
        throw new Error(`SSH to ${this.target.destination} failed: ${tunnel.reason || "it ended without a message"}`);
      }
      await pause(20);
    }
    return (this.live = tunnel);
  }

  /** `fetch`, but over the tunnel. The host in the URL is ignored. */
  readonly fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const body = request.body ? Buffer.from(await request.arrayBuffer()) : undefined;
    const tunnel = await this.open();
    return new Promise<Response>((resolve, reject) => {
      const headers: Record<string, string> = { ...Object.fromEntries(request.headers), ...this.headers(url.pathname) };
      if (body) headers["content-length"] = String(body.length);
      const limit = this.answerMs + (body?.length ?? 0) / SLOWEST_UPLOAD;

      const fail = (e: Error) => {
        clearTimeout(timer);
        reject(e);
        outgoing.destroy();
      };

      const timer = setTimeout(
        () => fail(new Error(`hostd gave no answer within ${Math.round(limit / 1000)} seconds`)),
        limit,
      );
      // Bun often reports a lost connection only as "close", without an "error", and sometimes just before the last of the
      // answer. So "close" fails the request, but a moment later; after an answer that changes nothing. The request itself
      // is "closed" as soon as the answer begins: from then on only the answer counts.
      let answering = false,
        answered = false;

      const closed = () => {
        if (!answered) setTimeout(() => fail(new Error("the connection to hostd was lost")), 500);
      };

      const outgoing = httpRequest(
        {
          socketPath: tunnel.socket,
          path: url.pathname + url.search,
          method: request.method,
          headers,
          agent: false,
          signal: init?.signal ?? undefined,
        },
        (incoming) => {
          answering = true;
          const chunks: Buffer[] = [];
          incoming.on("data", (c: Buffer) => chunks.push(c));
          incoming.on("error", fail);
          incoming.on("close", closed);
          incoming.on("end", () => {
            if (!incoming.complete) return fail(new Error("the answer was cut off"));
            answered = true;
            clearTimeout(timer);
            this.everAnswered = true;
            const status = incoming.statusCode ?? 500;
            resolve(
              new Response(status === 204 || status === 304 ? null : Buffer.concat(chunks), {
                status,
                headers: incoming.headers as Record<string, string>,
              }),
            );
          });
        },
      );
      outgoing.on("error", fail);
      outgoing.on("close", () => {
        if (!answering) closed();
      });
      init?.signal?.addEventListener("abort", () => fail(init.signal!.reason as Error), { once: true });
      outgoing.end(body);
    });
  };

  private headers(path: string) {
    const token = path === "/identity" ? undefined : process.env.ALCHEMY_VPS_TOKEN;
    if (token && !/^[0-9a-f]{64}$/.test(token))
      throw new HostdRefused(403, "ALCHEMY_VPS_TOKEN must be 64 lower-case hexadecimal digits.");
    return {
      "x-avps-protocol": String(token ? GRANTS_PROTOCOL : PROTOCOL),
      "x-avps-client": this.client,
      ...(token && { "x-avps-token": token }),
      "x-avps-leases": JSON.stringify([...this.leases.values()].map(({ number, token }) => ({ number, token }))),
      ...(this.project === undefined ? {} : { "x-avps-project": this.project }),
    };
  }

  /** One streaming GET over SSH. Only the headers have a deadline. Replaying could print lines twice. */
  async *stream(path: string, signal: AbortSignal): AsyncGenerator<Uint8Array> {
    const tunnel = await this.open();
    signal.throwIfAborted();
    const request = httpRequest({ socketPath: tunnel.socket, path, headers: this.headers(path), agent: false, signal });
    const timeout = setTimeout(
      () => request.destroy(new Error("hostd did not start the stream in time")),
      this.answerMs,
    );
    try {
      const response = await new Promise<IncomingMessage>((resolve, reject) => {
        request.once("error", reject);
        request.once("response", resolve);
        request.once("close", () => reject(new Error("the connection to hostd was lost")));
        request.end();
      });
      clearTimeout(timeout);
      if (response.statusCode !== 200) {
        let text = "";
        for await (const chunk of response) text += chunk;
        const status = response.statusCode ?? 500;
        throw new HostdRefused(
          status,
          text ? JSON.parse(text).error : `hostd answered ${status}. Run alchemy-vps init to update it.`,
        );
      }
      yield* response;
    } finally {
      clearTimeout(timeout);
      request.destroy();
    }
  }

  /** Every request here can be repeated safely, so a lost answer is asked for again. */
  async call<A>(
    method: "GET" | "POST" | "PUT",
    path: string,
    body?: unknown,
    options: { signal?: AbortSignal; retry?: boolean } = {},
  ): Promise<A> {
    const { signal, retry = true } = options;
    const started = performance.now();
    for (let attempt = 0; ; attempt++) {
      try {
        const r = await this.fetch(`http://hostd${path}`, {
          method,
          signal,
          headers: { "content-type": body instanceof Uint8Array ? "application/octet-stream" : "application/json" },
          body:
            body === undefined
              ? undefined
              : body instanceof Uint8Array
                ? (body as Uint8Array<ArrayBuffer>)
                : JSON.stringify(body),
        });
        if (r.ok) return (await r.json()) as A;
        const { error } = (await r.json().catch(() => ({}))) as { error?: string };
        throw new HostdRefused(r.status, error ?? `hostd answered ${r.status}`);
      } catch (e) {
        if (signal?.aborted) throw e;
        const waited = performance.now() - started;
        if (e instanceof HostdRefused) {
          // 423: the server is still finishing something that it accepted earlier. 503: too much is arriving at once.
          if ((e.status !== 423 && e.status !== 503) || !retry || waited > 11 * 60_000) throw e;
        } else if (!retry || waited > RECONNECT_MS || (!this.everAnswered && (attempt >= 3 || !this.live))) {
          if (this.live && !this.everAnswered)
            throw new Error(
              `${this.target.destination} answers, but hostd does not. Run \`alchemy-vps init ${this.target.destination}\` if you have not yet; your user must be in the group "avps".`,
            );
          throw e;
        }
        await pause(Math.min(250 * 1.3 ** attempt, 2000));
      }
    }
  }
}
