import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { canonical } from "@yourcanvas/protocol/canonical";
import { createKey, EngineClient, signApproval } from "../src/client/client.ts";
import { MAIL, nextEvent, setup, stubAction, WEBMAIL_PACKAGE, type Setup } from "./support/actions.ts";
import { testEngine } from "./support/engine.ts";
import { openStore } from "../src/store.ts";
import { closedReason } from "../src/errors.ts";
import { CallFailed } from "../src/mcp-servers.ts";

const ask = (s: Setup, input: Record<string, unknown> = MAIL) =>
  s.device.json("POST", "/actions", { account: s.account.id, operation: "mail.send", input });

const approveWith = (s: Setup, id: string, fields: string, by: EngineClient = s.device) =>
  by.json("POST", `/actions/${id}/approve`, { fields, signature: signApproval(by.key, fields) });

const until = async (check: () => Promise<boolean>) => {
  for (let i = 0; !(await check()); i++) {
    if (i > 200) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
};

test("an action asked for waits with its fields and canonical input, and nothing runs", async (t) => {
  const s = await setup(t);
  const action = await ask(s);
  assert.equal(action.status, "pending");
  assert.equal(action.input, canonical(MAIL));
  const fields = JSON.parse(action.fields);
  assert.equal(action.fields, canonical(fields));
  assert.deepEqual(Object.keys(fields).sort(), ["account", "digest", "engine", "expiresAt", "inputSha256", "nonce", "operation"]);
  assert.deepEqual(fields.account, { id: s.account.id, source: "webmail", name: "anna@mail.test" });
  assert.equal(fields.operation, "mail.send");
  assert.equal(fields.inputSha256, createHash("sha256").update(canonical(MAIL)).digest("hex"));
  assert.equal(fields.expiresAt, "2026-11-21T09:15:00.000Z", "15 minutes by default");
  assert.equal(s.stub.calls.length, 0);
  assert.deepEqual((await s.device.json("GET", "/actions")).map((a: { id: string }) => a.id), [action.id]);
});

test("the list of actions takes the statuses and the time asked since that a client needs, and refuses others in plain words", async (t) => {
  const s = await setup(t);
  const old = await ask(s);
  await s.device.json("POST", `/actions/${old.id}/deny`);
  s.clock.now += 3_600_000;
  const recent = await ask(s, { ...MAIL, subject: "Zaterdag" });
  const ids = async (query: string) => (await s.device.json("GET", `/actions${query}`)).map((a: { id: string }) => a.id);
  assert.deepEqual(await ids(""), [old.id, recent.id]);
  assert.deepEqual(await ids("?status=pending"), [recent.id]);
  assert.deepEqual(await ids("?status=pending,denied"), [old.id, recent.id]);
  assert.deepEqual(await ids("?since=2026-11-21T09:30:00Z"), [recent.id]);
  assert.deepEqual(await ids(`?since=${encodeURIComponent(recent.askedAt)}&status=denied`), []);
  s.clock.now += 3_600_000;
  assert.deepEqual(await ids("?status=pending"), []);
  await assert.rejects(s.device.json("GET", "/actions?status=waiting"), /status is one or more of/);
  await assert.rejects(s.device.json("GET", "/actions?since=yesterday"), /since must be a time/);
});

test("a valid approval from a paired device runs the action once, with the approved input", async (t) => {
  const s = await setup(t);
  const action = await ask(s);
  const finished = await nextEvent(t, s.device, "run finished");
  const approved = await s.device.approveAction(action.id);
  assert.equal(approved.status, "running");
  assert.deepEqual(await finished(), { kind: "action", action: action.id, account: s.account.id, operation: "mail.send", outcome: "done" });
  assert.equal(s.stub.calls.length, 1);
  assert.deepEqual(s.stub.calls[0]!.input, MAIL);
  const done = await s.device.json("GET", `/actions/${action.id}`);
  assert.equal(done.status, "done");
  assert.equal(done.approvedBy, s.device.key.device);
  assert.deepEqual(done.receipt, { id: "sent-1" });
});

test("a replayed approval is refused and runs nothing again", async (t) => {
  const s = await setup(t);
  const action = await ask(s);
  await approveWith(s, action.id, action.fields);
  await assert.rejects(approveWith(s, action.id, action.fields), /not waiting/);
  const other = await ask(s);
  await assert.rejects(approveWith(s, other.id, action.fields), /"code":"approval refused"/);
  await until(async () => (await s.device.json("GET", `/actions/${action.id}`)).status === "done");
  assert.equal(s.stub.calls.length, 1);
});

test("an altered approval is refused: other fields signed, or the signature not over the fields sent", async (t) => {
  const s = await setup(t);
  const action = await ask(s);
  const fields = JSON.parse(action.fields);
  const altered = canonical({ ...fields, inputSha256: createHash("sha256").update(canonical({ ...MAIL, to: "mallory@mail.test" })).digest("hex") });
  await assert.rejects(approveWith(s, action.id, altered), /"code":"approval refused"/);
  const signature = signApproval(s.device.key, action.fields);
  await assert.rejects(s.device.json("POST", `/actions/${action.id}/approve`, { fields: altered, signature }), /"code":"approval refused"/);
  const spaced = action.fields.replace(",", ", ");
  await assert.rejects(approveWith(s, action.id, spaced), /canonical/);
  await assert.rejects(approveWith(s, action.id, "null"), /canonical/);
  assert.equal(s.stub.calls.length, 0);
  assert.equal((await s.device.json("GET", `/actions/${action.id}`)).status, "pending");
});

test("an approval with a later expiry than the engine set is refused; a shorter one counts", async (t) => {
  const s = await setup(t);
  const action = await ask(s);
  const fields = JSON.parse(action.fields);
  const later = canonical({ ...fields, expiresAt: "2026-11-21T15:00:00.000Z" });
  await assert.rejects(approveWith(s, action.id, later), /"code":"approval refused"/);
  const shorter = canonical({ ...fields, expiresAt: "2026-11-21T09:01:00.000Z" });
  s.clock.now += 2 * 60_000;
  await assert.rejects(approveWith(s, action.id, shorter), /expired/);
  s.clock.now -= 2 * 60_000;
  assert.equal((await approveWith(s, action.id, shorter)).status, "running");
});

test("an expired action is gone: it cannot be approved and asking again makes a new one", async (t) => {
  const s = await setup(t);
  const action = await ask(s);
  s.clock.now += 15 * 60_000;
  await assert.rejects(s.device.approveAction(action.id), /expired/);
  assert.equal((await s.device.json("GET", `/actions/${action.id}`)).status, "expired");
  assert.equal(s.stub.calls.length, 0);
  const again = await ask(s);
  assert.notEqual(again.id, action.id);
  assert.notEqual(JSON.parse(again.fields).nonce, JSON.parse(action.fields).nonce);
});

test("the approval expiry is one engine setting, at most 6 hours, set from a device", async (t) => {
  const s = await setup(t);
  assert.deepEqual(await s.device.json("GET", "/settings"), { approvalExpiryMs: 15 * 60_000 });
  await assert.rejects(s.device.json("PUT", "/settings", { approvalExpiryMs: 6 * 3600_000 + 1 }), /6 hours/);
  await s.device.json("PUT", "/settings", { approvalExpiryMs: 6 * 3600_000 });
  assert.equal(JSON.parse((await ask(s)).fields).expiresAt, "2026-11-21T15:00:00.000Z");
});

test("of two approvals for one action only the first counts", async (t) => {
  const s = await setup(t);
  const phone = new EngineClient(s.engine.url, createKey());
  await s.engine.add(phone);
  const action = await ask(s);
  const results = await Promise.allSettled([s.device.approveAction(action.id), phone.approveAction(action.id)]);
  assert.deepEqual(results.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
  await until(async () => (await s.device.json("GET", `/actions/${action.id}`)).status === "done");
  assert.equal(s.stub.calls.length, 1);
});

test("a device taken off the key list can no longer approve", async (t) => {
  const s = await setup(t);
  const phone = new EngineClient(s.engine.url, createKey());
  await s.engine.add(phone);
  const action = await ask(s);
  const { fields } = await phone.json("GET", `/actions/${action.id}`);
  await s.engine.remove(phone);
  await assert.rejects(approveWith(s, action.id, fields, phone), /"code":"device not on key list"/);
  assert.equal(s.stub.calls.length, 0);
});

test("deny ends the action without running it, and a paired device hears it at once", async (t) => {
  const s = await setup(t);
  const action = await ask(s);
  const denied = await nextEvent(t, s.device, "action denied");
  assert.equal((await s.device.json("POST", `/actions/${action.id}/deny`)).status, "denied");
  assert.deepEqual(await denied(), { id: action.id, account: s.account.id, operation: "mail.send" });
  await assert.rejects(s.device.approveAction(action.id), /not waiting/);
  assert.equal(s.stub.calls.length, 0);
});

test("a paired device hears that an action is pending", async (t) => {
  const s = await setup(t);
  const pending = await nextEvent(t, s.device, "action pending");
  const action = await ask(s);
  assert.deepEqual(await pending(), { id: action.id, account: s.account.id, operation: "mail.send" });
});

test("a failure before the acting click is failed; from the click on it is uncertain", async (t) => {
  const s = await setup(t);
  s.stub.answer = async () => ({ outcome: "failed", reason: "signed-out", detail: "Step 1 (goto): signed out." });
  const first = await ask(s);
  await s.device.approveAction(first.id);
  await until(async () => (await s.device.json("GET", `/actions/${first.id}`)).status === "failed");

  s.stub.answer = async (run) => {
    run.aboutToClick();
    throw new Error(`the page went away while sending to ${MAIL.to}`);
  };
  const second = await ask(s);
  await s.device.approveAction(second.id);
  await until(async () => (await s.device.json("GET", `/actions/${second.id}`)).status === "uncertain");
  const log = JSON.stringify(await s.device.json("GET", "/log"));
  assert.ok(!log.includes(MAIL.to) && !log.includes(MAIL.subject), "the log keeps no input content, also not from an error");
  assert.ok(!s.engine.lines.join("\n").includes(MAIL.to), "nor does the engine's own log");
});

test("why an action was not done is a code of the closed list, a failed read back with the input it is about; any other cause is error (connection-engine-12)", async (t) => {
  const s = await setup(t);
  s.stub.answer = async () => ({ outcome: "failed", reason: "read-back", detail: "Step 4: the page will send #cc, which the approved input leaves out (the site filled it in).", input: "cc" });
  const before = await ask(s);
  await s.device.approveAction(before.id);
  await until(async () => (await s.device.json("GET", `/actions/${before.id}`)).status === "failed");
  const failed = await s.device.json("GET", `/actions/${before.id}`);
  assert.deepEqual([failed.reason, failed.reasonInput], ["read-back", "cc"]);
  assert.match(failed.detail, /approved input leaves out/, "the English stays, for the log and the assistant");
  s.stub.answer = async (run) => (run.aboutToClick(), { outcome: "failed", reason: "read-back", detail: "Step 5: the page changed.", input: "body" });
  const after = await ask(s, { ...MAIL, subject: "Again" });
  await s.device.approveAction(after.id);
  await until(async () => (await s.device.json("GET", `/actions/${after.id}`)).status === "uncertain");
  const uncertain = await s.device.json("GET", `/actions/${after.id}`);
  assert.deepEqual([uncertain.reason, uncertain.reasonInput], ["read-back", "body"]);
  s.stub.answer = async () => ({ outcome: "failed", reason: "signed-out", detail: "Step 1 (goto): signed out." });
  const out = await ask(s, { ...MAIL, subject: "Third" });
  await s.device.approveAction(out.id);
  await until(async () => (await s.device.json("GET", `/actions/${out.id}`)).status === "failed");
  assert.deepEqual(Object.entries(await s.device.json("GET", `/actions/${out.id}`)).filter(([k]) => k.startsWith("reason")), [["reason", "signed-out"], ["reasonInput", null]]);
  assert.equal(new CallFailed("home locked", "Your home is locked.", { sent: false }).reason, "error");
  assert.equal(new CallFailed("mcp needs sign-in", "Sign in again.", { sent: false }).reason, "mcp needs sign-in");
  assert.equal(closedReason("Something the page said."), "error");
});

test("the log of an action keeps who asked, the account, operation and digests, the device and the outcome", async (t) => {
  const s = await setup(t);
  const action = await ask(s);
  await s.device.approveAction(action.id);
  await until(async () => (await s.device.json("GET", `/actions/${action.id}`)).status === "done");
  const fields = JSON.parse(action.fields);
  const finished = (await s.device.json("GET", "/log")).find((l: { event: string }) => l.event === "action finished");
  assert.deepEqual(finished.detail, {
    action: action.id, askedBy: s.device.key.device, account: s.account.id, source: "webmail", operation: "mail.send",
    digest: fields.digest, inputSha256: fields.inputSha256, approvedBy: s.device.key.device, outcome: "done", receipt: "sent-1",
  });
});

test("after a restart a run whose click was stored is uncertain, one without is failed, and nothing runs again", async (t) => {
  const s = await setup(t);
  let clicking!: () => void;
  const clicked = new Promise<void>((r) => (clicking = r));
  s.stub.answer = (run) => {
    if (run.input.subject === "klik") (run.aboutToClick(), clicking());
    return new Promise(() => {});
  };
  const before = await ask(s, { ...MAIL, subject: "klik" });
  await s.device.approveAction(before.id);
  await clicked;
  const without = await ask(s);
  assert.equal((await s.device.approveAction(without.id)).status, "running");
  await s.engine.close();

  const stub = stubAction();
  const engine = await testEngine(t, { dirs: s.engine.dirs, packages: [WEBMAIL_PACKAGE], runAction: stub.run });
  const device = new EngineClient(engine.url, s.device.key);
  assert.equal((await device.json("GET", `/actions/${before.id}`)).status, "uncertain");
  assert.equal((await device.json("GET", `/actions/${without.id}`)).status, "failed");
  await assert.rejects(device.approveAction(before.id), /not waiting/);
  assert.equal(stub.calls.length, 0);
});

test("an uncertain action stays with the person, with what the page showed; they mark it done or ask again", async (t) => {
  const s = await setup(t);
  s.stub.answer = async (run) => (run.aboutToClick(), { outcome: "uncertain", reason: "not-confirmed", detail: "No row matches.", after: "Your message was sent." });
  const first = await ask(s);
  await s.device.approveAction(first.id);
  await until(async () => (await s.device.json("GET", `/actions/${first.id}`)).status === "uncertain");
  assert.equal((await s.device.json("GET", `/actions/${first.id}`)).after, "Your message was sent.");
  await assert.rejects(s.device.json("POST", `/actions/${(await ask(s)).id}/done`), /not uncertain/, "only an uncertain action is marked done");

  const done = await s.device.json("POST", `/actions/${first.id}/done`);
  assert.equal(done.status, "done");
  assert.equal(done.settledBy, s.device.key.device);
  await assert.rejects(s.device.json("POST", `/actions/${first.id}/again`), /not uncertain/);

  const second = await ask(s);
  await s.device.approveAction(second.id);
  await until(async () => (await s.device.json("GET", `/actions/${second.id}`)).status === "uncertain");
  const again = await s.device.json("POST", `/actions/${second.id}/again`);
  assert.equal(again.status, "pending", "asking again needs a new approval");
  assert.notEqual(again.id, second.id);
  assert.notEqual(JSON.parse(again.fields).nonce, JSON.parse(second.fields).nonce);
  assert.equal(again.input, second.input);
  const old = await s.device.json("GET", `/actions/${second.id}`);
  assert.deepEqual([old.status, old.settledBy, old.askedAgain], ["uncertain", s.device.key.device, again.id]);
  await assert.rejects(s.device.json("POST", `/actions/${second.id}/again`), /settled/, "asked again once");
  assert.equal(s.stub.calls.length, 2, "nothing ran without its approval");
  const log = (await s.device.json("GET", "/log")).filter((l: { event: string }) => ["action marked done", "action asked again"].includes(l.event));
  assert.deepEqual(log.map((l: { event: string; detail: object }) => [l.event, l.detail]), [
    ["action marked done", { action: first.id }],
    ["action asked again", { action: second.id, again: again.id }],
  ]);
});

test("settling an uncertain action writes the action and its log line together, or neither", async (t) => {
  const s = await setup(t);
  s.stub.answer = async (run) => (run.aboutToClick(), { outcome: "uncertain", reason: "not-confirmed", detail: "No row matches." });
  const [first, second] = [await ask(s), await ask(s, { ...MAIL, subject: "Another" })];
  for (const a of [first, second]) {
    await s.device.approveAction(a.id);
    await until(async () => (await s.device.json("GET", `/actions/${a.id}`)).status === "uncertain");
  }
  const db = openStore(s.engine.dirs.home);
  t.after(() => db.close());
  db.exec("create trigger no_log before insert on log begin select raise(abort, 'the log is full'); end");
  await assert.rejects(s.device.json("POST", `/actions/${first.id}/done`));
  await assert.rejects(s.device.json("POST", `/actions/${second.id}/again`));
  db.exec("drop trigger no_log");
  const one = await s.device.json("GET", `/actions/${first.id}`);
  assert.deepEqual([one.status, one.settledBy ?? null], ["uncertain", null], "not marked done without its log line");
  const two = await s.device.json("GET", `/actions/${second.id}`);
  assert.deepEqual([two.settledBy ?? null, two.askedAgain ?? null], [null, null], "not asked again without its log line");
  assert.equal((await s.device.json("GET", "/actions")).filter((a: { status: string }) => a.status === "pending").length, 0, "nor a new action");
  assert.equal((await s.device.json("POST", `/actions/${first.id}/done`)).status, "done", "and it can be settled after");
});

test("renaming an account cancels pending approvals, refuses approvals naming the old account, and stops queued actions before running", async (t) => {
  const { refreshAccountName } = await import("../src/accounts.ts");
  const s = await setup(t);
  const db = openStore(s.engine.dirs.home);
  t.after(() => db.close());

  const pending = await ask(s);
  assert.equal(JSON.parse(pending.fields).account.name, "anna@mail.test");
  const refreshed = refreshAccountName(db, s.account.id, "bram@mail.test");
  assert.deepEqual(refreshed, { ok: true, changed: true, cancelled: [{ id: pending.id, operation: "mail.send" }] });
  const afterPending = await s.device.json("GET", `/actions/${pending.id}`);
  assert.deepEqual([afterPending.status, afterPending.reason], ["failed", "changed"]);
  await assert.rejects(approveWith(s, pending.id, pending.fields), /not waiting/);
  assert.equal(s.stub.calls.length, 0);

  const secondPending = await ask(s, { ...MAIL, subject: "Stale approve" });
  assert.equal(JSON.parse(secondPending.fields).account.name, "bram@mail.test");
  db.prepare("update accounts set name = 'carla@mail.test' where id = ?").run(s.account.id);
  await assert.rejects(approveWith(s, secondPending.id, secondPending.fields), /"code":"approval refused"/);
  assert.equal(s.stub.calls.length, 0);

  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((r) => (releaseFirst = r));
  let firstStarted!: () => void;
  const firstBegun = new Promise<void>((r) => (firstStarted = r));
  t.after(() => releaseFirst());
  s.stub.answer = async (run) => {
    if (run.input.subject === "Hold") {
      firstStarted();
      await firstGate;
    }
    run.aboutToClick();
    return { outcome: "done", receipt: { id: "sent-ok" }, receiptRef: "sent-ok" };
  };
  const first = await ask(s, { ...MAIL, subject: "Hold" });
  const queued = await ask(s, { ...MAIL, subject: "Queued" });
  await approveWith(s, first.id, first.fields);
  await firstBegun;
  await approveWith(s, queued.id, queued.fields);
  assert.deepEqual(refreshAccountName(db, s.account.id, "dirk@mail.test"), { ok: true, changed: true, cancelled: [{ id: secondPending.id, operation: "mail.send" }] });
  releaseFirst();
  await until(async () => (await s.device.json("GET", `/actions/${first.id}`)).status !== "running");
  await until(async () => (await s.device.json("GET", `/actions/${queued.id}`)).status !== "running");
  const firstAfter = await s.device.json("GET", `/actions/${first.id}`);
  assert.deepEqual([firstAfter.status, firstAfter.reason], ["failed", "changed"], "in-flight action stops before clicking");
  const queuedAfter = await s.device.json("GET", `/actions/${queued.id}`);
  assert.deepEqual([queuedAfter.status, queuedAfter.reason], ["failed", "changed"]);
  assert.equal(s.stub.calls.length, 1, "the queued action never reached the runner under the new account name");
  assert.equal(s.stub.calls[0]!.input.subject, "Hold");
});
