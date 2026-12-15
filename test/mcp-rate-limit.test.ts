import assert from "node:assert/strict";
import { test } from "node:test";
import { createKey, EngineClient } from "../src/client/client.ts";
import { McpServers, retryAfterDelayMs } from "../src/mcp-servers.ts";
import { RATE_LIMITED_MS } from "../src/open/fetcher.ts";
import { SLOW_DOWN_MAX_MS } from "../src/runner/profiles.ts";
import { EventHub } from "../src/protocol/events.ts";
import { openStore } from "../src/store.ts";
import { testEngine } from "./support/engine.ts";
import { testHome } from "./support/home.ts";
import { hostAt } from "./support/logins.ts";
import { testMcpServer } from "./support/mcp-server.ts";

test("retryAfterDelayMs honours RFC 9110 delay-seconds (including 0) and HTTP-date (IMF-fixdate, RFC 850, asctime) on 429 and 503", () => {
  const now = Date.parse("Thu, 10 Dec 2026 20:00:00 GMT");
  assert.equal(retryAfterDelayMs(429, { "retry-after": "5" }, now), 5_000);
  assert.equal(retryAfterDelayMs(429, { "retry-after": "0" }, now), 0);
  assert.equal(retryAfterDelayMs(429, { "retry-after": "00" }, now), 0);
  assert.equal(retryAfterDelayMs(429, {}, now), RATE_LIMITED_MS);
  assert.equal(retryAfterDelayMs(429, { "retry-after": "nonsense" }, now), RATE_LIMITED_MS);
  assert.equal(retryAfterDelayMs(429, { "retry-after": "999999" }, now), SLOW_DOWN_MAX_MS);

  assert.equal(retryAfterDelayMs(429, { "retry-after": "Thu, 10 Dec 2026 20:00:12 GMT", date: "Thu, 10 Dec 2026 20:00:00 GMT" }, now + 60_000), 12_000);
  assert.equal(retryAfterDelayMs(429, { "retry-after": "Thu, 10 Dec 2026 20:00:08 GMT" }, now), 8_000);
  assert.equal(retryAfterDelayMs(429, { "retry-after": "Thu, 10 Dec 2026 19:59:50 GMT" }, now), 0, "past HTTP-date is 0ms, not the 1-minute default");
  // ANSI C asctime() is always GMT per RFC 9110 §5.6.7.
  assert.equal(retryAfterDelayMs(429, { "retry-after": "Thu Dec 10 20:00:15 2026" }, now), 15_000);
  // RFC 850 obsolete format with RFC 9110 §5.6.7 rolling 50-year rule (relative to Dec 2026).
  assert.equal(retryAfterDelayMs(429, { "retry-after": "Thursday, 10-Dec-26 20:00:04 GMT" }, now), 4_000);
  assert.equal(retryAfterDelayMs(429, { "retry-after": "Friday, 10-Dec-60 20:00:04 GMT" }, now), SLOW_DOWN_MAX_MS, "60 -> 2060 (future, clamped), never 1960");
  assert.equal(retryAfterDelayMs(429, { "retry-after": "Sunday, 06-Nov-94 08:49:37 GMT" }, now), 0, "94 -> 1994 (>50y ahead wraps to past)");

  assert.equal(retryAfterDelayMs(429, { "retry-after": "2026-12-10T20:00:05Z" }, now), RATE_LIMITED_MS);
  assert.equal(retryAfterDelayMs(503, { "retry-after": "2026-12-10T20:00:05Z" }, now), undefined);
  assert.equal(retryAfterDelayMs(429, { "retry-after": "Thu, 31 Feb 2026 20:00:00 GMT" }, now), RATE_LIMITED_MS);
  assert.equal(retryAfterDelayMs(503, { "retry-after": "Thu, 31 Feb 2026 20:00:00 GMT" }, now), undefined);

  assert.equal(retryAfterDelayMs(503, { "retry-after": "3" }, now), 3_000);
  assert.equal(retryAfterDelayMs(503, { "retry-after": "0" }, now), 0);
  assert.equal(retryAfterDelayMs(503, {}, now), undefined);
  assert.equal(retryAfterDelayMs(503, { "retry-after": "bad" }, now), undefined);
  for (const status of [200, 404, 500, 502, 504]) {
    assert.equal(retryAfterDelayMs(status, { "retry-after": "5" }, now), undefined);
  }
});

test("McpServers slows down only the rate-limited account and honours AbortSignal while waiting", async (t) => {
  const { home } = testHome(t);
  const db = openStore(home);
  t.after(() => db.close());
  let clock = 1_000_000;
  const servers = new McpServers({ db, events: new EventHub(), socket: "/tmp/unused.sock", now: () => clock });
  servers.slowDown("a1", 5_000);
  assert.equal(servers.slowWaitMs("a1"), 5_000);
  assert.equal(servers.slowWaitMs("a2"), 0);
  assert.equal(servers.slowWaitMs("probe"), 0);
  servers.slowDown("a1", 2_000);
  assert.equal(servers.slowWaitMs("a1"), 5_000, "a shorter delay never shortens a longer one");
  clock += 5_000;
  assert.equal(servers.slowWaitMs("a1"), 0);
  servers.slowDown("a1", 60_000);
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 30);
  const waitStart = Date.now();
  await assert.rejects(
    () => servers.connect("a1", "https://mcp.example.test/mcp", undefined, undefined, ac.signal),
    (error: unknown) => error instanceof Error && error.message.includes("stopped"),
  );
  assert.ok(Date.now() - waitStart < 1_000, "aborted promptly while waiting out slowDown");
  servers.forget("a1");
  assert.equal(servers.slowWaitMs("a1"), 0);
});

test("an MCP call honours 429 with short Retry-After by retrying and succeeding for both reads and actions", async (t) => {
  const engine = await testEngine(t);
  const device = new EngineClient(engine.url, createKey());
  await engine.add(device);
  const server = await testMcpServer(t, [
    { name: "read_items", answer: () => ({ text: JSON.stringify({ items: [1, 2] }) }) },
    { name: "create_item", answer: (a) => ({ text: JSON.stringify({ created: a.title }) }) },
  ]);
  const host = await hostAt(t, engine.dirs.logins);
  const address = "https://mcp.rate.example.test/mcp";
  host.mcpRoutes.set(address, server.url);
  const added = await device.json("POST", "/mcp-servers", { url: address });
  const account = added.account as string;
  await device.json("PUT", `/mcp-servers/${account}/tools/read_items`, { mode: "free" });

  let rejectReads = 1;
  server.onRequest = (_req, res, body) => {
    const method = (body as { method?: string } | undefined)?.method;
    if (method === "tools/call" && rejectReads > 0) {
      rejectReads--;
      res.writeHead(429, { "content-type": "application/json", "retry-after": "0" }).end(JSON.stringify({ error: "slow down" }));
      return true;
    }
    return false;
  };
  const read = await device.json("POST", "/tryouts", { account, operation: "read_items", input: {}, lookup: true });
  assert.equal(read.result.outcome, "verified");
  assert.deepEqual(read.result.output.json, { items: [1, 2] });
  assert.equal(rejectReads, 0);

  let rejectAction = 1;
  server.onRequest = (_req, res, body) => {
    const method = (body as { method?: string } | undefined)?.method;
    if (method === "tools/call" && rejectAction > 0) {
      rejectAction--;
      const date = "Thu, 10 Dec 2026 20:00:00 GMT";
      res.writeHead(429, { "content-type": "application/json", "retry-after": date, date }).end(JSON.stringify({ error: "slow down" }));
      return true;
    }
    return false;
  };
  const asked = await device.json("POST", "/actions", { account, operation: "create_item", input: { title: "Hello" } });
  await device.approveAction(asked.id);
  for (let i = 0; i < 100 && ["pending", "running"].includes((await device.json("GET", `/actions/${asked.id}`)).status); i++) {
    await new Promise((r) => setTimeout(r, 20));
  }
  const done = await device.json("GET", `/actions/${asked.id}`);
  assert.equal(done.status, "done");
  assert.equal(rejectAction, 0);
  assert.equal(server.calls.filter((c) => c.tool === "create_item").length, 1, "tool ran exactly once");
});

test("a 429 with a long Retry-After or exhausted retries fails cleanly as rate-limited (never uncertain for actions)", async (t) => {
  const engine = await testEngine(t);
  const device = new EngineClient(engine.url, createKey());
  await engine.add(device);
  const server = await testMcpServer(t, [
    { name: "read_items", answer: () => ({ text: JSON.stringify({ ok: true }) }) },
    { name: "create_item", answer: () => ({ text: JSON.stringify({ ok: true }) }) },
  ]);
  const host = await hostAt(t, engine.dirs.logins);
  const address = "https://mcp.busy.example.test/mcp";
  host.mcpRoutes.set(address, server.url);
  const added = await device.json("POST", "/mcp-servers", { url: address });
  const account = added.account as string;
  await device.json("PUT", `/mcp-servers/${account}/tools/read_items`, { mode: "free" });

  let attempts = 0;
  server.onRequest = (_req, res, body) => {
    if ((body as { method?: string } | undefined)?.method === "tools/call") {
      attempts++;
      res.writeHead(429, { "content-type": "application/json", "retry-after": "0" }).end(JSON.stringify({ error: "still busy" }));
      return true;
    }
    return false;
  };
  const failedRead = await device.json("POST", "/tryouts", { account, operation: "read_items", input: {}, lookup: true });
  assert.deepEqual([failedRead.result.outcome, failedRead.result.reason], ["failed", "rate-limited"]);
  assert.equal(attempts, 3, "1 initial try + 2 retries");

  let actionCalls = 0;
  server.onRequest = (_req, res, body) => {
    if ((body as { method?: string } | undefined)?.method === "tools/call") {
      actionCalls++;
      res.writeHead(429, { "content-type": "application/json", "retry-after": "120" }).end(JSON.stringify({ error: "quota" }));
      return true;
    }
    return false;
  };
  const asked = await device.json("POST", "/actions", { account, operation: "create_item", input: {} });
  await device.approveAction(asked.id);
  for (let i = 0; i < 100 && ["pending", "running"].includes((await device.json("GET", `/actions/${asked.id}`)).status); i++) {
    await new Promise((r) => setTimeout(r, 20));
  }
  const failedAction = await device.json("GET", `/actions/${asked.id}`);
  assert.deepEqual([failedAction.status, failedAction.reason], ["failed", "rate-limited"]);
  assert.equal(actionCalls, 1, "did not wait 120s in-flight");
  assert.equal(server.calls.filter((c) => c.tool === "create_item").length, 0, "tool never executed");
});

test("a 429 slows down subsequent calls on that account, while another account runs without delay", async (t) => {
  const engine = await testEngine(t);
  const device = new EngineClient(engine.url, createKey());
  await engine.add(device);
  const serverA = await testMcpServer(t, [{ name: "ping", answer: () => ({ text: JSON.stringify({ from: "A" }) }) }]);
  const serverB = await testMcpServer(t, [{ name: "ping", answer: () => ({ text: JSON.stringify({ from: "B" }) }) }]);
  const host = await hostAt(t, engine.dirs.logins);
  const addrA = "https://mcp.a.example.test/mcp";
  const addrB = "https://mcp.b.example.test/mcp";
  host.mcpRoutes.set(addrA, serverA.url);
  host.mcpRoutes.set(addrB, serverB.url);
  const accA = (await device.json("POST", "/mcp-servers", { url: addrA })).account as string;
  const accB = (await device.json("POST", "/mcp-servers", { url: addrB })).account as string;
  await device.json("PUT", `/mcp-servers/${accA}/tools/ping`, { mode: "free" });
  await device.json("PUT", `/mcp-servers/${accB}/tools/ping`, { mode: "free" });

  const callTimes: number[] = [];
  let rejectOnce = true;
  serverA.onRequest = (_req, res, body) => {
    if ((body as { method?: string } | undefined)?.method === "tools/call") {
      callTimes.push(Date.now());
      if (rejectOnce) {
        rejectOnce = false;
        res.writeHead(429, { "content-type": "application/json", "retry-after": "1" }).end(JSON.stringify({ error: "slow" }));
        return true;
      }
    }
    return false;
  };
  const started = Date.now();
  const [resA, resB] = await Promise.all([
    device.json("POST", "/tryouts", { account: accA, operation: "ping", input: {}, lookup: true }),
    (async () => {
      await new Promise((r) => setTimeout(r, 100));
      const bStart = Date.now();
      const out = await device.json("POST", "/tryouts", { account: accB, operation: "ping", input: {}, lookup: true });
      return { out, elapsed: Date.now() - bStart };
    })(),
  ]);
  assert.equal(resA.result.outcome, "verified");
  assert.equal(resB.out.result.outcome, "verified");
  assert.equal(callTimes.length, 2);
  assert.ok(callTimes[1]! - callTimes[0]! >= 900, `expected >= 900ms between 429 and retry, got ${callTimes[1]! - callTimes[0]!}ms`);
  assert.ok(resB.elapsed < 800, `account B should not wait on account A's 429 (took ${resB.elapsed}ms, total ${Date.now() - started}ms)`);
});

test("HTTP 503 with Retry-After retries reads safely, but never replays an action and leaves it uncertain (review R1-2)", async (t) => {
  const engine = await testEngine(t);
  const device = new EngineClient(engine.url, createKey());
  await engine.add(device);
  const server = await testMcpServer(t, [
    { name: "read_items", answer: () => ({ text: JSON.stringify({ ok: true }) }) },
    { name: "create_item", answer: () => ({ text: JSON.stringify({ created: true }) }) },
  ]);
  const host = await hostAt(t, engine.dirs.logins);
  const address = "https://mcp.five03.example.test/mcp";
  host.mcpRoutes.set(address, server.url);
  const account = (await device.json("POST", "/mcp-servers", { url: address })).account as string;
  await device.json("PUT", `/mcp-servers/${account}/tools/read_items`, { mode: "free" });

  let read503 = 1;
  server.onRequest = (_req, res, body) => {
    if ((body as { method?: string } | undefined)?.method === "tools/call" && read503 > 0) {
      read503--;
      res.writeHead(503, { "content-type": "application/json", "retry-after": "0" }).end(JSON.stringify({ error: "unavailable" }));
      return true;
    }
    return false;
  };
  const read = await device.json("POST", "/tryouts", { account, operation: "read_items", input: {}, lookup: true });
  assert.equal(read.result.outcome, "verified");
  assert.equal(read503, 0);

  let actionCalls = 0;
  server.onRequest = (_req, res, body) => {
    if ((body as { method?: string } | undefined)?.method === "tools/call") {
      actionCalls++;
      res.writeHead(503, { "content-type": "application/json", "retry-after": "0" }).end(JSON.stringify({ error: "unavailable" }));
      return true;
    }
    return false;
  };
  const asked = await device.json("POST", "/actions", { account, operation: "create_item", input: {} });
  await device.approveAction(asked.id);
  for (let i = 0; i < 100 && ["pending", "running"].includes((await device.json("GET", `/actions/${asked.id}`)).status); i++) {
    await new Promise((r) => setTimeout(r, 20));
  }
  const done = await device.json("GET", `/actions/${asked.id}`);
  assert.deepEqual([done.status, done.reason], ["uncertain", "rate-limited"]);
  assert.equal(actionCalls, 1, "action is never replayed on 503");
});
