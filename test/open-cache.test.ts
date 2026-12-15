import assert from "node:assert/strict";
import { after, before, test, type TestContext } from "node:test";
import { locationforecast, startStandIn, type StandIn } from "../fixtures/open/standin.ts";
import { freshUntil, MAX_ENTRIES, MAX_STALE_MS, OpenCache } from "../src/open/cache.ts";
import { fetchOpen, type FetchAnswer, type FetchRequest, type KeptHeaders } from "../src/open/fetcher.ts";
import { openStore, type Store } from "../src/store.ts";
import { testHome } from "./support/home.ts";

const ORIGIN = "https://api.weather.test";
let standIn: StandIn;
let flaky = 0;
let busy = 0;

before(async () => {
  standIn = await startStandIn(["api.weather.test"], {
    "/forecast": locationforecast(),
    "/flaky": (_req, res) => void (flaky++ === 0 ? res.writeHead(503).end() : res.writeHead(200, { "cache-control": "max-age=60" }).end("[1]")),
    "/busy": (_req, res) => void (busy++ === 0 ? res.writeHead(429, { "retry-after": "120" }).end() : res.writeHead(200, { "cache-control": "max-age=0" }).end("[4]")),
    "/busy-other": (_req, res) => void res.writeHead(200, { "cache-control": "max-age=0" }).end("[5]"),
    "/nostore": (_req, res) => void res.writeHead(200, { "cache-control": "no-store", expires: new Date(Date.now() + 3_600_000).toUTCString() }).end("[2]"),
    "/etag": (req, res) => void (req.headers["if-none-match"] === '"v1"'
      ? res.writeHead(304, { etag: '"v1"', "cache-control": "max-age=0" }).end()
      : res.writeHead(200, { etag: '"v1"', "cache-control": "max-age=0" }).end("[3]")),
  });
});
after(() => standIn.close());

const ASK = { connection: "conn-1" };
function connections(db: Store, ...ids: string[]): Store {
  for (const id of ids.length ? ids : [ASK.connection]) {
    db.prepare("insert into accounts (id, source, name, settings, added_at, added_by) values (?, 'weather', ?, '{}', '', 'test') on conflict do nothing").run(id, id);
  }
  return db;
}
function store(t: TestContext, home = testHome(t).home): Store {
  const db = connections(openStore(home));
  t.after(() => db.close());
  return db;
}

const request = (pathname: string): FetchRequest => ({ url: `${ORIGIN}${pathname}`, origins: [ORIGIN], body: "json" });
const asked = (pathname: string) => standIn.seen.filter((s) => s.path === pathname);

test("an answer is kept until its Expires, then asked for with If-Modified-Since, and a 304 keeps it", async (t) => {
  const clock = { now: Date.now() };
  const cache = new OpenCache(store(t), () => clock.now);
  const fetch = (r: FetchRequest) => fetchOpen(r, standIn.options());
  const first = await cache.get("weather\nforecast", request("/forecast"), fetch, ASK);
  assert.ok(first.ok && !first.fromCache);
  clock.now += 29 * 60_000;
  const second = await cache.get("weather\nforecast", request("/forecast"), fetch, ASK);
  assert.ok(second.ok && second.fromCache);
  assert.equal(asked("/forecast").length, 1, "nothing is asked again before Expires");

  clock.now += 2 * 60_000;
  const third = await cache.get("weather\nforecast", request("/forecast"), fetch, ASK);
  assert.ok(third.ok && third.fromCache);
  assert.deepEqual(third.doc, first.ok && first.doc);
  const again = asked("/forecast");
  assert.equal(again.length, 2);
  assert.equal(again[1]!.headers["if-modified-since"], new Date(Date.parse(String(again[1]!.headers["if-modified-since"]))).toUTCString());
  const fourth = await cache.get("weather\nforecast", request("/forecast"), fetch, ASK);
  assert.ok(fourth.ok && fourth.fromCache);
  assert.equal(asked("/forecast").length, 2, "the 304's new Expires holds");
});

test("several askers of the same thing at once are one request", async (t) => {
  const cache = new OpenCache(store(t));
  let calls = 0;
  const fetch = (r: FetchRequest) => (calls++, fetchOpen(r, standIn.options()));
  const answers = await Promise.all(Array.from({ length: 5 }, () => cache.get("weather\nmany", request("/forecast"), fetch, ASK)));
  assert.equal(calls, 1);
  assert.ok(answers.every((a) => a.ok));
});

test("an error is never kept: the next asker asks again", async (t) => {
  const cache = new OpenCache(store(t));
  const fetch = (r: FetchRequest) => fetchOpen(r, standIn.options());
  const failed = await cache.get("x\nflaky", request("/flaky"), fetch, ASK);
  assert.ok(!failed.ok && failed.reason === "service-error");
  const ok = await cache.get("x\nflaky", request("/flaky"), fetch, ASK);
  assert.ok(ok.ok && !ok.fromCache);
  assert.equal(asked("/flaky").length, 2);
});

test("a 429 with Retry-After holds its origin until then: reads meanwhile fail without asking, then it asks again", async (t) => {
  const clock = { now: Date.now() };
  const cache = new OpenCache(store(t), () => clock.now);
  const fetch = (r: FetchRequest) => fetchOpen(r, standIn.options());
  const told = await cache.get("x\nbusy", request("/busy"), fetch, ASK);
  assert.ok(!told.ok && told.reason === "service-error");
  clock.now += 60_000;
  const held = await cache.get("x\nbusy", request("/busy"), fetch, ASK);
  assert.deepEqual(held, { ok: false, reason: "service-error", detail: "The service asked the engine to wait; it asks again in 1 minute." });
  const other = await cache.get("x\nbusy-other", request("/busy-other"), fetch, ASK);
  assert.ok(!other.ok, "another address of the same origin waits too");
  assert.equal(asked("/busy").length + asked("/busy-other").length, 1);
  clock.now += 61_000;
  const again = await cache.get("x\nbusy", request("/busy"), fetch, ASK);
  assert.ok(again.ok && !again.fromCache);
  assert.equal(asked("/busy").length, 2);
});

test("a Retry-After holds at most a day, and a read waiting its turn meanwhile does not ask", async (t) => {
  const clock = { now: Date.now() };
  const cache = new OpenCache(store(t), () => clock.now);
  let calls = 0;
  const fetch = async (): Promise<FetchAnswer> => (calls++, { ok: false, reason: "service-error", detail: "The service answered 503.", retryAfterMs: 30 * 24 * 3_600_000 });
  let release!: () => void;
  const turn = new Promise<void>((r) => (release = r));
  const first = cache.get("x\nday", request("/day"), fetch, ASK);
  const waiting = cache.get("x\nday2", request("/day2"), fetch, { ...ASK, before: () => turn });
  await first;
  release();
  assert.ok(!(await waiting).ok);
  assert.equal(calls, 1, "the read that waited its turn asked nothing");
  clock.now += 24 * 3_600_000 + 1;
  await cache.get("x\nday", request("/day"), fetch, ASK);
  assert.equal(calls, 2, "after a day it asks again");
});

test("of two waits asked for at once, the later holds", async (t) => {
  const clock = { now: Date.now() };
  const cache = new OpenCache(store(t), () => clock.now);
  let calls = 0;
  const told = (retryAfterMs: number) => async (): Promise<FetchAnswer> => (calls++, { ok: false, reason: "service-error", detail: "The service answered 429.", retryAfterMs });
  await Promise.all([cache.get("x\nlong", request("/long"), told(600_000), ASK), cache.get("x\nshort", request("/short"), told(60_000), ASK)]);
  clock.now += 120_000;
  assert.ok(!(await cache.get("x\nshort", request("/short"), told(60_000), ASK)).ok);
  assert.equal(calls, 2, "the shorter wait did not end the longer one");
});

test("no-store keeps nothing; an ETag is sent back as If-None-Match", async (t) => {
  const cache = new OpenCache(store(t));
  const fetch = (r: FetchRequest) => fetchOpen(r, standIn.options());
  await cache.get("x\nnostore", request("/nostore"), fetch, ASK);
  await cache.get("x\nnostore", request("/nostore"), fetch, ASK);
  assert.equal(asked("/nostore").length, 2, "no-store wins over Expires");
  const first = await cache.get("x\netag", request("/etag"), fetch, ASK);
  const second = await cache.get("x\netag", request("/etag"), fetch, ASK);
  assert.ok(first.ok && !first.fromCache && second.ok && second.fromCache);
  assert.equal(asked("/etag")[1]!.headers["if-none-match"], '"v1"');
});

test("a 304 updates what was kept and leaves the rest: no-cache stays, an Expires it leaves out stays", async (t) => {
  const clock = { now: Date.now() };
  const cache = new OpenCache(store(t), () => clock.now);
  const answers = [
    { ok: true as const, status: 200 as const, url: `${ORIGIN}/x`, bytes: 3, doc: [1], headers: { cacheControl: "no-cache", etag: '"a"' } },
    { ok: true as const, status: 304 as const, url: `${ORIGIN}/x`, headers: { etag: '"a"', expires: new Date(clock.now + 3_600_000).toUTCString() } },
    { ok: true as const, status: 304 as const, url: `${ORIGIN}/x`, headers: { etag: '"a"' } },
  ];
  const sent: FetchRequest[] = [];
  const fetch = async (r: FetchRequest) => (sent.push(r), answers[sent.length - 1]!);
  for (let i = 0; i < 3; i++) assert.ok((await cache.get("x\nkept", request("/x"), fetch, ASK)).ok);
  assert.equal(sent.length, 3, "no-cache from the first answer still holds after a 304 that says Expires");
  assert.equal(sent[2]!.ifNoneMatch, '"a"');
  const ages = [
    { ok: true as const, status: 200 as const, url: `${ORIGIN}/y`, bytes: 3, doc: [2], headers: { cacheControl: "max-age=60", etag: '"b"', age: "30" } },
    { ok: true as const, status: 304 as const, url: `${ORIGIN}/y`, headers: { etag: '"b"' } },
  ];
  let n = 0;
  const later = () => Promise.resolve(ages[n++]!);
  await cache.get("y", request("/y"), later, ASK);
  clock.now += 61_000;
  await cache.get("y", request("/y"), later, ASK);
  clock.now += 30_000;
  assert.ok((await cache.get("y", request("/y"), later, ASK)).ok);
  assert.equal(n, 2, "fresh again for the kept max-age, counted from the 304 and not with the first answer's Age");
});

test("how long an answer is fresh: max-age before Expires, less its Age; Expires on the service's own clock", () => {
  const now = 1_000_000_000_000;
  assert.equal(freshUntil({ cacheControl: "public, max-age=600", expires: new Date(now + 3_600_000).toUTCString() }, now), now + 600_000);
  assert.equal(freshUntil({ cacheControl: "max-age=600", age: "100" }, now), now + 500_000);
  assert.equal(freshUntil({ date: new Date(now).toUTCString(), expires: new Date(now + 1_800_000).toUTCString(), age: "3600" }, now), now - 1_800_000, "an Expires already past its Age is stale");
  const serviceNow = now - 3_600_000;
  assert.equal(freshUntil({ date: new Date(serviceNow).toUTCString(), expires: new Date(serviceNow + 1_800_000).toUTCString() }, now), now + 1_800_000);
  assert.equal(freshUntil({ expires: "0" }, now), now);
  assert.equal(freshUntil({ cacheControl: "no-cache, max-age=600" }, now), now);
  assert.equal(freshUntil({ cacheControl: "no-store" }, now), undefined);
  assert.equal(freshUntil({}, now), now, "without a word from the service or the source, asked again with its validators");
  assert.equal(freshUntil({ lastModified: "Mon, 23 Nov 2026 06:30:00 GMT", cacheControl: "public" }, now, 900_000), now + 900_000, "without a word from the service, the source's least time");
  assert.equal(freshUntil({ cacheControl: "max-age=0" }, now, 900_000), now, "a service that says ask again is asked again");
});

function answering(headers: KeptHeaders, doc: unknown = [1]) {
  const sent: FetchRequest[] = [];
  const fetch = async (r: FetchRequest): Promise<FetchAnswer> => (sent.push(r), { ok: true, status: 200, url: r.url, headers, doc, bytes: 3 });
  return { sent, fetch };
}

test("the cache is kept in the home: after a restart nothing is asked before Expires, and then with the kept validators", async (t) => {
  const { home } = testHome(t);
  const clock = { now: Date.now() };
  const fetch = (r: FetchRequest) => fetchOpen(r, standIn.options());
  const first = connections(openStore(home));
  const got = await new OpenCache(first, () => clock.now).get("weather\nrestart", request("/forecast"), fetch, ASK);
  assert.ok(got.ok && !got.fromCache);
  first.close();
  const before = asked("/forecast").length;

  const cache = new OpenCache(store(t, home), () => clock.now);
  clock.now += 20 * 60_000;
  const again = await cache.get("weather\nrestart", request("/forecast"), fetch, ASK);
  assert.ok(again.ok && again.fromCache);
  assert.deepEqual(again.doc, got.doc);
  assert.equal(asked("/forecast").length, before, "the first read after a restart asks nothing before Expires");
  clock.now += 11 * 60_000;
  assert.ok((await cache.get("weather\nrestart", request("/forecast"), fetch, ASK)).ok);
  const sent = asked("/forecast").slice(before);
  assert.equal(sent.length, 1);
  assert.ok(sent[0]!.headers["if-modified-since"], "Last-Modified survived the restart");
});

test("the cache holds at most its number of answers, the oldest going first, and none stale for over a week", async (t) => {
  const clock = { now: Date.now() };
  const db = store(t);
  const cache = new OpenCache(db, () => clock.now);
  const { sent, fetch } = answering({ cacheControl: "max-age=60" });
  const count = () => (db.prepare("select count(*) as n from open_cache").get() as { n: number }).n;
  for (let i = 0; i <= MAX_ENTRIES; i++) {
    clock.now += 1;
    await cache.get(`x\n${i}`, request(`/${i}`), fetch, ASK);
  }
  assert.equal(count(), MAX_ENTRIES);
  assert.equal(sent.length, MAX_ENTRIES + 1);
  await cache.get(`x\n${MAX_ENTRIES}`, request(`/${MAX_ENTRIES}`), fetch, ASK);
  assert.equal(sent.length, MAX_ENTRIES + 1, "the newest is kept");
  await cache.get("x\n0", request("/0"), fetch, ASK);
  assert.equal(sent.length, MAX_ENTRIES + 2, "the oldest went");

  clock.now += 60_000 + MAX_STALE_MS + 1;
  await cache.get("x\nlast", request("/last"), fetch, ASK);
  assert.equal(count(), 1, "answers stale for over a week went with the next write");
  assert.equal((db.prepare("select count(*) as n from open_cache_users").get() as { n: number }).n, 1, "and who read them");
});

test("a kept answer goes with the last connection that read it", async (t) => {
  const db = connections(store(t), "conn-2");
  const cache = new OpenCache(db);
  const { sent, fetch } = answering({ cacheControl: "max-age=600" });
  await cache.get("x\nshared", request("/shared"), fetch, { connection: "conn-1" });
  await cache.get("x\nshared", request("/shared"), fetch, { connection: "conn-2" });
  await cache.get("x\nown", request("/own"), fetch, { connection: "conn-1" });
  assert.equal(sent.length, 2);
  const keys = () => (db.prepare("select key from open_cache order by key").all() as Array<{ key: string }>).map((r) => r.key);
  db.prepare("delete from accounts where id = 'conn-1'").run();
  assert.deepEqual(keys(), ["x\nshared"], "the answer only conn-1 read went with it; the shared one stays for conn-2");
  db.prepare("delete from accounts where id = 'conn-2'").run();
  assert.deepEqual(keys(), []);
  assert.equal((db.prepare("select count(*) as n from open_cache_users").get() as { n: number }).n, 0);
});

test("an answer that arrives after its connection was removed is not kept", async (t) => {
  const db = store(t);
  const cache = new OpenCache(db);
  let answer!: () => void;
  const arrived = new Promise<void>((resolve) => (answer = resolve));
  const fetch = async (r: FetchRequest): Promise<FetchAnswer> => (await arrived, { ok: true, status: 200, url: r.url, headers: { cacheControl: "max-age=600" }, doc: [1], bytes: 3 });
  const got = cache.get("x\nlate", request("/late"), fetch, ASK);
  db.prepare("delete from accounts where id = ?").run(ASK.connection);
  answer();
  assert.ok((await got).ok, "the read still gets its answer");
  assert.equal((db.prepare("select count(*) as n from open_cache").get() as { n: number }).n, 0);
});

test("a late answer of a removed connection leaves what another connection reads", async (t) => {
  const db = connections(store(t), "conn-2");
  const cache = new OpenCache(db);
  const stale = answering({ cacheControl: "max-age=0" });
  await cache.get("x\nshared", request("/shared"), stale.fetch, { connection: "conn-2" });
  let answer!: () => void;
  const arrived = new Promise<void>((resolve) => (answer = resolve));
  const fetch = async (r: FetchRequest): Promise<FetchAnswer> => (await arrived, { ok: true, status: 200, url: r.url, headers: { cacheControl: "max-age=600" }, doc: [2], bytes: 3 });
  const got = cache.get("x\nshared", request("/shared"), fetch, ASK);
  db.prepare("delete from accounts where id = ?").run(ASK.connection);
  answer();
  await got;
  assert.deepEqual(db.prepare("select key, doc from open_cache").all().map((r) => ({ ...r })), [{ key: "x\nshared", doc: "[1]" }], "conn-2's answer stays");
  assert.deepEqual(db.prepare("select account from open_cache_users").all().map((r) => ({ ...r })), [{ account: "conn-2" }]);
});
