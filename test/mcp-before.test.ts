import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { displayApproval } from "@yourcanvas/protocol/approval";
import { createKey, EngineClient } from "../src/client/client.ts";
import { testEngine } from "./support/engine.ts";
import { hostAt } from "./support/logins.ts";
import { testMcpServer } from "./support/mcp-server.ts";

const ADDRESS = "https://mcp.tasks.example.test/v1";
const object = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({ type: "object", properties, required, additionalProperties: false });

function entry(t: TestContext): string {
  const dir = path.join(mkdtempSync(path.join(os.tmpdir(), "yce-before-")), "tasks");
  t.after(() => rmSync(path.dirname(dir), { recursive: true, force: true }));
  mkdirSync(path.join(dir, "operations"), { recursive: true });
  const write = (name: string, value: unknown) => writeFileSync(path.join(dir, name), JSON.stringify(value));
  write("source.json", {
    id: "tasks", name: "Tasks", kind: "mcp", category: "work", site: "https://tasks.example.test", about: "Connects your assistant to your tasks.",
    mcp: { url: ADDRESS, tools: { get_task: "read", complete_task: "write" } },
  });
  write("operations/task.complete.json", {
    id: "task.complete", title: "Mark a task done", description: "Marks a task done.", effect: "action", tool: "complete_task",
    args: { taskId: "{input.taskId}" },
    before: { tool: "get_task", args: { taskId: "{input.taskId}" }, extract: "structured", map: { id: { path: "id" }, title: { path: "title", type: "text" } } },
    readBack: [{ before: "id", input: "taskId" }, { before: "title", input: "title" }],
    input: object({ title: { type: "string", minLength: 1 }, taskId: { type: "string", minLength: 1 } }),
    output: object({ id: { type: "string" }, completed: { type: "boolean" } }), extract: "structured",
    map: { id: { path: "id", type: "text" }, completed: { path: "completed", default: false } },
  });
  writeFileSync(path.join(dir, "LICENSE"), "MIT");
  return dir;
}

async function withEntry(t: TestContext) {
  const engine = await testEngine(t, { catalogue: [entry(t)] });
  const device = new EngineClient(engine.url, createKey());
  await engine.add(device);
  const titles: Record<string, string> = { t1: "Buy milk" };
  const server = await testMcpServer(t, [
    { name: "get_task", description: "Reads a task.", answer: (a) => ({ text: "", structured: { id: String(a.taskId), title: titles[String(a.taskId)] ?? "" } }) },
    { name: "complete_task", description: "Completes a task.", answer: (a) => ({ text: "", structured: { id: String(a.taskId), completed: true } }) },
  ]);
  const host = await hostAt(t, engine.dirs.logins);
  host.mcpRoutes.set(ADDRESS, server.url);
  const added = await device.json("POST", "/mcp-servers", { url: ADDRESS });
  const account = added.account as string;
  const run = async (input: unknown) => {
    const asked = await device.json("POST", "/actions", { account, operation: "task.complete", input });
    const shown = await device.json("GET", `/actions/${asked.id}`);
    await device.approveAction(asked.id);
    for (let i = 0; i < 100 && ["pending", "running"].includes((await device.json("GET", `/actions/${asked.id}`)).status); i++) await new Promise((r) => setTimeout(r, 20));
    return { shown, after: await device.json("GET", `/actions/${asked.id}`) };
  };
  return { device, server, account, titles, run };
}

test("an MCP action's approval shows the item's title, checked against the real item, and only its id is sent", async (t) => {
  const { server, run } = await withEntry(t);
  const { shown, after } = await run({ taskId: "t1", title: "Buy milk" });
  const approval = await displayApproval(Buffer.from(shown.fields, "utf8"), Buffer.from(shown.input, "utf8"));
  assert.ok(approval.ok);
  assert.deepEqual(approval.input, { taskId: "t1", title: "Buy milk" }, "the person approves the title beside the id");
  assert.equal(after.status, "done");
  assert.deepEqual(after.receipt, { id: "t1", completed: true });
  assert.deepEqual(server.calls, [{ tool: "get_task", args: { taskId: "t1" } }, { tool: "complete_task", args: { taskId: "t1" } }], "read first, then only the id sent");
});

test("an MCP action whose item has another title than the approved one fails with read-back, and nothing is sent", async (t) => {
  const { server, titles, run } = await withEntry(t);
  titles.t1 = "Pay rent";
  const { after } = await run({ taskId: "t1", title: "Buy milk" });
  assert.deepEqual([after.status, after.reason, after.reasonInput], ["failed", "read-back", "title"]);
  assert.match(after.detail, /another title/);
  assert.deepEqual(server.calls.map((c: { tool: string }) => c.tool), ["get_task"], "complete_task is never called");
});

test("an MCP action whose item is not found, or whose lookup tool is off, sends nothing", async (t) => {
  const { device, server, account, run } = await withEntry(t);
  const gone = await run({ taskId: "t9", title: "Buy milk" });
  assert.deepEqual([gone.after.status, gone.after.reason], ["failed", "read-back"], "an empty title found is another title");
  server.tools[0]!.answer = () => ({ text: "Not found.", isError: true });
  const failed = await run({ taskId: "t1", title: "Buy milk" });
  assert.equal(failed.after.status, "failed");
  assert.ok(!server.calls.some((c: { tool: string }) => c.tool === "complete_task"));
  await device.json("PUT", `/mcp-servers/${account}/tools/get_task`, { on: false });
  await assert.rejects(device.json("POST", "/actions", { account, operation: "task.complete", input: { taskId: "t1", title: "Buy milk" } }), /switched off for this server/);
});
