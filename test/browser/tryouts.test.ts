import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { startWebmail, WEBMAIL_USERS, type Webmail } from "../../fixtures/webmail/server.ts";
import type { Account } from "../../src/accounts.ts";
import { createKey, EngineClient } from "../../src/client/client.ts";
import { loadPackage } from "@yourcanvas/protocol/format";
import { Profiles } from "../../src/runner/profiles.ts";
import { openStore } from "../../src/store.ts";
import { signedInAccount } from "../support/accounts.ts";
import { WEBMAIL_PACKAGE } from "../support/actions.ts";
import { testEngine } from "../support/engine.ts";
import { siteHost } from "../support/lab.ts";

const [anna] = WEBMAIL_USERS;
let webmail: Webmail;

before(async () => (webmail = await startWebmail({ host: await siteHost() })));
after(() => webmail.close());

async function signIn(home: string, account: Account): Promise<void> {
  const res = await fetch(`${webmail.origin}/login`, {
    method: "POST", body: new URLSearchParams({ username: anna.email, password: anna.password }), redirect: "manual",
  });
  const sid = /sid=([0-9a-f]+)/.exec(res.headers.get("set-cookie") ?? "")![1]!;
  const db = openStore(home);
  const profiles = new Profiles({ home, db, enginePorts: [], language: "nl-NL", timeZone: "Europe/Amsterdam" });
  await profiles.task(account, loadPackage(WEBMAIL_PACKAGE), async (held) => {
    await (await held.automated()).context.addCookies([{ name: "sid", value: sid, url: webmail.origin, expires: Date.now() / 1000 + 3600 }]);
  });
  await profiles.close();
  db.close();
}

test("a verified try-out switches a read on for the account, and a run token then runs it over MCP", async (t) => {
  const engine = await testEngine(t, { packages: [WEBMAIL_PACKAGE], language: "nl-NL", timeZone: "Europe/Amsterdam" });
  const device = new EngineClient(engine.url, createKey());
  await engine.add(device);
  const account = signedInAccount(engine.dirs.home, { source: "webmail", name: anna.email, settings: { server: webmail.origin } });
  const { id: tokenId, token } = await (await engine.assistant()).json("POST", "/tokens", { kind: "run", accounts: [account.id] });
  const transport = new StreamableHTTPClientTransport(new URL(`${engine.url}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } });
  const mcp = new Client({ name: "test assistant", version: "0" });
  await mcp.connect(transport);
  t.after(() => mcp.close());
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await mcp.callTool({ name, arguments: args });
    if (result.isError) throw new Error((result.content as Array<{ text: string }>)[0]!.text);
    return result.structuredContent as any;
  };

  await device.json("PUT", `/accounts/${account.id}/operations/inbox.list`, { on: false });
  await assert.rejects(call("run_read", { account: account.id, operation: "inbox.list", input: {} }), /switched off for this account/);
  await signIn(engine.dirs.home, account);

  const tried = await device.json("POST", "/tryouts", { account: account.id, operation: "inbox.list", input: {} });
  assert.equal(tried.result.outcome, "verified", JSON.stringify(tried.result));
  assert.equal(tried.test.outcome, "verified");
  const { session } = (await device.json("GET", "/accounts"))[0];
  assert.equal(session.state, "signed-in");
  assert.equal(session.evidence.kind, "try-out");
  const inbox = (await device.json("GET", "/operations")).find((o: { id: string }) => o.id === "inbox.list");
  assert.deepEqual([inbox.on, inbox.test[account.id].outcome], [[], "verified"], "tested, and still off: the switch is the person's");
  await device.json("PUT", `/accounts/${account.id}/operations/inbox.list`, { on: true });

  const listed = await call("list_operations");
  assert.ok(listed.operations.some((o: { operation: string }) => o.operation === "inbox.list"));
  const read = await call("run_read", { account: account.id, operation: "inbox.list", input: { unreadOnly: true } });
  assert.equal(read.outcome, "verified", JSON.stringify(read));
  assert.deepEqual(read.output.items.map((i: { id: string }) => i.id), ["m-1003", "m-1002"]);

  const log = await device.json("GET", "/log");
  const trace = log.filter((l: { event: string }) => ["read", "read tested", "read switched on", "read switched off"].includes(l.event))
    .map((l: { who: string; event: string; detail: { operation: string; digest: string } }) => [l.who, l.event, l.detail.operation, l.detail.digest]);
  assert.deepEqual(trace, [
    [device.key.device, "read switched off", "inbox.list", inbox.digest],
    [device.key.device, "read", "inbox.list", inbox.digest],
    [device.key.device, "read tested", "inbox.list", inbox.digest],
    [device.key.device, "read switched on", "inbox.list", inbox.digest],
    [`token:${tokenId}`, "read", "inbox.list", inbox.digest],
  ]);
});
