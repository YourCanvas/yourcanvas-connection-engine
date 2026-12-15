import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { signedInAccount } from "./support/accounts.ts";
import { MAIL, setup, type Setup } from "./support/actions.ts";

async function issue(s: Setup, body: Record<string, unknown> = {}) {
  return (await s.engine.assistant()).json("POST", "/tokens", { kind: "run", accounts: [s.account.id], ...body });
}

interface Session {
  client: Client;
  transport: StreamableHTTPClientTransport;
  call(name: string, args?: Record<string, unknown>): Promise<any>;
}

async function connect(t: TestContext, s: Setup, token: string): Promise<Session> {
  const transport = new StreamableHTTPClientTransport(new URL(`${s.engine.url}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  });
  const client = new Client({ name: "test assistant", version: "0" });
  await client.connect(transport);
  t.after(() => client.close());
  return {
    client,
    transport,
    async call(name, args = {}) {
      const result = await client.callTool({ name, arguments: args });
      if (result.isError) throw new Error((result.content as Array<{ text: string }>)[0]!.text);
      return result.structuredContent;
    },
  };
}

test("the assistant engine issues a run token for its accounts, 24 hours by default; the secret is shown once", async (t) => {
  const s = await setup(t);
  const token = await issue(s);
  assert.match(token.token, /^yce_[A-Za-z0-9_-]{43}$/);
  assert.equal(token.kind, "run");
  assert.deepEqual(token.accounts, [s.account.id]);
  assert.equal(token.expiresAt, "2026-11-22T09:00:00.000Z");
  const listed = await s.device.json("GET", "/tokens");
  assert.equal(listed.length, 1);
  assert.equal(listed[0].token, undefined);
  assert.equal(listed[0].state, "unused");
  await assert.rejects(issue(s, { kind: "admin" }), /A token is a run token/);
  await assert.rejects(issue(s, { accounts: ["nobody"] }), /account/);
});

test("only an engine issues a token: a person's device and the host are refused", async (t) => {
  const s = await setup(t);
  await assert.rejects(s.device.json("POST", "/tokens", { kind: "run", accounts: [s.account.id] }), /^Error: Only an engine may do this\.$/);
  await assert.rejects(s.engine.host.json("POST", "/tokens", { kind: "run", accounts: [s.account.id] }), /The host may not do this/);
  assert.deepEqual(await s.device.json("GET", "/tokens"), []);
});

test("a token lasts at most 24 hours: a longer expiry is refused in plain words", async (t) => {
  const s = await setup(t);
  const longest = await issue(s, { expiresInMs: 24 * 3600_000 });
  assert.equal(longest.expiresAt, "2026-11-22T09:00:00.000Z");
  await assert.rejects(issue(s, { expiresInMs: 24 * 3600_000 + 1 }), /A token lasts at most 24 hours/);
  await assert.rejects(issue(s, { expiresInMs: 1e300 }), /A token lasts at most 24 hours/);
  assert.equal((await s.device.json("GET", "/tokens")).length, 1);
});

test("MCP offers a run token its four tools and none that approves or issues a token", async (t) => {
  const s = await setup(t);
  const mcp = await connect(t, s, (await issue(s)).token);
  const { tools } = await mcp.client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name).sort(), ["ask_action", "get_action", "list_operations", "run_read"]);
});

test("a token cannot approve or issue a token through the client protocol", async (t) => {
  const s = await setup(t);
  const { token } = await issue(s);
  const action = await s.device.json("POST", "/actions", { account: s.account.id, operation: "mail.send", input: MAIL });
  const bearer = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  for (const [method, path] of [["POST", `/actions/${action.id}/approve`], ["POST", "/tokens"], ["GET", "/tokens"]]) {
    const res = await fetch(`${s.engine.url}${path}`, { method, headers: bearer, body: method === "POST" ? JSON.stringify({ fields: action.fields, kind: "run", accounts: [s.account.id] }) : undefined });
    assert.equal(res.status, 401, `${method} ${path}`);
  }
  assert.equal(s.stub.calls.length, 0);
  assert.equal((await s.device.json("GET", "/tokens")).length, 1);
});

test("an assistant asks for an action, sees its state, and only its own; the person approves it", async (t) => {
  const s = await setup(t);
  const mcp = await connect(t, s, (await issue(s)).token);
  const asked = await mcp.call("ask_action", { account: s.account.id, operation: "mail.send", input: MAIL });
  assert.equal(asked.status, "pending");
  assert.equal(asked.expiresAt, "2026-11-21T09:15:00.000Z");
  assert.equal(s.stub.calls.length, 0);
  const pending = await s.device.json("GET", `/actions/${asked.id}`);
  assert.match(pending.askedBy, /^token:/);

  await s.device.approveAction(asked.id);
  for (let i = 0; (await mcp.call("get_action", { id: asked.id })).status !== "done"; i++) assert.ok(i < 200);
  assert.deepEqual((await mcp.call("get_action", { id: asked.id })).receipt, { id: "sent-1" });

  const other = await connect(t, s, (await issue(s)).token);
  await assert.rejects(other.call("get_action", { id: asked.id }), /no action/);
});

test("an ask with a key it gave already gets the same action back, also from another token of the same engine; never a second one", async (t) => {
  const s = await setup(t);
  const mcp = await connect(t, s, (await issue(s)).token);
  const ask = { account: s.account.id, operation: "mail.send", input: MAIL, key: "replies 2026-11-21T09:00 1" };
  const first = await mcp.call("ask_action", ask);
  assert.deepEqual(await mcp.call("ask_action", ask), first, "the same run");
  const later = await connect(t, s, (await issue(s)).token);
  assert.deepEqual(await later.call("ask_action", ask), first);
  assert.equal((await later.call("get_action", { id: first.id })).status, "pending", "it may follow what its ask gave");
  assert.equal((await s.device.json("GET", "/actions")).length, 1, "one action waits for the person");

  await assert.rejects(mcp.call("ask_action", { ...ask, input: { ...MAIL, subject: "Zaterdag" } }), /key was given with another action/);
  const other = await mcp.call("ask_action", { ...ask, key: "replies 2026-11-22T09:00 1" });
  assert.notEqual(other.id, first.id, "another occurrence's key is another action");
  const plain = await mcp.call("ask_action", { account: s.account.id, operation: "mail.send", input: MAIL });
  assert.deepEqual(plain, first, "without a key, an identical open action is returned instead of a second one");

  await s.device.json("POST", `/actions/${first.id}/deny`);
  const again = await mcp.call("ask_action", ask);
  assert.notEqual(again.id, first.id);
  assert.equal(again.status, "pending");
  assert.deepEqual(await mcp.call("ask_action", ask), again);
});

test("an ask without a key gets the earlier open action back for the same account, operation and canonical input, and makes a new one once it ends", async (t) => {
  const s = await setup(t);
  const otherAccount = signedInAccount(s.engine.dirs.home, { source: "webmail", name: "bram@mail.test", settings: { server: "http://192.0.2.1:8080" } });
  const mcp = await connect(t, s, (await issue(s, { accounts: [s.account.id, otherAccount.id] })).token);
  const ask = { account: s.account.id, operation: "mail.send", input: MAIL };
  const reordered = { account: s.account.id, operation: "mail.send", input: { body: MAIL.body, subject: MAIL.subject, to: MAIL.to } };

  const first = await mcp.call("ask_action", ask);
  assert.equal(first.status, "pending");
  assert.deepEqual(await mcp.call("ask_action", ask), first, "identical unkeyed ask while pending");
  assert.deepEqual(await mcp.call("ask_action", reordered), first, "same canonical input with reordered keys");
  assert.equal((await s.device.json("GET", "/actions")).length, 1);

  const diffInput = await mcp.call("ask_action", { ...ask, input: { ...MAIL, subject: "Zaterdag" } });
  assert.notEqual(diffInput.id, first.id, "different input makes a new action");
  const diffOp = await mcp.call("ask_action", { account: s.account.id, operation: "mail.archive", input: { id: "m-1", subject: "Vrijdag", from: "anna@mail.test" } });
  assert.notEqual(diffOp.id, first.id, "different operation makes a new action");
  const diffAccount = await mcp.call("ask_action", { ...ask, account: otherAccount.id });
  assert.notEqual(diffAccount.id, first.id, "different account makes a new action");

  const unrelated = await connect(t, s, (await issue(s)).token);
  const separate = await unrelated.call("ask_action", ask);
  assert.notEqual(separate.id, first.id, "another token without a shared scope makes its own action");
  await assert.rejects(unrelated.call("get_action", { id: first.id }), /no action/);
  await s.device.json("POST", `/actions/${separate.id}/deny`);

  await s.device.json("POST", `/actions/${first.id}/deny`);
  const afterDeny = await mcp.call("ask_action", ask);
  assert.notEqual(afterDeny.id, first.id, "after denied, a new action is created");

  s.clock.now += 15 * 60_000;
  const afterExpire = await mcp.call("ask_action", ask);
  assert.notEqual(afterExpire.id, afterDeny.id, "after expired, a new action is created");
  assert.equal((await s.device.json("GET", `/actions/${afterDeny.id}`)).status, "expired");

  let release!: () => void;
  let started!: () => void;
  const runningNow = new Promise<void>((r) => (started = r));
  s.stub.answer = async () => {
    started();
    await new Promise<void>((r) => (release = r));
    return { outcome: "done", receipt: { id: "sent-1" }, receiptRef: "sent-1" };
  };
  await s.device.approveAction(afterExpire.id);
  await runningNow;
  const whileRunning = await mcp.call("ask_action", ask);
  assert.equal(whileRunning.id, afterExpire.id, "while running, identical unkeyed ask returns the running action");
  assert.equal(whileRunning.status, "running");
  assert.equal(s.stub.calls.length, 1);
  release();
  for (let i = 0; (await mcp.call("get_action", { id: afterExpire.id })).status !== "done"; i++) assert.ok(i < 200);
  const afterDone = await mcp.call("ask_action", ask);
  assert.notEqual(afterDone.id, afterExpire.id, "after done, a new action is created");

  s.stub.answer = async () => ({ outcome: "failed", reason: "signed-out", detail: "Signed out." });
  await s.device.approveAction(afterDone.id);
  for (let i = 0; (await mcp.call("get_action", { id: afterDone.id })).status !== "failed"; i++) assert.ok(i < 200);
  const afterFail = await mcp.call("ask_action", ask);
  assert.notEqual(afterFail.id, afterDone.id, "after failed, a new action is created");

  s.stub.answer = async (run) => (run.aboutToClick(), { outcome: "uncertain", reason: "not-confirmed", detail: "No receipt." });
  await s.device.approveAction(afterFail.id);
  for (let i = 0; (await mcp.call("get_action", { id: afterFail.id })).status !== "uncertain"; i++) assert.ok(i < 200);
  const afterUncertain = await mcp.call("ask_action", ask);
  assert.notEqual(afterUncertain.id, afterFail.id, "after uncertain, a new action is created");
  await s.device.json("POST", `/actions/${afterUncertain.id}/deny`);

  await s.device.grantWithoutAsking(s.account.id, "mail.send");
  let releaseGrant!: () => void;
  let grantStarted!: () => void;
  const grantRunning = new Promise<void>((r) => (grantStarted = r));
  const callsBefore = s.stub.calls.length;
  s.stub.answer = async () => {
    grantStarted();
    await new Promise<void>((r) => (releaseGrant = r));
    return { outcome: "done", receipt: { id: "sent-2" }, receiptRef: "sent-2" };
  };
  const autoFirst = await mcp.call("ask_action", ask);
  assert.equal(autoFirst.status, "running");
  await grantRunning;
  const autoDup = await mcp.call("ask_action", reordered);
  assert.equal(autoDup.id, autoFirst.id, "standing grant: duplicate unkeyed ask while running gets the same action");
  assert.equal(s.stub.calls.length, callsBefore + 1, "standing grant: does not run twice");
  releaseGrant();
  for (let i = 0; (await mcp.call("get_action", { id: autoFirst.id })).status !== "done"; i++) assert.ok(i < 200);

  const turn1 = await connect(t, s, (await issue(s, { scope: "conv-1" })).token);
  const turn2 = await connect(t, s, (await issue(s, { scope: "conv-1" })).token);
  const scoped = await turn1.call("ask_action", { ...ask, first: true });
  assert.equal(scoped.status, "pending");
  assert.deepEqual(await turn2.call("ask_action", ask), scoped, "same scope across tokens gets the open action back");
  assert.equal((await turn2.call("get_action", { id: scoped.id })).status, "pending");
});

test("an assistant sees an uncertain action only as uncertain", async (t) => {
  const s = await setup(t);
  s.stub.answer = async (run) => (run.aboutToClick(), { outcome: "uncertain", reason: "not-confirmed", detail: "No receipt.", after: "a page" });
  const mcp = await connect(t, s, (await issue(s)).token);
  const asked = await mcp.call("ask_action", { account: s.account.id, operation: "mail.send", input: MAIL });
  await s.device.approveAction(asked.id);
  let seen;
  for (let i = 0; (seen = await mcp.call("get_action", { id: asked.id })).status !== "uncertain"; i++) assert.ok(i < 200);
  assert.deepEqual(Object.keys(seen).sort(), ["account", "expiresAt", "id", "operation", "status"]);
});

test("a token works only on its own accounts", async (t) => {
  const s = await setup(t);
  const other = signedInAccount(s.engine.dirs.home, { source: "webmail", name: "bram@mail.test", settings: { server: "http://192.0.2.1:8080" } });
  const mcp = await connect(t, s, (await issue(s)).token);
  await assert.rejects(mcp.call("ask_action", { account: other.id, operation: "mail.send", input: MAIL }), /account/);
  await assert.rejects(mcp.call("run_read", { account: other.id, operation: "inbox.list", input: {} }), /account/);
});

test("a read switched off for the account is not listed and is refused to a run token; switched on again, it runs", async (t) => {
  const s = await setup(t);
  const reads = (await s.device.json("GET", "/operations")).filter((o: { effect: string }) => o.effect === "read").map((o: { id: string }) => o.id);
  for (const id of reads.filter((id: string) => id !== "inbox.list")) {
    await s.device.json("PUT", `/accounts/${s.account.id}/operations/${id}`, { on: false });
  }

  const mcp = await connect(t, s, (await issue(s)).token);
  const listed = await mcp.call("list_operations");
  const names = listed.operations.map((o: { operation: string; effect: string }) => `${o.operation} ${o.effect}`).sort();
  assert.deepEqual(names, ["inbox.list read", "mail.archive action", "mail.send action", "mail.write action"]);
  await assert.rejects(mcp.call("run_read", { account: s.account.id, operation: "sent.list", input: {} }), /This read is switched off for this account\. Switch it on under Sources\./);
  assert.deepEqual((await s.device.json("GET", "/operations")).find((o: { id: string }) => o.id === "inbox.list").on, [s.account.id]);
  await s.device.json("PUT", `/accounts/${s.account.id}/operations/inbox.list`, { on: false });
  await assert.rejects(mcp.call("run_read", { account: s.account.id, operation: "inbox.list", input: {} }), /switched off/);
  assert.deepEqual((await mcp.call("list_operations")).operations.map((o: { operation: string }) => o.operation).sort(), ["mail.archive", "mail.send", "mail.write"]);
});

test("a token is bound to its first MCP session and refused from a second", async (t) => {
  const s = await setup(t);
  const { token } = await issue(s);
  const first = await connect(t, s, token);
  await assert.rejects(connect(t, s, token), /bound to another MCP session/);
  assert.ok(await first.call("list_operations"));
  assert.equal((await s.device.json("GET", "/tokens"))[0].state, "in use");
});

test("a token used before any session is not bound by it", async (t) => {
  const s = await setup(t);
  const { token } = await issue(s);
  const res = await fetch(`${s.engine.url}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  assert.equal(res.status, 400);
  assert.ok(await (await connect(t, s, token)).call("list_operations"));
});

test("a token is dead after its session's DELETE", async (t) => {
  const s = await setup(t);
  const { token } = await issue(s);
  const mcp = await connect(t, s, token);
  await mcp.transport.terminateSession();
  await assert.rejects(connect(t, s, token), /has ended \(session closed\)/);
  assert.equal((await s.device.json("GET", "/tokens"))[0].state, "ended");
});

test("a token is dead after its expiry, also inside its session", async (t) => {
  const s = await setup(t);
  const mcp = await connect(t, s, (await issue(s, { expiresInMs: 60_000 })).token);
  assert.ok(await mcp.call("list_operations"));
  s.clock.now += 60_000;
  await assert.rejects(mcp.call("list_operations"), /has expired/);
});

test("a token is dead after a revoke, also inside its session", async (t) => {
  const s = await setup(t);
  const issued = await issue(s);
  const mcp = await connect(t, s, issued.token);
  await s.device.json("DELETE", `/tokens/${issued.id}`);
  await assert.rejects(mcp.call("list_operations"), /has ended \(revoked\)/);
  await assert.rejects(connect(t, s, issued.token), /has ended \(revoked\)/);
});

test("the MCP server says the version of package.json", async (t) => {
  const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const s = await setup(t);
  const session = await connect(t, s, (await issue(s)).token);
  assert.equal(session.client.getServerVersion()?.version, version);
});
