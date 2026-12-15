import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

const pkg = withBrowser(loadPackage(path.join(import.meta.dirname, "../../fixtures/catalogue/chat")));
const send = pkg.operations.find((o) => o.id === "message.send")! as LoadedOperation;
let chat: Chat;

before(async () => (chat = await startChat({ host: await siteHost() })));
after(() => chat.close());
beforeEach(() => chat.control.reset());

async function run(
  t: TestContext,
  input: Record<string, unknown>,
  options: { pkg?: typeof pkg; operation?: LoadedOperation } = {},
): Promise<ActionResult & { clicked: boolean; refused: Array<{ method: string; address: string }> }> {
  const { home } = testHome(t);
  const db = openStore(home);
  const profiles = new Profiles({ home, db, enginePorts: [], language: "en-US", timeZone: "Europe/Amsterdam" });
  t.after(async () => (await profiles.close(), db.close()));
  const usedPkg = options.pkg ?? pkg;
  const account: Account = { id: "a-1", source: "chat", name: "anna", settings: { server: chat.origin }, addedAt: "" };
  let pressed = 0;
  const action: ActionRun = { action: "x-1", account, pkg: usedPkg, operation: options.operation ?? send, input, aboutToClick: () => void pressed++ };
  const result = await profiles.task(account, usedPkg, (held) => actionRunner({})(held, action), { paced: true });
  assert.ok(pressed <= 1, "one acting press at most");
  const refused = (db.prepare("select detail from log where event = 'refused'").all() as Array<{ detail: string }>).map((l) => JSON.parse(l.detail));
  return { ...result, clicked: pressed === 1, refused };
}

function chatWithConfirm(t: TestContext) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "yce-press-confirm-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(path.join(import.meta.dirname, "../../fixtures/catalogue/chat"), dir, { recursive: true });
  writeFileSync(path.join(dir, "operations", "messages.list.json"), JSON.stringify({
    id: "messages.list",
    title: "Messages",
    description: "Lists the chat's messages.",
    effect: "read",
    input: { type: "object", properties: {}, additionalProperties: false },
    output: {
      type: "object",
      properties: { items: { type: "array", items: { type: "object", properties: { id: { type: "string" }, text: { type: "string" } }, required: ["id", "text"], additionalProperties: false } } },
      required: ["items"],
      additionalProperties: false,
    },
    steps: [
      { goto: "/" },
      { extract: { items: { css: "#messages li", each: { id: { get: "@data-id" }, text: { get: "text" } } } }, as: "list" },
    ],
    returns: "list",
    empty: { selector: "#messages:empty" },
  }));
  const opFile = path.join(dir, "operations", "message.send.json");
  const op = JSON.parse(readFileSync(opFile, "utf8"));
  op.confirm = { operation: "messages.list", input: {}, pairs: [{ row: "id", receipt: "id" }, { row: "text", input: "text" }] };
  writeFileSync(opFile, JSON.stringify(op));
  const loaded = withBrowser(loadPackage(dir));
  return { pkg: loaded, operation: loaded.operations.find((o) => o.id === "message.send")! as LoadedOperation };
}

const withMod = (): LoadedOperation => ({
  ...send,
  manifest: { ...send.manifest, steps: send.manifest.steps!.map((s) => ("fill" in s ? { ...s, press: "Mod+Enter" as const } : s)) },
});

test("an acting Enter sends once, the box clears, and the receipt is the new message", async (t) => {
  const result = await run(t, { text: "Board games at eight" });
  assert.equal(result.outcome, "done", JSON.stringify(result));
  assert.equal(result.clicked, true);
  assert.deepEqual(chat.sent, ["Board games at eight"]);
  assert.deepEqual((result as Extract<ActionResult, { outcome: "done" }>).receipt, { id: "m1", text: "Board games at eight" });
});

test("an acting Mod+Enter sends where Enter alone would not", async (t) => {
  chat.control.setModEnter(true);
  const result = await run(t, { text: "Bring the dice" }, { operation: withMod() });
  assert.equal(result.outcome, "done", JSON.stringify(result));
  assert.deepEqual(chat.sent, ["Bring the dice"]);
});

test("a box that keeps its text after the key leaves the send not confirmed, pressed once", async (t) => {
  chat.control.setKeepsText(true);
  const result = await run(t, { text: "See you there" });
  assert.equal(result.outcome, "uncertain", JSON.stringify(result));
  assert.equal((result as { reason: string }).reason, "not-confirmed");
  assert.equal(result.clicked, true);
  assert.deepEqual(chat.sent, ["See you there"], "pressed once, never again");
});

test("a page that changes the typed text fails before the key, and nothing is sent", async (t) => {
  chat.control.setAddsText(true);
  const result = await run(t, { text: "Running late" });
  assert.equal(result.outcome, "failed", JSON.stringify(result));
  assert.equal((result as { reason: string }).reason, "read-back");
  assert.equal(result.clicked, false);
  assert.deepEqual(chat.sent, []);
});

test("an own-host write refused after the acting window is done when the acting press post-condition passed, and uncertain if it did not (11 December 2026)", async (t) => {
  chat.control.setLateWrite(true);
  const cleared = await run(t, { text: "Bring the lantern" });
  assert.equal(cleared.outcome, "done", JSON.stringify(cleared));
  assert.equal(cleared.clicked, true);
  assert.deepEqual(chat.sent, ["Bring the lantern"], "sent once, never retried");
  assert.equal(chat.lateWrites, 0, "the late own-host write never reached the site");
  assert.ok(cleared.refused.some((r) => r.method === "POST" && r.address === `${chat.origin}/late`), "the late write was refused");

  chat.control.setKeepsText(true);
  const kept = await run(t, { text: "Still in the box" });
  assert.equal(kept.outcome, "uncertain", JSON.stringify(kept));
  assert.equal((kept as { reason: string }).reason, "not-confirmed");
  assert.equal(kept.clicked, true);
  assert.deepEqual(chat.sent, ["Bring the lantern", "Still in the box"], "pressed once, never retried");
});

test("when an acting press also declares a confirm read, a passing box clear does not override a failing confirm read (11 December 2026)", async (t) => {
  chat.control.setLateWrite(true);
  chat.control.setDropsSend(true);
  const result = await run(t, { text: "Dropped by server" }, chatWithConfirm(t));
  assert.equal(result.outcome, "uncertain", JSON.stringify(result));
  assert.equal((result as { reason: string }).reason, "refused-request");
  assert.match((result as { detail: string }).detail, /POST [^ ]+\/late/);
  assert.equal(result.clicked, true);
  assert.equal(chat.lateWrites, 0);
  assert.deepEqual(chat.sent, []);
});
