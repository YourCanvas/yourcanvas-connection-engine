import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { createKey, EngineClient } from "../src/client/client.ts";
import { SCHEMA_VERSION } from "../src/store.ts";
import { testEngine, type TestEngine } from "./support/engine.ts";
import { gallerySource } from "./support/gallery.ts";
import { galleryMinimum, MINIMUM_FILE, minimumText } from "./support/gallery-minimum.ts";
import { hostAt } from "./support/logins.ts";
import { testMcpServer, type TestTool } from "./support/mcp-server.ts";

const ADDRESS = "https://mcp.board.example.test/v1";
const ANSWER = { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false };
const ASK_INPUT = { type: "object", properties: { prompt: { type: "string", maxLength: 500 } }, required: ["prompt"], additionalProperties: false };

function writeEntry(dir: string, askJudged: "read" | "write"): void {
  mkdirSync(path.join(dir, "operations"), { recursive: true });
  const write = (name: string, value: unknown) => writeFileSync(path.join(dir, name), JSON.stringify(value));
  write("source.json", {
    id: "board", name: "Board", kind: "mcp", category: "work", site: "https://board.example.test", about: "Connects your assistant to your boards.",
    mcp: { url: ADDRESS, tools: { boardRead: "read", boardAsk: askJudged, cardWrite: "write", boardPlan: "write" } },
  });
  write("operations/board.ask.json", {
    id: "board.ask", title: "Ask about a board", description: "Asks the board's assistant a question.", effect: askJudged === "read" ? "read" : "action",
    tool: "boardAsk", input: ASK_INPUT, output: ANSWER, extract: "text-json",
  });
  writeFileSync(path.join(dir, "LICENSE"), "MIT");
}

function entry(t: TestContext): string {
  const dir = path.join(mkdtempSync(path.join(os.tmpdir(), "yce-judged-")), "board");
  t.after(() => rmSync(path.dirname(dir), { recursive: true, force: true }));
  writeEntry(dir, "read");
  return dir;
}

const TOOLS: TestTool[] = ["boardRead", "boardAsk", "cardWrite", "boardPlan", "boardAdmin"].map((name) => ({
  name, description: `The ${name} tool.`, inputSchema: { type: "object", properties: { prompt: { type: "string" } } }, answer: () => ({ text: JSON.stringify({ text: "ok" }) }),
}));

type Modes = Record<string, [boolean, string]>;

async function modes(device: EngineClient, account: string): Promise<Modes> {
  const server = await device.json("GET", `/mcp-servers/${account}`);
  return Object.fromEntries(server.tools.map((x: { name: string; on: boolean; mode: string }) => [x.name, [x.on, x.mode]]));
}

const askedAgain = (home: string): string[] => {
  const db = new DatabaseSync(path.join(home, "engine.db"), { readOnly: true });
  try {
    return (db.prepare("select detail from log where event = 'mcp tool set to ask first' order by id").all() as Array<{ detail: string }>).map((r) => JSON.parse(r.detail).tool);
  } finally {
    db.close();
  }
};

function inStore(home: string, change: (db: DatabaseSync) => void): void {
  const db = new DatabaseSync(path.join(home, "engine.db"));
  try {
    change(db);
  } finally {
    db.close();
  }
}

/** The gallery judges boardAsk a write; the engine takes that catalogue when it starts again, as a home does. */
async function judgeAskWrite(t: TestContext, engine: TestEngine, device: EngineClient): Promise<{ engine: TestEngine; device: EngineClient }> {
  await engine.close();
  writeEntry(path.join(engine.catalogue, "board"), "write");
  await engine.publish();
  const next = await testEngine(t, { dirs: engine.dirs });
  return { engine: next, device: new EngineClient(next.url, device.key) };
}

async function startAgain(t: TestContext, engine: TestEngine, device: EngineClient, publish = true): Promise<{ engine: TestEngine; device: EngineClient }> {
  await engine.close();
  if (publish) await engine.publish();
  const next = await testEngine(t, { dirs: engine.dirs });
  return { engine: next, device: new EngineClient(next.url, device.key) };
}

async function withBoard(t: TestContext) {
  const engine = await testEngine(t, { catalogue: [entry(t)] });
  const device = new EngineClient(engine.url, createKey());
  await engine.add(device);
  const server = await testMcpServer(t, TOOLS.map((x) => ({ ...x })));
  const host = await hostAt(t, engine.dirs.logins);
  host.mcpRoutes.set(ADDRESS, server.url);
  const account = (await device.json("POST", "/mcp-servers", { url: ADDRESS })).account as string;
  return { engine, device, server, host, account };
}

test("a catalogue that stops judging a tool a read puts it on Ask first, typed and raw, keeps the person's own grant and what is off, and does it once", async (t) => {
  const board = await withBoard(t);
  const { account } = board;
  let { engine, device } = board;
  assert.deepEqual(await modes(device, account), {
    boardRead: [true, "free"], boardAsk: [true, "free"], cardWrite: [true, "ask"], boardPlan: [true, "ask"], boardAdmin: [true, "ask"],
  });
  await device.json("PUT", `/mcp-servers/${account}/tools/boardPlan`, { mode: "free" });
  await device.json("PUT", `/mcp-servers/${account}/tools/boardAdmin`, { on: false });

  ({ engine, device } = await judgeAskWrite(t, engine, device));
  const after = { boardRead: [true, "free"], boardAsk: [true, "ask"], cardWrite: [true, "ask"], boardPlan: [true, "free"], boardAdmin: [false, "ask"] };
  assert.deepEqual(await modes(device, account), after, "boardAsk asks first; the person's grant on boardPlan holds; boardAdmin stays off");
  assert.deepEqual(askedAgain(engine.dirs.home), ["boardAsk"]);

  const assistant = await engine.assistant();
  const token = (await assistant.json("POST", "/tokens", { kind: "run", accounts: [account] })).token as string;
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
  const client = new Client({ name: "test assistant", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${engine.url}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  t.after(() => client.close());
  const listed = (await client.callTool({ name: "list_operations", arguments: {} })).structuredContent as { operations: Array<{ operation: string; effect: string }> };
  const effects = Object.fromEntries(listed.operations.map((o) => [o.operation, o.effect]));
  assert.equal(effects["board.ask"], "action", "the typed operation is an action");
  assert.equal(effects.boardAsk, "action", "the raw tool is an action");
  const read = await client.callTool({ name: "run_read", arguments: { account, operation: "board.ask", input: { prompt: "What is late?" } } });
  assert.equal(read.isError, true);
  assert.match((read.content as Array<{ text: string }>)[0]!.text, /action/);

  await client.close();
  ({ engine, device } = await startAgain(t, engine, device));
  assert.deepEqual(await modes(device, account), after, "a second catalogue changes nothing");
  assert.deepEqual(askedAgain(engine.dirs.home), ["boardAsk"], "and logs nothing again");

  await device.json("PUT", `/mcp-servers/${account}/tools/boardAsk`, { mode: "free" });
  ({ engine, device } = await startAgain(t, engine, device));
  assert.equal((await modes(device, account)).boardAsk![1], "free", "the person's own Without asking, given after the change, holds");
});

test("a changed tool the person takes again asks first, unless they choose Without asking for the new version", async (t) => {
  const { device, server, account } = await withBoard(t);
  await device.json("PUT", `/mcp-servers/${account}/tools/boardPlan`, { mode: "free" });
  server.tools.find((x) => x.name === "boardPlan")!.description = "Plans and now also moves cards.";
  const refreshed = await device.json("POST", `/mcp-servers/${account}/refresh`);
  const plan = refreshed.tools.find((x: { name: string }) => x.name === "boardPlan");
  assert.equal(plan.state, "changed");
  const taken = await device.json("PUT", `/mcp-servers/${account}/tools/boardPlan`, { on: true, digest: plan.listed.digest });
  assert.equal(taken.mode, "ask", "the grant was for the version before");
  const granted = await device.json("PUT", `/mcp-servers/${account}/tools/boardPlan`, { mode: "free" });
  assert.equal(granted.mode, "free");
});

test("an existing home: the kept catalogue, offline, sets back what no grant proves before first use; upgrade, repeat, downgrade and upgrade again", async (t) => {
  const first = await withBoard(t);
  const { account } = first;
  const home = first.engine.dirs.home;
  let { device } = first;
  await device.json("PUT", `/mcp-servers/${account}/tools/boardPlan`, { mode: "free" });
  await device.json("PUT", `/mcp-servers/${account}/tools/cardWrite`, { on: false });
  await device.json("PUT", `/mcp-servers/${account}/tools/cardWrite`, { on: true, mode: "free" });
  const taken = await judgeAskWrite(t, first.engine, device);
  device = taken.device;
  await taken.engine.close();

  inStore(home, (db) => {
    db.prepare("update mcp_tools set mode = 'free' where account = ? and name in ('boardAsk', 'boardAdmin')").run(account);
    db.prepare("delete from engine where key = 'mcp tool grants'").run();
    db.prepare("delete from log where event = 'mcp tool set to ask first'").run();
  });
  first.host.gallery = { error: "offline" };

  const upgraded = await testEngine(t, { dirs: first.engine.dirs });
  const again = new EngineClient(upgraded.url, device.key);
  assert.deepEqual(await modes(again, account), {
    boardRead: [true, "free"], boardAsk: [true, "ask"], cardWrite: [true, "free"], boardPlan: [true, "ask"], boardAdmin: [true, "ask"],
  }, "a switch from Ask first in the log proves cardWrite; boardPlan's log shows no switch from Ask first, so it asks again");
  assert.deepEqual(askedAgain(home), ["boardAsk", "boardPlan", "boardAdmin"]);
  await upgraded.close();

  const repeat = await testEngine(t, { dirs: first.engine.dirs });
  assert.deepEqual(askedAgain(home), ["boardAsk", "boardPlan", "boardAdmin"], "starting again changes nothing");
  await repeat.close();

  inStore(home, (db) => {
    assert.equal((db.prepare("pragma user_version").get() as { user_version: number }).user_version, SCHEMA_VERSION, "no store step, so an engine before it still opens the store");
    const digest = (name: string) => (db.prepare("select digest from mcp_tools where account = ? and name = ?").get(account, name) as { digest: string }).digest;
    const log = db.prepare("insert into log (at, who, event, detail) values (?, 'older-engine', 'mcp tool switched', ?)");
    log.run(new Date().toISOString(), JSON.stringify({ account, tool: "boardAsk", on: true, mode: "free", digest: digest("boardAsk") }));
    db.prepare("update mcp_tools set mode = 'free' where account = ? and name = 'boardAsk'").run(account);
    log.run(new Date().toISOString(), JSON.stringify({ account, tool: "cardWrite", on: true, mode: "ask", digest: digest("cardWrite") }));
    db.prepare("update mcp_tools set mode = 'ask' where account = ? and name = 'cardWrite'").run(account);
  });

  const reupgraded = await testEngine(t, { dirs: first.engine.dirs });
  const last = new EngineClient(reupgraded.url, device.key);
  const now = await modes(last, account);
  assert.deepEqual([now.boardAsk, now.cardWrite], [[true, "free"], [true, "ask"]], "what the person chose on the older engine holds");
  assert.deepEqual(askedAgain(home), ["boardAsk", "boardPlan", "boardAdmin"]);
});

test("the gallery's monday.com and Stripe: a new account starts Ask first on the tools whose reads are not verified, and their typed operations are actions", async (t) => {
  const monday = gallerySource("monday");
  const stripe = gallerySource("stripe");
  const engine = await testEngine(t, { catalogue: [monday, stripe] });
  const device = new EngineClient(engine.url, createKey());
  await engine.add(device);
  const host = await hostAt(t, engine.dirs.logins);
  const unverified = { "https://mcp.monday.com/mcp": ["all_api_read", "invoke_process_planner", "onboard_to_monday", "vibe_ask"], "https://mcp.stripe.com/": ["manage_stripe_accounts"] };
  for (const [url, tools] of Object.entries(unverified)) {
    const server = await testMcpServer(t, [...tools, "get_board_info", "stripe_api_read"].map((name) => ({ name })));
    host.mcpRoutes.set(url, server.url);
    const account = (await device.json("POST", "/mcp-servers", { url })).account as string;
    const got = await modes(device, account);
    for (const tool of tools) assert.deepEqual(got[tool], [true, "ask"], tool);
  }
  const ops = await device.json("GET", "/operations");
  const effect = (id: string) => ops.find((o: { source: string; id: string }) => o.source === "monday" && o.id === id)?.effect;
  assert.equal(effect("api.graphql.read"), "action");
  assert.equal(effect("vibe.ask"), "action");
});

const OLD_READS: Record<string, string[]> = { monday: ["all_api_read", "invoke_process_planner", "onboard_to_monday", "vibe_ask"], stripe: ["manage_stripe_accounts"] };
const OLD_TYPED_READS = ["api.graphql.read", "vibe.ask"];

/** The gallery's monday.com and Stripe as an older catalogue labels them: five of their tools and two typed operations as reads. */
function oldMondayAndStripe(t: TestContext): string[] {
  const root = mkdtempSync(path.join(os.tmpdir(), "yce-old-gallery-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return Object.entries(OLD_READS).map(([id, reads]) => {
    const dir = path.join(root, id);
    cpSync(gallerySource(id), dir, { recursive: true });
    const source = JSON.parse(readFileSync(path.join(dir, "source.json"), "utf8"));
    for (const tool of reads) source.mcp.tools[tool] = "read";
    writeFileSync(path.join(dir, "source.json"), JSON.stringify(source, null, 2));
    for (const op of OLD_TYPED_READS) {
      const file = path.join(dir, "operations", `${op}.json`);
      if (!existsSync(file)) continue;
      const { sendsOut: _, ...manifest } = JSON.parse(readFileSync(file, "utf8"));
      writeFileSync(file, JSON.stringify({ ...manifest, effect: "read" }, null, 2));
    }
    return dir;
  });
}

test("an existing home that keeps a catalogue from before monday.com and Stripe stopped vouching for five reads: offline they ask first again, typed and raw, once; other reads and the person's own grant hold", async (t) => {
  const engine = await testEngine(t, { catalogue: oldMondayAndStripe(t) });
  const device = new EngineClient(engine.url, createKey());
  await engine.add(device);
  const host = await hostAt(t, engine.dirs.logins);
  const urls: Record<string, string> = { monday: "https://mcp.monday.com/mcp", stripe: "https://mcp.stripe.com/" };
  const stillRead: Record<string, string> = { monday: "get_board_info", stripe: "stripe_api_read" };
  const accounts: Record<string, string> = {};
  for (const [id, reads] of Object.entries(OLD_READS)) {
    const server = await testMcpServer(t, [...reads, stillRead[id]!].map((name) => ({ name, answer: () => ({ text: "{}" }) })));
    host.mcpRoutes.set(urls[id]!, server.url);
    accounts[id] = (await device.json("POST", "/mcp-servers", { url: urls[id] })).account as string;
  }
  await device.json("PUT", `/mcp-servers/${accounts.monday}/tools/invoke_process_planner`, { mode: "free" });
  await engine.close();
  inStore(engine.dirs.home, (db) => {
    const free = db.prepare("update mcp_tools set mode = 'free' where account = ? and name = ?");
    for (const [id, reads] of Object.entries(OLD_READS)) for (const tool of reads) free.run(accounts[id]!, tool);
  });
  host.gallery = { error: "offline" };

  const expected = {
    monday: { all_api_read: "ask", invoke_process_planner: "free", onboard_to_monday: "ask", vibe_ask: "ask", get_board_info: "free" },
    stripe: { manage_stripe_accounts: "ask", stripe_api_read: "free" },
  };
  const askedOnce = ["all_api_read", "onboard_to_monday", "vibe_ask", "manage_stripe_accounts"];
  const check = async (next: TestEngine, why: string) => {
    const again = new EngineClient(next.url, device.key);
    for (const [id, want] of Object.entries(expected)) {
      const got = await modes(again, accounts[id]!);
      assert.deepEqual(Object.fromEntries(Object.keys(want).map((tool) => [tool, got[tool]![1]])), want, `${id}: ${why}`);
    }
    assert.deepEqual(askedAgain(next.dirs.home).sort(), [...askedOnce].sort(), why);
    const ops = await again.json("GET", "/operations");
    for (const op of OLD_TYPED_READS) assert.equal(ops.find((o: { source: string; id: string }) => o.source === "monday" && o.id === op)?.effect, "action", `${op}: ${why}`);
    return again;
  };

  const offline = await testEngine(t, { dirs: engine.dirs });
  await check(offline, "the kept catalogue, offline");
  const assistant = await offline.assistant();
  const token = (await assistant.json("POST", "/tokens", { kind: "run", accounts: [accounts.monday] })).token as string;
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
  const client = new Client({ name: "test assistant", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${offline.url}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  const listed = (await client.callTool({ name: "list_operations", arguments: {} })).structuredContent as { operations: Array<{ operation: string; effect: string }> };
  const effects = Object.fromEntries(listed.operations.map((o) => [o.operation, o.effect]));
  assert.deepEqual([effects["api.graphql.read"], effects.all_api_read, effects.vibe_ask, effects.get_board_info], ["action", "action", "action", "read"]);
  const read = await client.callTool({ name: "run_read", arguments: { account: accounts.monday, operation: "api.graphql.read", input: { query: "{ me { id } }" } } });
  assert.equal(read.isError, true, "the old typed read runs only with approval");
  await client.close();
  await offline.close();

  const repeat = await testEngine(t, { dirs: engine.dirs });
  await check(repeat, "starting again changes nothing");
  await repeat.close();

  for (const id of Object.keys(OLD_READS)) cpSync(gallerySource(id), path.join(engine.catalogue, id), { recursive: true });
  await engine.publish();
  const refreshed = await testEngine(t, { dirs: engine.dirs });
  await check(refreshed, "the gallery's current catalogue changes nothing more");
});

test("src/gallery-minimum.json covers current and retired actions (node test/support/gallery-minimum.ts writes it)", () => {
  assert.equal(readFileSync(MINIMUM_FILE, "utf8"), minimumText(galleryMinimum()));
});

test("an engine reads an account's address without its query, fragment or user; the person and the connection keep it whole", async (t) => {
  const engine = await testEngine(t);
  const device = new EngineClient(engine.url, createKey());
  await engine.add(device);
  await hostAt(t, engine.dirs.logins);
  const server = await testMcpServer(t, [{ name: "search" }]);
  const url = `${server.url}?workspace=team-7`;
  const account = (await device.json("POST", "/mcp-servers", { url })).account as string;
  const assistant = await engine.assistant();
  const seen = (await assistant.json("GET", "/accounts")).find((a: { id: string }) => a.id === account);
  assert.equal(seen.settings.url, server.url);
  assert.doesNotMatch(JSON.stringify(await assistant.json("GET", "/accounts")), /team-7/);
  assert.doesNotMatch(JSON.stringify(await assistant.json("GET", "/mcp-servers")), /team-7/);
  const own = (await device.json("GET", "/accounts")).find((a: { id: string }) => a.id === account);
  assert.equal(own.settings.url, url, "the person sees the whole address");
  await device.json("POST", `/mcp-servers/${account}/refresh`);
  assert.ok(server.requests.length > 0, "the connection still reaches the server at its whole address");
});

test("a server's refusal that names the account's address keeps the address's query out of the problem, for the person and an engine alike", async (t) => {
  const http = await import("node:http");
  const srv = http.createServer(async (req, res) => {
    for await (const _ of req);
    const echoed = `Workspace not allowed for http://${req.headers.host}${req.url} (workspace team-7341).`;
    res.writeHead(403, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: 0, error: { code: -32000, message: echoed } }));
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  t.after(() => new Promise<void>((r) => (srv.closeAllConnections(), srv.close(() => r()))));
  const engine = await testEngine(t);
  const device = new EngineClient(engine.url, createKey());
  await engine.add(device);
  await hostAt(t, engine.dirs.logins);
  const url = `http://127.0.0.1:${(srv.address() as import("node:net").AddressInfo).port}/mcp?workspace=team-7341`;
  const added = await device.json("POST", "/mcp-servers", { url, name: "Tasks" });
  assert.equal(added.problem.status, 403);
  assert.match(added.problem.detail, /^Workspace not allowed for http:\/\/127\.0\.0\.1:\d+\/mcp \(workspace …\)\.$/);
  inStore(engine.dirs.home, (db) => {
    const saved = { code: "mcp server error", status: 403, detail: "Not available at " + url };
    db.prepare("update mcp_servers set problem = ? where account = ?").run(JSON.stringify(saved), added.account);
  });
  const assistant = await engine.assistant();
  for (const seen of [await assistant.json("GET", "/mcp-servers"), await device.json("GET", `/mcp-servers/${added.account}`)]) {
    assert.doesNotMatch(JSON.stringify(seen.problem ?? seen.map((s: { problem: unknown }) => s.problem)), /team-7341/);
  }
  assert.equal((await device.json("GET", `/mcp-servers/${added.account}`)).url, url, "the person keeps the whole address");
});

test("without a catalogue a saved automatic default asks again while an explicit grant survives", async (t) => {
  const engine = await testEngine(t);
  const device = new EngineClient(engine.url, createKey());
  await engine.add(device);
  const server = await testMcpServer(t, TOOLS.map((x) => ({ ...x })));
  const host = await hostAt(t, engine.dirs.logins);
  host.mcpRoutes.set(ADDRESS, server.url);
  const { account } = await device.json("POST", "/mcp-servers", { url: ADDRESS });
  await device.json("PUT", `/mcp-servers/${account}/tools/boardPlan`, { mode: "free" });
  await engine.close();
  inStore(engine.dirs.home, (db) => {
    db.prepare("update mcp_tools set mode = 'free' where account = ? and name = 'boardAsk'").run(account);
  });
  const next = await testEngine(t, { dirs: engine.dirs });
  const saved = await modes(new EngineClient(next.url, device.key), account);
  assert.deepEqual(saved.boardAsk, [true, "ask"]);
  assert.deepEqual(saved.boardPlan, [true, "free"]);
});
