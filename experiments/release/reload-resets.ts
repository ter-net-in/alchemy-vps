// New connections to a handwritten site while Caddy reloads. No releases, no containers involved.
const reloads = Number(process.argv[2]); let n = 0; const errors: Record<string, number> = {}; let stop = false;
const worker = async () => { while (!stop) { n++; try { const r = await fetch("http://127.0.0.1/", { headers: { host: "plain.test", connection: "close" }, keepalive: false, signal: AbortSignal.timeout(5000) }); await r.text(); if (r.status !== 200) throw new Error("status " + r.status); } catch (e: any) { const k = e.code ?? e.message; errors[k] = (errors[k] ?? 0) + 1; } await Bun.sleep(Math.random() * 6); } };
const all = Array.from({ length: 12 }, worker); const t = Date.now();
for (let i = 0; i < Math.max(reloads, 1); i++) { if (reloads) await Bun.spawn(["caddy", "reload", "--force", "--config", "/etc/caddy/Caddyfile"], { stderr: "ignore" }).exited; await Bun.sleep(reloads ? 150 : 15000); }
stop = true; await Promise.all(all); console.log(JSON.stringify({ reloads, requests: n, errors, perSecond: Math.round(n / ((Date.now() - t) / 1000)) }));
process.exit(0);
export {};
