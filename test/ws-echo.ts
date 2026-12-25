Bun.serve({
  port: 24000,
  hostname: "127.0.0.1",

  fetch(r, s) {
    return s.upgrade(r) ? undefined : new Response("ws");
  },

  websocket: {
    message(ws, m) {
      ws.send(m);
    },
  },
});
