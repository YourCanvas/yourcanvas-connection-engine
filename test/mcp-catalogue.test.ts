import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { createKey, EngineClient } from "../src/client/client.ts";
import { testEngine } from "./support/engine.ts";
import { gallerySource } from "./support/gallery.ts";
import { hostAt } from "./support/logins.ts";
import { testMcpServer } from "./support/mcp-server.ts";

const ENTRY = path.resolve(import.meta.dirname, "fixtures/mcp/standin-mcp");
const FEEDS = gallerySource("feeds");
const ADDRESS = "https://mcp.automations.example.test/api/connect";

async function laptop(t: TestContext) {
  const engine = await testEngine(t, { catalogue: [FEEDS, ENTRY] });
  const device = new EngineClient(engine.url, createKey());
  await engine.add(device);
  return { engine, device };
}

test("the catalogue lists an MCP server of the gallery apart from its sources, in the language asked, and never adds it as a source", async (t) => {
  const { device } = await laptop(t);
  const catalogue = await device.json("GET", "/catalogue");
  assert.deepEqual(catalogue.sources.map((s: { id: string }) => s.id), ["feeds"], "not a source");
  assert.deepEqual(catalogue.mcpServers, [{
    id: "standin-mcp", name: "Stand-in Automations", category: "tools", address: ADDRESS,
    about: "Connects your assistant to the apps you link there.", costs: "Uses tasks from your Stand-in plan.",
    note: "One write switch covers every connected app. For a switch per action, pick one at automations.example.test.", added: false,
  }]);
  const dutch = (await device.json("GET", "/catalogue?language=nl")).mcpServers[0];
  assert.equal(dutch.name, "Stand-in Automations", "a brand keeps its name");
  assert.equal(dutch.costs, "Gebruikt taken van je Stand-in-abonnement.");
  await assert.rejects(device.json("POST", "/packages", { source: "standin-mcp" }), /"code":"source is an mcp server"/);
  assert.deepEqual(await device.json("GET", "/packages"), []);
});

test("an MCP server of the catalogue is added once the person adds a server at its address, and says which", async (t) => {
  const { device } = await laptop(t);
  const added = await device.json("POST", "/mcp-servers", { url: `${ADDRESS}/` });
  const [server] = (await device.json("GET", "/catalogue")).mcpServers;
  assert.equal(server.added, true, "the same origin and path");
  assert.equal(server.account, added.account);
});

test("an MCP server's address with a key in it is refused before anything is sent or kept", async (t) => {
  const { engine, device } = await laptop(t);
  const host = await hostAt(t, engine.dirs.logins);
  for (const url of [`${ADDRESS}?token=abc`, `${ADDRESS}?api_key=abc`, "https://me:pw@mcp.example.test/"]) {
    await assert.rejects(device.json("POST", "/mcp-servers/probe", { url }), /"code":"mcp address secret"/, url);
    await assert.rejects(device.json("POST", "/mcp-servers", { url }), /"code":"mcp address secret"/, url);
  }
  assert.deepEqual(await device.json("GET", "/mcp-servers"), []);
  assert.ok(!host.asked.some((a) => a.startsWith("mcp ")), "nothing reached the host");
});

test("source format 20: an MCP server of the catalogue exposes own-app metadata (needs, help, scopes, claim)", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "yc-mcp-cat20-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(ENTRY, dir, { recursive: true });
  const src = JSON.parse(readFileSync(path.join(dir, "source.json"), "utf8"));
  src.mcp = {
    ...src.mcp,
    needs: "own-app",
    help: "https://automations.example.test/docs/oauth",
    scopes: ["read", "write"],
    authorize: { access_type: "offline" },
    account: { claim: "email" },
  };
  writeFileSync(path.join(dir, "source.json"), JSON.stringify(src));
  const engine = await testEngine(t, { catalogue: [FEEDS, dir] });
  const device = new EngineClient(engine.url, createKey());
  await engine.add(device);
  const [server] = (await device.json("GET", "/catalogue")).mcpServers;
  assert.equal(server.needs, "own-app");
  assert.equal(server.help, "https://automations.example.test/docs/oauth");
  assert.deepEqual(server.scopes, ["read", "write"]);
  assert.deepEqual(server.authorize, { access_type: "offline" });
  assert.equal(server.claim, "email");
});

test("source format 20: an official MCP entry with account.tool enforces identity lookup before running reads", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "yc-mcp-lookup-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(ENTRY, dir, { recursive: true });
  const src = JSON.parse(readFileSync(path.join(dir, "source.json"), "utf8"));
  src.mcp = {
    ...src.mcp,
    tools: { whoami: "read", read_items: "read" },
    account: { tool: "whoami", extract: "structured", path: "login" },
  };
  writeFileSync(path.join(dir, "source.json"), JSON.stringify(src));
  mkdirSync(path.join(dir, "operations"), { recursive: true });
  writeFileSync(path.join(dir, "operations/items.list.json"), JSON.stringify({
    id: "items.list", title: "List items", description: "Lists items.", effect: "read", tool: "read_items",
    input: { type: "object", properties: {}, additionalProperties: false },
    output: { type: "object", properties: { items: { type: "array", items: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false } } }, required: ["items"], additionalProperties: false },
    extract: "structured",
    map: { items: { path: "items", default: [], each: { id: { path: "id" } } } },
  }));

  const calls: string[] = [];
  let identity: string | undefined;
  const server = await testMcpServer(t, [
    { name: "whoami", answer: () => (calls.push("whoami"), { text: "", structured: identity ? { login: identity } : {} }) },
    { name: "read_items", answer: () => (calls.push("read_items"), { text: "", structured: { items: [{ id: "1" }] } }) },
  ]);
  const engine = await testEngine(t, { catalogue: [FEEDS, dir] });
  const host = await hostAt(t, engine.dirs.logins);
  host.mcpRoutes.set(ADDRESS, server.url);
  const device = new EngineClient(engine.url, createKey());
  await engine.add(device);
  const added = await device.json("POST", "/mcp-servers", { url: ADDRESS });

  const denied = await device.json("POST", "/tryouts", { account: added.account, operation: "items.list", input: {} });
  assert.equal(denied.result.outcome, "failed");
  assert.equal(denied.result.reason, "mcp needs sign-in");
  assert.deepEqual(calls, ["whoami"]);

  calls.length = 0;
  identity = "alice";
  const ok = await device.json("POST", "/tryouts", { account: added.account, operation: "items.list", input: {} });
  assert.equal(ok.result.outcome, "verified");
  assert.deepEqual(ok.result.output, { items: [{ id: "1" }] });
  assert.deepEqual(calls, ["whoami", "read_items"]);
  const listedOn = (await device.json("GET", "/operations")).find((o: { source: string; id: string }) => o.source === "standin-mcp" && o.id === "items.list");
  assert.deepEqual(listedOn.on, [added.account]);

  await device.json("PUT", `/mcp-servers/${encodeURIComponent(added.account)}/tools/whoami`, { on: false });
  const listedOff = (await device.json("GET", "/operations")).find((o: { source: string; id: string }) => o.source === "standin-mcp" && o.id === "items.list");
  assert.deepEqual(listedOff.on, []);
  calls.length = 0;
  const blocked = await device.json("POST", "/tryouts", { account: added.account, operation: "items.list", input: {} });
  assert.equal(blocked.result.outcome, "failed");
  assert.equal(blocked.result.reason, "changed");
  assert.deepEqual(calls, []);
});
