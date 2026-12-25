// A deploy client in its own process, so a test can kill it.
const [url, body] = process.argv.slice(2);
const r = await fetch(url!, { method: "POST", body, headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(240_000) });
console.log(await r.text());
export {};
