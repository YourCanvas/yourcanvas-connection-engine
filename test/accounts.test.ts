import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { addSignedIn, isPersonNamed, isUnnamed, listAccounts, nameAccount, pacingOf, READ_INTERVAL_MS, refreshAccountName } from "../src/accounts.ts";
import { createKey, EngineClient } from "../src/client/client.ts";
import { loadPackage, type LoadedPackage } from "@yourcanvas/protocol/format";
import { openStore } from "../src/store.ts";
import { accountIn, signedInAccount } from "./support/accounts.ts";
import { gallerySource } from "./support/gallery.ts";
import { withSession } from "../src/sessions.ts";
import { testEngine } from "./support/engine.ts";
import { testHome } from "./support/home.ts";

const webmail = path.resolve(import.meta.dirname, "../fixtures/catalogue/webmail");
const settings = JSON.parse(readFileSync(path.join(webmail, "source.json"), "utf8")).settings;

async function laptop(t: TestContext) {
  const engine = await testEngine(t, { packages: [webmail] });
  const client = new EngineClient(engine.url, createKey());
  await engine.add(client);
  return client;
}

test("a paired device sees the packages the engine was given, with what each is for", async (t) => {
  const client = await laptop(t);
  assert.deepEqual(await client.json("GET", "/packages"), [
    {
      id: "webmail", name: "Test webmail", kind: "signed-in", category: "mail", settings,
      operations: ["all.list", "archive.list", "contacts.list", "inbox.list", "mail.archive", "mail.send", "mail.write", "notes.list", "sent.list", "snoozed.list", "spam.list", "starred.list", "updates.list"],
    },
  ]);
});

test("a source about some countries lists them; one about everywhere lists none", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "yce-countries-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(webmail, dir, { recursive: true });
  writeFileSync(path.join(dir, "source.json"), JSON.stringify({ ...JSON.parse(readFileSync(path.join(webmail, "source.json"), "utf8")), id: "webmail.nl", countries: ["NL", "BE"] }));
  const engine = await testEngine(t, { packages: [webmail, dir] });
  const client = new EngineClient(engine.url, createKey());
  await engine.add(client);
  const listed = await client.json("GET", "/packages");
  assert.deepEqual(listed.map((p: { id: string; countries?: string[] }) => [p.id, p.countries]), [["webmail", undefined], ["webmail.nl", ["NL", "BE"]]]);
});

test("an account of a source with an account is not added by name: only its first sign-in adds it", async (t) => {
  const client = await laptop(t);
  await assert.rejects(client.json("POST", "/accounts", { source: "webmail", name: "ann@example.test", settings: { server: "http://mail.test:8080" } }),
    /An account of Test webmail is added by signing in to it: POST \/sign-ins\./);
  assert.deepEqual(await client.json("GET", "/accounts"), []);
});

test("an account is written with its settings and the name its page showed; the same again is refused, other settings make another", (t) => {
  const { home } = testHome(t);
  const db = openStore(home);
  t.after(() => db.close());
  const pkg = loadPackage(webmail);
  const ann = { source: "webmail", name: " ann@example.test ", settings: { server: "http://mail.test:8080" } };
  const added = accountIn(db, [pkg], ann);
  assert.deepEqual([added.source, added.name, added.settings], ["webmail", "ann@example.test", { server: "http://mail.test:8080" }]);
  assert.throws(() => accountIn(db, [pkg], { ...ann, name: "ann@example.test" }), { status: 409, message: "This account, with these settings, is already there." });
  accountIn(db, [pkg], { ...ann, settings: { server: "http://other.test" } });
  assert.equal(listAccounts(db).length, 2);
});

test("an account for a source the engine does not have is refused", async (t) => {
  const client = await laptop(t);
  await assert.rejects(client.json("POST", "/accounts", { source: "gmail", name: "ann" }), /no source/);
  await assert.rejects(client.json("POST", "/sign-ins", { source: "gmail" }), /no source/);
});

test("settings that do not fit the source's settings are refused before a sign-in opens a browser", async (t) => {
  const client = await laptop(t);
  for (const settings of [{}, { server: 8080 }, { server: "http://mail.test:8080", extra: 1 }]) {
    await assert.rejects(client.json("POST", "/sign-ins", { source: "webmail", settings }), /settings do not fit/);
  }
  assert.deepEqual(await client.json("GET", "/accounts"), []);
});

test("a url setting that is not a whole origin is refused", async (t) => {
  const client = await laptop(t);
  for (const server of ["http://mail.test:8080/inbox", "mail.test", "ftp://mail.test"]) {
    await assert.rejects(client.json("POST", "/sign-ins", { source: "webmail", settings: { server } }), /whole origin/);
  }
});

test("an added source the loader refuses at start is left out and the rule named", async (t) => {
  const first = await testEngine(t, { packages: [webmail] });
  await first.close();
  const file = path.join(first.dirs.home, "sources", "webmail", "operations", "inbox.list.json");
  writeFileSync(file, readFileSync(file, "utf8").replace('"returns": "inbox"', '"returns": "items"'));
  const engine = await testEngine(t, { dirs: first.dirs });
  const client = new EngineClient(engine.url, createKey());
  await engine.add(client);
  assert.deepEqual(await client.json("GET", "/packages"), []);
  assert.ok(engine.lines.some((l) => /added source webmail is left out/.test(l) && /returns-names-a-result/.test(l)), engine.lines.join("\n"));
});

test("an account's pacing: its source's until its person sets one from half a second to 10 seconds, and back with null; a connection of an open source has none", async (t) => {
  const engine = await testEngine(t, { packages: [webmail, gallerySource("feeds")] });
  const client = new EngineClient(engine.url, createKey());
  await engine.add(client);
  const anna = signedInAccount(engine.dirs.home, { source: "webmail", name: "anna@webmail.test", settings: { server: "http://192.0.2.1:8080" } });
  const feed = await client.json("POST", "/accounts", { source: "feeds", settings: { feed: "https://news.example.test/feed.rss" } });
  const listed = async () => Object.fromEntries((await client.json("GET", "/accounts")).map((a: any) => [a.id, a.pacing]));
  assert.deepEqual(await listed(), { [anna.id]: { minIntervalMs: 0, own: false, ...SOURCE_ACTIONS }, [feed.id]: undefined }, "the webmail source states 0");
  const store = openStore(engine.dirs.home);
  const { pacing: _, ...source } = loadPackage(webmail).source;
  assert.equal(pacingOf(store, anna.id, { ...loadPackage(webmail), source } as LoadedPackage).minIntervalMs, READ_INTERVAL_MS, "a source that states none: the engine's one second");
  store.close();

  const set = (id: string, minIntervalMs: unknown) => client.json("PUT", `/accounts/${id}/pacing`, { minIntervalMs });
  const changed = await set(anna.id, 2500);
  assert.deepEqual([changed.id, changed.pacing, changed.session.state], [anna.id, { minIntervalMs: 2500, own: true, ...SOURCE_ACTIONS }, "never-signed-in"]);
  assert.deepEqual((await listed())[anna.id], { minIntervalMs: 2500, own: true, ...SOURCE_ACTIONS });
  for (const bad of [499, 10_001, 1500.5, "2000", undefined, false]) {
    await assert.rejects(set(anna.id, bad), /null or a whole number from 500 to 10000|Give minIntervalMs/, String(bad));
  }
  assert.deepEqual((await listed())[anna.id], { minIntervalMs: 2500, own: true, ...SOURCE_ACTIONS }, "a refused value changes nothing");
  assert.deepEqual((await set(anna.id, 500)).pacing, { minIntervalMs: 500, own: true, ...SOURCE_ACTIONS });
  assert.deepEqual((await set(anna.id, 10_000)).pacing, { minIntervalMs: 10_000, own: true, ...SOURCE_ACTIONS });
  assert.deepEqual((await set(anna.id, null)).pacing, { minIntervalMs: 0, own: false, ...SOURCE_ACTIONS }, "null: the source's again");
  await assert.rejects(set(feed.id, 2000), /connection without an account has no pacing/);
  await assert.rejects(set("no-such-account", 2000), /"code":"no such account"/);
  const db = openStore(engine.dirs.home);
  t.after(() => db.close());
  const lines = (db.prepare("select detail from log where event = 'pacing set'").all() as Array<{ detail: string }>).map((l) => JSON.parse(l.detail).minIntervalMs);
  assert.deepEqual(lines, ["2500", "500", "10000", "source"]);
  const withdrawn = withSession(db, [], anna);
  assert.deepEqual([withdrawn.session?.state, withdrawn.pacing], ["never-signed-in", undefined], "a source withdrawn: its account keeps its session, no pacing");
});


const SOURCE_ACTIONS = { actionsPerDay: 0, actionsPerDayOwn: false, minActionIntervalMs: 0, minActionIntervalOwn: false };

test("an account's action pace: its source's until its person sets each, 0 for no limit or no wait, and back with null; the run pace stays apart", async (t) => {
  const engine = await testEngine(t, { packages: [webmail] });
  const client = new EngineClient(engine.url, createKey());
  await engine.add(client);
  const anna = signedInAccount(engine.dirs.home, { source: "webmail", name: "anna@webmail.test", settings: { server: "http://192.0.2.1:8080" } });
  const set = (body: unknown) => client.json("PUT", `/accounts/${anna.id}/pacing`, body);
  assert.deepEqual((await set({ actionsPerDay: 30 })).pacing, { minIntervalMs: 0, own: false, ...SOURCE_ACTIONS, actionsPerDay: 30, actionsPerDayOwn: true });
  assert.deepEqual((await set({ minActionIntervalMs: 20_000, minIntervalMs: 2000 })).pacing,
    { minIntervalMs: 2000, own: true, actionsPerDay: 30, actionsPerDayOwn: true, minActionIntervalMs: 20_000, minActionIntervalOwn: true }, "each set on its own, the others left");
  assert.deepEqual((await set({ actionsPerDay: 0, minActionIntervalMs: 0 })).pacing, { minIntervalMs: 2000, own: true, actionsPerDay: 0, actionsPerDayOwn: true, minActionIntervalMs: 0, minActionIntervalOwn: true }, "no limit and no wait are the person's own too");
  for (const bad of [{ actionsPerDay: 101 }, { actionsPerDay: -1 }, { actionsPerDay: 1.5 }, { minActionIntervalMs: 3_600_001 }, { minActionIntervalMs: "0" }, {}]) {
    await assert.rejects(set(bad), /"status":400|null or a whole number|Give minIntervalMs/, JSON.stringify(bad));
  }
  assert.deepEqual((await set({ actionsPerDay: null, minActionIntervalMs: null })).pacing, { minIntervalMs: 2000, own: true, ...SOURCE_ACTIONS }, "null: the source's again");
});

test("an account added without a name takes its source's, numbered, and its site's name once one shows; a name another account has is not taken", (t) => {
  const { home } = testHome(t);
  const db = openStore(home);
  t.after(() => db.close());
  const pkg = loadPackage(webmail);
  const settings = { server: "http://127.0.0.1:1" };
  const first = addSignedIn(db, "laptop", pkg, { id: "a1", name: undefined, settings });
  const second = addSignedIn(db, "laptop", pkg, { id: "a2", name: " ", settings });
  const named = addSignedIn(db, "laptop", pkg, { id: "a3", name: "anna@mail.test", settings });
  assert.deepEqual([first.name, second.name, named.name], ["Test webmail", "Test webmail 2", "anna@mail.test"]);
  assert.deepEqual([isUnnamed(db, "a1"), isUnnamed(db, "a2"), isUnnamed(db, "a3")], [true, true, false]);
  db.prepare("insert or replace into read_switches (account, operation, is_on, mode, grant_by, grant_fields, grant_sig) values ('a1', 'mail.send', 1, 'free', 'laptop', '{}', 'sig')").run();
  assert.equal(nameAccount(db, "a2", "anna@mail.test"), false, "a name another account of the source has");
  assert.equal(isUnnamed(db, "a2"), true);
  assert.equal(nameAccount(db, "a1", " bram@mail.test "), true);
  assert.deepEqual(listAccounts(db).map((a) => a.name), ["bram@mail.test", "Test webmail 2", "anna@mail.test"]);
  assert.equal(isUnnamed(db, "a1"), false);
  assert.deepEqual({ ...db.prepare("select mode, grant_sig from read_switches where account = 'a1' and operation = 'mail.send'").get() }, { mode: "ask", grant_sig: null }, "a grant under the old name asks again");
  assert.equal(nameAccount(db, "a1", "carla@mail.test"), true, "named once: a later name changes nothing");
  assert.equal(listAccounts(db)[0]!.name, "bram@mail.test");
  assert.equal(nameAccount(db, "a3", "dirk@mail.test"), true);
  assert.equal(listAccounts(db)[2]!.name, "anna@mail.test", "an account with a name of its own is never renamed");
});

test("refreshAccountName updates an auto-named account on sign-in, revokes standing grants, refuses duplicates, and leaves person-named accounts alone", (t) => {
  const { home } = testHome(t);
  const db = openStore(home);
  t.after(() => db.close());
  const pkg = loadPackage(webmail);
  const settings = { server: "http://127.0.0.1:1" };

  const auto = addSignedIn(db, "laptop", pkg, { id: "a1", name: "compose/articles", settings });
  const other = addSignedIn(db, "laptop", pkg, { id: "a2", name: "bram@mail.test", settings });
  const own = addSignedIn(db, "laptop", pkg, { id: "a3", name: "Work mail", settings, personNamed: true });
  assert.equal(isPersonNamed(db, auto.id), false);
  assert.equal(isPersonNamed(db, own.id), true);

  db.prepare("insert or replace into read_switches (account, operation, is_on, mode, grant_by, grant_fields, grant_sig) values ('a1', 'mail.send', 1, 'free', 'laptop', '{}', 'sig')").run();
  assert.deepEqual(refreshAccountName(db, auto.id, other.name), { ok: false, changed: false, cancelled: [] }, "refuses a name another account holds");
  assert.deepEqual(refreshAccountName(db, auto.id, " robin "), { ok: true, changed: true, cancelled: [] });
  assert.equal(listAccounts(db).find((a) => a.id === auto.id)!.name, "robin");
  assert.deepEqual({ ...db.prepare("select mode, grant_sig from read_switches where account = 'a1' and operation = 'mail.send'").get() }, { mode: "ask", grant_sig: null }, "a standing grant under the old name asks again");

  assert.deepEqual(refreshAccountName(db, auto.id, "robin"), { ok: true, changed: false, cancelled: [] });
  assert.deepEqual(refreshAccountName(db, own.id, "anna@mail.test"), { ok: true, changed: false, cancelled: [] });
  assert.equal(listAccounts(db).find((a) => a.id === own.id)!.name, "Work mail");
});
