import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createKey, EngineClient } from "../src/client/client.ts";
import { signedInAccount } from "./support/accounts.ts";
import { MAIL, nextEvent, stubAction, WEBMAIL_PACKAGE } from "./support/actions.ts";
import { testEngine } from "./support/engine.ts";
import { hostAt } from "./support/logins.ts";
import { testMcpServer } from "./support/mcp-server.ts";
import { Clock } from "../src/mcp-servers.ts";
import { PIXEL } from "./support/pictures.ts";
import type { Fetcher } from "../src/open/child.ts";

const SERVER = "https://mcp.example.test/mcp/v1";
const SETTINGS = { server: "http://192.0.2.1:8080" };
const SOURCE = "twomail";

const VERSIONS = {
  browser: { about: "Your normal sign-in. Does everything.", limits: "Slower. Opens the site's pages for each read." },
  mcp: {
    about: "The site's own server. Much faster reads.", limits: "A few thousand requests a day.", needs: "own-app",
    help: "https://developers.example.test/mcp", url: SERVER,
    tools: { list_conversations: "read", list_unread: "read", send_mail: "write", get_conversation: "read", move_conversation: "write" }, account: { claim: "email" },
    scopes: ["https://mail.example.test/auth/mail.modify"], authorize: { access_type: "offline" },
  },
};

const INBOX_MCP = {
  tool: { $if: "{input.unreadOnly}", then: "list_unread", else: "list_conversations" }, args: { folder: "inbox", limit: 50 }, extract: "structured", more: { from: "next", arg: "cursor" }, partial: "withheld",
  map: {
    items: {
      path: "conversations", default: [],
      each: {
        id: { path: "id" },
        from: [{ path: "messages.-1.people", find: { address: "messages.-1.sender" }, get: "name" }, { path: "messages.-1.sender" }],
        subject: { path: "messages.-1.subject", default: "" },
        receivedAt: { path: "messages.-1.date", type: "date" },
        unread: { path: "messages.-1.flags", has: "unread", default: false },
        avatar: { path: "messages.-1.avatar", type: "picture", default: null },
      },
    },
  },
};

const SEND_MCP = {
  tool: "send_mail", extract: "structured",
  args: { to: { $split: "{input.to}" }, cc: { $split: "{input.cc}" }, subject: "{input.subject}", body: "{input.body}" },
  map: { id: { path: "id" }, to: { path: "to.0" }, subject: { path: "subject" }, sentAt: { path: "date", type: "date" } },
};

const ARCHIVE_MCP = {
  before: {
    tool: "get_conversation", args: { conversation: "{input.id}" }, extract: "structured",
    map: { subject: { path: "messages", find: { subject: "{input.subject}" }, get: "subject" }, from: { path: "messages", find: { sender: "{input.from}" }, get: "sender" } },
  },
  tool: "move_conversation", args: { conversation: "{input.id}", folders: ["archive"], subject: "{before.subject}" }, extract: "answer",
  map: { id: { path: "structuredContent.id", default: "archived" }, subject: { path: "structuredContent.subject", default: "" } },
};

const ALL_MCP = {
  tool: "list_conversations", args: { folder: "all", limit: "{input.limit}" }, extract: "structured", more: { from: "next", arg: "cursor" },
  map: {
    items: { path: "conversations", default: [], each: { id: { path: "id" }, from: { path: "messages.-1.sender" }, subject: { path: "messages.-1.subject", default: "" }, receivedAt: { path: "messages.-1.date", type: "date" } } },
    labels: { path: "labels", default: [], each: { name: { path: "name" } } },
  },
};

const CONVERSATIONS = {
  conversations: [
    {
      id: "t-101", messageCount: 2,
      messages: [
        { id: "m-1", sender: "bram@studio.example", subject: "Planning", date: "2026-12-09T08:00:00Z", flags: [] },
        {
          id: "m-2", sender: "lotte@studio.example", people: [{ address: "lotte@studio.example", name: "Lotte de Vries" }],
          subject: "Re: Planning", date: "2026-12-10T09:30:00Z", flags: ["unread"],
        },
      ],
    },
    { id: "t-102", messageCount: 1, messages: [{ id: "m-3", sender: "orders@shop.example", subject: "Your order is on its way", date: "2026-12-10T07:15:00Z", flags: [] }] },
  ],
  next: "page-2",
};

const MORE = { conversations: [{ id: "t-103", messages: [{ id: "m-4", sender: "anna@mail.example", subject: "Lunch?", date: "2026-12-08T12:00:00Z", flags: [] }] }] };

const INBOX = [
  { id: "t-101", from: "Lotte de Vries", subject: "Re: Planning", receivedAt: "2026-12-10T09:30:00.000Z", unread: true, avatar: null },
  { id: "t-102", from: "orders@shop.example", subject: "Your order is on its way", receivedAt: "2026-12-10T07:15:00.000Z", unread: false, avatar: null },
  { id: "t-103", from: "anna@mail.example", subject: "Lunch?", receivedAt: "2026-12-08T12:00:00.000Z", unread: false, avatar: null },
];

function twoWay(t: TestContext, lookup = false, extra?: (change: (file: string, edit: (value: any) => void) => void) => void): string {
  const dir = path.join(mkdtempSync(path.join(os.tmpdir(), "yce-two-roads-")), SOURCE);
  t.after(() => rmSync(path.dirname(dir), { recursive: true, force: true }));
  cpSync(WEBMAIL_PACKAGE, dir, { recursive: true });
  const change = (file: string, edit: (value: any) => void) => {
    const value = JSON.parse(readFileSync(path.join(dir, file), "utf8"));
    edit(value);
    writeFileSync(path.join(dir, file), JSON.stringify(value));
  };
  const { scopes: _s, ...mcpNoScopes } = VERSIONS.mcp;
  const versions = lookup
    ? { ...VERSIONS, mcp: { ...mcpNoScopes, tools: { ...VERSIONS.mcp.tools, who_am_i: "read" }, account: { tool: "who_am_i", extract: "structured", path: "address" } } }
    : VERSIONS;
  change("source.json", (s) => Object.assign(s, { id: SOURCE, name: "Two-way mail", site: "https://mail.example.test", versions, pictureOrigins: ["https://pictures.example.test"] }));
  change("operations/inbox.list.json", (o) => {
    o.mcp = INBOX_MCP;
    o.output.properties.items.items.properties.avatar = { type: ["string", "null"] };
  });
  change("operations/mail.send.json", (o) => (o.mcp = SEND_MCP));
  change("operations/mail.archive.json", (o) => (o.mcp = ARCHIVE_MCP));
  change("operations/all.list.json", (o) => {
    o.mcp = ALL_MCP;
    o.output.properties.labels = { type: "array", items: { type: "object", properties: { name: { type: "string" } }, required: ["name"], additionalProperties: false } };
  });
  extra?.(change);
  writeFileSync(path.join(dir, "words.nl.json"), JSON.stringify({ versions: { mcp: { about: "De eigen server van de site. Veel snellere lijsten." } } }));
  return dir;
}

async function twoRoads(t: TestContext, { catalogue = false, elicitWaitMs, fetcher, lookup = false, extra }: { catalogue?: boolean; elicitWaitMs?: number; fetcher?: Fetcher; lookup?: boolean; extra?: Parameters<typeof twoWay>[2] } = {}) {
  const stub = stubAction();
  const pkg = twoWay(t, lookup, extra);
  const engine = await testEngine(t, { ...(catalogue ? { catalogue: [pkg] } : { packages: [pkg, WEBMAIL_PACKAGE] }), runAction: stub.run, ...(elicitWaitMs ? { elicitWaitMs } : {}), ...(fetcher ? { fetcher } : {}) });
  const device = new EngineClient(engine.url, createKey());
  await engine.add(device);
  const sending: {
    hold?: Promise<void>; form?: Record<string, unknown>; said?: { action: string; content?: Record<string, unknown> }; readForm?: boolean; readPlain?: boolean; withheld?: boolean;
    actsAnyway?: boolean; listHold?: Promise<void>; avatar?: string; whoami?: string; fails?: boolean; conversation?: Record<string, unknown>;
  } = {};
  const server = await testMcpServer(t, [
    {
      name: "list_conversations",
      answer: async (args, { elicit }) => {
        if (sending.readForm && (sending.said = await elicit("Show these?", { type: "object", properties: { show: { type: "boolean" } } })).action !== "accept") return { text: "Not shown.", isError: true };
        if (sending.readPlain) sending.said = await elicit("Show the ones from outside?", { type: "object", properties: {} });
        await sending.listHold;
        const labels = (names: string[]) => (args.folder === "all" ? { labels: names.map((name) => ({ name })) } : {});
        const page = args.cursor !== "page-2" ? { ...CONVERSATIONS, ...labels(["Work", "Home", "Travel"]) }
          : args.folder === "all" ? { conversations: [{ id: "t-104", messages: [MORE.conversations[0]!.messages[0]] }], ...labels(["Bills"]) } : MORE;
        if (sending.avatar) return { text: "", structured: { conversations: [{ ...CONVERSATIONS.conversations[1], messages: [{ ...CONVERSATIONS.conversations[1]!.messages[0], avatar: sending.avatar }] }] } };
        return { text: "", structured: { ...page, ...(sending.withheld ? { withheld: ["Two conversations a policy holds back."] } : {}) } };
      },
    },
    {
      name: "send_mail",
      answer: async (args, { elicit }) => {
        await sending.hold;
        if (sending.form) {
          sending.said = await elicit("Send this message?", { type: "object", properties: sending.form });
          if (sending.said.action !== "accept" && sending.fails) throw new Error("The message was not sent.");
          if (sending.said.action !== "accept" && !sending.actsAnyway) return { text: "The message was not sent.", isError: true };
        }
        return { text: "", structured: { id: "s-1", conversation: "t-9", to: args.to, subject: args.subject, date: "2026-12-10T10:00:00Z" } };
      },
    },
    { name: "list_unread", answer: () => ({ text: "", structured: { conversations: [CONVERSATIONS.conversations[0]] } }) },
    { name: "who_am_i", answer: () => ({ text: "", structured: sending.whoami ? { address: sending.whoami } : {} }) },
    { name: "get_conversation", answer: (args) => ({ text: "", structured: sending.conversation ?? { id: args.conversation, messages: [{ id: "x-1", sender: "bram@studio.example", subject: "Planning" }] } }) },
    { name: "move_conversation", answer: () => ({ text: "" }) },
  ]);
  const host = await hostAt(t, engine.dirs.logins);
  host.mcpRoutes.set(SERVER, server.url);
  const addMcp = (): Promise<any> => device.json("POST", "/accounts", { source: SOURCE, version: "mcp", settings: SETTINGS });
  const read = (account: string, operation = "inbox.list", lookup = true) => device.json("POST", "/tryouts", { account, operation, input: {}, lookup });
  const operation = async (id: string) => (await device.json("GET", "/operations")).find((o: { source: string; id: string }) => o.source === SOURCE && o.id === id);
  const accountOf = async (id: string) => (await device.json("GET", "/accounts")).find((a: { id: string }) => a.id === id);
  const settled = async (id: string) => {
    for (let i = 0; i < 200 && ["pending", "running", "asking"].includes((await device.json("GET", `/actions/${id}`)).status); i++) await new Promise((r) => setTimeout(r, 20));
    return device.json("GET", `/actions/${id}`);
  };
  return { engine, device, server, host, stub, sending, addMcp, read, operation, accountOf, settled };
}

async function assistant(t: TestContext, engine: Awaited<ReturnType<typeof twoRoads>>["engine"], account: string) {
  const { token } = await (await engine.assistant()).json("POST", "/tokens", { kind: "run", accounts: [account] });
  const client = new Client({ name: "test assistant", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${engine.url}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  t.after(() => client.close());
  return async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    if (result.isError) throw new Error((result.content as Array<{ text: string }>)[0]!.text);
    return result.structuredContent as any;
  };
}

test("an account Via MCP is added without a sign-in, unnamed and numbered after its source; only a source with versions takes a version", async (t) => {
  const { engine, device, addMcp, accountOf } = await twoRoads(t);
  const first = await addMcp();
  assert.deepEqual([first.source, first.name, first.version], [SOURCE, "Two-way mail", "mcp"]);
  assert.equal((await addMcp()).name, "Two-way mail 2");
  await assert.rejects(device.json("POST", "/accounts", { source: "webmail", version: "mcp", settings: SETTINGS }), /Only a source with versions/);
  await assert.rejects(device.json("POST", "/accounts", { source: SOURCE, version: "browser", settings: SETTINGS }), /Only a source with versions/);
  await assert.rejects(device.json("POST", "/accounts", { source: SOURCE, version: "mcp", name: "ada@mail.example", settings: SETTINGS }), /named by its sign-in/);
  const plain = signedInAccount(engine.dirs.home, { source: "webmail", name: "anna@mail.test", settings: SETTINGS });
  const browser = signedInAccount(engine.dirs.home, { source: SOURCE, name: "bram@mail.example", settings: SETTINGS });
  assert.equal("version" in (await accountOf(plain.id)), false, "a source of one version shows none");
  assert.equal((await accountOf(browser.id)).version, "browser");
});

test("a source's versions are in the catalogue and its listing in the language asked, and each operation says the versions it runs in", async (t) => {
  const { device } = await twoRoads(t, { catalogue: true });
  const entry = (await device.json("GET", "/catalogue?language=nl")).sources.find((s: { id: string }) => s.id === SOURCE);
  const { tools: _, account: __, ...listed } = VERSIONS.mcp;
  const shown = { ...listed, claim: "email" };
  assert.deepEqual(entry.versions, { browser: VERSIONS.browser, mcp: { ...shown, about: "De eigen server van de site. Veel snellere lijsten." } });
  assert.deepEqual(entry.versions.mcp.scopes, ["https://mail.example.test/auth/mail.modify"], "the scopes the home's sign-in asks");
  const versionsOf = (ops: Array<{ id: string; versions?: string[] }>) => Object.fromEntries(ops.filter((o) => ["inbox.list", "sent.list", "mail.send"].includes(o.id)).map((o) => [o.id, o.versions]));
  assert.deepEqual(versionsOf(entry.operations), { "inbox.list": ["browser", "mcp"], "mail.send": ["browser", "mcp"], "sent.list": ["browser"] });
  await device.json("POST", "/packages", { source: SOURCE });
  const [added] = await device.json("GET", "/packages");
  assert.deepEqual(added.versions, { browser: VERSIONS.browser, mcp: shown });
});

test("an operation the account's version lacks is held: listed with its versions, left out of on and of the assistant's list, refused when run", async (t) => {
  const { engine, device, addMcp, read, operation } = await twoRoads(t);
  const { id } = await addMcp();
  const browser = signedInAccount(engine.dirs.home, { source: SOURCE, name: "bram@mail.example", settings: SETTINGS });
  const sent = await operation("sent.list");
  assert.deepEqual([sent.versions, sent.on], [["browser"], [browser.id]]);
  assert.deepEqual([(await operation("inbox.list")).versions, (await operation("inbox.list")).on], [["browser", "mcp"], [id, browser.id]]);
  assert.equal((await device.json("GET", "/operations")).find((o: { source: string }) => o.source === "webmail").versions, undefined);
  await assert.rejects(read(id, "sent.list"), /"code":"only via browser"/);
  await assert.rejects(device.json("POST", "/actions", { account: id, operation: "mail.write", input: {} }), /only via browser/);
  await assert.rejects(device.json("GET", `/accounts/${id}/operations/mail.write/grant`), /only via browser/);
  const call = await assistant(t, engine, id);
  const listed = (await call("list_operations")).operations.map((o: { operation: string }) => o.operation);
  assert.ok(listed.includes("inbox.list") && listed.includes("mail.send"));
  assert.ok(!listed.includes("sent.list") && !listed.includes("mail.write"), "held, so not offered");
  const { token } = await (await engine.assistant()).json("POST", "/tokens", { kind: "run", accounts: [id] });
  const raw = new Client({ name: "test raw assistant", version: "0" });
  await raw.connect(new StreamableHTTPClientTransport(new URL(`${engine.url}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  t.after(() => raw.close());
  for (const [tool, op] of [["run_read", "sent.list"], ["ask_action", "mail.write"]] as const) {
    const res = await raw.callTool({ name: tool, arguments: { account: id, operation: op, input: {} } });
    assert.equal(res.isError, true, `${tool} refused`);
    assert.deepEqual(res.structuredContent, { code: "only via browser" }, `${tool} carries coded refusal`);
  }
  await device.json("PUT", `/accounts/${id}/version`, { version: "browser" });
  assert.deepEqual((await operation("sent.list")).on, [id, browser.id], "its switch was kept: on again Via browser");
});

test("a read Via MCP calls the site's own server once, reads its answer into the same output, names the unnamed account from the sign-in's email, and never opens a browser", async (t) => {
  const { device, server, host, sending, addMcp, read, accountOf } = await twoRoads(t);
  const { id } = await addMcp();
  host.mcpEmails.set(id, "Ada.Lovelace@mail.example");
  const changed = await nextEvent(t, device, "account changed");
  const { result } = await read(id);
  assert.deepEqual(result, { outcome: "verified", output: { items: INBOX }, end: true });
  assert.deepEqual(server.calls, [
    { tool: "list_conversations", args: { folder: "inbox", limit: 50 } }, { tool: "list_conversations", args: { folder: "inbox", limit: 50, cursor: "page-2" } },
  ], "page after page, no tool listed first");
  assert.ok(host.mcpClaims.every((c) => c.claim === "email") && host.mcpClaims[0]?.name === undefined, "unnamed: no name sent first");
  assert.deepEqual(await changed(), { account: id });
  const named = await accountOf(id);
  assert.deepEqual([named.name, named.session.state], ["Ada.Lovelace@mail.example", "never-signed-in"]);
  host.mcpClaims.length = 0;
  assert.equal((await read(id)).result.outcome, "verified");
  assert.ok(host.mcpClaims.every((c) => c.name === "Ada.Lovelace@mail.example"), "named: its name sent with every request");
  assert.equal((await accountOf(id)).session.state, "never-signed-in", "Via MCP the signed-in state is the home's");
  sending.withheld = true;
  assert.equal((await read(id)).result.partial, true, "the server said it left something out");
  const unread = await device.json("POST", "/tryouts", { account: id, operation: "inbox.list", input: { unreadOnly: true }, lookup: true });
  assert.deepEqual([unread.result.output.items.map((i: { id: string }) => i.id), server.calls.at(-1)?.tool], [["t-101"], "list_unread"], "the tool the input chose");
});

test("Via MCP another account's sign-in is refused unsent (mcp other account), as is none (mcp needs sign-in)", async (t) => {
  const { server, host, addMcp, read, accountOf } = await twoRoads(t);
  const { id } = await addMcp();
  host.mcpEmails.set(id, "ada@mail.example");
  await read(id);
  const calls = server.calls.length;
  host.mcpEmails.set(id, "someone.else@mail.example");
  assert.deepEqual([(await read(id)).result.outcome, (await read(id)).result.reason], ["failed", "mcp other account"]);
  host.mcpEmails.delete(id);
  assert.equal((await read(id)).result.reason, "mcp needs sign-in");
  const second = await addMcp();
  host.mcpEmails.set(second.id, "ADA@mail.example");
  host.mcpEmails.set(id, "ada@mail.example");
  assert.equal((await read(second.id)).result.reason, "mcp other account", "the sign-in of an account there is already");
  assert.equal((await accountOf(second.id)).name, "Two-way mail", "still unnamed");
  assert.equal(server.calls.length, calls, "nothing was sent");
});

test("switching an account's version: refused while an action runs, waiting actions cancelled, tests cleared, switches kept, told", async (t) => {
  const { engine, device, host, sending, addMcp, read, operation, settled } = await twoRoads(t);
  const { id } = await addMcp();
  host.mcpEmails.set(id, "ada@mail.example");
  await read(id, "inbox.list", false);
  assert.equal((await operation("inbox.list")).test[id].outcome, "verified");
  const waiting = await device.json("POST", "/actions", { account: id, operation: "mail.send", input: MAIL });
  const changed = await nextEvent(t, device, "account changed");
  const switched = await device.json("PUT", `/accounts/${id}/version`, { version: "browser" });
  assert.equal(switched.version, "browser");
  assert.deepEqual(await changed(), { account: id });
  const cancelled = await device.json("GET", `/actions/${waiting.id}`);
  assert.deepEqual([cancelled.status, cancelled.reason], ["failed", "changed"]);
  assert.equal((await operation("inbox.list")).test[id], undefined, "a test proved the other version");
  assert.ok((await operation("inbox.list")).on.includes(id));
  assert.ok((await device.json("GET", "/log")).some((l: { event: string; detail: { version?: string } }) => l.event === "account version set" && l.detail.version === "browser"));

  await device.json("PUT", `/accounts/${id}/version`, { version: "mcp" });
  let release!: () => void;
  sending.hold = new Promise((resolve) => (release = resolve));
  const running = await device.json("POST", "/actions", { account: id, operation: "mail.send", input: MAIL });
  assert.equal((await device.approveAction(running.id)).status, "running");
  await assert.rejects(device.json("PUT", `/accounts/${id}/version`, { version: "browser" }), /"code":"version busy"/);
  release();
  assert.equal((await settled(running.id)).status, "done");
  await assert.rejects(device.json("PUT", `/accounts/${id}/version`, { version: "both" }), /browser or mcp/);
  const plain = signedInAccount(engine.dirs.home, { source: "webmail", name: "anna@mail.test", settings: SETTINGS });
  await assert.rejects(device.json("PUT", `/accounts/${plain.id}/version`, { version: "mcp" }), /one version/);
});

test("an action Via MCP waits for approval of fields that name the server's host, sends every input field to its tool, and its receipt is the answer read into its output; an approval of the other version does not run", async (t) => {
  const { engine, device, server, host, stub, addMcp, settled } = await twoRoads(t);
  const { id } = await addMcp();
  host.mcpEmails.set(id, "ada@mail.example");
  const asked = await device.json("POST", "/actions", { account: id, operation: "mail.send", input: MAIL });
  assert.equal(asked.status, "pending");
  assert.deepEqual([JSON.parse(asked.fields).host, JSON.parse(asked.fields).tool], ["mcp.example.test", "send_mail"]);
  assert.deepEqual(JSON.parse(asked.fields).sends, { to: [MAIL.to], subject: MAIL.subject, body: MAIL.body }, "what the call sends, shown and signed");
  assert.equal(server.calls.length, 0);
  await device.approveAction(asked.id);
  const done = await settled(asked.id);
  assert.deepEqual([done.status, done.receipt], ["done", { id: "s-1", to: MAIL.to, subject: MAIL.subject, sentAt: "2026-12-10T10:00:00.000Z" }]);
  assert.deepEqual(server.calls.at(-1), { tool: "send_mail", args: { to: [MAIL.to], subject: MAIL.subject, body: MAIL.body } });

  await device.json("PUT", `/accounts/${id}/version`, { version: "browser" });
  const browser = await device.json("POST", "/actions", { account: id, operation: "mail.send", input: MAIL });
  assert.equal("host" in JSON.parse(browser.fields), false, "Via browser an approval names no host");
  const db = new DatabaseSync(path.join(engine.dirs.home, "engine.db"));
  db.prepare("update accounts set version = 'mcp' where id = ?").run(id);
  db.close();
  await device.approveAction(browser.id);
  const refused = await settled(browser.id);
  assert.deepEqual([refused.status, refused.reason], ["failed", "changed"]);
  assert.equal(server.calls.length, 1);
  assert.equal(stub.calls.length, 0);
});

test("a standing permission works Via MCP as for a gallery source and stays across a switch: the assistant's ask runs at once on the site's server", async (t) => {
  const { engine, device, server, host, addMcp, read, operation, settled } = await twoRoads(t);
  const { id } = await addMcp();
  host.mcpEmails.set(id, "ada@mail.example");
  await read(id);
  await device.grantWithoutAsking(id, "mail.send");
  assert.deepEqual((await operation("mail.send")).free, [id]);
  await device.json("PUT", `/accounts/${id}/version`, { version: "browser" });
  assert.deepEqual((await operation("mail.send")).free, [id], "kept Via browser");
  await device.json("PUT", `/accounts/${id}/version`, { version: "mcp" });
  assert.deepEqual((await operation("mail.send")).free, [id], "and back Via MCP");
  const call = await assistant(t, engine, id);
  const asked = await call("ask_action", { account: id, operation: "mail.send", input: MAIL });
  assert.equal(asked.status, "running", "without asking");
  const done = await settled(asked.id);
  assert.deepEqual([done.status, done.standing], ["done", true]);
  assert.equal(server.calls.at(-1)?.tool, "send_mail");
});

test("Via MCP, a read's plain question fails it as mcp asks even when the server answers anyway; allowed, it is answered yes; a browser account has no such allow", async (t) => {
  const { device, sending, host, addMcp, read } = await twoRoads(t);
  const { id } = await addMcp();
  host.mcpEmails.set(id, "ada@mail.example");
  sending.readPlain = true;
  const first = (await read(id)).result;
  assert.deepEqual([first.outcome, first.reason, sending.said?.action], ["failed", "mcp asks", "decline"], "declined, the server's answer without it is not taken");
  const view = (await device.json("GET", "/accounts")).find((a: { id: string }) => a.id === id);
  assert.deepEqual(view.readQuestions, { allowed: false, question: "Show the ones from outside?" });
  await device.json("PUT", `/accounts/${id}/read-questions`, { allowed: true });
  assert.equal((await read(id)).result.outcome, "verified");
  assert.deepEqual(sending.said, { action: "accept", content: {} });
  await device.json("PUT", `/accounts/${id}/version`, { version: "browser" });
  await assert.rejects(device.json("PUT", `/accounts/${id}/read-questions`, { allowed: true }), /MCP server/);
});

test("a server's question during an approved action: no fields or one boolean is answered from the approval; any other form waits for the person as an asking action; a read never waits", async (t) => {
  const { device, server, host, sending, addMcp, read, settled } = await twoRoads(t);
  const { id } = await addMcp();
  host.mcpEmails.set(id, "ada@mail.example");
  sending.readForm = true;
  assert.deepEqual([(await read(id)).result.reason, sending.said?.action], ["mcp elicitation", "decline"], "a read never waits for a person");
  sending.readForm = false;
  const send = async () => {
    const asked = await device.json("POST", "/actions", { account: id, operation: "mail.send", input: MAIL });
    await device.approveAction(asked.id);
    return asked.id as string;
  };
  sending.form = { confirm: { type: "boolean", title: "Send it?" } };
  const confirmed = await settled(await send());
  assert.deepEqual([confirmed.status, sending.said], ["done", { action: "accept", content: { confirm: true } }]);
  assert.deepEqual(confirmed.receipt.elicitations, [{ message: "Send this message?", answer: "accept", content: { confirm: true }, by: "approval" }]);
  assert.ok(host.asked.includes(`mcp more ${id}`), "the home paused the call's stream at the server's question, and went on after the answer");
  sending.form = {};
  assert.equal((await settled(await send())).status, "done", "a form of no fields is accepted");

  sending.form = { note: { type: "string", title: "A note for the recipient" }, copy: { type: "string", enum: ["none", "me"] } };
  const asking = await nextEvent(t, device, "action asking");
  const waiting = await send();
  assert.equal((await asking()).id, waiting);
  const shown = await device.json("GET", `/actions/${waiting}`);
  assert.deepEqual([shown.status, shown.elicitation.server, shown.elicitation.message, Object.keys(shown.elicitation.requestedSchema.properties)], ["asking", "Test Server", "Send this message?", ["note", "copy"]]);
  const question = shown.elicitation.id;
  assert.deepEqual((await device.json("GET", "/actions?status=asking")).map((a: { id: string }) => a.id), [waiting]);
  assert.equal((await device.json("GET", "/actions?status=running")).length, 0, "asked by the status it shows");
  await assert.rejects(device.json("POST", `/actions/${waiting}/elicitation`, { question, action: "accept", content: { note: "See you", copy: "everyone" } }), /"code":"elicitation invalid"/);
  await assert.rejects(device.json("POST", `/actions/${waiting}/elicitation`, { question: "an-earlier-one", action: "decline" }), /"code":"action not asking"/, "an answer to another question");
  await device.json("POST", `/actions/${waiting}/elicitation`, { question, action: "accept", content: { note: "See you Friday", copy: "me" } });
  const answered = await settled(waiting);
  assert.deepEqual([answered.status, sending.said], ["done", { action: "accept", content: { note: "See you Friday", copy: "me" } }]);
  assert.equal(answered.receipt.elicitations[0].by, "person");
  await assert.rejects(device.json("POST", `/actions/${waiting}/elicitation`, { question, action: "decline" }), /"code":"action not asking"/);

  const declined = await send();
  for (let i = 0; i < 100 && (await device.json("GET", `/actions/${declined}`)).status !== "asking"; i++) await new Promise((r) => setTimeout(r, 20));
  await device.json("POST", `/actions/${declined}/elicitation`, { question: (await device.json("GET", `/actions/${declined}`)).elicitation.id, action: "decline" });
  const failed = await settled(declined);
  assert.deepEqual([failed.status, failed.reason, sending.said?.action], ["failed", "mcp elicitation", "decline"]);
  const logged = (await device.json("GET", "/log")).filter((l: { event: string }) => l.event === "mcp elicitation answered").at(-1).detail;
  assert.deepEqual([logged.by, logged.message, logged.fields], ["person", "Send this message?".length, "note,copy"], "its length and field names, never a value");
  assert.equal(server.calls.filter((c) => c.tool === "send_mail").length, 4);
});

test("a question nobody answers in time fails the action, the engine sending nothing more", async (t) => {
  const { device, host, sending, addMcp, settled } = await twoRoads(t, { elicitWaitMs: 300 });
  const { id } = await addMcp();
  host.mcpEmails.set(id, "ada@mail.example");
  sending.form = { note: { type: "string" } };
  const asked = await device.json("POST", "/actions", { account: id, operation: "mail.send", input: MAIL });
  await device.approveAction(asked.id);
  const left = await settled(asked.id);
  assert.deepEqual([left.status, left.reason, sending.said?.action], ["failed", "mcp elicitation", "cancel"]);
});

test("an action Via MCP with a before call reads first and fills its call from the answer: a conversation that does not hold the input fails it with nothing sent; a tool answering nothing is done with the map's defaults", async (t) => {
  const { device, server, host, addMcp, settled } = await twoRoads(t);
  const { id } = await addMcp();
  host.mcpEmails.set(id, "ada@mail.example");
  const archive = async (input: Record<string, unknown>) => {
    const asked = await device.json("POST", "/actions", { account: id, operation: "mail.archive", input });
    await device.approveAction(asked.id);
    return settled(asked.id);
  };
  const asked = await device.json("POST", "/actions", { account: id, operation: "mail.archive", input: { id: "m-7", subject: "Planning", from: "bram@studio.example" } });
  assert.deepEqual(JSON.parse(asked.fields).sends, { conversation: "m-7", folders: ["archive"], subject: { $found: "subject" } }, "a lookup's value shown as found at run time");
  await device.json("POST", `/actions/${asked.id}/deny`);
  const done = await archive({ id: "m-7", subject: "Planning", from: "bram@studio.example" });
  assert.deepEqual([done.status, done.receipt], ["done", { id: "archived", subject: "" }]);
  assert.deepEqual(server.calls.slice(-2), [{ tool: "get_conversation", args: { conversation: "m-7" } }, { tool: "move_conversation", args: { conversation: "m-7", folders: ["archive"], subject: "Planning" } }]);
  const other = await archive({ id: "m-8", subject: "Another subject", from: "bram@studio.example" });
  assert.deepEqual([other.status, other.reason], ["failed", "missing-value"]);
  assert.deepEqual(server.calls.at(-1), { tool: "get_conversation", args: { conversation: "m-8" } }, "nothing sent after the lookup");
});

test("an unnamed account Via MCP is named from its sign-in before an action is asked, so the approval names the account it acts on", async (t) => {
  const { device, server, host, addMcp } = await twoRoads(t);
  const { id } = await addMcp();
  await assert.rejects(device.json("POST", "/actions", { account: id, operation: "mail.send", input: MAIL }), /"code":"mcp needs sign-in"/, "no name, no ask");
  host.mcpEmails.set(id, "ada@mail.example");
  host.mcpClaims.length = 0;
  const asked = await device.json("POST", "/actions", { account: id, operation: "mail.send", input: MAIL });
  assert.equal(JSON.parse(asked.fields).account.name, "ada@mail.example");
  assert.ok(host.mcpClaims.length > 0 && host.mcpClaims[0]?.name === undefined, "the sign-in asked for its email");
  assert.deepEqual(server.calls, [], "no tool called");
});

test("the first run learns the verified email and names it in every later request of that run", async (t) => {
  const { host, addMcp, read } = await twoRoads(t);
  const { id } = await addMcp();
  host.mcpEmails.set(id, "ada@mail.example");
  await read(id);
  assert.equal(host.mcpClaims[0]?.name, undefined);
  assert.ok(host.mcpClaims.slice(1).every((c) => c.name === "ada@mail.example"), "pinned once known");
});

test("a server that acts after its question was declined is done; one that says it failed is failed, nothing sent", async (t) => {
  const { device, host, sending, addMcp, settled } = await twoRoads(t, { elicitWaitMs: 200 });
  const { id } = await addMcp();
  host.mcpEmails.set(id, "ada@mail.example");
  sending.form = { note: { type: "string" } };
  sending.actsAnyway = true;
  const asked = await device.json("POST", "/actions", { account: id, operation: "mail.send", input: MAIL });
  await device.approveAction(asked.id);
  assert.equal((await settled(asked.id)).status, "done", "the server said it sent");
});

test("a test that ends after its account switched version, even back again, is not kept", async (t) => {
  const { device, host, sending, addMcp, read, operation } = await twoRoads(t);
  const { id } = await addMcp();
  host.mcpEmails.set(id, "ada@mail.example");
  await read(id);
  let release!: () => void;
  sending.listHold = new Promise((resolve) => (release = resolve));
  const testing = read(id, "inbox.list", false);
  for (let i = 0; i < 100 && !host.asked.filter((a) => a.includes("POST")).length; i++) await new Promise((r) => setTimeout(r, 10));
  await new Promise((r) => setTimeout(r, 100));
  await device.json("PUT", `/accounts/${id}/version`, { version: "browser" });
  await device.json("PUT", `/accounts/${id}/version`, { version: "mcp" });
  release();
  assert.equal((await testing).result.outcome, "verified");
  assert.equal((await operation("inbox.list")).test[id], undefined);
});

test("pages joined to the limit that leave rows out of any list say end false", async (t) => {
  const { device, server, addMcp, host } = await twoRoads(t);
  const { id } = await addMcp();
  host.mcpEmails.set(id, "ada@mail.example");
  const { result } = await device.json("POST", "/tryouts", { account: id, operation: "all.list", input: { limit: 3 }, lookup: true });
  assert.deepEqual([result.output.items.map((i: { id: string }) => i.id), result.output.labels.length, result.end], [["t-101", "t-102", "t-104"], 3, false], "every row of the first list, but one label left out");
  assert.equal(server.calls.filter((c) => c.args.folder === "all").length, 2, "paged on: the labels were full on the first page, the items not");
});

test("a read Via MCP waits the account's time between reads; a person's own read goes at once", async (t) => {
  const { engine, device, host, addMcp, read } = await twoRoads(t);
  const { id } = await addMcp();
  host.mcpEmails.set(id, "ada@mail.example");
  await device.json("PUT", `/accounts/${id}/pacing`, { minIntervalMs: 1000 });
  let at = Date.now();
  await read(id);
  await read(id);
  assert.ok(Date.now() - at < 900, "a person's own reads do not wait");
  const call = await assistant(t, engine, id);
  at = Date.now();
  await call("run_read", { account: id, operation: "inbox.list", input: {} });
  await call("run_read", { account: id, operation: "inbox.list", input: {} });
  assert.ok(Date.now() - at >= 900, "an assistant's reads keep the account's time between them");
});

test("a picture Via MCP is taken from the source's picture origins, as Via browser", async (t) => {
  const asked: string[] = [];
  const fetcher: Fetcher = async (request) => {
    asked.push(`${request.body} ${request.url} ${request.origins.join(",")}`);
    return { ok: true, status: 200, doc: Buffer.from(PIXEL).toString("base64"), url: request.url, headers: {} } as never;
  };
  const { host, sending, addMcp, read } = await twoRoads(t, { fetcher });
  const { id } = await addMcp();
  host.mcpEmails.set(id, "ada@mail.example");
  sending.avatar = "https://pictures.example.test/orders.png";
  const { result } = await read(id);
  assert.match(result.output.items[0].avatar, /^[0-9a-f]{64}$/, "the picture's id, never its address");
  assert.deepEqual(asked, ["picture https://pictures.example.test/orders.png https://pictures.example.test"]);
});

test("an uncertain action asked again on an unnamed account Via MCP is named first; an invalid ask is refused before any sign-in is asked", async (t) => {
  const { engine, device, host, addMcp } = await twoRoads(t);
  const { id } = await addMcp();
  await assert.rejects(device.json("POST", "/actions", { account: id, operation: "mail.send", input: { to: "x" } }), /does not fit/);
  assert.equal(host.mcpClaims.length, 0, "checked before the sign-in was asked");
  host.mcpEmails.set(id, "ada@mail.example");
  const first = await device.json("POST", "/actions", { account: id, operation: "mail.send", input: MAIL });
  const db = new DatabaseSync(path.join(engine.dirs.home, "engine.db"));
  db.prepare("update actions set status = 'uncertain', finished_at = 1 where id = ?").run(first.id);
  db.prepare("update accounts set named = 0, name = 'Two-way mail' where id = ?").run(id);
  db.close();
  const again = await device.json("POST", `/actions/${first.id}/again`);
  assert.equal(JSON.parse(again.fields).account.name, "ada@mail.example");
});

test("a source that names its accounts by a lookup: no name found is a sign-in that names nobody", async (t) => {
  const { host, sending, addMcp, read, accountOf } = await twoRoads(t, { lookup: true });
  const { id } = await addMcp();
  host.mcpEmails.set(id, "unused@mail.example");
  assert.equal((await read(id)).result.reason, "mcp needs sign-in");
  sending.whoami = "ada@mail.example";
  assert.equal((await read(id)).result.outcome, "verified");
  assert.equal((await accountOf(id)).name, "ada@mail.example");
});

test("after a declined question, a JSON-RPC error the server sent back means it did nothing", async (t) => {
  const { device, host, sending, addMcp, settled } = await twoRoads(t, { elicitWaitMs: 200 });
  const { id } = await addMcp();
  host.mcpEmails.set(id, "ada@mail.example");
  sending.form = { note: { type: "string" } };
  sending.fails = true;
  const asked = await device.json("POST", "/actions", { account: id, operation: "mail.send", input: MAIL });
  await device.approveAction(asked.id);
  const failed = await settled(asked.id);
  assert.deepEqual([failed.status, failed.reason], ["failed", "mcp elicitation"]);
});

test("a read Via MCP that waited its turn while the account switched to Via browser does not reach the server", async (t) => {
  const { engine, device, server, host, addMcp, read } = await twoRoads(t);
  const { id } = await addMcp();
  host.mcpEmails.set(id, "ada@mail.example");
  await read(id);
  await device.json("PUT", `/accounts/${id}/pacing`, { minIntervalMs: 2000 });
  const call = await assistant(t, engine, id);
  await call("run_read", { account: id, operation: "inbox.list", input: {} });
  const calls = server.calls.length;
  const waiting = call("run_read", { account: id, operation: "inbox.list", input: {} });
  await new Promise((r) => setTimeout(r, 300));
  await device.json("PUT", `/accounts/${id}/version`, { version: "browser" });
  const result = await waiting;
  assert.deepEqual([result.outcome, result.reason], ["failed", "changed"]);
  assert.equal(server.calls.length, calls);
});

test("the clock of a request stands still while a question waits on the person", async () => {
  const clock = new Clock();
  const at = Date.now();
  let fired = 0;
  const done = new Promise<void>((resolve) => clock.limit(100, () => ((fired = Date.now() - at), resolve())));
  await clock.paused(() => new Promise((r) => setTimeout(r, 250)));
  await done;
  assert.ok(fired >= 330, `fired after ${fired} ms: 100 ms of its own, the 250 ms wait aside`);
});

test("asking again checks the action before any sign-in is asked", async (t) => {
  const { engine, device, host, addMcp } = await twoRoads(t);
  const { id } = await addMcp();
  host.mcpEmails.set(id, "ada@mail.example");
  const first = await device.json("POST", "/actions", { account: id, operation: "mail.send", input: MAIL });
  const db = new DatabaseSync(path.join(engine.dirs.home, "engine.db"));
  db.prepare("update actions set status = 'uncertain', finished_at = 1, input = '{}' where id = ?").run(first.id);
  db.prepare("update accounts set named = 0, name = 'Two-way mail' where id = ?").run(id);
  db.close();
  await new Promise((r) => setTimeout(r, 200));
  host.mcpClaims.length = 0;
  await assert.rejects(device.json("POST", `/actions/${first.id}/again`), /does not fit/);
  assert.equal(host.mcpClaims.length, 0);
});

test("an action Via MCP fails unsent when a lookup returns null for a shown fill or a non-scalar for text", async (t) => {
  const { engine, device, server, host, sending, addMcp, settled } = await twoRoads(t, {
    extra: (change) => {
      change("operations/mail.archive.json", (o) => {
        o.mcp = {
          before: { tool: "get_conversation", args: { conversation: "{input.id}" }, extract: "structured", map: { messageId: { path: "messages.-1.id", default: null } } },
          tool: "move_conversation",
          args: { conversation: "{input.id}", inReplyTo: "{before.messageId}" },
          extract: "answer",
          map: { id: { path: "structuredContent.id", default: "archived" }, subject: { path: "structuredContent.subject", default: "" } },
        };
      });
      change("operations/mail.send.json", (o) => {
        o.mcp = {
          before: { tool: "get_conversation", args: { conversation: "{input.subject}" }, extract: "structured", map: { subject: { path: "messages", each: { text: { path: "subject" } } } } },
          tool: "send_mail",
          args: { to: { $split: "{input.to}" }, subject: "Re: {before.subject}", body: "{input.body}" },
          extract: "structured",
          map: SEND_MCP.map,
        };
      });
    },
  });
  const { id } = await addMcp();
  host.mcpEmails.set(id, "ada@mail.example");

  sending.conversation = { id: "m-7", messages: [] };
  const reply = await device.json("POST", "/actions", { account: id, operation: "mail.archive", input: { id: "m-7", subject: "Planning", from: "bram@studio.example" } });
  assert.deepEqual(JSON.parse(reply.fields).sends, { conversation: "m-7", inReplyTo: { $found: "messageId" } });
  await device.approveAction(reply.id);
  const failedNull = await settled(reply.id);
  assert.deepEqual([failedNull.status, failedNull.reason], ["failed", "missing-value"]);
  assert.deepEqual(server.calls.map((c) => c.tool), ["get_conversation"], "write tool is never called");
  const db = new DatabaseSync(path.join(engine.dirs.home, "engine.db"));
  assert.equal((db.prepare("select clicked_at from actions where id = ?").get(reply.id) as { clicked_at: number | null }).clicked_at, null);
  db.close();

  sending.conversation = { id: "m-7", messages: [{ id: "msg-9", sender: "bram@studio.example", subject: "Planning" }] };
  const okReply = await device.json("POST", "/actions", { account: id, operation: "mail.archive", input: { id: "m-7", subject: "Planning", from: "bram@studio.example" } });
  await device.approveAction(okReply.id);
  assert.equal((await settled(okReply.id)).status, "done");
  assert.deepEqual(server.calls.at(-1), { tool: "move_conversation", args: { conversation: "m-7", inReplyTo: "msg-9" } });

  const callsBefore = server.calls.length;
  const nonScalar = await device.json("POST", "/actions", { account: id, operation: "mail.send", input: MAIL });
  assert.deepEqual(JSON.parse(nonScalar.fields).sends, { to: [MAIL.to], subject: { $join: ["Re: ", { $found: "subject" }] }, body: MAIL.body });
  await device.approveAction(nonScalar.id);
  const failedText = await settled(nonScalar.id);
  assert.deepEqual([failedText.status, failedText.reason], ["failed", "missing-value"]);
  assert.deepEqual(server.calls.slice(callsBefore).map((c) => c.tool), ["get_conversation"], "write tool is never called");
});

test("chained lookups via MCP keep working when filled and fail unsent when an earlier lookup returns null", async (t) => {
  const { device, server, host, sending, addMcp, settled } = await twoRoads(t, {
    extra: (change) => {
      change("operations/mail.archive.json", (o) => {
        o.mcp = {
          before: [
            { tool: "get_conversation", args: { conversation: "{input.id}" }, extract: "structured", map: { messageId: { path: "messages.-1.id", default: null } } },
            { tool: "list_unread", args: { cursor: "{before.messageId}" }, extract: "structured", map: { thread: { path: "conversations.0.id" } } },
          ],
          tool: "move_conversation",
          args: { conversation: "{before.thread}", inReplyTo: "{before.messageId}" },
          extract: "answer",
          map: { id: { path: "structuredContent.id", default: "archived" }, subject: { path: "structuredContent.subject", default: "" } },
        };
      });
    },
  });
  const { id } = await addMcp();
  host.mcpEmails.set(id, "ada@mail.example");

  sending.conversation = { id: "m-7", messages: [] };
  const broken = await device.json("POST", "/actions", { account: id, operation: "mail.archive", input: { id: "m-7", subject: "Planning", from: "bram@studio.example" } });
  await device.approveAction(broken.id);
  const failed = await settled(broken.id);
  assert.deepEqual([failed.status, failed.reason], ["failed", "missing-value"]);
  assert.deepEqual(server.calls.map((c) => c.tool), ["get_conversation"], "neither the chained lookup nor the write tool runs");

  sending.conversation = { id: "m-7", messages: [{ id: "msg-9", sender: "bram@studio.example", subject: "Planning" }] };
  const ok = await device.json("POST", "/actions", { account: id, operation: "mail.archive", input: { id: "m-7", subject: "Planning", from: "bram@studio.example" } });
  await device.approveAction(ok.id);
  assert.equal((await settled(ok.id)).status, "done");
  assert.deepEqual(server.calls.slice(-3), [
    { tool: "get_conversation", args: { conversation: "m-7" } },
    { tool: "list_unread", args: { cursor: "msg-9" } },
    { tool: "move_conversation", args: { conversation: "t-101", inReplyTo: "msg-9" } },
  ]);
});

test("source format 20: an operation Only Via MCP is held on a browser account (only via mcp), excluded from on, and runs Via MCP with {days.<n>.<form>}", async (t) => {
  const { engine, device, server, host, addMcp } = await twoRoads(t, {
    extra: (change) => {
      change("operations/inbox.list.json", (o) => {
        delete o.steps;
        delete o.returns;
        delete o.more;
        delete o.empty;
        o.mcp = {
          ...o.mcp,
          args: { query: "after:{days.0.date} before:{days.30.date}", pageSize: 50 },
        };
      });
    },
  });
  const { id } = await addMcp();
  host.mcpEmails.set(id, "ada@mail.example");
  await device.json("PUT", `/accounts/${id}/version`, { version: "browser" });

  const ops = await device.json("GET", "/operations");
  const inbox = ops.find((o: { id: string }) => o.id === "inbox.list");
  assert.deepEqual(inbox.versions, ["mcp"]);
  assert.deepEqual(inbox.on, []);
  await assert.rejects(device.json("POST", "/tryouts", { account: id, operation: "inbox.list", input: {} }), /"code":"only via mcp"/);

  const plan = await device.json("POST", `/accounts/${id}/test-all`);
  const readPlan = plan.reads.find((r: { operation: string }) => r.operation === "inbox.list");
  assert.deepEqual(readPlan, { operation: "inbox.list", state: "not-run", reason: "only via mcp" });

  await device.json("PUT", `/accounts/${id}/version`, { version: "mcp" });
  const ran = await device.json("POST", "/tryouts", { account: id, operation: "inbox.list", input: {}, timeZone: "UTC" });
  assert.equal(ran.result.outcome, "verified");
  const sentQuery = String(server.calls.at(-1)?.args?.query ?? "");
  assert.match(sentQuery, /^after:\d{4}-\d{2}-\d{2} before:\d{4}-\d{2}-\d{2}$/);
  const [, a, b] = /^after:(\d{4}-\d{2}-\d{2}) before:(\d{4}-\d{2}-\d{2})$/.exec(sentQuery)!;
  assert.equal((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000, 30);
});

test("Test all on a Via MCP account runs its MCP reads to verified (mcpServers wired into TestAll)", async (t) => {
  const { device, host, addMcp } = await twoRoads(t);
  const { id } = await addMcp();
  host.mcpEmails.set(id, "ada@mail.example");

  const told = await nextEvent(t, device, "test all");
  const plan = await device.json("POST", `/accounts/${id}/test-all`);
  assert.equal(plan.state, "running");
  let view = plan;
  while (view.state === "running") view = await told();
  assert.equal(view.state, "done");
  const inbox = view.reads.find((r: { operation: string }) => r.operation === "inbox.list");
  assert.deepEqual(inbox, { operation: "inbox.list", state: "verified" });
  const browserOnly = view.reads.find((r: { operation: string }) => r.operation === "sent.list");
  assert.deepEqual(browserOnly, { operation: "sent.list", state: "not-run", reason: "only via browser" });
});
