import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { createKey, EngineClient } from "../src/client/client.ts";
import { testEngine } from "./support/engine.ts";
import { hostAt } from "./support/logins.ts";
import { testMcpServer } from "./support/mcp-server.ts";

const ADDRESS = "https://mcp.pay.example.test/";
const object = (properties: Record<string, unknown>) => ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false });
const SANDBOX = { stripe_context: "acct_sandbox", livemode: false, name: "Plant Shop sandbox" };
const LIVE = { stripe_context: "acct_live", livemode: true, name: "Plant Shop" };
const INVOICES = { object: "list", data: [{ id: "in_1", status: "open", amount_due: 2450, currency: "eur" }], has_more: false };

function entry(t: TestContext): string {
  const dir = path.join(mkdtempSync(path.join(os.tmpdir(), "yce-context-")), "pay");
  t.after(() => rmSync(path.dirname(dir), { recursive: true, force: true }));
  mkdirSync(path.join(dir, "operations"), { recursive: true });
  const write = (name: string, value: unknown) => writeFileSync(path.join(dir, name), JSON.stringify(value));
  write("source.json", {
    id: "pay", name: "Pay", kind: "mcp", category: "money", site: "https://pay.example.test", about: "Connects your assistant to your payments.",
    mcp: { url: ADDRESS, tools: { accounts: "read", apiRead: "read", apiWrite: "write" }, context: { tool: "accounts", extract: "structured", list: "accounts", take: ["stripe_context", "livemode"] } },
  });
  write("operations/invoices.json", {
    id: "invoices", title: "Invoices", description: "Your invoices, newest first.", effect: "read", tool: "apiRead", inputAt: "parameters",
    call: { stripe_api_operation_id: "GetInvoices", parameters: { expand: ["data.customer"] } }, input: object({ limit: { type: "integer", minimum: 1, maximum: 100 } }),
    output: { type: "object", properties: { object: { const: "list" }, data: { type: "array" } }, required: ["object", "data"] }, extract: "structured",
  });
  write("operations/refund.json", {
    id: "refund", title: "Refund a payment in full", description: "Refunds a payment in full.", effect: "action", tool: "apiWrite", inputAt: "parameters",
    call: { stripe_api_operation_id: "PostRefunds" }, input: object({ charge: { type: "string", pattern: "^ch_[A-Za-z0-9]{1,250}$" } }),
    output: { type: "object", properties: { object: { const: "refund" }, id: { type: "string" } }, required: ["object", "id"] }, extract: "structured", sendsOut: true,
  });
  writeFileSync(path.join(dir, "LICENSE"), "MIT");
  return dir;
}

async function withEntry(t: TestContext) {
  const engine = await testEngine(t, { catalogue: [entry(t)] });
  const device = new EngineClient(engine.url, createKey());
  await engine.add(device);
  let accounts: unknown[] = [SANDBOX];
  const server = await testMcpServer(t, [
    { name: "accounts", answer: () => ({ text: JSON.stringify({ accounts }), structured: { accounts } }) },
    { name: "apiRead", answer: () => ({ text: JSON.stringify(INVOICES), structured: INVOICES }) },
    { name: "apiWrite", answer: (a) => { const r = { object: "refund", id: "re_1", charge: (a.parameters as { charge: string }).charge }; return { text: JSON.stringify(r), structured: r }; } },
  ]);
  const host = await hostAt(t, engine.dirs.logins);
  host.mcpRoutes.set(ADDRESS, server.url);
  const account = (await device.json("POST", "/mcp-servers", { url: ADDRESS })).account as string;
  const read = () => device.json("POST", "/tryouts", { account, operation: "invoices", input: { limit: 5 }, lookup: true });
  const refund = async () => {
    const asked = await device.json("POST", "/actions", { account, operation: "refund", input: { charge: "ch_1" } });
    await device.approveAction(asked.id);
    for (let i = 0; i < 100 && ["pending", "running"].includes((await device.json("GET", `/actions/${asked.id}`)).status); i++) await new Promise((r) => setTimeout(r, 20));
    return device.json("GET", `/actions/${asked.id}`);
  };
  return { device, server, account, read, refund, setAccounts: (a: unknown[]) => (accounts = a) };
}

test("a typed call asks the entry's context tool first and sends the one account's fields, with the input under inputAt", async (t) => {
  const { server, read, refund } = await withEntry(t);
  const { result } = await read();
  assert.equal(result.outcome, "verified");
  assert.deepEqual(result.output, INVOICES);
  assert.deepEqual(server.calls.slice(-2), [
    { tool: "accounts", args: {} },
    { tool: "apiRead", args: { parameters: { limit: 5, expand: ["data.customer"] }, stripe_api_operation_id: "GetInvoices", stripe_context: "acct_sandbox", livemode: false } },
  ]);
  const done = await refund();
  assert.equal(done.status, "done");
  assert.deepEqual(server.calls.at(-1), { tool: "apiWrite", args: { parameters: { charge: "ch_1" }, stripe_api_operation_id: "PostRefunds", stripe_context: "acct_sandbox", livemode: false } });
});

test("a sign-in that holds no account or several fails a typed call before anything is sent, and an action is never made", async (t) => {
  const { server, read, refund, setAccounts } = await withEntry(t);
  setAccounts([SANDBOX, LIVE]);
  const two = await read();
  assert.deepEqual([two.result.outcome, two.result.reason], ["failed", "mcp account unclear"]);
  assert.match(two.result.detail, /holds 2 accounts/);
  setAccounts([]);
  assert.equal((await read()).result.reason, "mcp account unclear");
  const before = server.calls.length;
  setAccounts([SANDBOX, LIVE]);
  const action = await refund();
  assert.equal(action.status, "failed");
  assert.equal(action.reason, "mcp account unclear");
  assert.deepEqual(server.calls.slice(before).map((c) => c.tool), ["accounts"], "the write tool is never called");
});

test("the context tool switched off stops typed calls as changed, and they are not listed as usable", async (t) => {
  const { device, account, server, read } = await withEntry(t);
  await device.json("PUT", `/mcp-servers/${account}/tools/accounts`, { on: false });
  const before = server.calls.length;
  const off = await read();
  assert.deepEqual([off.result.outcome, off.result.reason], ["failed", "changed"]);
  assert.equal(server.calls.length, before);
  assert.deepEqual((await device.json("GET", "/operations")).find((o: { source: string; id: string }) => o.source === "pay" && o.id === "invoices").on, []);
});

test("a context tool that answers with an error fails as the tool's error, not as an unclear account", async (t) => {
  const { server, read } = await withEntry(t);
  server.tools[0]!.answer = () => ({ text: "Your session lacks the permission rak_balance_read.", isError: true });
  const failed = await read();
  assert.deepEqual([failed.result.outcome, failed.result.reason], ["failed", "tool-error"]);
  assert.match(failed.result.detail, /rak_balance_read/);
});

test("a refund Stripe holds for its own approval is uncertain, with Stripe's words and link kept for the person", async (t) => {
  const { server, refund } = await withEntry(t);
  server.tools[2]!.answer = () => ({ text: "NOT DONE YET: approve this refund at https://dashboard.stripe.com/approvals/apr_1", structured: { approval_request_id: "apr_1" } });
  const held = await refund();
  assert.deepEqual([held.status, held.reason], ["uncertain", "missing-value"]);
  assert.match(held.detail, /https:\/\/dashboard\.stripe\.com\/approvals\/apr_1/);
});

test("when a sign-in holds several workspaces, the person chooses one, typed reads and actions use it, switching cancels waiting actions, and a vanished choice fails unclear", async (t) => {
  const { device, account, server, read, refund, setAccounts } = await withEntry(t);
  const initial = await device.json("GET", `/mcp-servers/${account}`);
  assert.equal(initial.context.choices.length, 1);
  assert.equal(initial.context.chosen, initial.context.choices[0].id);

  setAccounts([SANDBOX, LIVE]);
  const refreshed = await device.json("POST", `/mcp-servers/${account}/refresh`);
  assert.equal(refreshed.context.choices.length, 2);
  assert.equal(refreshed.context.chosen, undefined);
  assert.deepEqual(refreshed.context.choices.map((c: { name: string; detail?: string }) => ({ name: c.name, detail: c.detail })), [
    { name: "Plant Shop sandbox", detail: "acct_sandbox" },
    { name: "Plant Shop", detail: "acct_live" },
  ]);

  const sandboxId = refreshed.context.choices[0].id as string;
  const liveId = refreshed.context.choices[1].id as string;
  const chosenSandbox = await device.json("PUT", `/mcp-servers/${account}/context`, { choice: sandboxId });
  assert.equal(chosenSandbox.context.chosen, sandboxId);
  const { result } = await read();
  assert.equal(result.outcome, "verified");
  assert.deepEqual(server.calls.at(-1), {
    tool: "apiRead",
    args: { parameters: { limit: 5, expand: ["data.customer"] }, stripe_api_operation_id: "GetInvoices", stripe_context: "acct_sandbox", livemode: false },
  });

  const waiting = await device.json("POST", "/actions", { account, operation: "refund", input: { charge: "ch_1" } });
  assert.equal(waiting.status, "pending");
  const chosenLive = await device.json("PUT", `/mcp-servers/${account}/context`, { choice: liveId });
  assert.equal(chosenLive.context.chosen, liveId);
  const cancelled = await device.json("GET", `/actions/${waiting.id}`);
  assert.deepEqual([cancelled.status, cancelled.reason], ["failed", "changed"]);

  const liveRefund = await refund();
  assert.equal(liveRefund.status, "done");
  assert.deepEqual(server.calls.at(-1), {
    tool: "apiWrite",
    args: { parameters: { charge: "ch_1" }, stripe_api_operation_id: "PostRefunds", stripe_context: "acct_live", livemode: true },
  });

  setAccounts([SANDBOX]);
  const failed = await read();
  assert.deepEqual([failed.result.outcome, failed.result.reason], ["failed", "mcp account unclear"]);
  assert.match(failed.result.detail, /no longer in this sign-in/);
  const afterVanish = await device.json("GET", `/mcp-servers/${account}`);
  assert.equal(afterVanish.context.choices.length, 1);
  assert.equal(afterVanish.context.chosen, undefined);

  const bad = await device.call("PUT", `/mcp-servers/${account}/context`, { choice: "not-a-workspace" });
  assert.equal(bad.status, 400);

  setAccounts([SANDBOX, LIVE]);
  await device.json("POST", `/mcp-servers/${account}/refresh`);
  await device.json("PUT", `/mcp-servers/${account}/context`, { choice: sandboxId });
  let release!: () => void;
  const paused = new Promise<void>((resolve) => (release = resolve));
  let started!: () => void;
  const running = new Promise<void>((resolve) => (started = resolve));
  server.tools[2]!.answer = async (a) => {
    started();
    await paused;
    const r = { object: "refund", id: "re_2", charge: (a.parameters as { charge: string }).charge };
    return { text: JSON.stringify(r), structured: r };
  };
  const asked = await device.json("POST", "/actions", { account, operation: "refund", input: { charge: "ch_2" } });
  await device.approveAction(asked.id);
  await running;
  const busy = await device.call("PUT", `/mcp-servers/${account}/context`, { choice: liveId });
  assert.equal(busy.status, 409);
  assert.equal((await busy.json()).code, "account busy");
  release();
  for (let i = 0; i < 100 && ["pending", "running"].includes((await device.json("GET", `/actions/${asked.id}`)).status); i++) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal((await device.json("GET", `/actions/${asked.id}`)).status, "done");
});

test("approval binds the active workspace: replacing a sole workspace or an unbound ask never runs on another workspace (review R1-1)", async (t) => {
  const { device, account, server, setAccounts } = await withEntry(t);
  const asked = await device.json("POST", "/actions", { account, operation: "refund", input: { charge: "ch_bound" } });
  assert.equal(JSON.parse(asked.fields).context, '{"livemode":false,"stripe_context":"acct_sandbox"}');
  setAccounts([LIVE]);
  const callsBefore = server.calls.length;
  await device.approveAction(asked.id);
  for (let i = 0; i < 100 && ["pending", "running"].includes((await device.json("GET", `/actions/${asked.id}`)).status); i++) {
    await new Promise((r) => setTimeout(r, 20));
  }
  const done = await device.json("GET", `/actions/${asked.id}`);
  assert.deepEqual([done.status, done.reason], ["failed", "mcp account unclear"]);
  assert.deepEqual(server.calls.slice(callsBefore).map((c) => c.tool), ["accounts"], "apiWrite is never sent to LIVE");

  setAccounts([SANDBOX, LIVE]);
  await device.json("POST", `/mcp-servers/${account}/refresh`);
  const unbound = await device.json("POST", "/actions", { account, operation: "refund", input: { charge: "ch_unbound" } });
  assert.equal(JSON.parse(unbound.fields).context, undefined);
  setAccounts([LIVE]);
  const callsBefore2 = server.calls.length;
  await device.approveAction(unbound.id);
  for (let i = 0; i < 100 && ["pending", "running"].includes((await device.json("GET", `/actions/${unbound.id}`)).status); i++) {
    await new Promise((r) => setTimeout(r, 20));
  }
  const done2 = await device.json("GET", `/actions/${unbound.id}`);
  assert.deepEqual([done2.status, done2.reason], ["failed", "mcp account unclear"]);
  assert.deepEqual(server.calls.slice(callsBefore2).map((c) => c.tool), ["accounts"]);
});

test("refresh records auth failure and clears stale workspaces when tools/list succeeds but context.tool returns 401 (review R1-3)", async (t) => {
  const { device, account, server } = await withEntry(t);
  assert.equal((await device.json("GET", `/mcp-servers/${account}`)).context.choices.length, 1);
  server.onRequest = (_req, res, body) => {
    if ((body as { method?: string } | undefined)?.method === "tools/call") {
      res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: "auth required" }));
      return true;
    }
    return false;
  };
  const refreshed = await device.json("POST", `/mcp-servers/${account}/refresh`);
  assert.deepEqual(refreshed.problem, { code: "mcp needs key" });
  assert.equal(refreshed.context, undefined);
});
