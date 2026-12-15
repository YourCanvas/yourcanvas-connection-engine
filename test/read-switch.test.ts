import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { createKey, EngineClient } from "../src/client/client.ts";
import { loadPackage } from "@yourcanvas/protocol/format";
import { signedInAccount } from "./support/accounts.ts";
import { nextEvent, WEBMAIL_PACKAGE } from "./support/actions.ts";
import { testEngine } from "./support/engine.ts";
import { gallerySource } from "./support/gallery.ts";

const FEEDS = gallerySource("feeds");
const ANNA = { source: "webmail", name: "anna@mail.test", settings: { server: "http://192.0.2.1:8080" } };
const NEWS = { source: "feeds", name: "Nieuws", settings: { feed: "https://news.example.test/feed.rss" } };
const webmailReads = loadPackage(WEBMAIL_PACKAGE).operations.filter((o) => o.manifest.effect === "read").map((o) => o.id);

async function laptop(t: TestContext) {
  const feed = { answer: { ok: true, status: 200, headers: {}, doc: { items: [] }, bytes: 12 } as Record<string, unknown> };
  const engine = await testEngine(t, { packages: [WEBMAIL_PACKAGE, FEEDS], fetcher: async (request) => ({ url: request.url, ...feed.answer }) as never });
  const device = new EngineClient(engine.url, createKey());
  await engine.add(device);
  const read = async (id: string) => (await device.json("GET", "/operations")).find((o: { id: string }) => o.id === id);
  return { engine, device, feed, read };
}

test("a new account has every read and action of its source on, untested or not run, a second account too; an action asks first", async (t) => {
  const { engine, device, read } = await laptop(t);
  const anna = signedInAccount(engine.dirs.home, ANNA);
  const bram = signedInAccount(engine.dirs.home, { ...ANNA, name: "bram@mail.test" });
  const operations = await device.json("GET", "/operations");
  for (const id of webmailReads) {
    const o = operations.find((o: { id: string }) => o.id === id);
    assert.deepEqual([o.on, o.test], [[anna.id, bram.id], {}], id);
  }
  const send = operations.find((o: { id: string }) => o.id === "mail.send");
  assert.deepEqual([send.on, send.free, send.last, "test" in send], [[anna.id, bram.id], [], {}, false]);
  assert.deepEqual(await device.json("PUT", `/accounts/${anna.id}/operations/mail.send`, { on: true }), { account: anna.id, operation: "mail.send", on: true, mode: "ask" });
  await assert.rejects(device.json("PUT", `/accounts/${anna.id}/operations/inbox.list`, { mode: "ask" }), /A read has no mode/);
  await assert.rejects(device.json("POST", "/tryouts", { account: anna.id, operation: "mail.send", input: {} }), /An action is tested by asking for it/);
  assert.deepEqual((await read("items.list")).on, [], "a source with no account has it on for nobody");
});

test("the person switches a read off and on for one account; every device is told, the log says it, and nothing else moves", async (t) => {
  const { engine, device, read } = await laptop(t);
  const anna = signedInAccount(engine.dirs.home, ANNA);
  const bram = signedInAccount(engine.dirs.home, { ...ANNA, name: "bram@mail.test" });
  const told = await nextEvent(t, device, "read switched");
  assert.deepEqual(await device.json("PUT", `/accounts/${anna.id}/operations/inbox.list`, { on: false }), { account: anna.id, operation: "inbox.list", on: false });
  assert.deepEqual(await told(), { account: anna.id, operation: "inbox.list", on: false });
  assert.deepEqual((await read("inbox.list")).on, [bram.id]);
  assert.deepEqual((await read("sent.list")).on, [anna.id, bram.id]);
  await device.json("PUT", `/accounts/${anna.id}/operations/inbox.list`, { on: false });
  await device.json("PUT", `/accounts/${anna.id}/operations/inbox.list`, { on: true });
  assert.deepEqual((await read("inbox.list")).on, [anna.id, bram.id]);
  const lines = (await device.json("GET", "/log")).filter((l: { event: string }) => l.event.startsWith("read switched"));
  assert.deepEqual(lines.map((l: { who: string; event: string; detail: { account: string } }) => [l.who, l.event, l.detail.account]), [
    [device.key.device, "read switched off", anna.id],
    [device.key.device, "read switched on", anna.id],
  ]);

  await assert.rejects(device.json("PUT", `/accounts/${anna.id}/operations/inbox.list`, { on: "yes" }), /on must be true or false/);
  await assert.rejects(device.json("PUT", `/accounts/${anna.id}/operations/inbox.list`, {}), /Give on, mode, or both/);
  await assert.rejects(device.json("PUT", `/accounts/${anna.id}/operations/nothing.list`, { on: true }), /no operation with this id/);
  await assert.rejects(device.json("PUT", "/accounts/nobody/operations/inbox.list", { on: true }), /"code":"no such account"/);
});

test("a test keeps how it went, failed ones with their reason, and never moves the switch", async (t) => {
  const { device, feed, read } = await laptop(t);
  const news = await device.json("POST", "/accounts", NEWS);
  await device.json("PUT", `/accounts/${news.id}/operations/items.list`, { on: false });

  const worked = await device.json("POST", "/tryouts", { account: news.id, operation: "items.list", input: {} });
  assert.equal(worked.result.outcome, "verified");
  assert.deepEqual(Object.keys(worked).sort(), ["result", "test"]);
  assert.deepEqual(worked.test, { at: worked.test.at, outcome: "verified" });
  let listed = await read("items.list");
  assert.deepEqual([listed.on, listed.test], [[], { [news.id]: worked.test }], "tested, and still off");

  const other = await device.json("POST", "/accounts", { ...NEWS, name: "Sport", settings: { feed: "https://news.example.test/sport.rss" } });
  feed.answer = { ok: false, reason: "unreachable", detail: "The service did not answer." };
  const failed = await device.json("POST", "/tryouts", { account: other.id, operation: "items.list", input: {} });
  assert.equal(failed.result.outcome, "failed");
  assert.deepEqual(failed.test, { at: failed.test.at, outcome: "failed", reason: failed.result.reason });
  listed = await read("items.list");
  assert.deepEqual([listed.on, listed.test], [[other.id], { [news.id]: worked.test, [other.id]: failed.test }], "failed, and still on");
  const tested = (await device.json("GET", "/log")).filter((l: { event: string }) => l.event === "read tested").map((l: { detail: { outcome: string } }) => l.detail.outcome);
  assert.deepEqual(tested, ["verified", "failed"]);
  await assert.rejects(device.json("GET", "/tryouts"), /There is no GET \/tryouts/);
});
