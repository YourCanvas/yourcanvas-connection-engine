import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { networkInterfaces } from "node:os";
import { answersTo } from "../src/protocol/http.ts";
import { test } from "node:test";
import { openapi, routes } from "../src/protocol/routes.ts";
import { TEST_HOST_KEY, testEngine } from "./support/engine.ts";

const table = routes({ db: undefined!, keys: undefined!, events: undefined!, packages: [], sources: undefined!, profiles: undefined!, open: undefined!, actions: undefined!, mcp: undefined!, mcpServers: undefined!, testAll: undefined!, now: Date.now, startedAt: "", signIns: undefined!, views: undefined!, novncDir: "" });

test("openapi.json describes exactly the routes the engine serves", () => {
  const served = table.map((r) => `${r.method} ${r.path}`).sort();
  const described = Object.entries(openapi.paths as Record<string, object>)
    .flatMap(([p, ops]) => Object.keys(ops).map((m) => `${m.toUpperCase()} ${p}`))
    .sort();
  assert.deepEqual(served, described);
});

test("only health and static files are unsigned, here and in openapi.json", () => {
  for (const r of table) {
    const op = openapi.paths[r.path][r.method.toLowerCase()];
    assert.equal(op.security === undefined, r.signed, `${r.method} ${r.path}`);
  }
  assert.deepEqual(table.filter((r) => !r.signed).map((r) => r.path).sort(), ["/health", "/openapi.json", "/view/{file+}"]);
});

test("the routes an engine may use are marked x-engine in openapi.json, the engine's alone x-engine-only, the host's x-host, and only signed ones", () => {
  for (const r of table) {
    const op = openapi.paths[r.path][r.method.toLowerCase()];
    assert.equal(op["x-engine"] === true, r.forEngine === true, `${r.method} ${r.path}`);
    assert.equal(op["x-engine-only"] === true, r.engineOnly === true, `${r.method} ${r.path}`);
    assert.equal(op["x-host"] === true, r.host === true, `${r.method} ${r.path}`);
    if (r.forEngine || r.host) assert.ok(r.signed, `${r.method} ${r.path}`);
  }
});

test("the engine listens on the port it is given and its document names no port or host", async (t) => {
  const { createServer } = await import("node:net");
  const probe = createServer();
  await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
  const port = (probe.address() as { port: number }).port;
  await new Promise((r) => probe.close(r));

  const { startEngine } = await import("../src/engine.ts");
  const { testHome } = await import("./support/home.ts");
  const engine = await startEngine({ home: testHome(t).home, port, hostKey: TEST_HOST_KEY, galleryKeys: [], log: () => {} });
  t.after(() => engine.close());
  assert.equal(engine.port, port);
  const doc = await (await fetch(`${engine.url}/openapi.json`)).text();
  assert.ok(!doc.includes(String(port)) && !doc.includes("127.0.0.1") && !/"servers"/.test(doc));
});

test("an unknown path is refused in plain words", async (t) => {
  const engine = await testEngine(t);
  const res = await fetch(`${engine.url}/nothing`);
  assert.equal(res.status, 404);
  assert.match((await res.json()).error, /There is no GET \/nothing/);
});

test("an unsigned GET /health says the engine's version, when it started and that its store is open, and nothing more", async (t) => {
  const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const before = Date.now();
  const engine = await testEngine(t);
  const res = await fetch(`${engine.url}/health`);
  assert.equal(res.status, 200);
  const health = await res.json();
  assert.deepEqual(Object.keys(health).sort(), ["startedAt", "store", "version"]);
  assert.equal(health.version, version);
  assert.equal(health.store, "open");
  assert.ok(Date.parse(health.startedAt) >= before - 1000 && Date.parse(health.startedAt) <= Date.now());
});

test("openapi.json carries the version of package.json", async (t) => {
  const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const engine = await testEngine(t);
  assert.equal((await (await fetch(`${engine.url}/openapi.json`)).json()).info.version, version);
  assert.equal(JSON.parse(readFileSync(new URL(import.meta.resolve("@yourcanvas/protocol/contracts/openapi.json")), "utf8")).info.version, undefined, "one source: package.json");
});

/** One request with the Host header given, which fetch does not let a caller set. */
function withHost(url: string, method: string, path: string, host: string | undefined): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const { hostname, port } = new URL(url);
    const req = httpRequest({ hostname, port, method, path, setHost: false, headers: host === undefined ? {} : { host } }, (res) => {
      let body = "";
      res.on("data", (b) => (body += b));
      res.on("end", () => resolve({ status: res.statusCode!, body }));
    });
    req.on("error", reject);
    req.end(method === "POST" ? "{}" : undefined);
  });
}

test("a request whose Host is not on the engine's list is refused, on the client protocol and on /mcp", async (t) => {
  const engine = await testEngine(t);
  for (const host of [`127.0.0.1:${engine.port}`, `localhost:${engine.port}`, `LOCALHOST:${engine.port}`]) {
    assert.equal((await withHost(engine.url, "GET", "/health", host)).status, 200, host);
  }
  for (const host of [`rebound.example:${engine.port}`, "127.0.0.1:1", `127.0.0.1:${engine.port}.example`, "127.0.0.1", "", undefined]) {
    for (const [method, path] of [["GET", "/health"], ["GET", "/openapi.json"], ["PUT", "/host/devices"], ["GET", "/accounts"], ["POST", "/mcp"], ["GET", "/nothing"]] as const) {
      const { status, body } = await withHost(engine.url, method, path, host);
      assert.equal(status, 421, `${method} ${path} with Host ${host}`);
      assert.match(JSON.parse(body).error, /does not answer at this address/);
    }
  }
});

test("the operator names more Host values at start, as a port mapping or a supervisor sends them", async (t) => {
  const engine = await testEngine(t, { allowedHosts: ["127.0.0.1:8000", "Engine.internal"] });
  for (const host of ["127.0.0.1:8000", "engine.internal", `127.0.0.1:${engine.port}`]) {
    assert.equal((await withHost(engine.url, "GET", "/health", host)).status, 200, host);
  }
  for (const host of ["127.0.0.1:8001", "engine.internal:80", "other.internal"]) {
    assert.equal((await withHost(engine.url, "GET", "/health", host)).status, 421, host);
  }
});

test("an engine that listens on every address answers to loopback and to this machine's own addresses on its port", () => {
  const own = Object.values(networkInterfaces()).flat().filter((i) => i && !i.internal).map((i) => i!.family === "IPv6" ? `[${i!.address}]` : i!.address);
  for (const listen of ["0.0.0.0", "::"]) {
    const answers = answersTo(listen, 7100, []);
    for (const host of ["127.0.0.1:7100", "localhost:7100", "[::1]:7100", ...own.map((a) => `${a}:7100`)]) assert.equal(answers(host), true, `${listen} ${host}`);
    for (const host of ["127.0.0.1:7101", "rebound.example:7100", "203.0.113.9:7100"]) assert.equal(answers(host), false, `${listen} ${host}`);
  }
  assert.equal(answersTo("10.1.2.3", 7100, [])("10.1.2.3:7100"), true);
  assert.equal(answersTo("10.1.2.3", 7100, [])("localhost:7100"), false, "a host that is not loopback");
  assert.equal(answersTo("127.0.0.1", 80, [])("localhost"), true, "port 80 may go unsaid");
});
