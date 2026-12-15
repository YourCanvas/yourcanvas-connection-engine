import assert from "node:assert/strict";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import type { Account } from "../src/accounts.ts";
import { loadPackage } from "@yourcanvas/protocol/format";
import { withBrowser } from "../src/packages.ts";
import { Refusal } from "../src/errors.ts";
import { BACK_OFF_MAX_MS, pacedInterval, Profiles, SLOW_DOWN_MAX_MS, Stopped } from "../src/runner/profiles.ts";
import { openStore } from "../src/store.ts";
import { testHome } from "./support/home.ts";

const pkg = withBrowser(loadPackage(path.join(import.meta.dirname, "../fixtures/catalogue/webmail")));
const account = (id: string): Account => ({ id, source: "webmail", name: `${id}@webmail.test`, settings: { server: "http://192.0.2.1:8080" }, addedAt: "" });

function profilesFor(t: TestContext, onDb: (db: ReturnType<typeof openStore>) => void = () => {}) {
  const { home } = testHome(t);
  const db = openStore(home);
  onDb(db);
  const profiles = new Profiles({ home, db, enginePorts: [], language: "nl-NL", timeZone: "Europe/Amsterdam" });
  t.after(async () => (await profiles.close(), db.close()));
  return profiles;
}

const noting = (log: string[], name: string, ms: number) => async () => {
  log.push(`${name} start`);
  await sleep(ms);
  log.push(`${name} end`);
  return name;
};

test("a second task on the same profile waits until the first has ended, in the order they asked", async (t) => {
  const profiles = profilesFor(t);
  const log: string[] = [];
  const anna = account("anna");
  const results = await Promise.all([
    profiles.task(anna, pkg, noting(log, "read", 80)),
    profiles.task(anna, pkg, noting(log, "sign-in", 10)),
    profiles.task(anna, pkg, noting(log, "try-out", 10)),
  ]);
  assert.deepEqual(results, ["read", "sign-in", "try-out"]);
  assert.deepEqual(log, ["read start", "read end", "sign-in start", "sign-in end", "try-out start", "try-out end"]);
});

test("profiles of different accounts do not wait for each other", async (t) => {
  const profiles = profilesFor(t);
  const log: string[] = [];
  await Promise.all([profiles.task(account("anna"), pkg, noting(log, "anna", 80)), profiles.task(account("bram"), pkg, noting(log, "bram", 10))]);
  assert.deepEqual(log, ["anna start", "bram start", "bram end", "anna end"]);
});

test("a task that fails passes the profile on to the next", async (t) => {
  const profiles = profilesFor(t);
  const anna = account("anna");
  const failed = profiles.task(anna, pkg, async () => {
    throw new Error("broke");
  });
  const next = profiles.task(anna, pkg, async () => "ran");
  await assert.rejects(failed, /broke/);
  assert.equal(await next, "ran");
});

test("paced tasks keep the source's shortest interval between the starts of two runs on one account", async (t) => {
  const profiles = profilesFor(t);
  const paced = { ...pkg, source: { ...pkg.source, pacing: { minIntervalMs: 300 } } };
  const anna = account("anna");
  const ends: number[] = [];
  const starts: number[] = [];
  const run = (ms: number) => profiles.task(anna, paced, async () => (starts.push(Date.now()), await sleep(ms), ends.push(Date.now())), { paced: true });
  await Promise.all([run(5), run(5)]);
  assert.ok(starts[1]! - starts[0]! >= 290, `${starts[1]! - starts[0]!} ms between the starts`);
  await Promise.all([run(400), run(5)]);
  assert.ok(starts[3]! - ends[2]! < 100, `a run longer than the interval is not waited after: ${starts[3]! - ends[2]!} ms`);
  const unpaced = Date.now();
  await profiles.task(anna, paced, async () => {});
  assert.ok(Date.now() - unpaced < 200, "a task that is not a run (a sign-in) is not paced");
});

test("an account's own wait holds instead of its source's; after robot checks in a row it doubles, until a run meets none", async (t) => {
  let store!: ReturnType<typeof openStore>;
  const profiles = profilesFor(t, (db) => {
    store = db;
    db.prepare("insert into accounts (id, source, name, settings, added_at, added_by, min_interval_ms) values ('anna', 'webmail', 'anna', '{}', '', 'test', 400)").run();
  });
  const paced = { ...pkg, source: { ...pkg.source, pacing: { minIntervalMs: 100 } } };
  const anna = account("anna");
  const starts: number[] = [];
  const run = (reason?: string) => profiles.task(anna, paced, async () => (starts.push(Date.now()),
    reason ? { outcome: "failed", reason, detail: "" } : { outcome: "verified", output: {} }), { paced: true });
  await run();
  await run();
  const gap = (i: number) => starts[i]! - starts[i - 1]!;
  assert.ok(gap(1) >= 390, `the account's own 400 ms, not its source's 100: ${gap(1)} ms`);
  store.prepare("update accounts set min_interval_ms = null where id = 'anna'").run();
  await run("challenge");
  assert.ok(gap(2) >= 90 && gap(2) < 390, `back to its source's 100 ms: ${gap(2)} ms`);
  await run("challenge");
  assert.ok(gap(3) >= 190, `after one robot check twice the wait: ${gap(3)} ms`);
  await run("signed-out");
  assert.ok(gap(4) >= 390, `after two in a row four times: ${gap(4)} ms`);
  await run();
  assert.ok(gap(5) >= 90 && gap(5) < 190, `a run that met no robot check ends it: ${gap(5)} ms`);
  assert.deepEqual([pacedInterval(1500, 0), pacedInterval(1500, 1), pacedInterval(1500, 5), pacedInterval(1500, 16), pacedInterval(90_000, 3)],
    [1500, 3000, 48_000, BACK_OFF_MAX_MS, 90_000], "up to a minute, never below the account's own wait");
});

test("a refused request of a sign-in that adds its account names the source, also while its profile closes after it", async (t) => {
  const { home } = testHome(t);
  const db = openStore(home);
  let refuse: (address: string) => void = () => {};
  const openProfile = (async (o: { onRefused: (r: { by: string; method: string; address: string }) => void }) => {
    refuse = (address) => o.onRefused({ by: "filter", method: "GET", address });
    return { display: { socket: "" }, close: async () => refuse("https://webmail.test/unload") };
  }) as never;
  const profiles = new Profiles({ home, db, enginePorts: [], language: "nl-NL", timeZone: "Europe/Amsterdam", openProfile });
  t.after(async () => (await profiles.close(), db.close()));
  const added = account("new");
  await profiles.task(added, pkg, async (held) => (await held.profile(), refuse("https://webmail.test/during")), { adds: true });
  await profiles.remove(added.id, new Refusal(410, "This sign-in ended without an account.", { code: "account removed" }));
  await profiles.task(account("anna"), pkg, async (held) => (await held.profile(), refuse("https://webmail.test/run")));
  const lines = (db.prepare("select detail from log where event = 'refused'").all() as Array<{ detail: string }>).map((l) => JSON.parse(l.detail));
  assert.deepEqual(lines.map((d) => [d.address, d.account, d.source]), [
    ["https://webmail.test/during", undefined, "webmail"], ["https://webmail.test/unload", undefined, "webmail"], ["https://webmail.test/run", "anna", undefined],
  ]);
});

test("an address refused as off the source's lists is logged with its origin as unlisted, and the task holds it", async (t) => {
  const { home } = testHome(t);
  const db = openStore(home);
  let refuse: (address: string, unlisted?: string) => void = () => {};
  const openProfile = (async (o: { onRefused: (r: { by: string; method: string; address: string; unlisted?: string }) => void }) => {
    refuse = (address, unlisted) => o.onRefused({ by: "filter", method: "CONNECT", address, ...(unlisted ? { unlisted } : {}) });
    return { display: { socket: "" }, close: async () => {} };
  }) as never;
  const profiles = new Profiles({ home, db, enginePorts: [], language: "nl-NL", timeZone: "Europe/Amsterdam", openProfile });
  t.after(async () => (await profiles.close(), db.close()));
  const held = await profiles.task(account("anna"), pkg, async (h) => (await h.profile(), refuse("cdn.webmail.test:443", "https://cdn.webmail.test"), refuse("10.0.0.1:443"), h.refused));
  assert.deepEqual(held.map((r) => r.unlisted), ["https://cdn.webmail.test", undefined]);
  const lines = (db.prepare("select detail from log where event = 'refused'").all() as Array<{ detail: string }>).map((l) => JSON.parse(l.detail));
  assert.deepEqual(lines.map((d) => [d.address, d.unlisted]), [["cdn.webmail.test:443", "https://cdn.webmail.test"], ["10.0.0.1:443", undefined]]);
});

test("a refused request of a task whose input came from another read (Test all) is logged with its origin only (D26)", async (t) => {
  const { home } = testHome(t);
  const db = openStore(home);
  let refuse: (address: string) => void = () => {};
  const openProfile = (async (o: { onRefused: (r: { by: string; method: string; address: string }) => void }) => {
    refuse = (address) => o.onRefused({ by: "filter", method: "POST", address });
    return { display: { socket: "" }, close: async () => {} };
  }) as never;
  const profiles = new Profiles({ home, db, enginePorts: [], language: "nl-NL", timeZone: "Europe/Amsterdam", openProfile });
  t.after(async () => (await profiles.close(), db.close()));
  const anna = account("anna");
  await profiles.task(anna, pkg, async (held) => (await held.profile(), refuse("https://webmail.test/mail/18c2f0a1b2/seen?x=1")), { originOnly: true });
  refuse("https://webmail.test/mail/18c2f0a1b2/later");
  await profiles.task(anna, pkg, async (held) => (await held.profile(), refuse("https://webmail.test/mail/typed/seen?x=1")));
  await profiles.task(anna, pkg, async (held) => (await held.profile(), refuse("https://webmail.test/mail/typed/seen?x=1")));
  const lines = (db.prepare("select detail from log where event = 'refused'").all() as Array<{ detail: string }>).map((l) => JSON.parse(l.detail).address);
  assert.deepEqual(lines, ["https://webmail.test", "https://webmail.test", "https://webmail.test", "https://webmail.test/mail/typed/seen"]);
});

test("a person's task goes ahead of waiting refreshes, behind the running one and an earlier person's", async (t) => {
  const profiles = profilesFor(t);
  const log: string[] = [];
  const anna = account("anna");
  const results = await Promise.all([
    profiles.task(anna, pkg, noting(log, "refresh 1", 50)),
    profiles.task(anna, pkg, noting(log, "refresh 2", 5)),
    profiles.task(anna, pkg, noting(log, "refresh 3", 5)),
    profiles.task(anna, pkg, noting(log, "open 1", 5), { person: true }),
    profiles.task(anna, pkg, noting(log, "open 2", 5), { person: true }),
  ]);
  assert.equal(results.length, 5);
  assert.deepEqual(log.filter((l) => l.endsWith("start")), ["refresh 1 start", "open 1 start", "open 2 start", "refresh 2 start", "refresh 3 start"]);
});

test("a site that asks for fewer requests holds the account's runs, a person's too, for the time it gave; then they go at their pace again (owner, 10 December 2026)", async (t) => {
  const profiles = profilesFor(t);
  const paced = { ...pkg, source: { ...pkg.source, pacing: { minIntervalMs: 50 } } };
  const anna = account("anna");
  const starts: number[] = [];
  const run = (o: { person?: boolean; slow?: number } = {}) => profiles.task(anna, paced, async (held) => {
    starts.push(Date.now());
    if (o.slow) held.slowDown(o.slow);
  }, { paced: true, person: !!o.person });
  await run({ slow: 600 });
  await run({ person: true });
  const gap = (i: number) => starts[i]! - starts[i - 1]!;
  assert.ok(gap(1) >= 590, `a person's read waits for the site's time too: ${gap(1)} ms`);
  await run();
  assert.ok(gap(2) >= 40 && gap(2) < 300, `then the source's own pace again: ${gap(2)} ms`);
  await run({ slow: 10 * SLOW_DOWN_MAX_MS });
  assert.equal(await profiles.task(account("bram"), paced, async () => "bram", { paced: true }), "bram", "another account goes on");
});

test("a person's read skips the wait between runs, until the site has asked for a robot check", async (t) => {
  const profiles = profilesFor(t);
  const paced = { ...pkg, source: { ...pkg.source, pacing: { minIntervalMs: 400 } } };
  const anna = account("anna");
  const starts: number[] = [];
  const run = (person: boolean, reason?: string) => profiles.task(anna, paced, async () => (starts.push(Date.now()),
    reason ? { outcome: "failed", reason, detail: "" } : { outcome: "verified", output: {} }), { paced: true, person });
  await run(false);
  await run(true);
  assert.ok(starts[1]! - starts[0]! < 200, `a person's read went at once: ${starts[1]! - starts[0]!} ms`);
  await run(false);
  assert.ok(starts[2]! - starts[1]! >= 390, `a refresh after it still waits from its start: ${starts[2]! - starts[1]!} ms`);
  await run(true, "challenge");
  await run(true);
  assert.ok(starts[4]! - starts[3]! >= 790, `after a robot check a person's read waits too, twice as long: ${starts[4]! - starts[3]!} ms`);
});

test("a read nobody waits for any more leaves the queue, and one that runs is told to stop", async (t) => {
  const profiles = profilesFor(t);
  const log: string[] = [];
  const anna = account("anna");
  const first = new AbortController();
  const queued = new AbortController();
  let told = false;
  const running = profiles.task(anna, pkg, async () => {
    log.push("first start");
    await new Promise((resolve) => first.signal.addEventListener("abort", resolve));
    told = true;
    throw new Stopped();
  }, { signal: first.signal });
  const waiting = profiles.task(anna, pkg, noting(log, "clicked past", 5), { signal: queued.signal, person: true });
  const next = profiles.task(anna, pkg, noting(log, "next", 5), { person: true });
  await sleep(20);
  queued.abort();
  await assert.rejects(waiting, Stopped);
  first.abort();
  await assert.rejects(running, Stopped);
  assert.equal(await next, "next");
  assert.ok(told);
  assert.deepEqual(log, ["first start", "next start", "next end"]);
  await assert.rejects(profiles.task(anna, pkg, async () => "late", { signal: AbortSignal.abort() }), Stopped);
});

test("a person's pacing wait ends at once when nobody waits for it any more", async (t) => {
  const profiles = profilesFor(t);
  const paced = { ...pkg, source: { ...pkg.source, pacing: { minIntervalMs: 5000 } } };
  const anna = account("anna");
  await profiles.task(anna, paced, async () => ({ outcome: "failed", reason: "challenge", detail: "" }), { paced: true });
  const gone = new AbortController();
  const since = Date.now();
  const waiting = profiles.task(anna, paced, async () => "ran", { paced: true, person: true, signal: gone.signal });
  setTimeout(() => gone.abort(), 50);
  await assert.rejects(waiting, Stopped);
  assert.ok(Date.now() - since < 1000, `${Date.now() - since} ms`);
});

test("a profile lease keeps an open profile from room eviction and idle close between tasks until released", async (t) => {
  const { home } = testHome(t);
  const db = openStore(home);
  const opened: string[] = [];
  const closed: string[] = [];
  const openProfile = (async (o: { dir: string }) => {
    const id = path.basename(o.dir);
    opened.push(id);
    return { display: { socket: "" }, close: async () => void closed.push(id) };
  }) as never;
  const profiles = new Profiles({ home, db, enginePorts: [], language: "nl-NL", timeZone: "Europe/Amsterdam", maxOpen: 1, idleMs: 40, openProfile });
  t.after(async () => (await profiles.close(), db.close()));
  const anna = account("anna");
  const bram = account("bram");

  const release = profiles.lease(anna.id);
  await profiles.task(anna, pkg, async (held) => void (await held.profile()));
  await sleep(80);
  assert.deepEqual(closed, [], "idle timer does not close a leased profile");

  let bramOpened = false;
  const bramTask = profiles.task(bram, pkg, async (held) => (await held.profile(), (bramOpened = true)));
  await sleep(50);
  assert.equal(bramOpened, false, "room eviction waits while anna's lease is held");
  assert.deepEqual(closed, []);

  await profiles.task(anna, pkg, async (held) => void (await held.profile()));
  assert.deepEqual(opened, ["anna"]);

  release();
  release();
  await bramTask;
  assert.deepEqual(closed, ["anna"], "releasing the lease lets bram evict anna");
  assert.deepEqual(opened, ["anna", "bram"]);
});

test("aborting a task while waiting for a free profile slot rejects with Stopped at once and never opens the profile later", async (t) => {
  const { home } = testHome(t);
  const db = openStore(home);
  const opened: string[] = [];
  const openProfile = (async (o: { dir: string }) => {
    opened.push(path.basename(o.dir));
    return { display: { socket: "" }, close: async () => {} };
  }) as never;
  const profiles = new Profiles({ home, db, enginePorts: [], language: "nl-NL", timeZone: "Europe/Amsterdam", maxOpen: 1, openProfile });
  t.after(async () => (await profiles.close(), db.close()));
  const anna = account("anna");
  const bram = account("bram");

  let releaseAnna!: () => void;
  const annaReady = new Promise<void>((r) => (releaseAnna = r));
  let annaOpen!: () => void;
  const annaOpened = new Promise<void>((r) => (annaOpen = r));
  const annaTask = profiles.task(anna, pkg, async (held) => {
    await held.profile();
    annaOpen();
    await annaReady;
  });
  await annaOpened;

  const abort = new AbortController();
  const since = Date.now();
  const bramTask = profiles.task(bram, pkg, async (held) => void (await held.profile()), { signal: abort.signal });
  setTimeout(() => abort.abort(), 30);
  await assert.rejects(bramTask, Stopped);
  assert.ok(Date.now() - since < 1000, `aborted waiting in #room(): ${Date.now() - since} ms`);

  releaseAnna();
  await annaTask;
  await sleep(30);
  assert.deepEqual(opened, ["anna"], "bram's profile is never opened after its wait was aborted");
});

test("a profile takes the language and time zone kept with its account, set once from the engine's, whatever the engine runs with after", async (t) => {
  const { home } = testHome(t);
  const db = openStore(home);
  const opened: Array<[string, string, string]> = [];
  const openProfile = (async (o: { dir: string; language: string; timeZone: string }) => {
    opened.push([path.basename(o.dir), o.language, o.timeZone]);
    return { display: { socket: "" }, close: async () => {} };
  }) as never;
  const add = (id: string) => db.prepare("insert into accounts (id, source, name, settings, added_at, added_by) values (?, 'webmail', ?, '{}', '', 'laptop')").run(id, `${id}@webmail.test`);
  add("anna");
  add("bram");
  db.prepare("update accounts set language = 'de-DE', time_zone = 'Europe/Berlin' where id = 'anna'").run();
  const run = async (language: string, timeZone: string, id: string) => {
    const profiles = new Profiles({ home, db, enginePorts: [], language, timeZone, openProfile });
    const seen = await profiles.task(account(id), pkg, async (held) => (await held.profile(), [held.language, held.timeZone]));
    await profiles.close();
    return seen;
  };
  assert.deepEqual(await run("nl-NL", "Europe/Amsterdam", "anna"), ["de-DE", "Europe/Berlin"], "its own, not the engine's");
  assert.deepEqual(await run("nl-NL", "Europe/Amsterdam", "bram"), ["nl-NL", "Europe/Amsterdam"], "a new one takes the engine's");
  assert.deepEqual(await run("en-US", "America/New_York", "bram"), ["nl-NL", "Europe/Amsterdam"], "and keeps it when the engine's changes");
  assert.deepEqual(await run("en-US", "America/New_York", "new"), ["en-US", "America/New_York"], "a sign-in's account not in the store yet takes the engine's");
  assert.deepEqual(opened, [["anna", "de-DE", "Europe/Berlin"], ["bram", "nl-NL", "Europe/Amsterdam"], ["bram", "nl-NL", "Europe/Amsterdam"], ["new", "en-US", "America/New_York"]]);
  db.close();
});
