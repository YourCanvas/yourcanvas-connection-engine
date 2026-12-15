import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { FormatError, loadPackage } from "@yourcanvas/protocol/format";
import { withBrowser } from "../src/packages.ts";
import { address, cutDecimals, days } from "@yourcanvas/protocol/format/templates";
import { pick } from "@yourcanvas/protocol/format/pick";
import { gallerySource } from "./support/gallery.ts";

const root = path.resolve(import.meta.dirname, "..");
const weather = gallerySource("weather");
const feeds = gallerySource("feeds");
const webmail = path.join(root, "fixtures/catalogue/webmail");

type Json = any;
function edited(t: TestContext, from: string, edits: Record<string, (file: Json) => void>): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "yce-open-format-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(from, dir, { recursive: true });
  for (const [name, edit] of Object.entries(edits)) {
    const file = path.join(dir, name);
    const value = JSON.parse(readFileSync(file, "utf8"));
    edit(value);
    writeFileSync(file, JSON.stringify(value, null, 2));
  }
  return dir;
}

function refused(t: TestContext, from: string, edits: Record<string, (file: Json) => void>): FormatError {
  try {
    loadPackage(edited(t, from, edits));
  } catch (error) {
    if (error instanceof FormatError) return error;
    throw error;
  }
  assert.fail("the package was accepted");
}

const now = "operations/forecast.now.json";
const items = "operations/items.list.json";

test("the weather and feeds packages load as open sources", () => {
  const w = loadPackage(weather);
  assert.equal(w.kind, "open");
  assert.deepEqual(w.operations.map((o) => o.id), ["forecast.hours", "forecast.now", "sun.today"]);
  assert.ok(w.operations.every((o) => o.manifest.effect === "read" && o.manifest.sends.includes("api.met.no")));
  const f = loadPackage(feeds);
  assert.equal(f.kind, "open");
  assert.equal(f.settingsProblem({ feed: "https://news.example.test/feed.rss?lang=nl" }), undefined);
  assert.equal(loadPackage(webmail).kind, "signed-in");
});

test("MET Norway's contact is in one package field, and nowhere else in the repo's code", () => {
  const w = loadPackage(weather);
  assert.ok(w.kind === "open");
  assert.equal(w.source.contact, "https://yourcanvas.ai");
  assert.deepEqual(w.source.credit, { text: "Data from MET Norway", licence: "https://api.met.no/doc/License" });
  for (const file of ["src/open/fetcher.ts", "src/open/child.ts", "src/open/reads.ts", "src/open/fetcher-main.ts"]) {
    assert.doesNotMatch(readFileSync(path.join(root, file), "utf8"), /yourcanvas\.ai/, file);
  }
});

test("an open source has no sign-in, browser or actions: the engine refuses one where a browser would open", () => {
  assert.throws(() => withBrowser(loadPackage(weather)), /Weather is read here without an account: an open source/);
  assert.doesNotThrow(() => withBrowser(loadPackage(webmail)));
});

test("a feed is a whole https address the person gives; anything else is refused", () => {
  const f = loadPackage(feeds);
  for (const feed of ["http://news.example.test/feed.rss", "https://anna:geheim@news.example.test/feed", "https://news.example.test/feed#top", "feed.rss"]) {
    assert.match(f.settingsProblem({ feed }) ?? "", /whole https address/, String(feed));
  }
  assert.match(f.settingsProblem({}) ?? "", /settings do not fit/);
});

const broken: Array<[rule: string, what: string, from: string, edits: Record<string, (file: Json) => void>]> = [
  ["schema", "an open source with a plain-http origin", weather, { "source.json": (s) => (s.operationOrigins = ["http://api.met.no"]) }],
  ["schema", "an open source with an origin whose host ends in a dot", weather, { "source.json": (s) => (s.operationOrigins = ["https://api.met.no."]) }],
  ["schema", "an open source with a sign-in", weather, { "source.json": (s) => (s.login = { url: "https://api.met.no/" }) }],
  ["schema", "an open source with an action", weather, { [now]: (o) => (o.effect = "action") }],
  ["schema", "an open read without its sends", weather, { [now]: (o) => delete o.sends }],
  ["schema", "an open read that opens a page", weather, { [now]: (o) => (o.steps[0] = { goto: "/" }) }],
  ["schema", "an open read with a third step", weather, { [now]: (o) => o.steps.push({ fetch: "/x", body: "json" }) }],
  ["schema", "an open read's field with a css selector", weather, { [now]: (o) => (o.steps[1].extract.at = { css: "time" }) }],
  ["schema", "a credit without its licence", weather, { "source.json": (s) => (s.credit = { text: "Data from MET Norway" }) }],
  ["schema", "a contact that is no address", weather, { "source.json": (s) => (s.contact = "call us\r\nX-Evil: 1") }],
  ["schema", "decimals on a template that is no single input", weather, { [now]: (o) => (o.steps[0].query.lat = { value: "lat={input.lat}", decimals: 4 }) }],
  ["schema", "decimals on a field that is no number", weather, { [now]: (o) => (o.steps[1].extract.at.decimals = 2) }],
  ["fetch-on-origins", "a whole fetch address off the origins", weather, { [now]: (o) => (o.steps[0].fetch = "https://api.example.test/forecast") }],
  ["setting-whole-address", "a feed's address with a path after it", feeds, { [items]: (o) => (o.steps[0].fetch = "{settings.feed}/more") }],
  ["setting-whole-address", "a feed's address inside a query", feeds, { [items]: (o) => (o.steps[0].query = { u: "{settings.feed}" }) }],
  ["setting-whole-address", "a whole-address setting in a source with sign-in", webmail, {
    "source.json": (s) => (s.settings.properties.feed = { type: "string", format: "address" }),
  }],
  ["every-template-resolves", "an open read that names no input", weather, { [now]: (o) => (o.steps[0].query.lat.value = "{input.latitude}") }],
  ["returns-names-a-result", "returns that names nothing", weather, { [now]: (o) => (o.returns = "other") }],
  ["list-fields-on-a-list", "a limit on a read that is no list", weather, { [now]: (o) => (o.limit = 5) }],
  ["id-is-file-name", "an id that is not its file's name", weather, { [now]: (o) => (o.id = "forecast.later") }],
];

for (const [rule, what, from, edits] of broken) {
  test(`${rule}: ${what} is refused by name`, (t) => {
    assert.equal(refused(t, from, edits).rule, rule);
  });
}

test("a number is cut, not rounded, to its decimals, without trailing zeros", () => {
  assert.equal(cutDecimals(52.367891, 4), "52.3678");
  assert.equal(cutDecimals(52.3676, 4), "52.3676", "the decimal the person wrote stays");
  assert.equal(cutDecimals(4.89999999, 4), "4.8999");
  assert.equal(cutDecimals(-0.00001, 4), "0");
  assert.equal(cutDecimals(-33.92584, 4), "-33.9258");
  assert.equal(cutDecimals(5.1, 4), "5.1");
  assert.equal(cutDecimals(10, 4), "10");
});

test("a fetch address puts the cut coordinates in its query, and a feed's address as it is", () => {
  const w = loadPackage(weather);
  if (w.kind !== "open") throw new Error("expected open");
  const step = w.operations.find((o) => o.id === "forecast.now")!.manifest.steps[0] as Json;
  assert.equal(
    address({ goto: step.fetch, query: step.query }, { input: { lat: 52.367891, lon: 4.904138 }, settings: {} }, ["https://api.met.no"]),
    "https://api.met.no/weatherapi/locationforecast/2.0/compact?lat=52.3678&lon=4.9041",
  );
  const feed = "https://news.example.test/rss/stad.xml?lang=nl&x=a%20b";
  assert.equal(address({ goto: "{settings.feed}" }, { input: {}, settings: { feed } }, ["https://news.example.test"]), feed);
});

test("a number read from an answer may be cut to its decimals, as a number", () => {
  const fields = { lat: { path: "c.1", type: "number" as const, decimals: 4 }, lon: { path: "c.0", type: "number" as const, decimals: 4 }, n: { path: "n", type: "number" as const } };
  assert.deepEqual(pick(fields, { c: [4.8936041, 52.3727598], n: 1.23456 }, "https://x.test/", 1), { lat: 52.3727, lon: 4.8936, n: 1.23456 });
  assert.deepEqual(pick(fields, { c: ["-33.925839", 18], n: 0 }, "https://x.test/", 1), { lat: 18, lon: -33.9258, n: 0 });
});

test("a path may hold a colon, as SDMX-JSON keys its series (\"0:0:0:0:0\")", (t) => {
  const pkg = loadPackage(edited(t, weather, { [now]: (o) => (o.steps[1].extract.at = { path: "dataSets.0.series.0:0:0:0:0.observations.0.0", type: "number" }) }));
  if (pkg.kind !== "open") throw new Error("expected open");
  const field = (pkg.operations.find((o) => o.id === "forecast.now")!.manifest.steps[1] as Json).extract.at;
  assert.deepEqual(pick({ at: field }, { dataSets: [{ series: { "0:0:0:0:0": { observations: { "0": [1.0975, 0] } } } }] }, "https://x.test/", 1), { at: 1.0975 });
});

test("a text is read without the spaces around it", () => {
  const fields = { name: { path: "n", type: "text" as const }, as: { path: "n" } };
  assert.deepEqual(pick(fields, { n: " Herfstvakantie \n" }, "https://x.test/", 1), { name: "Herfstvakantie", as: " Herfstvakantie \n" }, "only a text field is trimmed");
});

test("a host is an address's host name without www., made whole against the answer's address; anything else is none", () => {
  const fields = { host: { path: "u", type: "host" as const, default: null } };
  for (const [given, host] of [["https://www.NOS.nl/artikel/1", "nos.nl"], ["http://news.ycombinator.com/item?id=1", "news.ycombinator.com"],
    ["/blog/post", "x.test"], ["https://wwwx.example.test/", "wwwx.example.test"], ["javascript:alert(1)", null], ["mailto:a@b.test", null], [42, null]] as const) {
    assert.deepEqual(pick(fields, { u: given }, "https://www.x.test/feed", 1), { host }, String(given));
  }
});

test("markup is read as plain text in paragraphs: no element of it, script or picture reaches the result", () => {
  const fields = { text: { path: "t", type: "markup" as const, default: "" } };
  const comment = `I&#x27;d say <i>no</i>.<p>See <a href="https:&#x2F;&#x2F;example.test" rel="nofollow">https:&#x2F;&#x2F;example.test</a><img src=x onerror=alert(1)><script>steal()</script>`;
  assert.deepEqual(pick(fields, { t: comment }, "https://x.test/", 1), { text: "I'd say no.\n\nSee https://example.test" });
  assert.deepEqual(pick(fields, { t: null }, "https://x.test/", 1), { text: "" }, "a deleted comment's null is its default");
  assert.deepEqual(pick(fields, { t: 7 }, "https://x.test/", 1), { text: "" }, "only a text is markup");
});

test("a date may be milliseconds since 1970, read as a moment in UTC", () => {
  const fields = { at: { path: "t", type: "date" as const, default: null } };
  assert.deepEqual(pick(fields, { t: 1795714020000 }, "https://x.test/", 1), { at: "2026-11-26T17:27:00.000Z" });
  assert.deepEqual(pick(fields, { t: 8.7e15 }, "https://x.test/", 1), { at: null }, "a number past the last date there is does not convert");
  assert.deepEqual(pick(fields, { t: "2026-11-26" }, "https://x.test/", 1), { at: "2026-11-26" }, "a date alone stays a date");
});

test("a date written without its dashes, as CBS writes a day (20261123), is a date", () => {
  const fields = { day: { path: "d", type: "date" as const, default: null } };
  assert.deepEqual(pick(fields, { d: "20261123" }, "https://x.test/", 1), { day: "2026-11-23" });
  assert.deepEqual(pick(fields, { d: "20261332" }, "https://x.test/", 1), { day: null }, "a day there is not does not convert");
});

test("a month is read as the year and the month, from 2026-10 or as CBS writes it (2026MM10)", () => {
  const fields = { month: { path: "m", type: "month" as const, default: null } };
  for (const [given, month] of [["2026MM10", "2026-10"], ["2026-10", "2026-10"], ["2026MM13", null], ["2026", null], ["2026-10-01", null], [202610, null]] as const) {
    assert.deepEqual(pick(fields, { m: given }, "https://x.test/", 1), { month }, String(given));
  }
});

test("a list may be read from an object: one row per property, its key and its value, in the answer's order", () => {
  const fields = { days: { path: "result", each: { day: { path: "key", type: "date" as const }, wh: { path: "value", type: "number" as const } } } };
  const answer = JSON.parse('{"result": {"2026-11-26": 33365, "2026-11-27": 12010}}');
  assert.deepEqual(pick(fields, answer, "https://x.test/", 500), { days: [{ day: "2026-11-26", wh: 33365 }, { day: "2026-11-27", wh: 12010 }] });
  assert.deepEqual(pick(fields, answer, "https://x.test/", 1), { days: [{ day: "2026-11-26", wh: 33365 }] }, "the read's limit holds");
  const rows = { rows: { path: "r", each: { key: { path: "key" }, value: { path: "value.0" } } } };
  assert.deepEqual(pick(rows, { r: { a: [1], b: [2] } }, "https://x.test/", 500), { rows: [{ key: "a", value: 1 }, { key: "b", value: 2 }] });
  assert.throws(() => pick(rows, { r: "text" }, "https://x.test/", 500), /rows has no value/, "a text is no list");
});

test("a fetch address may hold today's date, or one some days on, in the engine's time zone", () => {
  const at = Date.parse("2026-11-25T23:30:00Z");
  const step = { goto: "/feed/{days.0.year}/{days.0.month}/{days.0.day}", query: { from: "{days.0.start}", till: "{days.1.end}", on: "{days.7.date}" } };
  assert.equal(
    address(step, { input: {}, settings: {}, days: days(at, "Europe/Amsterdam") }, ["https://x.test"]),
    "https://x.test/feed/2026/11/26?from=2026-11-25T23%3A00%3A00.000Z&till=2026-11-27T22%3A59%3A59.999Z&on=2026-12-03",
  );
  assert.equal(
    address(step, { input: {}, settings: {}, days: days(at, "UTC") }, ["https://x.test"]),
    "https://x.test/feed/2026/11/25?from=2026-11-25T00%3A00%3A00.000Z&till=2026-11-26T23%3A59%3A59.999Z&on=2026-12-02",
  );
  const summer = days(Date.parse("2026-07-01T12:00:00Z"), "Europe/Amsterdam");
  assert.deepEqual(summer["0"], { date: "2026-07-01", year: "2026", month: "07", day: "01", start: "2026-06-30T22:00:00.000Z", end: "2026-07-01T21:59:59.999Z" });
});

const dated: Array<[rule: string, what: string, template: string]> = [
  ["every-template-resolves", "a day further than a week", "/feed/{days.8.date}"],
  ["every-template-resolves", "a day before today", "/feed/{days.-1.date}"],
  ["every-template-resolves", "a day written with a leading zero, which no day is called", "/feed/{days.00.date}"],
  ["every-template-resolves", "a form of a date there is not", "/feed/{days.0.week}"],
  ["every-template-resolves", "a day without its form", "/feed/{days.0}"],
];
for (const [rule, what, template] of dated) {
  test(`${rule}: ${what} in a fetch address is refused by name`, (t) => {
    assert.equal(refused(t, weather, { [now]: (o) => (o.steps[0].fetch = template) }).rule, rule);
  });
}

test("a date in a fetch address loads, in the address and in its query", (t) => {
  assert.doesNotThrow(() => loadPackage(edited(t, weather, { [now]: (o) => {
    o.steps[0].fetch = "/feed/{days.0.year}/{days.0.month}/{days.0.day}";
    o.steps[0].query.from = "{days.1.start}";
  } })));
});

test("a number divided (source format 7) is divided before its decimals, as a person writes the quotient: 4.6 by 10 is 0.46, not 0.45", () => {
  const fields = { cents: { path: "c", type: "number" as const, divide: 100, decimals: 2 }, ct: { path: "m", type: "number" as const, divide: 10, decimals: 2 }, kwh: { path: "m", type: "number" as const, divide: 1000, decimals: 4 } };
  assert.deepEqual(pick(fields, { c: 1959, m: 4.6 }, "https://x.test/", 1), { cents: 19.59, ct: 0.46, kwh: 0.0046 });
  assert.deepEqual(pick(fields, { c: "5999", m: -12.34 }, "https://x.test/", 1), { cents: 59.99, ct: -1.23, kwh: -0.0123 }, "a text number and a price below zero");
  assert.deepEqual(pick({ k: { path: "m", type: "number" as const, divide: 1000, decimals: 4 } }, { m: 4.1 }, "https://x.test/", 1), { k: 0.0041 });
});
