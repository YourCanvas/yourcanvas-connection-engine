import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { createKey, EngineClient } from "../src/client/client.ts";
import { testEngine } from "./support/engine.ts";
import { hostAt } from "./support/logins.ts";
import { testMcpServer, type TestTool } from "./support/mcp-server.ts";

const ADDRESS = "https://mcp.board.example.test/v1";
const object = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({ type: "object", properties, required, additionalProperties: false });
const CARD = { type: "object", properties: { id: { type: "string" }, name: { type: "string" }, due: object({ date: { type: ["string", "null"] }, complete: { type: "boolean" } }) }, required: ["id", "name", "due"] };
const BOARD = { lists: [{ id: "l1", name: "Doing", cards: [{ id: "c1", name: "Send Q4 invoices", due: { date: "2026-12-10T13:00:00.000Z", complete: false }, extra: "kept" }] }] };

function entry(t: TestContext): string {
  const dir = path.join(mkdtempSync(path.join(os.tmpdir(), "yce-typed-")), "board");
  t.after(() => rmSync(path.dirname(dir), { recursive: true, force: true }));
  mkdirSync(path.join(dir, "operations"), { recursive: true });
  const write = (name: string, value: unknown) => writeFileSync(path.join(dir, name), JSON.stringify(value));
  write("source.json", {
    id: "board", name: "Board", kind: "mcp", category: "work", site: "https://board.example.test", about: "Connects your assistant to your boards.",
    mcp: { url: ADDRESS, tools: { boardRead: "read", cardWrite: "write" } },
  });
  write("operations/cards.board.json", {
    id: "cards.board", title: "The cards of a board", description: "Every open card of a board, list by list.", effect: "read", tool: "boardRead",
    call: { action: "list_by_board" }, input: object({ board: { type: "string", maxLength: 500 } }),
    output: object({ lists: { type: "array", items: object({ id: { type: "string" }, name: { type: "string" }, cards: { type: "array", items: CARD } }) } }), extract: "text-json",
  });
  write("operations/card.comment.json", {
    id: "card.comment", title: "Comment on a card", description: "Posts a comment on a card.", effect: "action", tool: "cardWrite", call: { action: "add_comment" },
    input: object({ cardId: { type: "string", maxLength: 500 }, text: { type: "string", minLength: 1, maxLength: 1000 } }), output: { type: "object" }, extract: "text-json", sendsOut: true,
  });
  write("words.nl.json", { operations: { "cards.board": { title: "De kaarten van een bord" } } });
  writeFileSync(path.join(dir, "LICENSE"), "MIT");
  return dir;
}

async function withEntry(t: TestContext, answers: { board?: TestTool["answer"] } = {}) {
  const engine = await testEngine(t, { catalogue: [entry(t)] });
  const device = new EngineClient(engine.url, createKey());
  await engine.add(device);
  const server = await testMcpServer(t, [
    { name: "boardRead", description: "Reads boards.", inputSchema: { type: "object", properties: { action: { type: "string" }, board: { type: "string" } } }, answer: answers.board ?? (() => ({ text: JSON.stringify(BOARD) })) },
    { name: "cardWrite", description: "Writes cards.", inputSchema: { type: "object", properties: { action: { type: "string" } } }, answer: (a) => ({ text: JSON.stringify({ id: "c1", commentId: "m1", text: a.text }) }) },
    { name: "boardAdmin", description: "Not judged by the entry." },
  ]);
  const host = await hostAt(t, engine.dirs.logins);
  host.mcpRoutes.set(ADDRESS, server.url);
  const added = await device.json("POST", "/mcp-servers", { url: ADDRESS });
  const account = added.account as string;
  const read = (input: unknown) => device.json("POST", "/tryouts", { account, operation: "cards.board", input, lookup: true });
  return { engine, device, server, host, account, added, read };
}

test("a gallery entry judges its tools: a read starts Without asking, a write Ask first, one it does not name as any server's", async (t) => {
  const { added } = await withEntry(t);
  assert.deepEqual(added.tools.map((x: { name: string; on: boolean; mode: string }) => [x.name, x.on, x.mode]), [["boardRead", true, "free"], ["cardWrite", true, "ask"], ["boardAdmin", true, "ask"]]);
});

test("the server that is an entry gives its typed operations under the entry's id, in the person's language, and its account says which entry", async (t) => {
  const { device, account } = await withEntry(t);
  const accounts = await device.json("GET", "/accounts");
  assert.deepEqual(accounts.map((a: { id: string; entry?: string; kind?: string }) => [a.id, a.kind, a.entry]), [[account, "mcp", "board"]]);
  const typed = (await device.json("GET", "/operations?language=nl")).filter((o: { source: string }) => o.source === "board");
  assert.deepEqual(typed.map((o: any) => [o.id, o.title, o.effect, o.on, o.sendsOut]), [["card.comment", "Comment on a card", "action", [account], true], ["cards.board", "De kaarten van een bord", "read", [account], undefined]]);
  const [server] = (await device.json("GET", "/catalogue")).mcpServers;
  assert.deepEqual(server.operations, [{ id: "card.comment", title: "Comment on a card", effect: "action", sendsOut: true }, { id: "cards.board", title: "The cards of a board", effect: "read" }]);
});

test("a typed read calls its tool with the input and call, takes its output from the answer, and runs while the tool is on whatever Ask first says", async (t) => {
  const { device, server, account, read } = await withEntry(t);
  const { result } = await read({ board: "https://board.example.test/b/1" });
  assert.equal(result.outcome, "verified");
  assert.deepEqual(result.output, BOARD, "the output, not the answer around it");
  assert.deepEqual(server.calls.at(-1), { tool: "boardRead", args: { board: "https://board.example.test/b/1", action: "list_by_board" } });
  await assert.rejects(read({ board: "x", action: "get" }), /does not fit/, "the input takes no other field");
  await device.json("PUT", `/mcp-servers/${account}/tools/boardRead`, { mode: "ask" });
  assert.equal((await read({ board: "b" })).result.outcome, "verified", "Ask first is the assistant's own calls");
  await device.json("PUT", `/mcp-servers/${account}/tools/boardRead`, { on: false });
  const off = await read({ board: "b" });
  assert.deepEqual([off.result.outcome, off.result.reason], ["failed", "changed"]);
  assert.deepEqual((await device.json("GET", "/operations")).find((o: { id: string }) => o.id === "cards.board").on, [], "and is not listed as usable");
});

test("a typed read fails whole on an answer that does not fit, carries the server's words on an error, and tries once more only when the way broke", async (t) => {
  let answer = { text: JSON.stringify({ lists: [{ id: "l1", name: "Doing", cards: [{ id: "c1", title: "renamed" }] }] }) } as { text: string; isError?: boolean };
  const { server, host, read } = await withEntry(t, { board: () => answer });
  const unfit = await read({ board: "b" });
  assert.deepEqual([unfit.result.outcome, unfit.result.reason], ["failed", "missing-value"]);
  answer = { text: '{"error":true,"message":"not enabled"}', isError: true };
  const said = await read({ board: "b" });
  assert.deepEqual([said.result.outcome, said.result.reason, said.result.detail], ["failed", "tool-error", '{"error":true,"message":"not enabled"}']);
  answer = { text: JSON.stringify(BOARD) };
  const calls = server.calls.length;
  host.mcpRefuseCalls = { error: "The server could not be reached.", code: "mcp unreachable", times: 1 };
  assert.equal((await read({ board: "b" })).result.outcome, "verified", "the second try");
  assert.equal(server.calls.length, calls + 1);
  host.mcpRefuseCalls = { error: "The home did not send it.", code: "mcp request refused", times: 1 };
  assert.deepEqual((await read({ board: "b" })).result.reason, "mcp request refused", "no second try on anything else");
});

test("a typed action waits for approval of its own typed input, and is sent with its call", async (t) => {
  const { device, server, account } = await withEntry(t);
  await assert.rejects(device.json("POST", "/actions", { account, operation: "card.comment", input: { cardId: "c1", text: "Hi", action: "update_comment" } }), /does not fit/);
  const asked = await device.json("POST", "/actions", { account, operation: "card.comment", input: { cardId: "c1", text: "Sent on Monday." } });
  assert.equal(asked.status, "pending");
  assert.equal(server.calls.length, 0);
  await device.approveAction(asked.id);
  for (let i = 0; i < 100 && (await device.json("GET", `/actions/${asked.id}`)).status === "running"; i++) await new Promise((r) => setTimeout(r, 20));
  const done = await device.json("GET", `/actions/${asked.id}`);
  assert.equal(done.status, "done");
  assert.deepEqual(server.calls.at(-1), { tool: "cardWrite", args: { cardId: "c1", text: "Sent on Monday.", action: "add_comment" } });
});

test("the person's Off holds when the server changes a judged tool's words, and a typed read goes on while the tool stays on", async (t) => {
  const { device, server, account, read } = await withEntry(t);
  server.tools[0]!.description = "Reads boards, now with a longer description.";
  await device.json("POST", `/mcp-servers/${account}/refresh`);
  assert.equal((await read({ board: "b" })).result.outcome, "verified", "the gallery's review stands, not the server's words");
  await device.json("PUT", `/mcp-servers/${account}/tools/boardRead`, { on: false });
  server.tools[0]!.description = "Reads boards, said once more.";
  await device.json("POST", `/mcp-servers/${account}/refresh`);
  assert.deepEqual((await read({ board: "b" })).result.reason, "changed", "still off");
});

test("a typed action's answer is checked: its output is the receipt, and one that does not fit is uncertain", async (t) => {
  const { device, server, account } = await withEntry(t);
  const done = async () => {
    const asked = await device.json("POST", "/actions", { account, operation: "card.comment", input: { cardId: "c1", text: "Sent on Monday." } });
    await device.approveAction(asked.id);
    for (let i = 0; i < 100 && ["pending", "running"].includes((await device.json("GET", `/actions/${asked.id}`)).status); i++) await new Promise((r) => setTimeout(r, 20));
    return device.json("GET", `/actions/${asked.id}`);
  };
  assert.deepEqual((await done()).receipt, { id: "c1", commentId: "m1", text: "Sent on Monday." });
  server.tools[1]!.answer = () => ({ text: "Comment posted." });
  const unfit = await done();
  assert.deepEqual([unfit.status, unfit.reason], ["uncertain", "missing-value"]);
});

test("a typed action whose tool is off is refused when asked, as a raw tool's is, and nothing waits for approval", async (t) => {
  const { device, account } = await withEntry(t);
  await device.json("PUT", `/mcp-servers/${account}/tools/cardWrite`, { on: false });
  await assert.rejects(device.json("POST", "/actions", { account, operation: "card.comment", input: { cardId: "c1", text: "Hi" } }), /switched off for this server/);
  assert.deepEqual((await device.json("GET", "/actions")).filter((a: { status: string }) => a.status === "pending"), []);
});
