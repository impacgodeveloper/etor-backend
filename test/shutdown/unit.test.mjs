import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { EventEmitter } from "node:events";
import { createGracefulShutdown, installSignalHandlers, closeHttpServer } from "../../src/utils/gracefulShutdown.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const recorder = () => { const lines = []; return { lines, info: (m) => lines.push(m), warn: (m) => lines.push("WARN " + m), error: (m) => lines.push("ERR " + m) }; };
const exits = () => { const calls = []; return { calls, exit: (c) => calls.push(c) }; };

test("steps run in the given order and the process exits 0 when all succeed", async () => {
  const order = [], log = recorder(), ex = exits();
  const shutdown = createGracefulShutdown({ name: "t", graceMs: 5000, log, exit: ex.exit, steps: [
    { label: "http", run: async () => { await sleep(20); order.push("http"); } },
    { label: "db", run: async () => { order.push("db"); } },
    { label: "cache", run: () => { order.push("cache"); } },
  ] });
  await shutdown("SIGTERM");
  assert.deepEqual(order, ["http", "db", "cache"]);
  assert.deepEqual(ex.calls, [0]);
  assert.ok(log.lines.some((l) => /SIGTERM received/.test(l)) && log.lines.some((l) => /stopped cleanly/.test(l)));
});

test("a failing step is logged, later steps still run, and the exit code is 1", async () => {
  const order = [], log = recorder(), ex = exits();
  const shutdown = createGracefulShutdown({ name: "t", graceMs: 5000, log, exit: ex.exit, steps: [
    { label: "http", run: async () => { throw Object.assign(new Error("boom"), { code: "EBOOM" }); } },
    { label: "db", run: async () => { order.push("db"); } },
  ] });
  await shutdown("SIGINT");
  assert.deepEqual(order, ["db"]);
  assert.deepEqual(ex.calls, [1]);
  assert.ok(log.lines.some((l) => /http: failed \(EBOOM\)/.test(l)));
});

test("a step that never finishes is cut off after the grace period: exit code 1, later steps are not started", async () => {
  const order = [], log = recorder(), ex = exits();
  const shutdown = createGracefulShutdown({ name: "t", graceMs: 150, log, exit: ex.exit, steps: [
    { label: "stuck", run: () => new Promise(() => {}) },
    { label: "db", run: async () => { order.push("db"); } },
  ] });
  shutdown("SIGTERM");
  await sleep(400);
  assert.deepEqual(ex.calls, [1]);
  assert.deepEqual(order, []);
  assert.ok(log.lines.some((l) => /grace period exceeded/.test(l)));
});

test("a second signal while shutting down is ignored (steps run once)", async () => {
  let runs = 0; const ex = exits();
  const shutdown = createGracefulShutdown({ name: "t", graceMs: 5000, log: recorder(), exit: ex.exit, steps: [{ label: "a", run: async () => { runs++; await sleep(50); } }] });
  const p1 = shutdown("SIGTERM"); const p2 = shutdown("SIGINT");
  await Promise.all([p1, p2]);
  assert.equal(runs, 1); assert.deepEqual(ex.calls, [0]);
});

test("SIGTERM and SIGINT both trigger the handler; handlers can be removed", () => {
  const proc = new EventEmitter(); const seen = [];
  const remove = installSignalHandlers(async (s) => { seen.push(s); }, { proc });
  proc.emit("SIGTERM"); proc.emit("SIGINT");
  assert.deepEqual(seen, ["SIGTERM", "SIGINT"]);
  remove();
  assert.equal(proc.listenerCount("SIGTERM"), 0); assert.equal(proc.listenerCount("SIGINT"), 0);
});

test("real HTTP server: the in-flight request finishes, new connections are refused, idle keep-alive sockets are dropped", async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const server = http.createServer(async (req, res) => { if (req.url === "/slow") await gate; res.end("done:" + req.url); });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  const agent = new http.Agent({ keepAlive: true });
  const get = (path) => new Promise((resolve, reject) => http.get({ port, host: "127.0.0.1", path, agent }, (res) => { let b = ""; res.on("data", (d) => (b += d)); res.on("end", () => resolve({ status: res.statusCode, body: b })); }).on("error", reject));
  const idle = await get("/idle"); assert.equal(idle.body, "done:/idle");   // leaves an idle keep-alive socket behind
  const inflight = get("/slow");
  await sleep(100);

  const ex = exits();
  const shutdown = createGracefulShutdown({ name: "api", graceMs: 5000, log: recorder(), exit: ex.exit, steps: [{ label: "http", run: () => closeHttpServer(server) }] });
  const stopping = shutdown("SIGTERM");
  await sleep(100);
  const refused = await new Promise((resolve) => { const s = net.connect(port, "127.0.0.1"); s.on("connect", () => { s.destroy(); resolve(false); }); s.on("error", () => resolve(true)); });
  assert.equal(refused, true, "no new connection is accepted once shutdown began");
  assert.deepEqual(ex.calls, [], "still waiting for the active request");
  release();
  const r = await inflight;
  assert.equal(r.status, 200); assert.equal(r.body, "done:/slow");
  await stopping;
  assert.deepEqual(ex.calls, [0]);
  agent.destroy();
});

test("closeHttpServer force-closes connections that outlive forceAfterMs", async () => {
  const server = http.createServer(() => { /* never answers */ });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  const req = http.get({ port, host: "127.0.0.1", path: "/" }); req.on("error", () => {});
  await sleep(100);
  const t0 = Date.now();
  await closeHttpServer(server, { forceAfterMs: 300 });
  assert.ok(Date.now() - t0 < 2000);
});
