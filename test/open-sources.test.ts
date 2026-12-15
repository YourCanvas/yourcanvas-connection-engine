import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import path from "node:path";
import { after, before, test, type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { body, locationforecast, readFixture, startStandIn, type StandIn } from "../fixtures/open/standin.ts";
import { createKey, EngineClient } from "../src/client/client.ts";
import { loadPackage } from "@yourcanvas/protocol/format";
import { fetchOpen } from "../src/open/fetcher.ts";
import { MIN_REFETCH_MS, OpenReads } from "../src/open/reads.ts";
import { READ_INTERVAL_MS } from "../src/accounts.ts";
import { openStore } from "../src/store.ts";
import { testEngine } from "./support/engine.ts";
import { testHome } from "./support/home.ts";
import { gallerySource } from "./support/gallery.ts";

const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);

const packages = ["weather", "feeds", "places"].map(gallerySource);
const FORECAST = "/weatherapi/locationforecast/2.0/compact";
let standIn: StandIn;

before(async () => {
  standIn = await startStandIn(["api.met.no", "photon.komoot.io", "news.example.test", "other.example.test"], {
    "/api": body(readFixture("photon-amsterdam.json"), "application/json"),
    [FORECAST]: locationforecast(),
    "/feed.rss": body(readFixture("feed.rss"), "application/rss+xml", { "cache-control": "max-age=300" }),
    "/img/markt.jpg": body(Buffer.from(JPEG), "image/jpeg"),
    "/away.rss": (_req, res) => void res.writeHead(301, { location: "https://other.example.test/feed.rss" }).end(),
  });
});
after(() => standIn.close());

async function setup(t: TestContext) {
  const engine = await testEngine(t, { packages, fetcher: (request) => fetchOpen(request, standIn.options()) });
  const device = new EngineClient(engine.url, createKey());
  await engine.add(device);
  return { engine, device };
}

function storeWith(t: TestContext, id: string) {
  const db = openStore(testHome(t).home);
  db.prepare("insert into accounts (id, source, name, settings, added_at, added_by) values (?, 'test', ?, '{}', '', 'test')").run(id, id);
  return db;
}

const tryOut = (device: EngineClient, account: string, operation: string, input: Record<string, unknown>) =>
  device.json("POST", "/tryouts", { account, operation, input });

test("weather: a connection without an account, tried out and switched on, reads MET Norway's forecast", async (t) => {
  const { device } = await setup(t);
  const listed = await device.json("GET", "/packages");
  assert.deepEqual(listed.find((p: any) => p.id === "weather"), {
    id: "weather", name: "Weather", kind: "open", category: "weather", credit: { text: "Data from MET Norway", licence: "https://api.met.no/doc/License" },
    settings: { type: "object", additionalProperties: false }, operations: ["forecast.hours", "forecast.now", "sun.today"],
  });
  const weather = await device.json("POST", "/accounts", { source: "weather" });
  assert.equal(weather.name, "Weather");
  await assert.rejects(device.json("POST", "/accounts", { source: "weather" }), /"code":"account exists"/);

  const before = standIn.seen.length;
  const now = await tryOut(device, weather.id, "forecast.now", { lat: 52.367891, lon: 4.904138 });
  assert.equal(now.test.outcome, "verified");
  assert.deepEqual(now.result, {
    outcome: "verified",
    output: {
      at: "2026-11-23T09:00:00.000Z", updated: "2026-11-23T08:41:12.000Z", temperature: 6.3, windSpeed: 5.8, windFrom: 231.4,
      humidity: 91.2, cloud: 87.5, symbol: "lightrain", rain: 0.4,
    },
  });
  const asked = standIn.seen.slice(before);
  assert.equal(asked.length, 1);
  assert.equal(asked[0]!.path, `${FORECAST}?lat=52.3678&lon=4.9041`, "coordinates cut to four decimals");
  assert.match(String(asked[0]!.headers["user-agent"]), /^yourcanvas-connection-engine\/\S+ \(https:\/\/yourcanvas\.ai\)$/);

  const hours = await tryOut(device, weather.id, "forecast.hours", { lat: 52.36789, lon: 4.90413, hours: 2 });
  assert.deepEqual(hours.result.output.hours, [
    { at: "2026-11-23T09:00:00.000Z", temperature: 6.3, windSpeed: 5.8, symbol: "lightrain", rain: 0.4 },
    { at: "2026-11-23T10:00:00.000Z", temperature: 6.8, windSpeed: 6.4, symbol: "rain", rain: 1.2 },
  ]);
  assert.equal(standIn.seen.length, before + 1);
  const all = await tryOut(device, weather.id, "forecast.hours", { lat: 52.36789, lon: 4.90413 });
  assert.deepEqual(all.result.output.hours.at(-1), { at: "2026-11-26T00:00:00.000Z", temperature: 2.4, windSpeed: 2.1, symbol: "clearsky_night", rain: 0 });

  const ops = await device.json("GET", "/operations");
  const op = ops.find((o: any) => o.id === "forecast.now");
  assert.match(op.sends, /coordinates, cut to four decimals, go to MET Norway/);
  assert.deepEqual(op.on, [weather.id], "on since the connection was added");
  assert.equal(op.test[weather.id].outcome, "verified");
  await assert.rejects(tryOut(device, weather.id, "forecast.now", { lat: 91, lon: 0 }), /does not fit/);
});

test("an open source has no sign-in, no view, no actions", async (t) => {
  const { device } = await setup(t);
  const weather = await device.json("POST", "/accounts", { source: "weather" });
  await assert.rejects(device.json("POST", `/accounts/${weather.id}/sign-in`), /read here without an account: an open source/);
  await assert.rejects(device.json("POST", "/sign-ins", { source: "weather" }), /read here without an account: an open source/);
  await assert.rejects(device.json("POST", "/actions", { account: weather.id, operation: "forecast.now", input: { lat: 1, lon: 1 } }), /This operation is a read/);
});

test("an assistant names the connection where it names an account: its token, its list of operations, run_read", async (t) => {
  const { engine, device } = await setup(t);
  const weather = await device.json("POST", "/accounts", { source: "weather" });
  for (const id of ["forecast.hours", "sun.today"]) await device.json("PUT", `/accounts/${weather.id}/operations/${id}`, { on: false });
  const { token } = await (await engine.assistant()).json("POST", "/tokens", { kind: "run", accounts: [weather.id] });
  const transport = new StreamableHTTPClientTransport(new URL(`${engine.url}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } });
  const client = new Client({ name: "test assistant", version: "0" });
  await client.connect(transport);
  t.after(() => client.close());
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    if (result.isError) throw new Error((result.content as Array<{ text: string }>)[0]!.text);
    return result.structuredContent as any;
  };
  const list = await call("list_operations");
  assert.deepEqual(list.accounts, [{ id: weather.id, source: "weather", name: "Weather" }]);
  assert.deepEqual(list.operations.map((o: any) => o.operation), ["forecast.now"], "only the read switched on");
  const read = await call("run_read", { account: weather.id, operation: "forecast.now", input: { lat: 52.37, lon: 4.9 } });
  assert.equal(read.outcome, "verified");
  assert.equal(read.output.temperature, 6.3);
  await assert.rejects(call("run_read", { account: weather.id, operation: "forecast.hours", input: { lat: 52.37, lon: 4.9 } }), /switched off for this account/);
  await assert.rejects(call("ask_action", { account: weather.id, operation: "forecast.now", input: { lat: 52.37, lon: 4.9 } }), /This operation is a read/);
  const log = await device.json("GET", "/log");
  const lines = log.filter((l: any) => l.event === "read" && l.detail.source === "weather");
  assert.ok(lines.length >= 1 && lines.every((l: any) => Object.keys(l.detail).sort().join() === "account,digest,operation,outcome,source"), "the log keeps no result or input");
});

test("feeds: each feed is a connection of its own, its address approved by the person; a read gives the newest items as plain text", async (t) => {
  const { device } = await setup(t);
  await assert.rejects(device.json("POST", "/accounts", { source: "feeds", settings: { feed: "http://news.example.test/feed.rss" } }), /whole https address/);
  const news = await device.json("POST", "/accounts", { source: "feeds", name: "Stadsnieuws", settings: { feed: "https://news.example.test/feed.rss" } });
  const got = await tryOut(device, news.id, "items.list", { limit: 2 });
  assert.equal(got.test.outcome, "verified");
  assert.deepEqual(got.result.output.items, [
    {
      title: "Markt verhuist tijdelijk naar het Vredenburg", published: "2026-11-23T06:30:00.000Z", link: "https://news.example.test/2026/11/markt",
      summary: "Vanaf zaterdag staat de markt drie weken op het Vredenburg & omgeving.", feed: "Stadsnieuws Utrecht", host: "news.example.test",
      author: "Anne de Wit", image: createHash("sha256").update(JPEG).digest("hex"), comments: null,
    },
    {
      title: "Nieuwe fietsenstalling bij het station open", published: "2026-11-22T15:05:00.000Z", link: "https://news.example.test/2026/11/fietsenstalling",
      summary: "Plek voor 4.000 fietsen.", feed: "Stadsnieuws Utrecht", host: "news.example.test", author: "Redactie Stadsnieuws", image: null, comments: 12,
    },
  ]);
  const seen = standIn.seen.filter((s) => s.path === "/feed.rss").at(-1)!;
  assert.match(String(seen.headers["user-agent"]), /^yourcanvas-connection-engine\/\S+$/, "no contact: the feeds source names none");

  const moved = await device.json("POST", "/accounts", { source: "feeds", settings: { feed: "https://news.example.test/away.rss" } });
  assert.equal(moved.name, "Feeds");
  const failed = await tryOut(device, moved.id, "items.list", {});
  assert.deepEqual(failed.test, { at: failed.test.at, outcome: "failed", reason: "moved" });
  assert.equal(failed.result.outcome, "failed");
  assert.equal(failed.result.reason, "moved");
  assert.match(failed.result.detail, /https:\/\/other\.example\.test\/feed\.rss/);
  assert.equal(standIn.seen.filter((s) => s.headers.host === "other.example.test").length, 0);
});

test("pacing holds per connection between the starts of two requests; an answer still fresh waits for nothing", async (t) => {
  const pkg = loadPackage(packages[1]!);
  assert.ok(pkg.kind === "open");
  const paced = { ...pkg, source: { ...pkg.source, pacing: { minIntervalMs: 300 } } };
  const starts: number[] = [];
  const reads = new OpenReads({
    db: storeWith(t, "feed-1"), timeZone: "UTC",
    fetcher: async (request) => (starts.push(Date.now()), {
      ok: true, status: 200, url: request.url, bytes: 2, doc: { items: [] },
      headers: { cacheControl: request.url.endsWith("fresh") ? "max-age=60" : "no-store" },
    }),
  });
  const target = (feed: string) => ({
    account: { id: "feed-1", source: "feeds", name: "Feeds", settings: { feed }, addedAt: "" },
    pkg: paced, operation: paced.operations[0]!,
  });
  await reads.read("test", target("https://news.example.test/a?fresh"), {});
  await reads.read("test", target("https://news.example.test/a?other"), {});
  assert.ok(starts[1]! - starts[0]! >= 290, `${starts[1]! - starts[0]!} ms between two requests`);
  const at = Date.now();
  assert.equal((await reads.read("test", target("https://news.example.test/a?fresh"), {})).outcome, "verified");
  assert.ok(Date.now() - at < 100, "the cache answered without waiting its turn");
  assert.equal(starts.length, 2);
});

test("a source without its own pace waits the engine's 1 second between reads; a person's own read goes at once (owner, 9 December 2026)", async (t) => {
  const pkg = loadPackage(packages[1]!);
  assert.ok(pkg.kind === "open");
  const { pacing: _, ...source } = pkg.source;
  const unpaced = { ...pkg, source };
  const starts: number[] = [];
  const reads = new OpenReads({
    db: storeWith(t, "feed-1"), timeZone: "UTC",
    fetcher: async (request) => (starts.push(Date.now()), { ok: true, status: 200, url: request.url, bytes: 2, doc: { items: [] }, headers: { cacheControl: "no-store" } }),
  });
  const target = (feed: string) => ({
    account: { id: "feed-1", source: "feeds", name: "Feeds", settings: { feed }, addedAt: "" },
    pkg: unpaced, operation: unpaced.operations[0]!,
  });
  await reads.read("task", target("https://news.example.test/a"), {});
  await reads.read("task", target("https://news.example.test/b"), {});
  assert.ok(starts[1]! - starts[0]! >= READ_INTERVAL_MS - 10, `${starts[1]! - starts[0]!} ms between two reads of a task`);
  await reads.read("laptop", target("https://news.example.test/c"), {}, true);
  assert.ok(starts[2]! - starts[1]! < 200, `${starts[2]! - starts[1]!} ms before the person's read`);
});

test("open.turn ends its pacing wait at once on abort and leaves the queue usable for the next turn", async (t) => {
  const { Stopped } = await import("../src/runner/profiles.ts");
  const reads = new OpenReads({
    db: storeWith(t, "feed-1"), timeZone: "UTC",
    fetcher: (async () => ({ ok: false, reason: "unreachable", detail: "" })) as never,
  });
  await reads.turn("c1", 5000, false);
  const abort = new AbortController();
  const since = Date.now();
  const waiting = reads.turn("c1", 5000, false, abort.signal);
  setTimeout(() => abort.abort(), 40);
  await assert.rejects(waiting, Stopped);
  assert.ok(Date.now() - since < 1000, `aborted promptly: ${Date.now() - since} ms`);
  await assert.rejects(reads.turn("c1", 5000, false, AbortSignal.abort()), Stopped);
  await reads.turn("c1", 0, false);
});

test("a feed without cache headers is asked again only after its source's least time between requests", async (t) => {
  const pkg = loadPackage(packages[1]!);
  assert.ok(pkg.kind === "open");
  assert.equal(pkg.source.pacing?.minRefetchMs, MIN_REFETCH_MS, "the feeds package states the engine's calm default");
  const clock = { now: Date.now() };
  let asked = 0;
  const reads = new OpenReads({
    db: storeWith(t, "feed-1"), now: () => clock.now, timeZone: "UTC",
    fetcher: async (request) => (asked++, { ok: true, status: 200, url: request.url, bytes: 2, doc: { items: [] }, headers: { lastModified: "Mon, 23 Nov 2026 06:30:00 GMT" } }),
  });
  const target = (source: typeof pkg.source) => ({
    account: { id: "feed-1", source: "feeds", name: "Feeds", settings: { feed: "https://news.example.test/plain.rss" }, addedAt: "" },
    pkg: { ...pkg, source }, operation: pkg.operations[0]!,
  });
  const read = (source = pkg.source) => reads.read("test", target(source), {});
  await read();
  clock.now += MIN_REFETCH_MS - 1000;
  await read();
  assert.equal(asked, 1, "not asked again within its least time");
  clock.now += 1000;
  await read();
  assert.equal(asked, 2);
  const { minRefetchMs: _, ...pacing } = pkg.source.pacing!;
  clock.now += 60_000;
  await read({ ...pkg.source, pacing });
  assert.equal(asked, 2, "without a word from the package, the engine's default holds");
});

test("a day in an address is the engine's today in its time zone; a new day is a new address, never an answer of the day before", async (t) => {
  const pkg = loadPackage(packages[0]!);
  assert.ok(pkg.kind === "open");
  const sun = pkg.operations.find((o) => o.id === "sun.today")!;
  const [fetch, extract] = sun.manifest.steps;
  const dated = { ...sun, manifest: { ...sun.manifest, steps: [{ ...fetch, query: { ...fetch.query, date: "{days.0.date}" } }, extract] as typeof sun.manifest.steps } };
  const clock = { now: Date.parse("2026-11-25T22:30:00Z") };
  const asked: string[] = [];
  const doc = JSON.parse(readFixture("met-sunrise.json"));
  const reads = new OpenReads({
    db: storeWith(t, "weather-1"), now: () => clock.now, timeZone: "Europe/Amsterdam",
    fetcher: async (request) => (asked.push(request.url), { ok: true, status: 200, url: request.url, bytes: 2, doc, headers: { cacheControl: "max-age=86400" } }),
  });
  const read = () => reads.read("test", { account: { id: "weather-1", source: "weather", name: "Weather", settings: {}, addedAt: "" }, pkg, operation: dated }, { lat: 52.37, lon: 4.9 });
  assert.equal((await read()).outcome, "verified");
  clock.now += 20 * 60_000;
  await read();
  assert.equal(asked.length, 1, "the same day, fresh: the cache answers");
  clock.now += 20 * 60_000;
  await read();
  assert.deepEqual(asked.map((u) => new URL(u).searchParams.get("date")), ["2026-11-25", "2026-11-26"], "23:10 in UTC is the next day in Amsterdam: asked again");
});

test("a fetch with its own time zone counts that zone's days, not the engine's (source format 10): Nord Pool's in CET from a home in New York", async (t) => {
  const pkg = loadPackage(packages[0]!);
  assert.ok(pkg.kind === "open");
  const sun = pkg.operations.find((o) => o.id === "sun.today")!;
  const [fetch, extract] = sun.manifest.steps;
  const dated = { ...sun, manifest: { ...sun.manifest, steps: [{ ...fetch, timeZone: "CET", query: { ...fetch.query, date: "{days.0.date}" } }, extract] as typeof sun.manifest.steps } };
  const asked: string[] = [];
  const doc = JSON.parse(readFixture("met-sunrise.json"));
  const reads = new OpenReads({
    db: storeWith(t, "weather-1"), now: () => Date.parse("2026-12-07T04:30:00Z"), timeZone: "America/New_York",
    fetcher: async (request) => (asked.push(request.url), { ok: true, status: 200, url: request.url, bytes: 2, doc, headers: { cacheControl: "max-age=86400" } }),
  });
  await reads.read("test", { account: { id: "weather-1", source: "weather", name: "Weather", settings: {}, addedAt: "" }, pkg, operation: dated }, { lat: 52.37, lon: 4.9 });
  assert.deepEqual(asked.map((u) => new URL(u).searchParams.get("date")), ["2026-12-07"]);
});

test("a read given the person's zone counts its days there, after the clock change, unless the fetch names its own; a calendar's window takes the same zone", async (t) => {
  const pkg = loadPackage(packages[0]!);
  assert.ok(pkg.kind === "open");
  const sun = pkg.operations.find((o) => o.id === "sun.today")!;
  const [fetch, extract] = sun.manifest.steps;
  const withFetch = (more: object) => ({ ...sun, manifest: { ...sun.manifest, steps: [{ ...fetch, query: { ...fetch.query, date: "{days.0.date}" }, ...more }, extract] as typeof sun.manifest.steps } });
  const asked: Array<{ date: string | null; window?: { today: string; timeZone: string } }> = [];
  const doc = JSON.parse(readFixture("met-sunrise.json"));
  const reads = new OpenReads({
    db: storeWith(t, "weather-1"), now: () => Date.parse("2026-10-25T23:30:00Z"), timeZone: "UTC",
    fetcher: async (request) => (asked.push({ date: new URL(request.url).searchParams.get("date"), ...(request.window ? { window: request.window } : {}) }), { ok: true, status: 200, url: request.url, bytes: 2, doc, headers: {} }),
  });
  const account = { id: "weather-1", source: "weather", name: "Weather", settings: {}, addedAt: "" };
  await reads.read("test", { account, pkg, operation: withFetch({}) }, { lat: 52.37, lon: 4.9 });
  await reads.read("test", { account, pkg, operation: withFetch({}) }, { lat: 52.37, lon: 4.9 }, false, "Europe/Amsterdam");
  await reads.read("test", { account, pkg, operation: withFetch({ timeZone: "America/New_York", body: "ics" }) }, { lat: 52.37, lon: 4.9 }, false, "Europe/Amsterdam");
  assert.deepEqual(asked, [
    { date: "2026-10-25" }, { date: "2026-10-26" },
    { date: "2026-10-25", window: { today: "2026-10-25", timeZone: "America/New_York" } },
  ]);
});

test("places: a name becomes at most five places with coordinates cut to four decimals, asked of Photon once per name", async (t) => {
  const { device } = await setup(t);
  const listed = await device.json("GET", "/packages");
  assert.deepEqual(listed.find((p: any) => p.id === "places"), {
    id: "places", name: "Places", kind: "open", category: "tools",
    credit: { text: "Places © OpenStreetMap contributors, found with Photon by komoot", licence: "https://www.openstreetmap.org/copyright" },
    settings: { type: "object", additionalProperties: false }, operations: ["place.lookup"],
  });
  const places = await device.json("POST", "/accounts", { source: "places" });
  const before = standIn.seen.length;
  const got = await tryOut(device, places.id, "place.lookup", { name: "Amsterdam" });
  assert.equal(got.test.outcome, "verified");
  assert.deepEqual(got.result.output.places, [
    { name: "Amsterdam", region: "Noord-Holland", country: "Nederland", latitude: 52.373, longitude: 4.8924 },
    { name: "Amsterdam", region: "New York", country: "United States", latitude: 42.9386, longitude: -74.1909 },
    { name: "Amsterdam", region: "Gert Sibande District Municipality", country: "South Africa", latitude: -26.6236, longitude: 30.6623 },
    { name: "Amsterdam Centraal", region: "Noord-Holland", country: "Nederland", latitude: 52.3788, longitude: 4.9002 },
    { name: "Amsterdamseweg", region: "Gelderland", country: "Nederland", latitude: 51.985, longitude: 5.87 },
  ]);
  const asked = standIn.seen.slice(before);
  assert.deepEqual(asked.map((a) => a.path), ["/api?q=Amsterdam&limit=5"], "without a language, each place's own name");
  assert.equal(asked[0]!.headers.host, "photon.komoot.io");
  assert.match(String(asked[0]!.headers["user-agent"]), /^yourcanvas-connection-engine\/\S+ \(https:\/\/yourcanvas\.ai\)$/);

  // The same name again asks nothing: Photon says nothing about freshness, and the source keeps an answer a day.
  await tryOut(device, places.id, "place.lookup", { name: "Amsterdam" });
  assert.equal(standIn.seen.length, before + 1);
  await tryOut(device, places.id, "place.lookup", { name: "Den Haag", language: "de" });
  assert.equal(standIn.seen.at(-1)!.path, "/api?q=Den+Haag&limit=5&lang=de");

  const op = (await device.json("GET", "/operations")).find((o: any) => o.id === "place.lookup");
  assert.match(op.sends, /The name you fill in goes to Photon by komoot \(photon\.komoot\.io\)/);

  const tested = (await device.json("GET", "/operations")).find((o: any) => o.id === "place.lookup").test;
  const looked = await device.json("POST", "/tryouts", { account: places.id, operation: "place.lookup", input: { name: "Utrecht" }, lookup: true });
  assert.deepEqual([looked.result.outcome, Object.keys(looked)], ["verified", ["result"]]);
  assert.deepEqual((await device.json("GET", "/operations")).find((o: any) => o.id === "place.lookup").test, tested);
  const log = (await device.json("GET", "/log")).filter((l: { event: string }) => l.event.startsWith("read "));
  assert.deepEqual(log.map((l: { event: string }) => l.event).slice(-2), ["read tested", "read looked up"]);
  assert.deepEqual(log.at(-1).detail, { account: places.id, operation: "place.lookup", outcome: "verified" });
  for (const input of [{ name: "" }, { name: "  " }, { name: "Utrecht", language: "nl" }, { name: "x".repeat(101) }, { name: "Utrecht", lat: 1 }]) {
    await assert.rejects(tryOut(device, places.id, "place.lookup", input), /does not fit/, JSON.stringify(input));
  }
});
