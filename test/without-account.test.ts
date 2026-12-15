import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test, type TestContext } from "node:test";
import { loadPackage } from "@yourcanvas/protocol/format";
import { body, readFixture, startStandIn, type StandIn } from "../fixtures/open/standin.ts";
import { createKey, EngineClient } from "../src/client/client.ts";
import { fetchOpen } from "../src/open/fetcher.ts";
import { OpenReads, originsOnly } from "../src/open/reads.ts";
import { asListed, getAccount } from "../src/accounts.ts";
import { replaceSwitches } from "../src/operations.ts";
import { openStore } from "../src/store.ts";
import { accountIn, signedInAccount } from "./support/accounts.ts";
import { testEngine } from "./support/engine.ts";
import { gallerySource } from "./support/gallery.ts";
import { testHome } from "./support/home.ts";

const WEBMAIL = path.resolve(import.meta.dirname, "../fixtures/catalogue/webmail");
const SERVER = "https://news.example.test";

const NEWS = {
  id: "news.feed", title: "The webmail's news", description: "The newest posts of the webmail's news feed, read without an account.", effect: "read",
  sends: "The engine asks the webmail's site for its news feed; that site sees your internet address.",
  input: { type: "object", properties: {}, additionalProperties: false },
  output: { type: "object", properties: { items: { type: "array", items: { type: "object", properties: { title: { type: "string" } }, required: ["title"] } } }, required: ["items"] },
  steps: [{ fetch: "/feed.rss", body: "feed" }, { extract: { items: { path: "items", each: { title: { path: "title", type: "text" } } } }, as: "news" }],
  returns: "news",
};

let standIn: StandIn;
before(async () => {
  standIn = await startStandIn(["news.example.test", "other.example.test"], {
    "/feed.rss": body(readFixture("feed.rss"), "application/rss+xml", { "cache-control": "max-age=300" }),
    "/private-4f9a/away.ics": (_req, res) => void res.writeHead(301, { location: "https://other.example.test/private-4f9a/basic.ics" }).end(),
  });
});
after(() => standIn.close());

function copied(t: TestContext, from: string, edit: (dir: string) => void): string {
  const dir = path.join(mkdtempSync(path.join(os.tmpdir(), "yce-without-")), path.basename(from));
  t.after(() => rmSync(path.dirname(dir), { recursive: true, force: true }));
  cpSync(from, dir, { recursive: true });
  edit(dir);
  return dir;
}

const withNews = (t: TestContext) => copied(t, WEBMAIL, (dir) => writeFileSync(path.join(dir, "operations/news.feed.json"), JSON.stringify(NEWS)));

async function setup(t: TestContext, packages: string[]) {
  const engine = await testEngine(t, { packages, fetcher: (request) => fetchOpen(request, standIn.options()) });
  const device = new EngineClient(engine.url, createKey());
  await engine.add(device);
  return { engine, device };
}

const tryOut = (device: EngineClient, account: string, operation: string) => device.json("POST", "/tryouts", { account, operation, input: {} });

test("a connection of a source with an account, added without a sign-in, runs only its reads without an account", async (t) => {
  const { device } = await setup(t, [withNews(t)]);
  const connection = await device.json("POST", "/accounts", { source: "webmail", settings: { server: SERVER } });
  assert.equal(connection.kind, "open");
  assert.equal(connection.name, "Test webmail");
  assert.equal(connection.session, undefined, "no session: it never signs in");
  assert.equal(connection.pacing, undefined);
  const listed = (await device.json("GET", "/accounts")).find((a: any) => a.id === connection.id);
  assert.deepEqual([listed.kind, listed.session], ["open", undefined]);

  const operations = await device.json("GET", "/operations");
  const on = (id: string) => operations.find((o: any) => o.source === "webmail" && o.id === id).on;
  assert.deepEqual([on("news.feed"), on("inbox.list")], [[connection.id], []]);
  assert.equal(operations.find((o: any) => o.id === "news.feed").sends, NEWS.sends);
  const news = await tryOut(device, connection.id, "news.feed");
  assert.equal(news.result.outcome, "verified");
  assert.equal(news.result.output.items[0].title, "Markt verhuist tijdelijk naar het Vredenburg");
  await assert.rejects(tryOut(device, connection.id, "inbox.list"), /no operation with this id/);
  await assert.rejects(device.json("POST", `/accounts/${connection.id}/sign-in`), /read here without an account/);
  await assert.rejects(device.json("PUT", `/accounts/${connection.id}/pacing`, { minIntervalMs: 2000 }), /no pacing of its own/);
  await assert.rejects(device.json("POST", "/actions", { account: connection.id, operation: "mail.send", input: {} }), /no operation with this id/);
});

test("a signed-in account runs a read without an account through the fetcher, and its session state stays as it was", async (t) => {
  const { engine, device } = await setup(t, [withNews(t)]);
  const account = signedInAccount(engine.dirs.home, { source: "webmail", name: "anna@mail.test", settings: { server: SERVER } });
  const before = standIn.seen.length;
  const news = await tryOut(device, account.id, "news.feed");
  assert.equal(news.result.outcome, "verified");
  assert.equal(standIn.seen.length - before <= 1, true, "one request at most (it may be kept from an earlier test's answer)");
  const listed = (await device.json("GET", "/accounts")).find((a: any) => a.id === account.id);
  assert.equal(listed.kind, undefined);
  assert.equal(listed.session.state, "never-signed-in", "a read without an account says nothing of the sign-in");
  assert.ok((await device.json("GET", "/operations")).find((o: any) => o.id === "news.feed").on.includes(account.id), "switched on with its other reads");
});

test("a source updated without its reads without an account leaves its connections none switched on", (t) => {
  const db = openStore(testHome(t).home);
  t.after(() => db.close());
  const pkg = loadPackage(withNews(t));
  const connection = db.prepare("insert into accounts (id, source, name, settings, added_at, added_by, kind) values ('c1', 'webmail', 'Test webmail', '{}', '', 'test', 'open')");
  connection.run();
  const signedIn = accountIn(db, [pkg], { source: "webmail", name: "anna@mail.test", settings: { server: SERVER } });
  db.prepare("insert into read_switches (account, operation, is_on) values ('c1', 'news.feed', 1), ('c1', 'inbox.list', 1)").run();
  replaceSwitches(db, pkg);
  const switches = (account: string) => (db.prepare("select operation from read_switches where account = ? and is_on = 1 order by operation").all(account) as Array<{ operation: string }>).map((r) => r.operation);
  assert.deepEqual(switches("c1"), ["news.feed"], "a connection keeps only reads without an account");
  assert.ok(switches(signedIn.id).includes("inbox.list") && switches(signedIn.id).includes("news.feed"));
  replaceSwitches(db, loadPackage(WEBMAIL));
  assert.deepEqual(switches("c1"), []);
});

test("a secret setting is given once and never given back: listed by name, and a reason names an address's origin only", async (t) => {
  const secretFeeds = copied(t, gallerySource("feeds"), (dir) => {
    const file = path.join(dir, "source.json");
    const source = JSON.parse(readFileSync(file, "utf8"));
    source.settings.properties.feed.writeOnly = true;
    writeFileSync(file, JSON.stringify(source));
  });
  const { engine, device } = await setup(t, [secretFeeds]);
  const address = `${SERVER}/private-4f9a/away.ics`;
  const added = await device.json("POST", "/accounts", { source: "feeds", settings: { feed: address } });
  assert.deepEqual([added.settings, added.secret], [{}, ["feed"]]);
  const listed = (await device.json("GET", "/accounts")).find((a: any) => a.id === added.id);
  assert.deepEqual([listed.settings, listed.secret], [{}, ["feed"]]);
  const moved = await tryOut(device, added.id, "items.list");
  assert.equal(moved.result.reason, "moved");
  assert.match(moved.result.detail, /https:\/\/other\.example\.test/);
  assert.doesNotMatch(JSON.stringify(moved), /private-4f9a/);
  assert.doesNotMatch(JSON.stringify(await device.json("GET", "/log")), /private-4f9a/);
  const db = openStore(engine.dirs.home);
  t.after(() => db.close());
  const dropped = { ...loadPackage(secretFeeds), source: { ...loadPackage(secretFeeds).source, settings: { type: "object", properties: { feed: { type: "string", format: "address" } } } } };
  assert.deepEqual(asListed(getAccount(db, added.id)!, dropped as never).settings, {});
  const reads = new OpenReads({ db, timeZone: "UTC", fetcher: (request) => fetchOpen(request, standIn.options()) });
  const read = await reads.read("test", { account: getAccount(db, added.id)!, pkg: dropped as never, operation: (dropped as any).operations[0] }, {});
  assert.equal(read.outcome === "failed" && read.reason, "moved");
  assert.doesNotMatch(JSON.stringify(read), /private-4f9a/, "nor a reason, as it was when the connection was added");
  await assert.rejects(device.json("POST", "/accounts", { source: "feeds", settings: { feed: address } }), /"code":"account exists"/);
});

test("a detail's addresses cut to their origins", () => {
  assert.equal(originsOnly("The service sends this address on to https://cal.example.test/private/abc.ics?key=1, which is not one of this source's addresses."),
    "The service sends this address on to https://cal.example.test, which is not one of this source's addresses.");
  assert.equal(originsOnly("on to https://cal.example.test/anna's/private-4f9a.ics?k=1."), "on to https://cal.example.test.", "an apostrophe is part of an address");
});
