import assert from "node:assert/strict";
import { cpSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { makeShared, SOURCE_FORMAT } from "@yourcanvas/protocol/bundle";
import { packageFiles } from "@yourcanvas/protocol/format";
import { createKey, EngineClient } from "../src/client/client.ts";
import type { Fetcher } from "../src/open/child.ts";
import { signedInAccount } from "./support/accounts.ts";
import { nextEvent, WEBMAIL_PACKAGE } from "./support/actions.ts";
import { testHome } from "./support/home.ts";
import { testEngine, type TestEngineOptions } from "./support/engine.ts";

const SHARED = makeShared(packageFiles(WEBMAIL_PACKAGE)).toString("utf8");
const ANNA = { source: "imported.webmail", name: "anna@mail.test", settings: { server: "https://mail.example.test" } };

function changed(operation: string, change: (op: Record<string, unknown>) => Record<string, unknown>): string {
  const files = new Map(packageFiles(WEBMAIL_PACKAGE));
  const where = `operations/${operation}.json`;
  files.set(where, Buffer.from(JSON.stringify(change(JSON.parse(files.get(where)!.toString("utf8"))), null, 2)));
  return makeShared(files).toString("utf8");
}

async function laptop(t: TestContext, options: TestEngineOptions = {}) {
  const engine = await testEngine(t, options);
  const device = new EngineClient(engine.url, createKey());
  await engine.add(device);
  return { engine, device };
}

test("a shared file is looked at first, keeping nothing: its name, where it signs in, every address it may reach, what it reads and does", async (t) => {
  const { device, engine } = await laptop(t);
  const look = await device.json("POST", "/packages/shared", { file: SHARED });
  assert.equal(look.id, "imported.webmail");
  assert.equal(look.name, "Test webmail");
  assert.equal(look.kind, "signed-in");
  assert.equal(look.file, undefined, "a file given is not given back");
  assert.deepEqual(look.signsInAt, { setting: "server" }, "an address the person gives, by its setting (its title, or its name without one)");
  assert.deepEqual(look.addresses, [{ setting: "server" }]);
  assert.equal(look.requestsChange, true, "its source allows a POST: its reads may change something too");
  assert.equal(look.have, "no");
  assert.ok(look.operations.some((o: { id: string; effect: string }) => o.id === "mail.send" && o.effect === "action"));
  assert.ok(look.operations.some((o: { id: string; effect: string }) => o.id === "inbox.list" && o.effect === "read"));
  assert.deepEqual(await device.json("GET", "/packages"), []);
  assert.equal(existsSync(path.join(engine.dirs.home, "sources", "imported.webmail")), false);
});

test("a shared source is imported as imported. and its id: listed as imported with its addresses, usable at once, its actions on Ask first", async (t) => {
  const { device, engine } = await laptop(t);
  const told = await nextEvent(t, device, "source added");
  const added = await device.json("POST", "/packages/import", { file: SHARED });
  assert.equal(added.id, "imported.webmail");
  assert.equal(added.imported, true);
  assert.deepEqual(added.addresses, [{ setting: "server" }]);
  assert.deepEqual(await told(), { source: "imported.webmail" });
  assert.deepEqual((await device.json("GET", "/packages")).map((p: { id: string; imported?: boolean }) => [p.id, p.imported]), [["imported.webmail", true]]);
  assert.equal((await device.json("POST", "/packages/shared", { file: SHARED })).have, "same");
  const log = await device.json("GET", "/log");
  assert.ok(log.some((l: { event: string; detail: { source: string } }) => l.event === "source imported" && l.detail.source === "imported.webmail"));

  const anna = signedInAccount(engine.dirs.home, ANNA);
  const send = (await device.json("GET", "/operations")).find((o: { source: string; id: string }) => o.source === "imported.webmail" && o.id === "mail.send");
  assert.deepEqual(send.free, [], "on Ask first");
  const at = `/accounts/${anna.id}/operations/mail.send`;
  await assert.rejects(device.json("PUT", at, { mode: "free" }), /needs the grant's fields and your signature/);
  assert.equal((await device.grantWithoutAsking(anna.id, "mail.send")).mode, "free", "once the person's device signs it");
});

test("a file that is no source this engine can import is refused in a code with why; nothing is added", async (t) => {
  const { device } = await laptop(t);
  await assert.rejects(device.json("POST", "/packages/shared", { file: "{not json" }), /"code":"shared source refused","detail":"it is not valid JSON"/);
  await assert.rejects(device.json("POST", "/packages/import", { file: JSON.stringify({ id: "webmail", format: 10, files: {} }) }), /"code":"shared source refused","detail":"its package does not load/);
  await assert.rejects(device.json("POST", "/packages/import", { file: JSON.stringify({ id: "webmail", format: 99, files: {} }) }), new RegExp(`"code":"shared source newer","format":99,"reads":${SOURCE_FORMAT}`));
  await assert.rejects(device.json("POST", "/packages/shared", { file: SHARED, address: "https://a.test/x.json" }), /Give the shared file's text as file, or its address/);
  await assert.rejects(device.json("POST", "/packages/shared", { address: "http://a.test/x.json" }), /"code":"shared source unreachable"/);
  assert.deepEqual(await device.json("GET", "/packages"), []);
});

test("an address is read once by the fetcher, https only, capped, on its own origin; the file it gave comes back for the import", async (t) => {
  const asked: Parameters<Fetcher>[0][] = [];
  const fetcher: Fetcher = async (request) => {
    asked.push(request);
    if (request.url.endsWith("/gone.json")) return { ok: false, reason: "unreachable", detail: "share.example.test could not be reached." };
    return { ok: true, status: 200, url: request.url, headers: {}, doc: JSON.parse(SHARED), bytes: SHARED.length };
  };
  const { device } = await laptop(t, { fetcher });
  const look = await device.json("POST", "/packages/shared", { address: "https://share.example.test/sources/webmail.json" });
  assert.deepEqual(asked[0], { url: "https://share.example.test/sources/webmail.json", origins: ["https://share.example.test"], body: "json", maxBytes: 256 * 1024 });
  assert.equal(look.id, "imported.webmail");
  assert.equal(typeof look.file, "string");
  assert.equal((await device.json("POST", "/packages/import", { file: look.file })).id, "imported.webmail");
  await assert.rejects(device.json("POST", "/packages/shared", { address: "https://share.example.test/gone.json" }), /"code":"shared source unreachable","detail":"share.example.test could not be reached."/);
});

test("a gallery source of the same id lives beside an imported one: adding, updating or removing either never touches the other", async (t) => {
  const { device, engine } = await laptop(t, { catalogue: [WEBMAIL_PACKAGE] });
  await device.json("POST", "/packages/import", { file: SHARED });
  await device.json("POST", "/packages", { source: "webmail" });
  assert.deepEqual((await device.json("GET", "/packages")).map((p: { id: string; imported?: boolean }) => [p.id, p.imported ?? false]).sort(), [["imported.webmail", true], ["webmail", false]]);
  const catalogue = await device.json("GET", "/catalogue");
  assert.deepEqual(catalogue.sources.map((s: { id: string }) => s.id), ["webmail"], "an imported source is never in the catalogue");

  const gallerySend = () => readFileSync(path.join(engine.dirs.home, "sources", "webmail", "operations", "mail.send.json"), "utf8");
  const before = gallerySend();
  await device.json("POST", "/packages/import", { file: changed("mail.send", (op) => ({ ...op, title: "Send a mail now" })) });
  assert.equal(gallerySend(), before);
  assert.match(readFileSync(path.join(engine.dirs.home, "sources", "imported.webmail", "operations", "mail.send.json"), "utf8"), /Send a mail now/);

  await device.json("DELETE", "/packages/webmail");
  assert.deepEqual((await device.json("GET", "/packages")).map((p: { id: string }) => p.id), ["imported.webmail"]);
  await device.json("POST", "/packages", { source: "webmail" });
  const told = await nextEvent(t, device, "source removed");
  assert.deepEqual(await device.json("DELETE", "/packages/imported.webmail"), { source: "imported.webmail", accounts: [] });
  assert.deepEqual(await told(), { source: "imported.webmail", accounts: [] });
  assert.deepEqual((await device.json("GET", "/packages")).map((p: { id: string }) => p.id), ["webmail"]);
  assert.equal(existsSync(path.join(engine.dirs.home, "sources", "imported.webmail")), false);
});

test("importing again is the only update: the same copy changes nothing, a changed one replaces it and a changed action is back on Ask first", async (t) => {
  const { device, engine } = await laptop(t);
  await device.json("POST", "/packages/import", { file: SHARED });
  const anna = signedInAccount(engine.dirs.home, ANNA);
  await device.grantWithoutAsking(anna.id, "mail.send");
  await device.json("POST", "/packages/import", { file: SHARED });
  const send = async () => (await device.json("GET", "/operations")).find((o: { id: string }) => o.id === "mail.send");
  assert.deepEqual((await send()).free, [anna.id], "the same copy keeps its grant");

  const next = changed("mail.send", (op) => ({ ...op, description: `${op.description} It also copies the sender.` }));
  assert.equal((await device.json("POST", "/packages/shared", { file: next })).have, "other");
  const told = await nextEvent(t, device, "source updated");
  await device.json("POST", "/packages/import", { file: next });
  assert.deepEqual(await told(), { source: "imported.webmail" });
  assert.deepEqual((await send()).free, [], "a changed action is back on Ask first");
  assert.match((await send()).description, /copies the sender/);
});

test("a copy imported again with a new read and a new action: the read starts off, as it widens nothing a person approved, the action on Ask first", async (t) => {
  const { device, engine } = await laptop(t);
  await device.json("POST", "/packages/import", { file: SHARED });
  const anna = signedInAccount(engine.dirs.home, ANNA);
  const files = new Map(packageFiles(WEBMAIL_PACKAGE));
  for (const [from, to] of [["starred.list", "starred.again"], ["mail.archive", "mail.archive.again"]] as const) {
    files.set(`operations/${to}.json`, Buffer.from(JSON.stringify({ ...JSON.parse(files.get(`operations/${from}.json`)!.toString("utf8")), id: to }, null, 2)));
  }
  await device.json("POST", "/packages/import", { file: makeShared(files).toString("utf8") });
  const of = async (id: string) => (await device.json("GET", "/operations")).find((o: { id: string }) => o.id === id);
  assert.deepEqual((await of("starred.again")).on, [], "an imported source's new read is off");
  assert.deepEqual((await of("starred.list")).on, [anna.id]);
  const action = await of("mail.archive.again");
  assert.deepEqual([action.on, action.free], [[anna.id], []], "its new action is on, Ask first");
});

function changedSource(change: (source: Record<string, unknown>) => Record<string, unknown>, files = new Map(packageFiles(WEBMAIL_PACKAGE))): string {
  files.set("source.json", Buffer.from(JSON.stringify(change(JSON.parse(files.get("source.json")!.toString("utf8"))), null, 2)));
  return makeShared(files).toString("utf8");
}

test("a copy that replaces one imported says what it widens: added addresses, a changed request list, new or changed actions; never quietly wider", async (t) => {
  const { device } = await laptop(t);
  await device.json("POST", "/packages/import", { file: SHARED });
  assert.equal((await device.json("POST", "/packages/shared", { file: SHARED })).widens, undefined, "the same copy widens nothing");
  const reads = changed("inbox.list", (op) => ({ ...op, description: `${op.description} Newest first.` }));
  const look = await device.json("POST", "/packages/shared", { file: reads });
  assert.equal(look.have, "other");
  assert.equal(look.widens, undefined, "a changed read alone widens nothing");

  const wider = changedSource((s) => ({ ...s, origins: [...(s.origins as string[]), "https://cdn.mail.example"], requests: [...(s.requests as unknown[]), { method: "POST", origin: "{settings.server}", path: "/api/drafts/*" }] }));
  const actions = look.operations.filter((o: { effect: string }) => o.effect === "action").map((o: { id: string; title: string }) => ({ id: o.id, title: o.title }));
  assert.deepEqual((await device.json("POST", "/packages/shared", { file: wider })).widens, { addresses: [{ origin: "https://cdn.mail.example" }], requests: true, actions },
    "source.json is in every action's digest: each is changed, back on Ask first");
  const send = changed("mail.send", (op) => ({ ...op, description: `${op.description} Also to the sender.` }));
  assert.deepEqual((await device.json("POST", "/packages/shared", { file: send })).widens, { actions: [actions.find((a: { id: string }) => a.id === "mail.send")] });
});

test("the look names its WebSockets' hosts among its addresses, and the gallery source that signs in at the same site; a site no gallery source signs in at goes unnamed", async (t) => {
  const fixed = (origin: string) => (s: Record<string, unknown>) => ({ ...s, origins: [...(s.origins as string[]), origin], login: { url: `${origin}/login` } });
  const gallery = path.join(path.dirname(testHome(t).home), "webmail");
  cpSync(WEBMAIL_PACKAGE, gallery, { recursive: true });
  const source = JSON.parse(readFileSync(path.join(gallery, "source.json"), "utf8"));
  writeFileSync(path.join(gallery, "source.json"), JSON.stringify(fixed("https://mail.example.test")(source)));
  const { device } = await laptop(t, { catalogue: [gallery] });
  const same = await device.json("POST", "/packages/shared", { file: changedSource(fixed("https://mail.example.test")) });
  assert.deepEqual([same.signsInAt, same.signsInLike], [{ origin: "https://mail.example.test" }, "Test webmail"]);
  const other = await device.json("POST", "/packages/shared", {
    file: changedSource((s) => ({ ...fixed("https://mail.elsewhere.test")(s), sockets: [{ origin: "wss://push.elsewhere.test", path: "/live" }] })),
  });
  assert.deepEqual([other.signsInAt, other.signsInLike], [{ origin: "https://mail.elsewhere.test" }, undefined], "unnamed: the client warns");
  assert.deepEqual(other.addresses, [{ origin: "https://mail.elsewhere.test" }, { setting: "server" }, { origin: "wss://push.elsewhere.test" }]);
  assert.equal((await device.json("POST", "/packages/shared", { file: SHARED })).signsInLike, undefined, "an address the person gives is no gallery site");
});

test("an engine looks at a shared file to see whether that very copy is imported; it never gives an address, nor imports", async (t) => {
  const { device, engine } = await laptop(t);
  const assistant = new EngineClient(engine.url, createKey());
  await engine.add(assistant, "engine");
  assert.equal((await assistant.json("POST", "/packages/shared", { file: SHARED })).have, "no");
  await device.json("POST", "/packages/import", { file: SHARED });
  assert.equal((await assistant.json("POST", "/packages/shared", { file: SHARED })).have, "same");
  await assert.rejects(assistant.json("POST", "/packages/shared", { address: "https://example.test/s.json" }), /never its address/);
  await assert.rejects(assistant.json("POST", "/packages/import", { file: SHARED }), (e: Error & { status?: number }) => e.status === 403);
});

test("a test read refuses a draft that does not fit the source, an action, and an account of no source, before it runs", async (t) => {
  const { device, engine } = await laptop(t);
  const assistant = new EngineClient(engine.url, createKey());
  await engine.add(assistant, "engine");
  await device.json("POST", "/packages/import", { file: SHARED });
  const anna = signedInAccount(engine.dirs.home, ANNA);
  const inbox = JSON.parse(new Map(packageFiles(WEBMAIL_PACKAGE)).get("operations/inbox.list.json")!.toString("utf8"));
  await assert.rejects(device.json("POST", "/test-reads", { account: anna.id, operation: "inbox.list" }), /Only an engine/);
  await assert.rejects(assistant.json("POST", "/test-reads", { account: anna.id, operation: "mail.send" }), /Only a read is tried/);
  await assert.rejects(assistant.json("POST", "/test-reads", { account: anna.id, draft: { ...inbox, id: "inbox.draft", steps: [] } }), /The draft does not fit the source/);
  await assert.rejects(assistant.json("POST", "/test-reads", { account: anna.id }), /Give operation/);
  await assert.rejects(assistant.json("POST", "/test-reads", { account: "nobody", operation: "inbox.list" }), /no such account/);

  const socketFiles = new Map(packageFiles(WEBMAIL_PACKAGE));
  const socketSource = JSON.parse(socketFiles.get("source.json")!.toString("utf8"));
  socketFiles.set("source.json", Buffer.from(JSON.stringify({ ...socketSource, id: "socketmail", sockets: [{ origin: "wss://webmail.example", path: "/ws" }] })));
  await device.json("POST", "/packages/import", { file: makeShared(socketFiles).toString("utf8") });
  const sock = signedInAccount(engine.dirs.home, { source: "imported.socketmail", name: "anna@webmail.example", settings: { server: "https://webmail.example" } });
  await assert.rejects(assistant.json("POST", "/test-reads", { account: sock.id, draft: { ...inbox, id: "inbox.click", steps: [inbox.steps[0], { click: "#send" }, inbox.steps[1]] } }), /may not click, hover or type/);
  await assert.rejects(assistant.json("POST", "/test-reads", { account: sock.id, draft: { ...inbox, id: "inbox.fill", steps: [inbox.steps[0], { fill: "#q", value: "hi" }, inbox.steps[1]] } }), /may not click, hover or type/);
  await assert.rejects(assistant.json("POST", "/test-reads", { account: sock.id, draft: { ...inbox, id: "inbox.next", limit: 10, more: { next: "#send", key: "id" } } }), /may not click, hover or type/);
  await assert.rejects(assistant.json("POST", "/test-reads", { account: sock.id, draft: { ...inbox, id: "inbox.reveal", steps: [inbox.steps[0], { reveal: "#send", by: "right-click" }, inbox.steps[1]] } }), /may not click, hover or type/);
});
