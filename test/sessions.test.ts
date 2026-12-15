import assert from "node:assert/strict";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { createKey, EngineClient } from "../src/client/client.ts";
import { loadPackage } from "@yourcanvas/protocol/format";
import { findTarget, readFor, testRead } from "../src/operations.ts";
import type { EventHub } from "../src/protocol/events.ts";
import type { Profiles } from "../src/runner/profiles.ts";
import type { ReadResult } from "../src/runner/read.ts";
import { SignIns } from "../src/sign-in.ts";
import { sessionOf } from "../src/sessions.ts";
import { addLog, openStore } from "../src/store.ts";
import { accountIn } from "./support/accounts.ts";
import { testEngine } from "./support/engine.ts";
import { testHome } from "./support/home.ts";
import { gallerySource } from "./support/gallery.ts";

const WEBMAIL = path.resolve(import.meta.dirname, "../fixtures/catalogue/webmail");
const WEATHER = gallerySource("weather");
const webmail = loadPackage(WEBMAIL);
const packages = [webmail];

function standIn(t: TestContext, home = testHome(t).home) {
  const db = openStore(home);
  t.after(() => { if (db.isOpen) db.close(); });
  const account = accountIn(db, packages, { source: "webmail", name: "anna@webmail.test", settings: { server: "http://192.0.2.1:8080" } });
  const answers: Array<ReadResult | Error> = [];
  const profiles = {
    task: async () => {
      const next = answers.shift()!;
      if (next instanceof Error) throw next;
      return next;
    },
  } as unknown as Profiles;
  const sent: unknown[] = [];
  const events = { emit: (type: string, data: unknown) => sent.push({ type, data }) } as unknown as EventHub;
  const parts = { db, packages, profiles, events, open: undefined! };
  const target = findTarget(db, packages, account.id, "inbox.list");
  return { db, account, answers, parts, target, sent, home };
}

const failed = (reason: string): ReadResult => ({ outcome: "failed", reason: reason as "incomplete", detail: "" });
const verified: ReadResult = { outcome: "verified", output: { items: [] } };
const stateEvents = (sent: unknown[]) => sent.filter((e) => (e as { type: string }).type === "session state").length;

test("a new account was never signed in", (t) => {
  const { db, account } = standIn(t);
  assert.deepEqual(sessionOf(db, account.id), { state: "never-signed-in", since: account.addedAt });
});

test("a read's or try-out's account check is evidence: the account, signed out, another account, a robot check", async (t) => {
  const { db, account, answers, parts, target, sent } = standIn(t);
  for (const [answer, state, kind] of [
    [verified, "signed-in", "try-out"],
    [failed("signed-out"), "signed-out", "read"],
    [failed("other-account"), "other-account", "try-out"],
    [failed("challenge"), "challenge", "read"],
  ] as const) {
    answers.push(answer);
    const before = Date.now();
    if (kind === "try-out") await testRead(parts, "device", target, {});
    else await readFor(parts, "token:t1", target, {});
    const session = sessionOf(db, account.id);
    assert.equal(session.state, state);
    assert.equal(session.evidence?.kind, kind);
    assert.ok(Date.parse(session.evidence!.at) >= before - 1);
    assert.equal(session.since, session.evidence!.at, "a new state starts at its evidence");
    assert.deepEqual(sent.findLast((e) => (e as { type: string }).type === "session state"), { type: "session state", data: { account: account.id, ...session } });
  }
});

test("seen again, a state keeps its since and gets the newer evidence", async (t) => {
  const { db, account, answers, parts, target } = standIn(t);
  answers.push(verified);
  await testRead(parts, "device", target, {});
  const first = sessionOf(db, account.id);
  await new Promise((r) => setTimeout(r, 5));
  answers.push(verified);
  await readFor(parts, "token:t1", target, {});
  const second = sessionOf(db, account.id);
  assert.equal(second.since, first.since);
  assert.equal(second.evidence?.kind, "read");
  assert.ok(second.evidence!.at > first.evidence!.at);
});

test("a read that failed for another reason, or with an error, changes nothing", async (t) => {
  const { db, account, answers, parts, target, sent } = standIn(t);
  answers.push(verified);
  await testRead(parts, "device", target, {});
  const kept = sessionOf(db, account.id);
  const count = stateEvents(sent);
  for (const reason of ["incomplete", "missing-value", "refused-request", "outside-origins", "closed-shadow-root"]) {
    answers.push(failed(reason));
    await readFor(parts, "token:t1", target, {});
  }
  answers.push(new Error("the browser failed"));
  await assert.rejects(readFor(parts, "token:t1", target, {}));
  assert.deepEqual(sessionOf(db, account.id), kept);
  assert.equal(stateEvents(sent), count, "and tells no device anything");
});

test("a cancelled sign-in and a sign-in whose check failed change nothing", async (t) => {
  const { db, account, answers, parts, target } = standIn(t);
  answers.push(failed("signed-out"));
  await readFor(parts, "token:t1", target, {});
  const kept = sessionOf(db, account.id);
  const held = {
    source: webmail.source, language: "en-US", timeZone: "UTC",
    profile: async () => ({
      launchPlain: async () => {
        let exit = () => {};
        return { exited: new Promise<void>((r) => (exit = r)), close: async () => exit() };
      },
    }),
    closeBrowser: async () => {},
    automated: async () => {
      throw new Error("the check's browser failed");
    },
  };
  const profiles = { task: (_a: unknown, _p: unknown, fn: (h: typeof held) => Promise<unknown>) => fn(held) } as unknown as Profiles;
  const signIns = new SignIns({ db, events: parts.events, profiles, packages, log: () => {} });
  const cancelled = await signIns.start("device", account.id);
  assert.equal((await signIns.cancel("device", cancelled.id)).state, "cancelled");
  await new Promise((r) => setTimeout(r, 20));
  const checked = await signIns.start("device", account.id);
  assert.equal((await signIns.done("device", checked.id)).state, "failed");
  assert.deepEqual(sessionOf(db, account.id), kept);
});

test("the state is given with the account, kept across a restart and across more than 500 other log lines", async (t) => {
  const dirs = testHome(t);
  {
    const { answers, parts, target, db } = standIn(t, dirs.home);
    answers.push(verified);
    await testRead(parts, "device", target, {});
    db.close();
  }
  const engine = await testEngine(t, { dirs, packages: [WEBMAIL, WEATHER] });
  const device = new EngineClient(engine.url, createKey());
  await engine.add(device);
  const weather = await device.json("POST", "/accounts", { source: "weather" });
  assert.equal(weather.session, undefined, "a connection of an open source has no sign-in");
  const db = openStore(dirs.home);
  for (let i = 0; i < 600; i++) addLog(db, "engine", "refused", { account: "another", by: "filter", method: "POST", address: "https://x.test/" });
  db.close();
  const anna = (await device.json("GET", "/accounts")).find((a: { name: string }) => a.name === "anna@webmail.test");
  assert.equal(anna.session.state, "signed-in");
  assert.equal(anna.session.evidence.kind, "try-out");
  assert.equal((await device.json("GET", "/accounts")).find((a: { id: string }) => a.id === weather.id).session, undefined);
});

