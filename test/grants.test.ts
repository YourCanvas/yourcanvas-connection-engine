import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { displayStandingGrant } from "@yourcanvas/protocol/approval";
import { canonical } from "@yourcanvas/protocol/canonical";
import { loadPackage } from "@yourcanvas/protocol/format";
import { createKey, EngineClient, signApproval } from "../src/client/client.ts";
import { Keys } from "../src/keys.ts";
import { listOperations, replaceSwitches } from "../src/operations.ts";
import { openStore } from "../src/store.ts";
import { accountIn } from "./support/accounts.ts";
import { MAIL, nextEvent, setup, WEBMAIL_PACKAGE, type Setup } from "./support/actions.ts";
import { testHome } from "./support/home.ts";
import { TEST_HOST_KEY } from "./support/engine.ts";
import { cpSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const SEND = "mail.send";

async function assistant(t: TestContext, s: Setup) {
  const { token } = await (await s.engine.assistant()).json("POST", "/tokens", { kind: "run", accounts: [s.account.id] });
  const client = new Client({ name: "test assistant", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${s.engine.url}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  t.after(() => client.close());
  return async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    if (result.isError) throw new Error((result.content as Array<{ text: string }>)[0]!.text);
    return result.structuredContent as any;
  };
}

const at = (s: Setup) => `/accounts/${s.account.id}/operations/${SEND}`;
const listed = async (s: Setup) => (await s.device.json("GET", "/operations")).find((o: { id: string }) => o.id === SEND);
const ask = (call: Awaited<ReturnType<typeof assistant>>, s: Setup) => call("ask_action", { account: s.account.id, operation: SEND, input: MAIL });

test("the engine makes the grant's fields; signed by the person's device they put the action on Without asking, told and logged", async (t) => {
  const s = await setup(t);
  const { fields } = await s.device.json("GET", `${at(s)}/grant`);
  const shown = displayStandingGrant(Buffer.from(fields, "utf8"));
  assert.ok(shown.ok);
  assert.deepEqual({ ...shown.fields, engine: "e" }, {
    kind: "standing", engine: "e", account: { id: s.account.id, source: "webmail", name: "anna@mail.test" }, operation: SEND,
    digest: (await listed(s)).digest, mode: "free", grantedAt: "2026-11-21T09:00:00.000Z",
  });
  const told = await nextEvent(t, s.device, "read switched");
  assert.deepEqual(await s.device.grantWithoutAsking(s.account.id, SEND), { account: s.account.id, operation: SEND, on: true, mode: "free" });
  assert.deepEqual(await told(), { account: s.account.id, operation: SEND, on: true, mode: "free" });
  assert.deepEqual((await listed(s)).free, [s.account.id]);
  assert.deepEqual(await s.device.json("PUT", at(s), { on: false }), { account: s.account.id, operation: SEND, on: false, mode: "free" });
  assert.deepEqual(await s.device.json("PUT", at(s), { on: true, mode: "ask" }), { account: s.account.id, operation: SEND, on: true, mode: "ask" });
  assert.deepEqual((await listed(s)).free, []);
  const lines = (await s.device.json("GET", "/log")).filter((l: { event: string }) => l.event.startsWith("action s"));
  assert.deepEqual(lines.map((l: { event: string }) => l.event), ["action set without asking", "action switched off", "action switched on", "action set to ask first"]);
  await assert.rejects(s.device.json("GET", `/accounts/${s.account.id}/operations/inbox.list/grant`), /Only an action/);
});

test("a grant that does not hold is refused: another device's signature, fields altered or of another action, too old, or none", async (t) => {
  const s = await setup(t);
  const { fields } = await s.device.json("GET", `${at(s)}/grant`);
  const refused = (body: Record<string, unknown>) => assert.rejects(s.device.json("PUT", at(s), { mode: "free", ...body }), /"code":"grant refused"/);
  await refused({ fields, signature: signApproval(createKey(), fields) });
  const other = fields.replace(SEND, "mail.archive");
  await refused({ fields: other, signature: signApproval(s.device.key, other) });
  const digest = canonical({ ...JSON.parse(fields), digest: "0".repeat(64) });
  await refused({ fields: digest, signature: signApproval(s.device.key, digest) });
  const { kind: _, mode: __, ...rest } = JSON.parse(fields);
  const approval = canonical({ ...rest, nonce: "n", expiresAt: "2026-11-21T09:15:00.000Z", inputSha256: "0".repeat(64) });
  await refused({ fields: approval, signature: signApproval(s.device.key, approval) });
  s.clock.now += 15 * 60_000 + 1;
  await refused({ fields, signature: signApproval(s.device.key, fields) });
  await assert.rejects(s.device.json("PUT", at(s), { mode: "free" }), /needs the grant's fields/);
  await assert.rejects(s.device.json("PUT", at(s), { mode: "always" }), /mode is ask or free/);
  assert.equal((await listed(s)).free.length, 0);
});

test("on Without asking an assistant's ask runs at once, logged as auto-approved; its last status shows on the row; a person's Test still waits", async (t) => {
  const s = await setup(t);
  const call = await assistant(t, s);
  await s.device.grantWithoutAsking(s.account.id, SEND);
  const finished = await nextEvent(t, s.device, "run finished");
  const asked = await ask(call, s);
  assert.equal(asked.status, "running");
  assert.equal((await finished()).outcome, "done");
  assert.equal(s.stub.calls.length, 1);
  const action = await s.device.json("GET", `/actions/${asked.id}`);
  assert.deepEqual([action.status, action.approvedBy, action.standing], ["done", s.device.key.device, true]);
  const log = (await s.device.json("GET", "/log")).filter((l: { detail?: { action?: string } }) => l.detail?.action === asked.id);
  assert.deepEqual(log.map((l: { who: string; event: string }) => [l.who, l.event]), [
    [action.askedBy, "action asked"], [s.device.key.device, "action auto-approved"], ["engine", "action finished"],
  ]);
  assert.deepEqual((await listed(s)).last, { [s.account.id]: { action: asked.id, status: "done", at: (await listed(s)).last[s.account.id].at } });
  assert.deepEqual((await s.device.json("PUT", at(s), { on: true })).last?.action, asked.id);

  const tested = await s.device.json("POST", "/actions", { account: s.account.id, operation: SEND, input: MAIL });
  assert.deepEqual([tested.status, "standing" in tested], ["pending", false], "a person's own ask never runs on the grant");
});

test("asked with first, an action waits for the person also on Without asking, and runs only once approved", async (t) => {
  const s = await setup(t);
  const call = await assistant(t, s);
  await s.device.grantWithoutAsking(s.account.id, SEND);
  const asked = await call("ask_action", { account: s.account.id, operation: SEND, input: MAIL, first: true });
  assert.equal(asked.status, "pending");
  assert.equal(s.stub.calls.length, 0);
  const finished = await nextEvent(t, s.device, "run finished");
  await s.device.approveAction(asked.id);
  assert.equal((await finished()).outcome, "done");
  const action = await s.device.json("GET", `/actions/${asked.id}`);
  assert.deepEqual([action.status, "standing" in action], ["done", false]);
  assert.equal((await ask(call, s)).status, "running", "without first the grant still holds");
});

test("a grant counts as Ask first once its device is off the key list, or once the action changed", async (t) => {
  const s = await setup(t);
  const call = await assistant(t, s);
  await s.device.grantWithoutAsking(s.account.id, SEND);
  const other = new EngineClient(s.engine.url, createKey());
  await s.engine.add(other);
  await s.engine.remove(s.device);
  assert.equal((await ask(call, s)).status, "pending");
  assert.deepEqual((await other.json("GET", "/operations")).find((o: { id: string }) => o.id === SEND).free, []);
  assert.equal(s.stub.calls.length, 0);
});

test("the grant is checked again right before the click: put on Ask first meanwhile, the action fails before it clicks", async (t) => {
  const s = await setup(t);
  const call = await assistant(t, s);
  await s.device.grantWithoutAsking(s.account.id, SEND);
  s.stub.answer = async (run) => {
    await s.device.json("PUT", at(s), { mode: "ask" });
    run.aboutToClick();
    return { outcome: "done", receipt: {}, receiptRef: "x" };
  };
  const finished = await nextEvent(t, s.device, "run finished");
  const asked = await ask(call, s);
  assert.equal((await finished()).outcome, "failed");
  const action = await s.device.json("GET", `/actions/${asked.id}`);
  assert.deepEqual([action.status, action.reason], ["failed", "grant ended"]);
});

test("a source replaced with a changed action puts its grants back on Ask first", (t) => {
  const { home } = testHome(t);
  const db = openStore(home);
  t.after(() => db.close());
  const pkg = loadPackage(WEBMAIL_PACKAGE);
  const anna = accountIn(db, [pkg], { source: "webmail", name: "anna@mail.test", settings: { server: "http://192.0.2.1:8080" } });
  const send = pkg.operations.find((o) => o.id === SEND)!;
  const grant = (digest: string) => db.prepare(`update read_switches set mode = 'free', grant_by = 'laptop', grant_fields = ?, grant_sig = 's' where account = ? and operation = ?`)
    .run(JSON.stringify({ digest }), anna.id, SEND);
  grant(send.digest);
  assert.deepEqual(replaceSwitches(db, pkg), [], "the same action keeps its grant");
  grant("an older digest");
  assert.deepEqual(replaceSwitches(db, pkg), [{ account: anna.id, operation: SEND, on: true }]);
  assert.deepEqual({ ...db.prepare("select mode, grant_by, grant_fields, grant_sig from read_switches where account = ? and operation = ?").get(anna.id, SEND) },
    { mode: "ask", grant_by: null, grant_fields: null, grant_sig: null });
});

test("an action that sends to someone else is listed with sendsOut (source format 10); another is not", (t) => {
  const { home } = testHome(t);
  const dir = path.join(home, "webmail");
  cpSync(WEBMAIL_PACKAGE, dir, { recursive: true });
  const file = path.join(dir, "operations", `${SEND}.json`);
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), sendsOut: true }));
  const db = openStore(home);
  t.after(() => db.close());
  const listed = listOperations(db, [loadPackage(dir)], new Keys(TEST_HOST_KEY));
  assert.equal(listed.find((o) => o.id === SEND)!.sendsOut, true);
  assert.equal("sendsOut" in listed.find((o) => o.id === "mail.archive")!, false);
});
