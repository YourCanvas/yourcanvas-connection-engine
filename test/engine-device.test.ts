import assert from "node:assert/strict";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { createKey, EngineClient, signApproval, signatureHeaders } from "../src/client/client.ts";
import { Keys } from "../src/keys.ts";
import { routes } from "../src/protocol/routes.ts";
import { signedInAccount } from "./support/accounts.ts";
import { MAIL, setup, stubAction, WEBMAIL_PACKAGE } from "./support/actions.ts";
import { hostKey, TEST_HOST_KEY, testEngine } from "./support/engine.ts";
import { gallerySource } from "./support/gallery.ts";

const ENGINE_ROUTES = [
  "POST /tokens", "DELETE /tokens/{id}", "GET /tokens", "GET /operations", "GET /accounts", "GET /actions",
  "GET /actions/{id}", "GET /events", "GET /catalogue", "POST /render", "POST /accounts/{id}/operations/{operation}/warm",
  "GET /mcp-servers", "POST /packages/shared", "POST /test-reads",
];
const ENGINE_ONLY = new Set(["POST /tokens", "POST /render", "POST /test-reads"]);
const HOST_ROUTES = [...ENGINE_ROUTES.filter((r) => !ENGINE_ONLY.has(r) && !r.endsWith("/warm")), "PUT /host/devices"];

const FEEDS = gallerySource("feeds");

const table = routes({ db: undefined!, keys: undefined!, events: undefined!, packages: [], sources: undefined!, profiles: undefined!, open: undefined!, actions: undefined!, mcp: undefined!, mcpServers: undefined!, testAll: undefined!, now: Date.now, startedAt: "", signIns: undefined!, views: undefined!, novncDir: "" });
const signedRoutes = table.filter((r) => r.signed);

async function withEngineDevice(t: TestContext) {
  const s = await setup(t);
  return { ...s, engineDevice: await s.engine.assistant() };
}

async function call(url: string, by: EngineClient, method: string, routePath: string): Promise<{ status: number; error?: string; code?: string }> {
  const p = routePath.replace(/\{\w+\+?\}/g, "x");
  const body = method === "GET" ? "" : routePath === "/host/devices" ? "[]" : "{}";
  const stop = new AbortController();
  const res = await fetch(`${url}${p}`, {
    method, signal: stop.signal, body: body || undefined,
    headers: { "content-type": "application/json", ...(await signatureHeaders(by.key, method, p, body)) },
  });
  if (res.headers.get("content-type")?.includes("text/event-stream")) {
    stop.abort();
    return { status: res.status };
  }
  const answer = await res.json().catch(() => null);
  return { status: res.status, error: answer?.error, code: answer?.code };
}

test("an engine gets through on exactly its routes and is refused every other signed route", async (t) => {
  const s = await withEngineDevice(t);
  assert.deepEqual(signedRoutes.filter((r) => r.forEngine).map((r) => `${r.method} ${r.path}`).sort(), [...ENGINE_ROUTES].sort());
  for (const r of signedRoutes) {
    const name = `${r.method} ${r.path}`;
    const { status, error } = await call(s.engine.url, s.engineDevice, r.method, r.path);
    if (ENGINE_ROUTES.includes(name)) assert.notEqual(status, 403, `${name}: ${error}`);
    else if (r.host) assert.deepEqual([status, error], [403, "Only the host may do this."], name);
    else {
      assert.equal(status, 403, name);
      assert.equal(error, "An engine may not do this. It may only issue and revoke tokens, read operations, accounts, actions, events, the catalogue and MCP servers, look at a shared source, try a read by its shape, and draw widgets.", name);
    }
  }
  assert.equal((await call(s.engine.url, s.device, "GET", "/packages")).status, 200);
});

test("the host gets through on an engine's routes but issuing a token, and its own; a person's device on every route but those two", async (t) => {
  const s = await withEngineDevice(t);
  for (const r of signedRoutes) {
    const name = `${r.method} ${r.path}`;
    const person = await call(s.engine.url, s.device, r.method, r.path);
    if (r.host || r.engineOnly) assert.equal(person.status, 403, name);
    else assert.notEqual(person.status, 403, `${name}: ${person.error}`);
    const host = await call(s.engine.url, s.engine.host, r.method, r.path);
    if (HOST_ROUTES.includes(name)) assert.notEqual(host.status, 403, `${name}: ${host.error}`);
    else assert.equal(host.status, 403, name);
    if (r.host) await s.engine.sendList();
  }
});

test("an engine reads the catalogue, in English whatever language it asks for, and can never add or remove a source", async (t) => {
  const stub = stubAction();
  const engine = await testEngine(t, { packages: [WEBMAIL_PACKAGE], catalogue: [WEBMAIL_PACKAGE, FEEDS], runAction: stub.run });
  const laptop = new EngineClient(engine.url, createKey());
  await engine.add(laptop);
  const assistant = await engine.assistant();

  const listed = await assistant.json("GET", "/catalogue?language=nl-NL");
  assert.deepEqual(listed, await laptop.json("GET", "/catalogue"), "the same listing as a person's in English");
  const feeds = listed.sources.find((s: { id: string }) => s.id === "feeds");
  assert.equal(feeds.name, "Feeds");
  assert.equal(feeds.operations[0].language, undefined);
  assert.deepEqual(listed.sources.map((s: { id: string; added: boolean }) => [s.id, s.added]), [["feeds", false], ["webmail", true]]);

  for (const [method, where, body] of [["POST", "/packages", { source: "feeds" }], ["DELETE", "/packages/webmail", undefined]] as const) {
    await assert.rejects(assistant.json(method, where, body), /engine may not do this/);
  }
  assert.deepEqual((await laptop.json("GET", "/packages")).map((p: { id: string }) => p.id), ["webmail"]);
  assert.ok(!(await laptop.json("GET", "/log?limit=50")).some((l: { event: string }) => l.event === "source added" || l.event === "source removed"));
});

test("an engine issues run tokens for every account, lists and revokes them; a builder token is refused", async (t) => {
  const s = await withEngineDevice(t);
  const other = signedInAccount(s.engine.dirs.home, { source: "webmail", name: "bob@mail.test", settings: { server: "http://192.0.2.1:8080" } });
  const run = await s.engineDevice.json("POST", "/tokens", { kind: "run", accounts: [s.account.id, other.id] });
  const one = await s.engineDevice.json("POST", "/tokens", { kind: "run", accounts: [other.id] });
  assert.deepEqual([run.accounts, one.accounts, run.issuedBy], [[s.account.id, other.id], [other.id], s.engineDevice.key.device]);
  await assert.rejects(s.engineDevice.json("POST", "/tokens", { kind: "builder", accounts: [other.id] }), (e: Error & { status?: number }) => e.status === 400 && /A token is a run token/.test(e.message));
  assert.equal((await s.engineDevice.json("GET", "/tokens")).length, 2);
  assert.equal((await s.engineDevice.json("DELETE", `/tokens/${run.id}`)).endedWhy, "revoked");
});

test("an approval is a person's device's signature on the key list: an engine's key, the host's and a key taken off never pass", async (t) => {
  const s = await withEngineDevice(t);
  const action = await s.device.json("POST", "/actions", { account: s.account.id, operation: "mail.send", input: MAIL });
  const bytes = Buffer.from(action.fields, "utf8");
  const keys = new Keys(TEST_HOST_KEY);
  keys.take(s.engine.list);
  assert.equal(keys.signedByPerson(s.engineDevice.key.device!, bytes, signApproval(s.engineDevice.key, action.fields)), false);
  assert.equal(keys.signedByPerson("host", bytes, signApproval(hostKey(), action.fields)), false);
  assert.equal(keys.signedByPerson(s.device.key.device!, bytes, signApproval(s.engineDevice.key, action.fields)), false, "another key than the device's");
  assert.equal(keys.signedByPerson(s.device.key.device!, bytes, signApproval(s.device.key, action.fields)), true);
  keys.take(s.engine.list.filter((e) => e.role === "engine"));
  assert.equal(keys.signedByPerson(s.device.key.device!, bytes, signApproval(s.device.key, action.fields)), false, "taken off the list");

  await assert.rejects(s.engineDevice.approveAction(action.id), /engine may not/);
  await assert.rejects(s.engine.host.json("POST", `/actions/${action.id}/approve`, { fields: action.fields, signature: signApproval(hostKey(), action.fields) }), /The host may not do this/);
  await assert.rejects(s.device.json("POST", `/actions/${action.id}/approve`, { fields: action.fields, signature: signApproval(s.engineDevice.key, action.fields) }), /"code":"approval refused"/);
  assert.equal((await s.device.json("GET", `/actions/${action.id}`)).status, "pending");
  assert.equal(s.stub.calls.length, 0);
});

test("an engine taken off the key list is refused on every signed route", async (t) => {
  const s = await withEngineDevice(t);
  await s.engine.remove(s.engineDevice);
  for (const r of signedRoutes) {
    const { status, code } = await call(s.engine.url, s.engineDevice, r.method, r.path);
    assert.equal(status, 401, `${r.method} ${r.path}`);
    assert.equal(code, "device not on key list");
  }
});

