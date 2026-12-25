import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, createPublicKey, generateKeyPairSync } from "node:crypto";
import { cpSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { BUNDLE_FORMAT, makeBundle, publicKeyOf, signBundle, signedBy, SOURCE_FORMAT, GALLERY_KEYS as PROTOCOL_GALLERY_KEYS } from "@yourcanvas/protocol/bundle";
import { GALLERY_KEYS, GalleryCatalogue, MAX_AGE_MS } from "../src/bundle.ts";
import { openStore } from "../src/store.ts";
import { fileURLToPath } from "node:url";

const TOOL = fileURLToPath(import.meta.resolve("@yourcanvas/protocol/bundle/tool"));
import { createKey, EngineClient } from "../src/client/client.ts";
import { packageFiles } from "@yourcanvas/protocol/format";
import { signedInAccount } from "./support/accounts.ts";
import { MAIL, nextEvent, stubAction, WEBMAIL_PACKAGE } from "./support/actions.ts";
import type { RunAction } from "../src/actions.ts";
import { hostKey, TEST_HOST_KEY, testEngine, type TestEngine } from "./support/engine.ts";
import { testHome, type TestHome } from "./support/home.ts";
import { standInHost, type StandInHost } from "./support/logins.ts";
import { foldersIn, GALLERY_SOURCES, gallerySource, isServerFolder } from "./support/gallery.ts";

const root = path.resolve(import.meta.dirname, "..");
const FEEDS = gallerySource("feeds");
const ANNA = { source: "webmail", name: "anna@mail.test", settings: { server: "http://192.0.2.1:8080" } };
const MADE = "2026-11-26T20:00:00.000Z";

const gallery = generateKeyPairSync("ed25519");
const stranger = generateKeyPairSync("ed25519");
const KEYS = [publicKeyOf(gallery.privateKey)];

function signed(serial: number, folders: string[], withdrawn: Array<{ source: string; reason: string }> = [], madeAt = MADE, restored: Array<{ source: string; reason: string }> = [], key = gallery.privateKey) {
  const bundle = makeBundle({ serial, madeAt, packages: folders.map((d) => ({ files: packageFiles(d) })), withdrawn, restored });
  return { bundle, signature: signBundle(bundle, key) };
}

function signedRaw(value: unknown) {
  const bundle = Buffer.from(JSON.stringify(value));
  return { bundle, signature: signBundle(bundle, gallery.privateKey) };
}

const keptIn = (home: string, bundle: Buffer) => path.join(home, "catalogue", createHash("sha256").update(bundle).digest("hex"));

const base64Files = (dir: string) => Object.fromEntries([...packageFiles(dir)].map(([n, b]) => [n, b.toString("base64")]));

async function waitFor<T>(what: () => Promise<T>, holds: (v: T) => boolean, ms = 5_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await what();
    if (holds(value)) return value;
    if (Date.now() > end) throw new Error(`waited too long; last: ${JSON.stringify(value).slice(0, 400)}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

interface Setup {
  dirs: TestHome;
  host: StandInHost;
  engine: TestEngine;
  device: EngineClient;
  catalogue: () => Promise<any>;
}

async function galleryEngine(t: TestContext, first: StandInHost["gallery"], runAction?: RunAction, keys = KEYS): Promise<Setup> {
  const dirs = testHome(t);
  const host = await standInHost(t, dirs.logins);
  host.gallery = first;
  const engine = await testEngine(t, { dirs, galleryKeys: keys, ...(runAction ? { runAction } : {}) });
  const device = new EngineClient(engine.url, createKey());
  await engine.add(device);
  return { dirs, host, engine, device, catalogue: () => device.json("GET", "/catalogue") };
}

test("a good bundle is the catalogue: listed with where it came from and when, added from, and kept in the home when a later refresh fails", async (t) => {
  const first = signed(1, [WEBMAIL_PACKAGE, FEEDS]);
  const { dirs, host, engine, device, catalogue } = await galleryEngine(t, first);
  const listed = await waitFor(catalogue, (c) => c.serial === 1);
  assert.equal(listed.from, "test", "a test's keys: never shown as the gallery's");
  assert.equal(listed.madeAt, MADE);
  assert.ok(Date.parse(listed.refreshedAt) > Date.now() - 60_000);
  assert.equal(listed.problem, undefined);
  assert.deepEqual(listed.sources.map((s: { id: string; added: boolean }) => [s.id, s.added]), [["feeds", false], ["webmail", false]]);
  assert.ok(host.asked.includes("bundle"));

  assert.deepEqual(readFileSync(path.join(keptIn(dirs.home, first.bundle), "sources-bundle.json")), first.bundle);
  assert.deepEqual(readFileSync(path.join(keptIn(dirs.home, first.bundle), "sources-bundle.sig")), first.signature);
  assert.equal((await device.json("POST", "/packages", { source: "webmail" })).id, "webmail");
  assert.deepEqual(readFileSync(path.join(dirs.home, "sources", "webmail", "source.json")), readFileSync(path.join(WEBMAIL_PACKAGE, "source.json")));
  assert.throws(() => readFileSync(path.join(dirs.home, "sources", "feeds", "source.json")));

  await engine.close();
  const closed = new Date().toISOString();
  host.gallery = { error: "The gallery could not be reached." };
  const again = await testEngine(t, { dirs, galleryKeys: KEYS });
  const after = new EngineClient(again.url, device.key);
  const kept = await waitFor(() => after.json("GET", "/catalogue"), (c) => c.problem !== undefined);
  assert.deepEqual(kept.problem, { code: "catalogue unreachable", first: false });
  assert.equal(kept.serial, 1);
  assert.ok(kept.refreshedAt >= listed.refreshedAt && kept.refreshedAt <= closed, "when the last good refresh was, before the restart");
  assert.deepEqual(kept.sources.map((s: { id: string; added: boolean }) => [s.id, s.added]), [["feeds", false], ["webmail", true]]);
});

test("an engine's listing of the catalogue asks the host for no newer bundle; a person's does", async (t) => {
  const { host, engine, catalogue } = await galleryEngine(t, signed(1, [WEBMAIL_PACKAGE, FEEDS]));
  await waitFor(catalogue, (c) => c.serial === 1);
  const assistant = await engine.assistant();
  const asks = () => host.asked.filter((a) => a === "bundle").length;
  const before = asks();
  for (let i = 0; i < 3; i++) assert.equal((await assistant.json("GET", "/catalogue")).serial, 1);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(asks(), before);
  await catalogue();
  await waitFor(async () => asks(), (n) => n > before);
});

test("a wrong signature, a changed byte, a lower serial and the same serial with other bytes change nothing, each named with why", async (t) => {
  const good = signed(2, [WEBMAIL_PACKAGE, FEEDS]);
  const { dirs, host, engine, catalogue } = await galleryEngine(t, good);
  await waitFor(catalogue, (c) => c.serial === 2);
  const newer = signed(3, [WEBMAIL_PACKAGE]);
  const changed = Buffer.from(newer.bundle);
  changed[changed.indexOf("serial") + 9] = "4".charCodeAt(0);
  const cases: Array<[string, StandInHost["gallery"], RegExp]> = [
    ["another key", { bundle: newer.bundle, signature: signBundle(newer.bundle, stranger.privateKey) }, /its signature is not one this engine trusts/],
    ["a changed byte", { bundle: changed, signature: newer.signature }, /its signature is not one this engine trusts/],
    ["no signature", { bundle: newer.bundle, signature: Buffer.from("not base64!\n") }, /its signature is not one this engine trusts/],
    ["a lower serial", signed(1, [WEBMAIL_PACKAGE, FEEDS]), /its serial 1 is lower than the one accepted, 2/],
    ["the same serial, other bytes", signed(2, [WEBMAIL_PACKAGE]), /it has the serial of the one accepted, 2, with other contents/],
  ];
  for (const [what, answer, why] of cases) {
    host.gallery = answer;
    const now = await waitFor(catalogue, (c) => why.test(c.problem?.detail ?? ""));
    assert.equal(now.problem.code, "catalogue refused", what);
    assert.equal(now.problem.first, false, what);
    assert.match(now.problem.detail, /^The catalogue from the gallery was refused: /, what);
    assert.equal(now.serial, 2, what);
    assert.deepEqual(now.sources.map((s: { id: string }) => s.id), ["feeds", "webmail"], what);
    assert.ok(engine.lines.some((l) => why.test(l)), `${what} is named in the log`);
    assert.deepEqual(readdirSync(path.join(dirs.home, "catalogue")), [path.basename(keptIn(dirs.home, good.bundle))], what);
    host.gallery = good;
    await waitFor(catalogue, (c) => c.problem === undefined);
  }
  host.gallery = newer;
  assert.deepEqual((await waitFor(catalogue, (c) => c.serial === 3)).sources.map((s: { id: string }) => s.id), ["webmail"]);
});

test("a kept bundle whose files are not whole (a stop in the middle of keeping it) leaves the engine starting, with no catalogue until the next good one", async (t) => {
  const first = signed(1, [FEEDS]);
  const { dirs, host, engine, device: laptop, catalogue } = await galleryEngine(t, first);
  await waitFor(catalogue, (c) => c.serial === 1);
  await engine.close();
  rmSync(path.join(keptIn(dirs.home, first.bundle), "sources-bundle.sig"));
  host.gallery = { error: "The gallery could not be reached." };
  const again = await testEngine(t, { dirs, galleryKeys: KEYS });
  assert.ok(again.lines.some((l) => l === "The catalogue kept in this engine's home was refused: its files are missing."), again.lines.join("\n"));
  const device = new EngineClient(again.url, laptop.key);
  host.gallery = first;
  assert.deepEqual((await waitFor(() => device.json("GET", "/catalogue"), (c) => c.serial === 1)).sources.map((s: { id: string }) => s.id), ["feeds"]);
});

test("a source whose package the loader refuses, whose file names leave the package or that says another id is skipped and named in the log; the rest is taken", async (t) => {
  const { host, engine, catalogue } = await galleryEngine(t, signed(1, [FEEDS]));
  await waitFor(catalogue, (c) => c.serial === 1);
  const webmail = base64Files(WEBMAIL_PACKAGE);
  const broken = { ...webmail, "operations/inbox.list.json": Buffer.from(readFileSync(path.join(WEBMAIL_PACKAGE, "operations/inbox.list.json"), "utf8").replace('"returns": "inbox"', '"returns": "items"')).toString("base64") };
  const cases: Array<[unknown, RegExp]> = [
    [broken, /^The catalogue's source webmail is skipped: its package does not load: .*returns-names-a-result/],
    [{ ...webmail, "../../engine.db": "AAAA" }, /^The catalogue's source webmail is skipped: its package has a file at a path that is not allowed\.$/],
    [{ ...webmail, "source.json/x": "AAAA" }, /^The catalogue's source webmail is skipped: its package has a file at a path that is not allowed\.$/],
    [base64Files(FEEDS), /^The catalogue's source webmail is skipped: its package says its id is feeds\.$/],
  ];
  let serial = 1;
  for (const [files, why] of cases) {
    serial += 1;
    host.gallery = signedRaw({ format: BUNDLE_FORMAT, serial, madeAt: MADE, sources: [{ id: "feeds", format: SOURCE_FORMAT, files: base64Files(FEEDS) }, { id: "webmail", format: SOURCE_FORMAT, files }], withdrawn: [], restored: [] });
    const now = await waitFor(catalogue, (c) => c.serial === serial);
    assert.equal(now.problem, undefined);
    assert.deepEqual(now.sources.map((s: { id: string }) => s.id), ["feeds"]);
    assert.ok(engine.lines.some((l) => why.test(l)), `${why} in the log:\n${engine.lines.join("\n")}`);
  }
});

test("a bundle whose shape is wrong is refused whole", async (t) => {
  const { host, catalogue } = await galleryEngine(t, signed(1, [FEEDS]));
  await waitFor(catalogue, (c) => c.serial === 1);
  const webmail = base64Files(WEBMAIL_PACKAGE);
  const cases: Array<[unknown, RegExp]> = [
    [{ format: BUNDLE_FORMAT, serial: 2, madeAt: MADE, sources: [{ id: "webmail", format: SOURCE_FORMAT, files: webmail }, { id: "webmail", format: SOURCE_FORMAT, files: webmail }], withdrawn: [], restored: [] }, /it holds the source webmail twice/],
    [{ format: BUNDLE_FORMAT, serial: 2, madeAt: MADE, sources: [], withdrawn: [{ source: "feeds", reason: "two\nlines" }], restored: [] }, /not an id with a reason of one line/],
    [{ format: BUNDLE_FORMAT, serial: 2, madeAt: MADE, sources: [], withdrawn: [], restored: [], run: "this" }, /a field this engine does not know, run/],
  ];
  for (const [value, why] of cases) {
    host.gallery = signedRaw(value);
    const now = await waitFor(catalogue, (c) => why.test(c.problem?.detail ?? ""));
    assert.equal(now.serial, 1);
    assert.deepEqual(now.sources.map((s: { id: string }) => s.id), ["feeds"]);
  }
});

test("a withdrawn source is off for everyone and for good: no run, no sign-in, listed with why, accounts kept; a later bundle without the withdrawal leaves it off", async (t) => {
  const { dirs, host, engine, device, catalogue } = await galleryEngine(t, signed(1, [WEBMAIL_PACKAGE, FEEDS]));
  await waitFor(catalogue, (c) => c.serial === 1);
  await device.json("POST", "/packages", { source: "webmail" });
  const anna = signedInAccount(dirs.home, ANNA);
  const reason = "The site changed how it signs in; a new version is on its way.";

  const withdrawn = await nextEvent(t, device, "source withdrawn");
  host.gallery = signed(2, [WEBMAIL_PACKAGE, FEEDS], [{ source: "webmail", reason }]);
  await waitFor(catalogue, (c) => c.serial === 2);
  assert.deepEqual(await withdrawn(), { source: "webmail", reason });
  const off = async () => {
    assert.deepEqual((await device.json("GET", "/packages")).map((p: { id: string; withdrawn?: string }) => [p.id, p.withdrawn]), [["webmail", reason]]);
    assert.deepEqual(await device.json("GET", "/operations"), []);
    await assert.rejects(device.json("POST", `/accounts/${anna.id}/sign-in`), new RegExp(`"code":"source withdrawn","reason":"${reason}"`));
    await assert.rejects(device.json("POST", "/packages", { source: "webmail" }), /"code":"source not in catalogue"/);
    assert.deepEqual((await device.json("GET", "/accounts")).map((a: { id: string }) => a.id), [anna.id]);
    assert.deepEqual((await catalogue()).sources.map((s: { id: string }) => s.id), ["feeds"]);
  };
  await off();

  await engine.close();
  host.gallery = { error: "The gallery could not be reached." };
  const again = await testEngine(t, { dirs, galleryKeys: KEYS });
  const after = new EngineClient(again.url, device.key);
  assert.deepEqual((await after.json("GET", "/packages")).map((p: { id: string; withdrawn?: string }) => [p.id, p.withdrawn]), [["webmail", reason]]);
  assert.ok(again.lines.some((l) => l.includes("The added source webmail is switched off: it was withdrawn.")));

  host.gallery = signed(3, [WEBMAIL_PACKAGE, FEEDS]);
  const later = await waitFor(() => after.json("GET", "/catalogue"), (c) => c.serial === 3);
  assert.deepEqual(later.sources.map((s: { id: string }) => s.id), ["feeds"], "not in the catalogue again");
  assert.deepEqual((await after.json("GET", "/packages")).map((p: { id: string; withdrawn?: string }) => [p.id, p.withdrawn]), [["webmail", reason]]);
  assert.deepEqual(await after.json("GET", "/operations"), []);
});

test("a withdrawn open source's connection is listed without a session, also after a restart; a withdrawn source's account keeps its own", async (t) => {
  const { dirs, host, engine, device, catalogue } = await galleryEngine(t, signed(1, [WEBMAIL_PACKAGE, FEEDS]));
  await waitFor(catalogue, (c) => c.serial === 1);
  await device.json("POST", "/packages", { source: "webmail" });
  await device.json("POST", "/packages", { source: "feeds" });
  const anna = signedInAccount(dirs.home, ANNA);
  const feed = await device.json("POST", "/accounts", { source: "feeds", settings: { feed: "https://news.example.test/feed.rss" } });
  const sessions = async (client: EngineClient) => Object.fromEntries((await client.json("GET", "/accounts")).map((a: any) => [a.id, a.session?.state]));
  assert.deepEqual(await sessions(device), { [anna.id]: "never-signed-in", [feed.id]: undefined });

  const reason = "Its pages changed; a new version is on its way.";
  host.gallery = signed(2, [WEBMAIL_PACKAGE, FEEDS], [{ source: "webmail", reason }, { source: "feeds", reason }]);
  await waitFor(catalogue, (c) => c.serial === 2);
  assert.deepEqual(await sessions(device), { [anna.id]: "never-signed-in", [feed.id]: undefined });

  await engine.close();
  host.gallery = { error: "The gallery could not be reached." };
  const again = await testEngine(t, { dirs, galleryKeys: KEYS });
  assert.deepEqual(await sessions(new EngineClient(again.url, device.key)), { [anna.id]: "never-signed-in", [feed.id]: undefined });
});

test("a withdrawn source stops what has not clicked or run yet: an action at its click, one waiting its turn, and a queued read", async (t) => {
  const stub = stubAction();
  const { host, device, catalogue, dirs } = await galleryEngine(t, signed(1, [WEBMAIL_PACKAGE, FEEDS]), stub.run);
  await waitFor(catalogue, (c) => c.serial === 1);
  await device.json("POST", "/packages", { source: "webmail" });
  const anna = signedInAccount(dirs.home, ANNA);
  let letGo = () => {};
  const done = stub.answer;
  stub.answer = (run) => new Promise<void>((r) => (letGo = r)).then(() => (run.aboutToClick(), done(run)));
  const send = async () => device.approveAction((await device.json("POST", "/actions", { account: anna.id, operation: "mail.send", input: MAIL })).id);
  const first = await send();
  await waitFor(async () => stub.calls.length, (n) => n === 1);
  const second = await send();
  assert.equal(second.status, "running", "approved, waiting for its turn");
  const read = device.json("POST", "/tryouts", { account: anna.id, operation: "inbox.list" }).then(() => "ran", (e: Error) => e.message);
  const reason = "The site changed how it signs in; a new version is on its way.";
  const withdrawn = await nextEvent(t, device, "source withdrawn");
  host.gallery = signed(2, [WEBMAIL_PACKAGE, FEEDS], [{ source: "webmail", reason }]);
  await waitFor(catalogue, (c) => c.serial === 2);
  await withdrawn();

  letGo();
  const ended = (id: string) => waitFor(() => device.json("GET", `/actions/${id}`), (a) => a.status !== "running");
  for (const id of [first.id, second.id]) {
    const stopped = await ended(id);
    assert.deepEqual([stopped.status, stopped.reason], ["failed", "source withdrawn"], "not clicked");
  }
  assert.equal(stub.calls.length, 1, "the waiting action never ran");
  assert.match(await read, /"code":"source withdrawn"/, "the queued read never ran");
});

test("a withdrawal in a bundle the engine refuses, but whose signature holds, is in force; one by another key is not", async (t) => {
  const { dirs, host, device, catalogue } = await galleryEngine(t, signed(5, [WEBMAIL_PACKAGE, FEEDS]));
  await waitFor(catalogue, (c) => c.serial === 5);
  await device.json("POST", "/packages", { source: "webmail" });
  await device.json("POST", "/packages", { source: "feeds" });
  signedInAccount(dirs.home, ANNA);

  const forged = makeBundle({ serial: 6, madeAt: MADE, packages: [], withdrawn: [{ source: "feeds", reason: "Not the gallery's." }] });
  host.gallery = { bundle: forged, signature: signBundle(forged, stranger.privateKey) };
  await waitFor(catalogue, (c) => /not one this engine trusts/.test(c.problem?.detail ?? ""));
  const reason = "Its pages changed; a new version is on its way.";
  const withdrawn = await nextEvent(t, device, "source withdrawn");
  host.gallery = signed(4, [WEBMAIL_PACKAGE, FEEDS], [{ source: "webmail", reason }]);
  const now = await waitFor(catalogue, (c) => /lower than the one accepted/.test(c.problem?.detail ?? ""));
  assert.equal(now.serial, 5, "the bundle itself is refused");
  assert.deepEqual(await withdrawn(), { source: "webmail", reason });
  assert.deepEqual((await device.json("GET", "/packages")).map((p: { id: string; withdrawn?: string }) => [p.id, p.withdrawn]), [["feeds", undefined], ["webmail", reason]]);
  const broken = { format: BUNDLE_FORMAT, serial: 7, madeAt: MADE, sources: [], withdrawn: [{ source: "feeds", reason }], later: "a field" };
  host.gallery = signedRaw(broken);
  await waitFor(catalogue, (c) => /a field this engine does not know/.test(c.problem?.detail ?? ""));
  assert.deepEqual((await device.json("GET", "/packages")).map((p: { id: string; withdrawn?: string }) => [p.id, p.withdrawn]).sort(), [["feeds", reason], ["webmail", reason]]);
});

test("a bundle of a later serial lifts a withdrawal: the source is back, across a restart, and an older bundle that withdrew it does not take it away again; a lower serial lifts nothing", async (t) => {
  const { dirs, host, engine, device, catalogue } = await galleryEngine(t, signed(1, [WEBMAIL_PACKAGE, FEEDS]));
  await waitFor(catalogue, (c) => c.serial === 1);
  await device.json("POST", "/packages", { source: "webmail" });
  const anna = signedInAccount(dirs.home, ANNA);
  const reason = "The site changed how it signs in; a new version is on its way.";
  const withdrawal = signed(3, [FEEDS], [{ source: "webmail", reason }]);
  host.gallery = withdrawal;
  await waitFor(catalogue, (c) => c.serial === 3);
  const listed = async (d = device) => (await d.json("GET", "/packages")).map((p: { id: string; withdrawn?: string }) => [p.id, p.withdrawn]);
  assert.deepEqual(await listed(), [["webmail", reason]]);

  host.gallery = signed(2, [WEBMAIL_PACKAGE, FEEDS], [], MADE, [{ source: "webmail", reason: "Back." }]);
  await waitFor(catalogue, (c) => /lower than the one accepted/.test(c.problem?.detail ?? ""));
  assert.deepEqual(await listed(), [["webmail", reason]]);

  const back = await nextEvent(t, device, "source updated");
  host.gallery = signed(4, [WEBMAIL_PACKAGE, FEEDS], [], MADE, [{ source: "webmail", reason: "Its new version is here." }]);
  await waitFor(catalogue, (c) => c.serial === 4);
  assert.deepEqual(await back(), { source: "webmail" });
  assert.deepEqual(await listed(), [["webmail", undefined]]);
  assert.ok((await device.json("GET", "/operations")).some((o: { source: string }) => o.source === "webmail"));
  assert.deepEqual((await device.json("GET", "/accounts")).map((a: { id: string }) => a.id), [anna.id], "its accounts kept throughout");
  assert.deepEqual((await catalogue()).sources.map((s: { id: string }) => s.id), ["feeds", "webmail"], "in the catalogue again");
  assert.ok(engine.lines.includes("The gallery lifted the withdrawal of the source webmail: Its new version is here."), engine.lines.join("\n"));

  host.gallery = withdrawal;
  await waitFor(catalogue, (c) => /lower than the one accepted/.test(c.problem?.detail ?? ""));
  assert.deepEqual(await listed(), [["webmail", undefined]]);
  await engine.close();
  host.gallery = { error: "The gallery could not be reached." };
  const again = await testEngine(t, { dirs, galleryKeys: KEYS });
  assert.deepEqual(await listed(new EngineClient(again.url, device.key)), [["webmail", undefined]], "back across a restart");
});

test("a withdrawal that only a key the engine no longer trusts signed lapses at its start; one the trusted key signed too holds", async (t) => {
  const reserve = generateKeyPairSync("ed25519");
  const both = [...KEYS, publicKeyOf(reserve.privateKey)];
  const dirs = testHome(t);
  const host = await standInHost(t, dirs.logins);
  host.gallery = signed(1, [WEBMAIL_PACKAGE, FEEDS]);
  const engine = await testEngine(t, { dirs, galleryKeys: both });
  const device = new EngineClient(engine.url, createKey());
  await engine.add(device);
  const catalogue = () => device.json("GET", "/catalogue");
  await waitFor(catalogue, (c) => c.serial === 1);
  await device.json("POST", "/packages", { source: "webmail" });
  await device.json("POST", "/packages", { source: "feeds" });
  host.gallery = signed(2, [], [{ source: "webmail", reason: "Withdrawn by the old key." }, { source: "feeds", reason: "Withdrawn by both." }]);
  await waitFor(catalogue, (c) => c.serial === 2);
  host.gallery = signed(3, [], [{ source: "feeds", reason: "Withdrawn by both." }], MADE, [], reserve.privateKey);
  await waitFor(catalogue, (c) => c.serial === 3);
  const listed = async (d: EngineClient) => (await d.json("GET", "/packages")).map((p: { id: string; withdrawn?: string }) => [p.id, p.withdrawn]).sort();
  assert.deepEqual(await listed(device), [["feeds", "Withdrawn by both."], ["webmail", "Withdrawn by the old key."]]);

  await engine.close();
  host.gallery = { error: "The gallery could not be reached." };
  const again = await testEngine(t, { dirs, galleryKeys: [publicKeyOf(reserve.privateKey)] });
  assert.ok(again.lines.includes("The withdrawal of the source webmail lapses: no key this engine trusts signed it."), again.lines.join("\n"));
  assert.deepEqual(await listed(new EngineClient(again.url, device.key)), [["feeds", "Withdrawn by both."], ["webmail", undefined]]);
});

test("a source of a package format this engine does not read is skipped and named in the log; the rest is taken", async (t) => {
  const made = JSON.parse(signed(1, [WEBMAIL_PACKAGE, FEEDS]).bundle.toString("utf8"));
  made.sources[0] = { id: "webmail", format: SOURCE_FORMAT + 1, parts: ["a form a later engine reads"] };
  const { engine, catalogue } = await galleryEngine(t, signedRaw(made));
  const listed = await waitFor(catalogue, (c) => c.serial === 1);
  assert.equal(listed.problem, undefined);
  assert.deepEqual(listed.sources.map((s: { id: string }) => s.id), ["feeds"]);
  assert.ok(engine.lines.includes(`The catalogue's source webmail is skipped: its package is of format ${SOURCE_FORMAT + 1}, and this engine reads format ${SOURCE_FORMAT}.`), engine.lines.join("\n"));
});

test("a source a new bundle holds only in a format this engine does not read keeps the copy read before, also after a restart and in the bundle after; one no longer held goes (C1)", async (t) => {
  const { dirs, host, engine, device, catalogue } = await galleryEngine(t, signed(1, [WEBMAIL_PACKAGE, FEEDS]));
  await waitFor(catalogue, (c) => c.serial === 1);
  const later = (serial: number) => {
    const made = JSON.parse(signed(serial, [WEBMAIL_PACKAGE, FEEDS]).bundle.toString("utf8"));
    made.sources[0] = { id: "webmail", format: SOURCE_FORMAT + 1, parts: ["a form a later engine reads"] };
    return signedRaw(made);
  };
  const ids = (c: { sources: Array<{ id: string }> }) => c.sources.map((s) => s.id);
  host.gallery = later(2);
  assert.deepEqual(ids(await waitFor(catalogue, (c) => c.serial === 2)), ["feeds", "webmail"]);
  assert.ok(engine.lines.includes("The catalogue keeps the copy of the source webmail it read before."), engine.lines.join("\n"));
  assert.equal((await device.json("POST", "/packages", { source: "webmail" })).id, "webmail", "added from the copy kept");
  assert.deepEqual(readFileSync(path.join(dirs.home, "sources", "webmail", "source.json")), readFileSync(path.join(WEBMAIL_PACKAGE, "source.json")));

  await engine.close();
  host.gallery = { error: "The gallery could not be reached." };
  const again = await testEngine(t, { dirs, galleryKeys: KEYS });
  const after = () => new EngineClient(again.url, device.key).json("GET", "/catalogue");
  const kept = await waitFor(after, (c) => c.problem !== undefined);
  assert.deepEqual([kept.serial, ids(kept)], [2, ["feeds", "webmail"]], "the copy kept beside the bundle, after a restart");
  host.gallery = later(3);
  assert.deepEqual(ids(await waitFor(after, (c) => c.serial === 3)), ["feeds", "webmail"], "and in the bundle after it");
  host.gallery = signed(4, [FEEDS]);
  assert.deepEqual(ids(await waitFor(after, (c) => c.serial === 4)), ["feeds"], "a source the gallery no longer holds goes");
});

test("each gallery key has its own floor: after a serial that went too high the reserve key's bundle is taken, and from then on the key before it is not trusted, also after a restart (V7)", async (t) => {
  const reserve = generateKeyPairSync("ed25519");
  const keys = [...KEYS, publicKeyOf(reserve.privateKey)];
  const dirs = testHome(t);
  const host = await standInHost(t, dirs.logins);
  const high = signed(1000, [WEBMAIL_PACKAGE, FEEDS]);
  host.gallery = high;
  const engine = await testEngine(t, { dirs, galleryKeys: keys });
  const device = new EngineClient(engine.url, createKey());
  await engine.add(device);
  let catalogue = () => device.json("GET", "/catalogue");
  await waitFor(catalogue, (c) => c.serial === 1000);
  const refused = async (answer: StandInHost["gallery"], why: RegExp, serial: number) => {
    host.gallery = answer;
    const now = await waitFor(catalogue, (c) => why.test(c.problem?.detail ?? ""));
    assert.equal(now.serial, serial);
  };
  await refused(signed(23, [WEBMAIL_PACKAGE]), /its serial 23 is lower than the one accepted, 1000/, 1000);

  host.gallery = signed(23, [WEBMAIL_PACKAGE], [], MADE, [], reserve.privateKey);
  const recovered = await waitFor(catalogue, (c) => c.serial === 23);
  assert.deepEqual([recovered.problem, recovered.sources.map((s: { id: string }) => s.id)], [undefined, ["webmail"]]);
  await refused(high, /its signature is not one this engine trusts/, 23);
  await refused(signed(1001, [FEEDS]), /its signature is not one this engine trusts/, 23);

  await engine.close();
  host.gallery = signed(24, [WEBMAIL_PACKAGE, FEEDS], [], MADE, [], reserve.privateKey);
  const again = await testEngine(t, { dirs, galleryKeys: keys });
  catalogue = () => new EngineClient(again.url, device.key).json("GET", "/catalogue");
  await waitFor(catalogue, (c) => c.serial === 24);
  await refused(signed(23, [WEBMAIL_PACKAGE], [], MADE, [], reserve.privateKey), /its serial 23 is lower than the one accepted, 24/, 24);
  await refused(signed(1001, [WEBMAIL_PACKAGE]), /its signature is not one this engine trusts/, 24);
});

test("the same bundle signed again by the reserve key is taken as the reserve's: from then on the key before it is not trusted, also after a restart", async (t) => {
  const reserve = generateKeyPairSync("ed25519");
  const keys = [...KEYS, publicKeyOf(reserve.privateKey)];
  const first = signed(5, [WEBMAIL_PACKAGE]);
  const { dirs, host, engine, device, catalogue } = await galleryEngine(t, first, undefined, keys);
  await waitFor(catalogue, (c) => c.serial === 5);
  const signature = signBundle(first.bundle, reserve.privateKey);
  host.gallery = { bundle: first.bundle, signature };
  const kept = path.join(keptIn(dirs.home, first.bundle), "sources-bundle.sig");
  await waitFor(async () => (await catalogue(), readFileSync(kept)), (now) => now.equals(signature));
  host.gallery = signed(6, [WEBMAIL_PACKAGE]);
  const now = await waitFor(catalogue, (c) => c.problem !== undefined);
  assert.equal(now.serial, 5);
  assert.match(now.problem.detail, /its signature is not one this engine trusts/);

  await engine.close();
  const again = await testEngine(t, { dirs, galleryKeys: keys });
  const after = await waitFor(() => new EngineClient(again.url, device.key).json("GET", "/catalogue"), (c) => c.problem !== undefined);
  assert.equal(after.serial, 5, "the kept bundle holds the reserve's signature");
  assert.match(after.problem.detail, /its signature is not one this engine trusts/);
});

test("a leaked key is refused once a bundle of the reserve is taken: its higher serial and its withdrawal change nothing, also after a restart", async (t) => {
  const reserve = generateKeyPairSync("ed25519");
  const keys = [...KEYS, publicKeyOf(reserve.privateKey)];
  const { dirs, host, engine, device, catalogue } = await galleryEngine(t, signed(5, [WEBMAIL_PACKAGE, FEEDS]), undefined, keys);
  await waitFor(catalogue, (c) => c.serial === 5);
  await device.json("POST", "/packages", { source: "feeds" });
  host.gallery = signed(6, [WEBMAIL_PACKAGE, FEEDS], [], MADE, [], reserve.privateKey);
  await waitFor(catalogue, (c) => c.serial === 6);
  const leaked = signed(50, [WEBMAIL_PACKAGE], [{ source: "feeds", reason: "Not the gallery's." }]);
  host.gallery = leaked;
  const now = await waitFor(catalogue, (c) => /its signature is not one this engine trusts/.test(c.problem?.detail ?? ""));
  assert.deepEqual([now.serial, now.sources.map((s: { id: string }) => s.id)], [6, ["feeds", "webmail"]]);
  const listed = async (d = device) => (await d.json("GET", "/packages")).map((p: { id: string; withdrawn?: string }) => [p.id, p.withdrawn]);
  assert.deepEqual(await listed(), [["feeds", undefined]]);

  await engine.close();
  const again = await testEngine(t, { dirs, galleryKeys: keys });
  const after = await waitFor(() => new EngineClient(again.url, device.key).json("GET", "/catalogue"), (c) => c.problem !== undefined);
  assert.equal(after.serial, 6);
  assert.match(after.problem.detail, /its signature is not one this engine trusts/);
  assert.deepEqual(await listed(new EngineClient(again.url, device.key)), [["feeds", undefined]]);
});

test("the reserve key's restoration at a lower serial lifts what the other key withdrew at a serial too high, and that key's bundle handed over again withdraws nothing, also after a restart (V7)", async (t) => {
  const reserve = generateKeyPairSync("ed25519");
  const keys = [...KEYS, publicKeyOf(reserve.privateKey)];
  const high = signed(1000, [WEBMAIL_PACKAGE, FEEDS], [{ source: "feeds", reason: "Withdrawn by mistake." }]);
  const { dirs, host, engine, device, catalogue } = await galleryEngine(t, high, undefined, keys);
  const ids = (c: { sources: Array<{ id: string }> }) => c.sources.map((s) => s.id);
  assert.deepEqual(ids(await waitFor(catalogue, (c) => c.serial === 1000)), ["webmail"]);
  host.gallery = signed(23, [WEBMAIL_PACKAGE, FEEDS], [], MADE, [{ source: "feeds", reason: "Back again." }], reserve.privateKey);
  assert.deepEqual(ids(await waitFor(catalogue, (c) => c.serial === 23)), ["feeds", "webmail"]);
  assert.ok(engine.lines.includes("The gallery lifted the withdrawal of the source feeds: Back again."), engine.lines.join("\n"));
  host.gallery = high;
  const replayed = await waitFor(catalogue, (c) => /its signature is not one this engine trusts/.test(c.problem?.detail ?? ""));
  assert.deepEqual([replayed.serial, ids(replayed)], [23, ["feeds", "webmail"]], "the other key's bundle again withdraws nothing");

  await engine.close();
  const again = await testEngine(t, { dirs, galleryKeys: keys });
  const after = await waitFor(() => new EngineClient(again.url, device.key).json("GET", "/catalogue"), (c) => c.problem !== undefined);
  assert.deepEqual([after.serial, ids(after)], [23, ["feeds", "webmail"]]);
});

test("a bundle of a newer format is not taken: the last good one stays, the catalogue says the app needs an update, its withdrawals hold; with none yet the catalogue is empty and says so", async (t) => {
  const later = (serial: number, withdrawn: Array<{ source: string; reason: string }> = []) =>
    signedRaw({ format: BUNDLE_FORMAT + 1, serial, madeAt: MADE, catalogue: { of: "a form only a later engine reads" }, withdrawn });
  const { host, engine, device, catalogue } = await galleryEngine(t, signed(1, [WEBMAIL_PACKAGE, FEEDS]));
  await waitFor(catalogue, (c) => c.serial === 1);
  await device.json("POST", "/packages", { source: "feeds" });
  const reason = "Its feed moved; a new version is on its way.";
  host.gallery = later(2, [{ source: "feeds", reason }]);
  const now = await waitFor(catalogue, (c) => c.problem !== undefined);
  assert.deepEqual(now.problem, { code: "catalogue newer", first: false, format: BUNDLE_FORMAT + 1, reads: BUNDLE_FORMAT });
  assert.equal(now.serial, 1);
  assert.deepEqual(now.sources.map((s: { id: string }) => s.id), ["webmail"], "the last good one, without the source the newer one withdrew");
  assert.deepEqual((await device.json("GET", "/packages")).map((p: { id: string; withdrawn?: string }) => [p.id, p.withdrawn]), [["feeds", reason]]);
  assert.ok(engine.lines.includes(`The catalogue from the gallery was refused: it is of format ${BUNDLE_FORMAT + 1}, and this engine reads format ${BUNDLE_FORMAT}.`), engine.lines.join("\n"));

  const fresh = await galleryEngine(t, later(3));
  const none = await waitFor(fresh.catalogue, (c) => c.problem?.code === "catalogue newer");
  assert.deepEqual([none.problem.first, none.serial, none.sources], [true, undefined, []]);
});

test("a bundle made long ago is taken and named once in the log as old", async (t) => {
  const old = new Date(Date.now() - MAX_AGE_MS - 60_000).toISOString();
  const first = signed(1, [FEEDS], [], old);
  const { engine, catalogue } = await galleryEngine(t, first);
  await waitFor(catalogue, (c) => c.serial === 1);
  for (let i = 0; i < 3; i++) await catalogue();
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(engine.lines.filter((l) => l.startsWith("The catalogue from the gallery is old: ")).length, 1, engine.lines.join("\n"));
  assert.ok(engine.lines.includes(`The catalogue from the gallery is old: it was made at ${old}, more than 30 days ago. It is still used.`));
});

test("a bundle taken fresh and handed over again once it is old is named then, once", async (t) => {
  const { engine, catalogue } = await galleryEngine(t, signed(1, [FEEDS], [], new Date().toISOString()));
  await waitFor(catalogue, (c) => c.serial === 1);
  const old = () => engine.lines.filter((l) => l.startsWith("The catalogue from the gallery is old: ")).length;
  assert.equal(old(), 0);
  const now = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now: now + MAX_AGE_MS + 60_000 });
  for (let i = 0; i < 3; i++) {
    await catalogue();
    await new Promise((r) => setTimeout(r, 200));
  }
  t.mock.timers.reset();
  assert.equal(old(), 1, engine.lines.join("\n"));
});

async function homeWithoutKey(t: TestContext) {
  const dirs = testHome(t);
  const before = await testEngine(t, { dirs, packages: [WEBMAIL_PACKAGE, FEEDS] });
  const device = new EngineClient(before.url, createKey());
  await before.add(device);
  const anna = signedInAccount(dirs.home, ANNA);
  await before.close();
  return { dirs, key: device.key, anna };
}

const ids = (list: Array<{ id: string }>) => list.map((x) => x.id).sort();

test("a home first started by an engine that trusts a key: its added sources stay loaded and usable, with the gallery unreachable and reachable", async (t) => {
  for (const reachable of [false, true]) {
    const { dirs, key, anna } = await homeWithoutKey(t);
    const host = await standInHost(t, dirs.logins);
    host.gallery = reachable ? signed(1, [FEEDS]) : { error: "The gallery could not be reached." };
    const engine = await testEngine(t, { dirs, galleryKeys: KEYS });
    const device = new EngineClient(engine.url, key);
    const listed = await waitFor(() => device.json("GET", "/catalogue"), (c) => reachable ? c.serial === 1 : c.problem?.code === "catalogue unreachable");
    if (reachable) {
      assert.equal(listed.problem, undefined);
      assert.deepEqual(listed.sources.map((s: { id: string; added: boolean }) => [s.id, s.added]), [["feeds", true]]);
    } else {
      assert.deepEqual(listed.problem, { code: "catalogue unreachable", first: true });
      assert.deepEqual(listed.sources, []);
    }
    assert.deepEqual(ids(await device.json("GET", "/packages")), ["feeds", "webmail"], `reachable: ${reachable}`);
    const operations = ids(await device.json("GET", "/operations"));
    assert.ok(operations.includes("inbox.list") && operations.includes("items.list"), operations.join(", "));
    assert.deepEqual(ids(await device.json("GET", "/accounts")), [anna.id]);
    assert.equal((signedInAccount(dirs.home, { ...ANNA, name: "bram@mail.test" })).source, "webmail");
  }
});

test("an engine that trusts a key and has no bundle yet says so in GET /catalogue, also while its first ask has no answer", async (t) => {
  const dirs = testHome(t);
  const held = new Set<net.Socket>();
  const silent = net.createServer((c) => void held.add(c));
  await new Promise<void>((resolve) => silent.listen(dirs.logins, resolve));
  t.after(() => new Promise<void>((resolve) => {
    for (const c of held) c.destroy();
    silent.close(() => resolve());
  }));
  const engine = await testEngine(t, { dirs, galleryKeys: KEYS });
  const device = new EngineClient(engine.url, createKey());
  await engine.add(device);
  await waitFor(async () => held.size, (n) => n > 0);
  const listed = await device.json("GET", "/catalogue");
  assert.deepEqual(listed.sources, []);
  assert.deepEqual(listed.problem, { code: "catalogue unreachable", first: true });
});

test("a bundle from the host is checked a package at a time, with a turn between them for every request that waits", async (t) => {
  const dirs = testHome(t);
  const db = openStore(dirs.home);
  t.after(() => db.close());
  const folders = foldersIn(GALLERY_SOURCES);
  assert.ok(folders.length > 2, GALLERY_SOURCES);
  const { bundle, signature } = signed(1, folders);
  let taken!: () => void;
  const done = new Promise<void>((resolve) => (taken = resolve));
  const catalogue = new GalleryCatalogue({ home: dirs.home, db, keys: KEYS, testKeys: true, ask: async () => ({ bundle, signature }), changed: () => taken(), log: () => {} });
  t.after(() => catalogue.close());
  let turns = 0;
  let ticking = true;
  const tick = () => {
    turns++;
    if (ticking) setImmediate(tick);
  };
  setImmediate(tick);
  catalogue.refresh();
  await done;
  ticking = false;
  assert.deepEqual(catalogue.packages().map((p) => p.name), folders.filter((f) => !isServerFolder(f)).map((f) => path.basename(f)).sort());
  assert.deepEqual(catalogue.servers().map((s) => s.source.id), folders.filter(isServerFolder).map((f) => path.basename(f)).sort(), "an MCP server apart from the packages");
  assert.ok(catalogue.packages().every((p) => p.pkg.source.id === p.name), "each with its package as the check read it, for the engine to use without reading it again");
  assert.ok(turns >= folders.length, `${turns} turns while ${folders.length} packages were checked`);
});

test("a withdrawal in a bundle from the host is in force before its packages are checked: the catalogue says so at once", async (t) => {
  const dirs = testHome(t);
  const db = openStore(dirs.home);
  t.after(() => db.close());
  const { bundle, signature } = signed(1, [FEEDS, gallerySource("weather")], [{ source: "x", reason: "X changed its pages." }]);
  const seen: string[][] = [];
  let taken!: () => void;
  const done = new Promise<void>((resolve) => (taken = resolve));
  const catalogue = new GalleryCatalogue({
    home: dirs.home, db, keys: KEYS, testKeys: true, ask: async () => ({ bundle, signature }), log: () => {},
    changed: () => {
      seen.push(catalogue.packages().map((p) => p.name));
      if (catalogue.packages().length) taken();
    },
  });
  t.after(() => catalogue.close());
  catalogue.refresh();
  await done;
  assert.deepEqual(seen, [[], ["feeds", "weather"]], "told of the withdrawal first, while no package is taken yet");
  assert.equal(catalogue.withdrawn().get("x"), "X changed its pages.");
});

test("the released engine trusts the gallery's keys of the shared package, the current one and its reserve: each a raw Ed25519 public key, base64url, said once", () => {
  assert.deepEqual(GALLERY_KEYS, PROTOCOL_GALLERY_KEYS);
  assert.equal(GALLERY_KEYS.length, 2);
  assert.equal(new Set(GALLERY_KEYS).size, GALLERY_KEYS.length);
  for (const x of GALLERY_KEYS) {
    assert.match(x, /^[A-Za-z0-9_-]{43}$/);
    const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x }, format: "jwk" });
    assert.equal(key.asymmetricKeyType, "ed25519");
    assert.equal(key.export({ format: "jwk" }).x, x, "the key reads back as written");
    assert.equal(Buffer.from(x, "base64url").length, 32);
  }
});

test("the released engine ships no source: until a bundle from the gallery is taken its catalogue is empty and says why", async (t) => {
  const { startEngine } = await import("../src/engine.ts");
  const lines: string[] = [];
  const dirs = testHome(t);
  const host = await standInHost(t, dirs.logins);
  host.gallery = { error: "The gallery could not be reached." };
  const engine = await startEngine({ home: dirs.home, port: 0, hostKey: TEST_HOST_KEY, logins: dirs.logins, log: (l) => lines.push(l) });
  t.after(() => engine.close());
  const device = new EngineClient(engine.url, createKey());
  device.key.device = "laptop";
  await new EngineClient(engine.url, hostKey()).json("PUT", "/host/devices", [{ id: "laptop", publicKey: device.key.publicKey, role: "person" }]);
  const listed = await waitFor(() => device.json("GET", "/catalogue"), (c) => c.problem?.code === "catalogue unreachable");
  assert.deepEqual(listed, { from: "gallery", problem: { code: "catalogue unreachable", first: true }, sources: [], mcpServers: [] });
  assert.deepEqual(await device.json("GET", "/packages"), []);
  await assert.rejects(device.json("POST", "/packages", { source: "weather" }), /"code":"source not in catalogue"/);
});

test("the tool builds a bundle from a folder of packages and signs it; one the loader refuses is not signed", (t) => {
  const dir = path.dirname(testHome(t).home);
  const key = path.join(dir, "gallery-key.pem");
  writeFileSync(key, gallery.privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  const packages = path.join(dir, "packages");
  cpSync(FEEDS, path.join(packages, "feeds"), { recursive: true });
  cpSync(WEBMAIL_PACKAGE, path.join(packages, "webmail"), { recursive: true });
  const withdrawn = path.join(dir, "withdrawn.json");
  writeFileSync(withdrawn, JSON.stringify([{ source: "gmail", reason: "Gmail changed its pages." }]));
  const restored = path.join(dir, "restored.json");
  writeFileSync(restored, "[]");
  const out = path.join(dir, "out");
  const tool = (...args: string[]) => spawnSync(process.execPath, [TOOL, ...args], { encoding: "utf8" });

  const made = tool("make", "--packages", packages, "--key", key, "--serial", "7", "--withdrawn", withdrawn, "--restored", restored, "--out", out);
  assert.equal(made.status, 0, made.stderr);
  const bundle = readFileSync(path.join(out, "sources-bundle.json"));
  const parsed = JSON.parse(bundle.toString("utf8"));
  assert.deepEqual([parsed.serial, parsed.sources.map((s: { id: string }) => s.id), parsed.withdrawn], [7, ["feeds", "webmail"], [{ source: "gmail", reason: "Gmail changed its pages." }]]);
  const printed = execFileSync(process.execPath, [TOOL, "public-key", "--key", key], { encoding: "utf8" }).trim();
  assert.deepEqual([printed], KEYS);
  assert.ok(signedBy(bundle, readFileSync(path.join(out, "sources-bundle.sig")), [printed]));

  const file = path.join(packages, "webmail", "operations", "inbox.list.json");
  writeFileSync(file, readFileSync(file, "utf8").replace('"returns": "inbox"', '"returns": "items"'));
  const refused = tool("make", "--packages", packages, "--key", key, "--serial", "8", "--withdrawn", withdrawn, "--restored", restored, "--out", path.join(dir, "out-2"));
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /returns-names-a-result/);
  assert.throws(() => readFileSync(path.join(dir, "out-2", "sources-bundle.sig")));
});

test("a package carries no icon: a file icon is as any other file, which nothing reads, and no listing gives one", async (t) => {
  const dir = path.join(path.dirname(testHome(t).home), "webmail");
  cpSync(WEBMAIL_PACKAGE, dir, { recursive: true });
  writeFileSync(path.join(dir, "icon"), Buffer.from("89504e470d0a1a0a", "hex"));
  const engine = await testEngine(t, { catalogue: [dir] });
  const device = new EngineClient(engine.url, createKey());
  await engine.add(device);
  assert.equal("icon" in (await device.json("GET", "/catalogue")).sources[0], false);
  assert.equal("icon" in (await device.json("POST", "/packages", { source: "webmail" })), false);
  assert.equal("icon" in (await device.json("GET", "/packages"))[0], false);
});
