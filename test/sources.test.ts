import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { createKey, EngineClient } from "../src/client/client.ts";
import { loadPackage } from "@yourcanvas/protocol/format";
import { openStore } from "../src/store.ts";
import { signedInAccount } from "./support/accounts.ts";
import { testEngine, type TestEngineOptions } from "./support/engine.ts";
import { testHome } from "./support/home.ts";
import { standInHost } from "./support/logins.ts";
import { nextEvent, stubAction, WEBMAIL_PACKAGE } from "./support/actions.ts";
import { gallerySource } from "./support/gallery.ts";

const root = path.resolve(import.meta.dirname, "..");
const FEEDS = gallerySource("feeds");
const WEATHER = gallerySource("weather");
const ANNA = { source: "webmail", name: "anna@mail.test", settings: { server: "http://192.0.2.1:8080" } };
const BRAM = { ...ANNA, name: "bram@mail.test" };

async function laptop(t: TestContext, options: TestEngineOptions = {}) {
  const engine = await testEngine(t, options);
  const device = new EngineClient(engine.url, createKey());
  await engine.add(device);
  return { engine, device };
}

function rowsOf(home: string, account: string): Record<string, number> {
  const db = openStore(home);
  try {
    const count = (table: string, column = "account") => (db.prepare(`select count(*) as n from ${table} where ${column} = ?`).get(account) as { n: number }).n;
    return { accounts: count("accounts", "id"), sessions: count("sessions"), read_switches: count("read_switches"), password_fills: count("password_fills") };
  } finally {
    db.close();
  }
}

const WEBMAIL_READS = loadPackage(WEBMAIL_PACKAGE).operations.filter((o) => o.manifest.effect === "read").map((o) => o.id);

test("a fresh engine has no sources: nothing is listed, offered or usable until a person adds one", async (t) => {
  const { device } = await laptop(t, { catalogue: [WEBMAIL_PACKAGE, FEEDS] });
  assert.deepEqual(await device.json("GET", "/packages"), []);
  assert.deepEqual(await device.json("GET", "/operations"), []);
  await assert.rejects(device.json("POST", "/accounts", ANNA), /no source with this id/);
  const catalogue = await device.json("GET", "/catalogue");
  assert.equal(catalogue.from, "test", "the test gallery's bundle: the engine ships no source of its own");
  assert.deepEqual(catalogue.sources.map((s: { id: string; added: boolean }) => [s.id, s.added]), [["feeds", false], ["webmail", false]]);
});

test("the catalogue lists each source's name, kind, category, credit, countries and its operations' titles and sends, in the language asked", async (t) => {
  const { device } = await laptop(t, { catalogue: [FEEDS, WEATHER] });
  const plain = (await device.json("GET", "/catalogue")).sources;
  const credit = { text: "Data from MET Norway", licence: "https://api.met.no/doc/License" };
  assert.deepEqual(plain.find((s: { id: string }) => s.id === "weather").credit, credit, "as GET /packages gives it once added");
  const { title, sends } = JSON.parse(readFileSync(path.join(FEEDS, "operations/items.list.json"), "utf8"));
  const { about, via } = JSON.parse(readFileSync(path.join(FEEDS, "source.json"), "utf8"));
  assert.deepEqual(plain.find((s: { id: string }) => s.id === "feeds"), {
    id: "feeds", name: "Feeds", kind: "open", category: "news", ...(about ? { about } : {}), ...(via ? { via } : {}), added: false, operations: [{ id: "items.list", title, effect: "read", sends }],
  });
  const dutch = (await device.json("GET", "/catalogue?language=nl-NL")).sources;
  const feeds = dutch.find((s: { id: string }) => s.id === "feeds");
  assert.equal(feeds.name, "Nieuwsfeeds");
  assert.deepEqual(dutch.find((s: { id: string }) => s.id === "weather").credit, credit, "verbatim, in every language");
  assert.deepEqual(feeds.operations[0], {
    id: "items.list", title: "De nieuwste berichten", effect: "read", language: "nl",
    sends: JSON.parse(readFileSync(path.join(FEEDS, "words.nl.json"), "utf8")).operations["items.list"].sends,
  });
  await assert.rejects(device.json("GET", "/catalogue?language=nl_NL"), /language must be a language tag/);
});

test("the catalogue marks an action that sends to someone else with sendsOut; another operation is not marked", async (t) => {
  const { home } = testHome(t);
  const dir = path.join(home, "webmail");
  cpSync(WEBMAIL_PACKAGE, dir, { recursive: true });
  const file = path.join(dir, "operations", "mail.send.json");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), sendsOut: true }));
  const { device } = await laptop(t, { catalogue: [dir] });
  const { operations } = (await device.json("GET", "/catalogue")).sources.find((s: { id: string }) => s.id === "webmail");
  assert.deepEqual(operations.filter((o: { sendsOut?: true }) => o.sendsOut).map((o: { id: string }) => o.id), ["mail.send"]);
  assert.equal("sendsOut" in operations.find((o: { id: string }) => o.id === "mail.archive"), false);
});

test("the catalogue gives a source's about and via in the language asked, English where its words have none, and leaves them out when it has none", async (t) => {
  const { home } = testHome(t);
  const dir = path.join(home, "feeds");
  cpSync(FEEDS, dir, { recursive: true });
  const edit = (file: string, more: Record<string, string | undefined>) => writeFileSync(path.join(dir, file), JSON.stringify({ ...JSON.parse(readFileSync(path.join(dir, file), "utf8")), ...more }, null, 2));
  edit("source.json", { about: "News and posts from any site's RSS or Atom feed.", via: "RSS or Atom" });
  edit("words.nl.json", { about: "Nieuws en berichten uit de RSS- of Atom-feed van elke site.", via: undefined });
  const { device } = await laptop(t, { catalogue: [dir, WEBMAIL_PACKAGE] });
  const entry = (sources: Array<{ id: string; about?: string; via?: string }>, id: string) => sources.find((s) => s.id === id)!;
  const english = (await device.json("GET", "/catalogue")).sources;
  assert.deepEqual([entry(english, "feeds").about, entry(english, "feeds").via], ["News and posts from any site's RSS or Atom feed.", "RSS or Atom"]);
  const dutch = (await device.json("GET", "/catalogue?language=nl-NL")).sources;
  assert.deepEqual([entry(dutch, "feeds").about, entry(dutch, "feeds").via], ["Nieuws en berichten uit de RSS- of Atom-feed van elke site.", "RSS or Atom"], "via stays English where the words have none");
  for (const sources of [english, dutch]) assert.deepEqual(["about" in entry(sources, "webmail"), "via" in entry(sources, "webmail")], [false, false]);
});

test("the catalogue passes a source's site through verbatim in every language, and leaves it out when the source has none", async (t) => {
  const { home } = testHome(t);
  const dir = path.join(home, "webmail");
  cpSync(WEBMAIL_PACKAGE, dir, { recursive: true });
  const file = path.join(dir, "source.json");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), site: "https://mail.google.com" }, null, 2));
  const { device } = await laptop(t, { catalogue: [dir, WEATHER, FEEDS] });
  const entry = (sources: Array<{ id: string; site?: string }>, id: string) => sources.find((s) => s.id === id)!;
  for (const route of ["/catalogue", "/catalogue?language=nl-NL"]) {
    const sources = (await device.json("GET", route)).sources;
    assert.equal(entry(sources, "webmail").site, "https://mail.google.com", route);
    assert.equal(entry(sources, "weather").site, "https://www.met.no", route);
    assert.equal("site" in entry(sources, "feeds"), false, route);
  }
});

test("a source is added from the catalogue at once: listed, offered, usable, told to every device, and kept across a restart", async (t) => {
  const { engine, device } = await laptop(t, { catalogue: [WEBMAIL_PACKAGE, FEEDS] });
  const told = await nextEvent(t, device, "source added");
  const added = await device.json("POST", "/packages", { source: "webmail" });
  assert.equal(added.id, "webmail");
  assert.equal(added.name, "Test webmail");
  assert.deepEqual(await told(), { source: "webmail" });
  assert.deepEqual((await device.json("GET", "/packages")).map((p: { id: string }) => p.id), ["webmail"]);
  assert.ok((await device.json("GET", "/operations")).some((o: { id: string }) => o.id === "inbox.list"));
  signedInAccount(engine.dirs.home, ANNA);
  assert.deepEqual((await device.json("GET", "/catalogue")).sources.map((s: { id: string; added: boolean }) => [s.id, s.added]), [["feeds", false], ["webmail", true]]);

  const copy = path.join(engine.dirs.home, "sources", "webmail");
  assert.deepEqual(readFileSync(path.join(copy, "source.json")), readFileSync(path.join(WEBMAIL_PACKAGE, "source.json")));
  assert.ok(existsSync(path.join(copy, "LICENSE")));

  await assert.rejects(device.json("POST", "/packages", { source: "webmail" }), /added already/);
  await assert.rejects(device.json("POST", "/packages", { source: "gmail" }), /"code":"source not in catalogue"/);
  await assert.rejects(device.json("POST", "/packages", {}), /"code":"source not in catalogue"/);
  const log = await device.json("GET", "/log");
  assert.ok(log.some((l: { event: string; detail: { source: string } }) => l.event === "source added" && l.detail.source === "webmail"));

  await engine.close();
  const again = await testEngine(t, { dirs: engine.dirs });
  const after = new EngineClient(again.url, device.key);
  assert.deepEqual((await after.json("GET", "/packages")).map((p: { id: string }) => p.id), ["webmail"]);
  assert.equal((await after.json("GET", "/accounts")).length, 1);
});

test("removing a source removes its accounts with their sessions, profiles, saved logins and read switches", async (t) => {
  const dirs = testHome(t);
  const host = await standInHost(t, dirs.logins);
  const { device } = await laptop(t, { dirs, packages: [WEBMAIL_PACKAGE, FEEDS], catalogue: [WEBMAIL_PACKAGE] });
  const anna = signedInAccount(dirs.home, ANNA);
  const bram = signedInAccount(dirs.home, BRAM);
  const feed = await device.json("POST", "/accounts", { source: "feeds", name: "Nieuws", settings: { feed: "https://news.example.test/feed.rss" } });
  host.save(anna.id, { username: anna.name, password: "geheim" });
  mkdirSync(path.join(dirs.home, "profiles", anna.id, "Default"), { recursive: true });
  writeFileSync(path.join(dirs.home, "profiles", anna.id, "Default", "Cookies"), "");
  const db = openStore(dirs.home);
  db.prepare("insert into password_fills (account, at, saved) values (?, '2026-11-26T10:00:00.000Z', 'x')").run(anna.id);
  db.close();

  const told = await nextEvent(t, device, "source removed");
  const removed = await device.json("DELETE", "/packages/webmail");
  assert.deepEqual(removed, { source: "webmail", accounts: [anna.id, bram.id] });
  assert.deepEqual(await told(), { source: "webmail", accounts: [anna.id, bram.id] });

  assert.deepEqual((await device.json("GET", "/packages")).map((p: { id: string }) => p.id), ["feeds"]);
  assert.deepEqual((await device.json("GET", "/accounts")).map((a: { id: string }) => a.id), [feed.id]);
  assert.ok((await device.json("GET", "/operations")).every((o: { source: string }) => o.source === "feeds"));
  for (const account of [anna.id, bram.id]) {
    assert.deepEqual(rowsOf(dirs.home, account), { accounts: 0, sessions: 0, read_switches: 0, password_fills: 0 });
  }
  assert.equal(existsSync(path.join(dirs.home, "profiles", anna.id)), false, "the profile, and with it its account user, is given back");
  assert.equal(existsSync(path.join(dirs.home, "sources", "webmail")), false);
  assert.ok(host.asked.includes(`forget ${anna.id}`) && host.asked.includes(`forget ${bram.id}`), host.asked.join(", "));
  assert.equal((await device.json("GET", "/catalogue")).sources.find((s: { id: string }) => s.id === "webmail").added, false);
  await assert.rejects(device.json("DELETE", "/packages/webmail"), /not added/);

  await device.json("POST", "/packages", { source: "webmail" });
  assert.equal((await device.json("GET", "/accounts")).length, 1);
});

test("removing one account removes it with its session, profile, saved login and read switches; the source and its other accounts stay", async (t) => {
  const dirs = testHome(t);
  const host = await standInHost(t, dirs.logins);
  const { device } = await laptop(t, { dirs, packages: [WEBMAIL_PACKAGE] });
  const anna = signedInAccount(dirs.home, ANNA);
  const bram = signedInAccount(dirs.home, BRAM);
  mkdirSync(path.join(dirs.home, "profiles", anna.id), { recursive: true });
  mkdirSync(path.join(dirs.home, "profiles", bram.id), { recursive: true });

  const told = await nextEvent(t, device, "account removed");
  assert.deepEqual(await device.json("DELETE", `/accounts/${anna.id}`), { account: anna.id, source: "webmail" });
  assert.deepEqual(await told(), { account: anna.id, source: "webmail" });
  assert.deepEqual((await device.json("GET", "/accounts")).map((a: { id: string }) => a.id), [bram.id]);
  assert.deepEqual(rowsOf(dirs.home, anna.id), { accounts: 0, sessions: 0, read_switches: 0, password_fills: 0 });
  assert.deepEqual(rowsOf(dirs.home, bram.id), { accounts: 1, sessions: 1, read_switches: loadPackage(WEBMAIL_PACKAGE).operations.length, password_fills: 0 });
  assert.equal(existsSync(path.join(dirs.home, "profiles", anna.id)), false);
  assert.equal(existsSync(path.join(dirs.home, "profiles", bram.id)), true);
  assert.deepEqual(host.asked.filter((a) => a !== "bundle"), [`forget ${anna.id}`], "and the gallery's bundle, at start");
  assert.deepEqual((await device.json("GET", "/packages")).map((p: { id: string }) => p.id), ["webmail"]);
  await assert.rejects(device.json("DELETE", `/accounts/${anna.id}`), /"code":"no such account"/);
  assert.notEqual((signedInAccount(dirs.home, ANNA)).id, anna.id);
});

test("an account is not removed while an action runs on it; a pending one fails when it goes", async (t) => {
  const stub = stubAction();
  let finish!: () => void;
  stub.answer = () => new Promise((resolve) => (finish = () => resolve({ outcome: "failed", reason: "error", detail: "Stopped by the test." })));
  const { engine, device } = await laptop(t, { packages: [WEBMAIL_PACKAGE], runAction: stub.run });
  const anna = signedInAccount(engine.dirs.home, ANNA);
  const MAIL = { to: "bram@mail.test", subject: "Vrijdag", body: "Om tien uur?" };
  const running = await device.json("POST", "/actions", { account: anna.id, operation: "mail.send", input: MAIL });
  const pending = await device.json("POST", "/actions", { account: anna.id, operation: "mail.send", input: { ...MAIL, subject: "Zaterdag" } });
  await device.approveAction(running.id);
  while (stub.calls.length === 0) await new Promise((r) => setTimeout(r, 10));

  await assert.rejects(device.json("DELETE", `/accounts/${anna.id}`), /"code":"account busy"/);
  await assert.rejects(device.json("DELETE", "/packages/webmail"), /"code":"account busy"/);
  finish();
  while ((await device.json("GET", `/actions/${running.id}`)).status === "running") await new Promise((r) => setTimeout(r, 10));
  await device.json("DELETE", `/accounts/${anna.id}`);
  const gone = await device.json("GET", `/actions/${pending.id}`);
  assert.equal(gone.status, "failed");
  assert.match(gone.detail, /removed/);
});

test("an open read in flight when its source is removed ends with a refusal that says so, and keeps nothing of it", async (t) => {
  let release!: () => void;
  const fetched = new Promise<void>((resolve) => (release = resolve));
  let asked!: () => void;
  const fetching = new Promise<void>((resolve) => (asked = resolve));
  const { engine, device } = await laptop(t, {
    packages: [FEEDS],
    fetcher: async (request) => {
      asked();
      await fetched;
      return { ok: true, status: 200, url: request.url, headers: {}, doc: { items: [] }, bytes: 12 };
    },
  });
  const feed = await device.json("POST", "/accounts", { source: "feeds", name: "Nieuws", settings: { feed: "https://news.example.test/feed.rss" } });
  const tried = device.json("POST", "/tryouts", { account: feed.id, operation: "items.list", input: {} });
  await fetching;
  await device.json("DELETE", "/packages/feeds");
  release();
  await assert.rejects(tried, /"code":"source removed"/);
  assert.deepEqual(rowsOf(engine.dirs.home, feed.id), { accounts: 0, sessions: 0, read_switches: 0, password_fills: 0 });
  const db = openStore(engine.dirs.home);
  assert.equal((db.prepare("select count(*) as n from open_cache_users").get() as { n: number }).n, 0, "no cached answer is kept for it");
  db.close();
});

test("a source whose catalogue copy changed is replaced: its own reads keep their switch, a new read and a new action start on, the action on Ask first, an old test no longer counts", async (t) => {
  const dirs = testHome(t);
  const first = await laptop(t, { dirs, packages: [WEBMAIL_PACKAGE], catalogue: [WEBMAIL_PACKAGE] });
  const anna = signedInAccount(dirs.home, ANNA);
  const bram = signedInAccount(dirs.home, BRAM);
  const before = await first.device.json("GET", "/operations");
  const digest = (id: string, list = before) => list.find((o: { id: string }) => o.id === id).digest;
  await first.device.json("PUT", `/accounts/${bram.id}/operations/inbox.list`, { on: false });
  await first.engine.close();
  const db = openStore(dirs.home);
  db.prepare(`update read_switches set tested_digest = ?, tested_by = 'laptop', tested_at = '2026-11-28T10:00:00.000Z', tested_outcome = 'verified'
              where account = ? and operation = 'inbox.list'`).run(digest("inbox.list"), anna.id);
  db.prepare("delete from read_switches where account = ? and operation = 'mail.send'").run(bram.id);
  db.close();

  const source = path.join(first.engine.catalogue, "webmail", "source.json");
  writeFileSync(source, readFileSync(source, "utf8").replace('"name": "Test webmail"', '"name": "Test webmail 2"').replace('"category": "mail"', '"category": "tools"'));
  const newRead = JSON.parse(readFileSync(path.join(first.engine.catalogue, "webmail", "operations", "starred.list.json"), "utf8"));
  writeFileSync(path.join(first.engine.catalogue, "webmail", "operations", "starred.again.json"), JSON.stringify({ ...newRead, id: "starred.again" }, null, 2));
  const newAction = JSON.parse(readFileSync(path.join(first.engine.catalogue, "webmail", "operations", "mail.archive.json"), "utf8"));
  writeFileSync(path.join(first.engine.catalogue, "webmail", "operations", "mail.archive.again.json"), JSON.stringify({ ...newAction, id: "mail.archive.again" }, null, 2));
  await first.engine.publish();
  const engine = await testEngine(t, { dirs });
  const device = new EngineClient(engine.url, first.device.key);
  const after = await device.json("GET", "/operations");
  assert.notEqual(digest("inbox.list", after), digest("inbox.list"));
  const inbox = after.find((o: { id: string }) => o.id === "inbox.list");
  assert.deepEqual(inbox.on, [anna.id], "each account's switch as the person left it");
  assert.deepEqual(inbox.test, {}, "the test ran at the old digest: not tested yet");
  assert.deepEqual(after.find((o: { id: string }) => o.id === "starred.again").on, [anna.id, bram.id], "a read the gallery's update brought is on for the accounts there were");
  const again = after.find((o: { id: string }) => o.id === "mail.archive.again");
  assert.deepEqual([again.on, again.free], [[anna.id, bram.id], []], "an action it brought is on, Ask first");
  assert.deepEqual(after.find((o: { id: string }) => o.id === "mail.send").on, [anna.id], "an action it had keeps its switch, also one off without a row (started off)");
  assert.equal((await device.json("GET", "/packages"))[0].name, "Test webmail 2");
  assert.equal((await device.json("GET", "/packages"))[0].category, "tools");
  assert.ok((await device.json("GET", "/log")).some((l: { event: string; detail: { source: string } }) => l.event === "source updated" && l.detail.source === "webmail"));
  const cas = signedInAccount(dirs.home, { ...ANNA, name: "cas@mail.test" });
  assert.ok((await device.json("GET", "/operations")).find((o: { id: string }) => o.id === "starred.again").on.includes(cas.id));

  writeFileSync(source, readFileSync(source, "utf8").replace('"name": "Test webmail 2"', '"name": "Test webmail 3"'));
  await engine.publish();
  const told = await nextEvent(t, device, "source updated");
  await device.json("GET", "/catalogue");
  assert.deepEqual(await told(), { source: "webmail" });
  assert.equal((await device.json("GET", "/packages"))[0].name, "Test webmail 3");
  assert.deepEqual((await device.json("GET", "/operations")).find((o: { id: string }) => o.id === "inbox.list").on, [anna.id, cas.id]);
  writeFileSync(source, readFileSync(source, "utf8").replace('"name": "Test webmail 3"', '"name": "Test webmail 4"'));
  await engine.publish();
  assert.equal((await device.json("GET", "/packages"))[0].name, "Test webmail 3");
});

test("an added copy this engine's loader refuses (from before category) is replaced, and its own reads keep their switch", async (t) => {
  const dirs = testHome(t);
  const first = await laptop(t, { dirs, packages: [WEBMAIL_PACKAGE], catalogue: [WEBMAIL_PACKAGE] });
  const anna = signedInAccount(dirs.home, ANNA);
  await first.engine.close();
  const copy = path.join(dirs.home, "sources", "webmail");
  const old = Buffer.from(readFileSync(path.join(copy, "source.json"), "utf8").replace(/\n {2}"category": "mail",/, ""));
  assert.ok(!old.includes("category"));
  writeFileSync(path.join(copy, "source.json"), old);

  const engine = await testEngine(t, { dirs });
  const device = new EngineClient(engine.url, first.device.key);
  const listed = (await device.json("GET", "/operations")).find((o: { id: string }) => o.id === "inbox.list");
  assert.deepEqual(listed.on, [anna.id]);
  assert.equal((await device.json("GET", "/packages"))[0].category, "mail");
});

test("a test that ran across a replacement of its source keeps the digest it ran at, and moves no switch", async (t) => {
  let release!: () => void;
  const fetched = new Promise<void>((resolve) => (release = resolve));
  let asked!: () => void;
  const fetching = new Promise<void>((resolve) => (asked = resolve));
  const { engine, device } = await laptop(t, {
    packages: [FEEDS],
    catalogue: [FEEDS],
    fetcher: async (request) => {
      asked();
      await fetched;
      return { ok: true, status: 200, url: request.url, headers: {}, doc: { items: [] }, bytes: 12 };
    },
  });
  const feed = await device.json("POST", "/accounts", { source: "feeds", name: "Nieuws", settings: { feed: "https://news.example.test/feed.rss" } });
  const old = (await device.json("GET", "/operations"))[0];
  const tried = device.json("POST", "/tryouts", { account: feed.id, operation: "items.list", input: {} });
  await fetching;
  const source = path.join(engine.catalogue, "feeds", "source.json");
  writeFileSync(source, readFileSync(source, "utf8").replace('"name": "Feeds"', '"name": "Feeds 2"'));
  await engine.publish();
  const updated = await nextEvent(t, device, "source updated");
  await device.json("GET", "/catalogue");
  await updated();
  release();
  const answer = await tried;
  assert.equal(answer.result.outcome, "verified", JSON.stringify(answer.result));
  assert.equal(answer.test.outcome, "verified");
  const now = (await device.json("GET", "/operations"))[0];
  assert.notEqual(now.digest, old.digest);
  assert.deepEqual(now.on, [feed.id], "its switch as it was");
  assert.deepEqual(now.test, {}, "what was tested is not the read there is now");
});
