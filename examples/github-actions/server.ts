import { Database } from "bun:sqlite";

const db = new Database("/data/hello.sqlite", { create: true });
db.exec("PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS visits(at TEXT)");

const server = Bun.serve({
  port: 3000,

  fetch(request) {
    if (new URL(request.url).pathname === "/health") return new Response("ok");
    db.query("INSERT INTO visits VALUES (datetime())").run();
    const { n } = db.query("SELECT count(*) AS n FROM visits").get() as { n: number };
    return new Response(`Hello! This page was opened ${n} times.\n`);
  },
});

process.on("SIGTERM", async () => {
  await server.stop();
  db.close();
  process.exit(0);
});
