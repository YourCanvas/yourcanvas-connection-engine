import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import type { ActionResult, ActionRun } from "../src/actions.ts";
import { createKey, EngineClient } from "../src/client/client.ts";
import { signedInAccount } from "./support/accounts.ts";
import { MAIL, nextEvent, stubAction, WEBMAIL_PACKAGE } from "./support/actions.ts";
import { testEngine } from "./support/engine.ts";

async function paced(t: TestContext, pacing: Record<string, number>) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "yce-pace-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(WEBMAIL_PACKAGE, dir, { recursive: true });
  const file = path.join(dir, "source.json");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), pacing: { minIntervalMs: 0, ...pacing } }));
  const stub = stubAction();
  const runs: Array<{ start: number; end: number }> = [];
  let outcome: ActionResult = { outcome: "done", receipt: { id: "sent-1" }, receiptRef: "sent-1" };
  stub.answer = async (run: ActionRun) => {
    const start = Date.now();
    run.aboutToClick();
    await new Promise((r) => setTimeout(r, 50));
    runs.push({ start, end: Date.now() });
    return outcome;
  };
  const clock = { now: Date.parse("2026-12-06T09:00:00.000Z") };
  const engine = await testEngine(t, { packages: [dir], runAction: stub.run, now: () => clock.now });
  const device = new EngineClient(engine.url, createKey());
  await engine.add(device);
  const account = signedInAccount(engine.dirs.home, { source: "webmail", name: "anna@mail.test", settings: { server: "http://192.0.2.1:8080" } });
  const ask = (subject: string) => device.json("POST", "/actions", { account: account.id, operation: "mail.send", input: { ...MAIL, subject } });
  const finished = async (id: string) => {
    const next = await nextEvent(t, device, "run finished");
    await device.approveAction(id);
    for (;;) if ((await next()).action === id) return;
  };
  const own = (body: Record<string, number | null>) => device.json("PUT", `/accounts/${account.id}/pacing`, body);
  return { device, clock, ask, finished, runs, own, set: (o: ActionResult) => void (outcome = o) };
}

async function refusal(promise: Promise<unknown>): Promise<{ status: number; body: any }> {
  try {
    await promise;
  } catch (error) {
    const { status, message } = error as { status: number; message: string };
    return { status, body: message.startsWith("refused: ") ? JSON.parse(message.slice("refused: ".length)) : message };
  }
  assert.fail("it was not refused");
}

test("a day's actions count from their click, and while they wait or run; one more is refused with when it may be asked", async (t) => {
  const s = await paced(t, { actionsPerDay: 2 });
  const a = await s.ask("Een");
  const b = await s.ask("Twee");
  assert.deepEqual(await refusal(s.ask("Drie")), { status: 429, body: { code: "action pace", nextAt: "2026-12-06T09:15:00.000Z" } });
  await s.device.json("POST", `/actions/${a.id}/deny`);
  const c = await s.ask("Drie");
  await s.finished(b.id);
  s.clock.now += 10 * 60_000;
  s.set({ outcome: "uncertain", reason: "not-confirmed", detail: "No row matches." });
  await s.finished(c.id);
  assert.deepEqual(await refusal(s.ask("Vier")), { status: 429, body: { code: "action pace", nextAt: "2026-12-07T09:00:00.000Z" } }, "24 hours after the first click");
  s.clock.now = Date.parse("2026-12-07T09:00:00.000Z");
  await s.ask("Vier");
  assert.equal((await refusal(s.ask("Vijf"))).status, 429, "the second click still counts until 9:10");
  s.clock.now = Date.parse("2026-12-07T09:10:00.000Z");
  await s.ask("Vijf");
});

test("an expired or denied action leaves the count; a source without a pace counts nothing", async (t) => {
  const s = await paced(t, { actionsPerDay: 1 });
  await s.ask("Een");
  assert.equal((await refusal(s.ask("Twee"))).status, 429);
  s.clock.now += 15 * 60_000;
  await s.ask("Twee");

  const free = await paced(t, {});
  for (const subject of ["Een", "Twee", "Drie", "Vier"]) await free.ask(subject);
});

test("two actions of one account approved at once click no sooner than minActionIntervalMs apart, one after the other", async (t) => {
  const s = await paced(t, { minActionIntervalMs: 400 });
  const a = await s.ask("Een");
  const b = await s.ask("Twee");
  await Promise.all([s.finished(a.id), s.finished(b.id)]);
  assert.equal(s.runs.length, 2);
  const [first, second] = s.runs.sort((x, y) => x.start - y.start) as [{ start: number; end: number }, { start: number; end: number }];
  assert.ok(second.start >= first.end, "one after the other");
  assert.ok(second.start - first.start >= 390, `${second.start - first.start} ms between the clicks`);
});

test("a person's own pace holds instead of the source's: a limit where the source has none, none where it has one, and back", async (t) => {
  const s = await paced(t, { actionsPerDay: 1 });
  await s.ask("Een");
  assert.equal((await refusal(s.ask("Twee"))).status, 429, "the source's one a day");
  await s.own({ actionsPerDay: 0 });
  await s.ask("Twee");
  await s.ask("Drie");
  await s.own({ actionsPerDay: 3 });
  assert.equal((await refusal(s.ask("Vier"))).status, 429, "the person's three a day");
  await s.own({ actionsPerDay: null });
  assert.equal((await refusal(s.ask("Vier"))).status, 429, "the source's again");

  const quick = await paced(t, { minActionIntervalMs: 60_000 });
  await quick.own({ minActionIntervalMs: 0 });
  const a = await quick.ask("Een");
  const b = await quick.ask("Twee");
  await Promise.all([quick.finished(a.id), quick.finished(b.id)]);
  assert.equal(quick.runs.length, 2, "no wait of a minute: the person's none holds");
});
