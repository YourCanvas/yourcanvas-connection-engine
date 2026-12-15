import assert from "node:assert/strict";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, test, type TestContext } from "node:test";
import { startChat, type Chat } from "../../fixtures/chat/server.ts";
import type { Account } from "../../src/accounts.ts";
import type { ActionResult, ActionRun } from "../../src/actions.ts";
import { loadPackage, type LoadedOperation } from "@yourcanvas/protocol/format";
import { withBrowser } from "../../src/packages.ts";
import { actionRunner } from "../../src/runner/action.ts";
import { Profiles } from "../../src/runner/profiles.ts";
import { openStore } from "../../src/store.ts";
import { testHome } from "../support/home.ts";
import { siteHost } from "../support/lab.ts";

const SHORT = 8000;
const row = "#messages li[data-id='{input.id}']";

type Shape = "reveal" | "no reveal" | "reveal alone";

function chatWithDelete(t: TestContext, shape: Shape, confirm?: { limit: number }) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "yce-reveal-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(path.join(import.meta.dirname, "../../fixtures/catalogue/chat"), dir, { recursive: true });
  writeFileSync(path.join(dir, "operations", "message.delete.json"), JSON.stringify({
    id: "message.delete",
    title: "Delete a message",
    description: "Deletes one message by its Delete button, which shows only while the pointer is on the message.",
    effect: "action",
    input: {
      type: "object",
      properties: { id: { type: "string", pattern: "^m[0-9]+$" }, text: { type: "string", minLength: 1 } },
      required: ["id", "text"],
      additionalProperties: false,
    },
    output: { type: "object", properties: { deleted: { type: "boolean" } }, required: ["deleted"], additionalProperties: false },
    steps: [
      { goto: "/" },
      ...(shape === "reveal alone" ? [] : [{ wait: row }]),
      ...(shape === "no reveal" ? [] : [{ reveal: row, by: "hover" }]),
      { click: `${row} .delete`, acts: true },
      { wait: "#messages:not(:has(li[data-id='{input.id}']))" },
      { extract: { deleted: { page: "#messages:not(:has(li[data-id='{input.id}']))", get: "exists" } }, as: "receipt" },
    ],
    returns: "receipt",
    readBack: [{ selector: row, input: "text" }],
    ...(confirm ? { confirm: { operation: "messages.list", input: { limit: confirm.limit }, pairs: [{ row: "id", input: "id" }, { row: "text", input: "text" }], absent: "first" } } : {}),
  }));
  if (confirm) writeFileSync(path.join(dir, "operations", "messages.list.json"), JSON.stringify({
    id: "messages.list",
    title: "List messages",
    description: "The chat's messages, oldest first.",
    effect: "read",
    input: { type: "object", properties: { limit: { type: "integer", minimum: 1, maximum: 50, default: 50 } }, additionalProperties: false },
    output: { type: "object", properties: { items: { type: "array" } }, required: ["items"], additionalProperties: false },
    steps: [
      { goto: "/" },
      { wait: "#account" },
      { extract: { items: { css: "#messages li", each: { id: { get: "@data-id" }, text: { default: "" } } } }, as: "messages" },
    ],
    returns: "messages",
    limit: "{input.limit}",
  }));
  const pkg = withBrowser(loadPackage(dir));
  return { pkg, operation: pkg.operations.find((o) => o.id === "message.delete")! as LoadedOperation };
}

let chat: Chat;

before(async () => (chat = await startChat({ host: await siteHost() })));
after(() => chat.close());
beforeEach(() => (chat.control.reset(), chat.sent.push("Board games at eight", "Bring the dice")));

async function run(t: TestContext, input: Record<string, unknown>, shape: Shape = "reveal", confirm?: { limit: number }): Promise<ActionResult & { clicked: boolean }> {
  const { pkg, operation } = chatWithDelete(t, shape, confirm);
  const { home } = testHome(t);
  const db = openStore(home);
  const profiles = new Profiles({ home, db, enginePorts: [], language: "en-US", timeZone: "Europe/Amsterdam" });
  t.after(async () => (await profiles.close(), db.close()));
  const account: Account = { id: "a-1", source: "chat", name: "anna", settings: { server: chat.origin }, addedAt: "" };
  let clicked = 0;
  const action: ActionRun = { action: "x-1", account, pkg, operation, input, aboutToClick: () => void clicked++ };
  const result = await profiles.task(account, pkg, (held) => actionRunner({ budgetMs: SHORT })(held, action), { paced: true });
  assert.ok(clicked <= 1, "one acting click at most");
  return { ...result, clicked: clicked === 1 };
}

test("a hover shows the button the acting click after it clicks: the message is deleted once, and what the hover tried to send is refused", async (t) => {
  chat.control.setHoverWrites(true);
  const result = await run(t, { id: "m2", text: "Bring the dice" });
  assert.equal(result.outcome, "done", JSON.stringify(result));
  assert.equal(result.clicked, true);
  assert.deepEqual(chat.deleted, ["m2"]);
  assert.deepEqual((result as Extract<ActionResult, { outcome: "done" }>).receipt, { deleted: true });
  assert.equal(chat.hovered, 0, "the reveal sent nothing: its write was refused before the acting window");
});

test("without the reveal the hidden button is never clicked, and nothing is deleted", async (t) => {
  const result = await run(t, { id: "m2", text: "Bring the dice" }, "no reveal");
  assert.deepEqual([result.outcome, result.clicked], ["failed", false], JSON.stringify(result));
  assert.deepEqual(chat.deleted, []);
});

test("a reveal of an element that is not on the page fails there, before any acting step", async (t) => {
  const result = await run(t, { id: "m9", text: "Bring the dice" }, "reveal alone");
  assert.deepEqual([result.outcome, result.clicked], ["failed", false], JSON.stringify(result));
  assert.match((result as { detail: string }).detail, /^Step 2 \(reveal\)/);
  assert.deepEqual(chat.deleted, []);
});

test("without a confirm read or acting-press post-condition, a late own-host write refused after the window still leaves the action uncertain (11 December 2026)", async (t) => {
  chat.control.setLateWrite(true);
  const result = await run(t, { id: "m2", text: "Bring the dice" });
  assert.equal(result.outcome, "uncertain", JSON.stringify(result));
  assert.equal((result as { reason: string }).reason, "refused-request");
  assert.match((result as { detail: string }).detail, /POST [^ ]+\/late/);
  assert.equal(result.clicked, true);
  assert.equal(chat.lateWrites, 0, "the late own-host write was refused");
  assert.deepEqual(chat.deleted, ["m2"], "deleted once, never retried");
});

test("confirmed by absence: the message the read showed before is gone after, so the delete is done although a late own-host write was refused (source format 27)", async (t) => {
  chat.sent.push("Snacks are on me");
  chat.control.setLateWrite(true);
  const result = await run(t, { id: "m2", text: "Bring the dice" }, "reveal", { limit: 50 });
  assert.equal(result.outcome, "done", JSON.stringify(result));
  assert.equal(chat.lateWrites, 0, "the late own-host write was refused");
  assert.deepEqual(chat.deleted, ["m2"]);
});

test("confirmed by absence: a message the server kept is still in the read after, so the delete is uncertain, never done", async (t) => {
  chat.sent.push("Snacks are on me");
  chat.control.setDropsDelete(true);
  const result = await run(t, { id: "m2", text: "Bring the dice" }, "reveal", { limit: 50 });
  assert.equal(result.outcome, "uncertain", JSON.stringify(result));
  assert.equal((result as { reason: string }).reason, "not-confirmed");
  assert.match((result as { detail: string }).detail, /still matches/);
  assert.equal(result.clicked, true);
});

test("confirmed by absence: a message the read did not show before proves nothing by its absence, so the action ends as one without confirm", async (t) => {
  chat.control.setDropsDelete(true);
  const kept = await run(t, { id: "m2", text: "Bring the dice" }, "reveal", { limit: 1 });
  assert.equal(kept.outcome, "done", JSON.stringify(kept));
  chat.control.reset();
  chat.sent.push("Board games at eight", "Bring the dice");
  chat.control.setLateWrite(true);
  const late = await run(t, { id: "m2", text: "Bring the dice" }, "reveal", { limit: 1 });
  assert.equal(late.outcome, "uncertain", JSON.stringify(late));
  assert.equal((late as { reason: string }).reason, "refused-request");
});

test("confirmed by absence only when the read after still shows a message that was farther from the end it always shows: a list cut at the message proves nothing", async (t) => {
  chat.sent.push("Snacks are on me");
  const reached = await run(t, { id: "m2", text: "Bring the dice" }, "reveal", { limit: 3 });
  assert.equal(reached.outcome, "done", JSON.stringify(reached));
  chat.control.reset();
  chat.sent.push("Board games at eight", "Bring the dice", "Snacks are on me");
  const cut = await run(t, { id: "m2", text: "Bring the dice" }, "reveal", { limit: 2 });
  assert.equal(cut.outcome, "uncertain", JSON.stringify(cut));
  assert.match((cut as { detail: string }).detail, /did not reach past/);
});
