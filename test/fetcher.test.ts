import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { after, before, test } from "node:test";
import { body, locationforecast, PLAYED, readFixture, startStandIn, type StandIn } from "../fixtures/open/standin.ts";
import { checkedAnswer, fetchOpen, MAX_REDIRECTS, onInternet, retryAfterMs, userAgent, type FetchRequest } from "../src/open/fetcher.ts";
import { VERSION } from "../src/version.ts";

const MET = "https://api.weather.test";
const NEWS = "https://news.example.test";
let standIn: StandIn;

before(async () => {
  standIn = await startStandIn(["api.weather.test", "news.example.test", "other.example.test", "sub.news.example.test"], {
    "/weatherapi/locationforecast/2.0/compact": locationforecast(),
    "/feed.rss": body(readFixture("feed.rss"), "application/rss+xml", { "set-cookie": "tracking=1; Path=/" }),
    "/hop": (_req, res, url) => {
      const n = Number(url.searchParams.get("n"));
      res.writeHead(n > 0 ? 302 : 200, n > 0 ? { location: `/hop?n=${n - 1}`, "set-cookie": "hop=1" } : { "content-type": "application/json" }).end(n > 0 ? "" : '{"ok":true}');
    },
    "/away": (_req, res) => void res.writeHead(301, { location: "https://other.example.test/feed.rss" }).end(),
    "/plain": (_req, res) => void res.writeHead(302, { location: "http://news.example.test/feed.rss" }).end(),
    "/large": (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(`[${"1,".repeat(200_000)}1]`);
    },
    "/large-told": (_req, res) => void res.writeHead(200, { "content-length": String(10 * 1024 * 1024) }).end(),
    "/slow": () => {},
    "/gone": (_req, res) => void res.writeHead(500, { "content-type": "text/html" }).end("<h1>oops</h1>"),
    "/notjson": body("<html>hi</html>", "text/html"),
  });
});
after(() => standIn.close());

const weather: FetchRequest = { url: `${MET}/weatherapi/locationforecast/2.0/compact?lat=52.3676&lon=4.9041`, origins: [MET], body: "json", contact: "https://yourcanvas.ai" };
const feed = (pathname: string, origins = [NEWS]): FetchRequest => ({ url: `${NEWS}${pathname}`, origins, body: "feed" });
const lastSeen = () => standIn.seen.at(-1)!;

test("a fetch on the package's origin: GET over https, the honest User-Agent with the package's contact, no cookies", async () => {
  const options = standIn.options();
  const answer = await fetchOpen(weather, options);
  assert.ok(answer.ok && answer.status === 200);
  assert.equal((answer.doc as any).properties.timeseries[0].data.instant.details.air_temperature, 6.3);
  assert.ok(answer.headers.expires && answer.headers.lastModified);
  const seen = lastSeen();
  assert.equal(seen.method, "GET");
  assert.equal(seen.path, "/weatherapi/locationforecast/2.0/compact?lat=52.3676&lon=4.9041");
  assert.equal(seen.headers["user-agent"], `yourcanvas-connection-engine/${VERSION} (https://yourcanvas.ai)`);
  assert.equal(seen.headers.host, "api.weather.test");
  for (const h of ["cookie", "authorization", "referer", "origin"]) assert.equal(seen.headers[h], undefined, h);
  assert.equal(userAgent(), `yourcanvas-connection-engine/${VERSION}`);
});

test("the name is resolved once, and the connection goes to exactly the address that was checked", async () => {
  const options = standIn.options();
  const before = standIn.seen.length;
  assert.ok((await fetchOpen(weather, options)).ok);
  assert.equal(standIn.seen.length, before + 1, "the stand-in, reached only through connectTo, got the request");
  assert.deepEqual(options.looked, ["api.weather.test"]);
  assert.deepEqual(options.connected, [PLAYED]);
  const both = standIn.options({ lookup: async () => ["2a00:1450:4001:80b::200e", PLAYED] });
  assert.ok((await fetchOpen(weather, both)).ok);
  assert.deepEqual(both.connected, [PLAYED], "IPv4 first: the engine machine has no IPv6");
});

test("a name that resolves to a private or loopback address, or to this machine, is refused", async () => {
  for (const addresses of [["10.0.0.5"], ["192.168.1.1"], ["127.0.0.1"], ["169.254.169.254"], ["100.64.1.2"], ["::1"], ["fd00::1"],
    ["::ffff:127.0.0.1"], ["::ffff:7f00:1"], ["::ffff:192.168.1.1"], ["0.0.0.0"], [PLAYED, "10.1.2.3"]]) {
    const options = standIn.options({ lookup: async () => addresses });
    const answer = await fetchOpen(weather, options);
    assert.ok(!answer.ok && answer.reason === "refused-address", addresses.join(" "));
    assert.match(answer.detail, /not on the internet/);
    assert.deepEqual(options.connected, [], "no connection is made");
  }
});

test("only addresses on the internet count as such", () => {
  for (const ip of ["93.184.215.14", "8.8.8.8", "2a00:1450:4001:80b::200e", "::ffff:8.8.8.8"]) assert.equal(onInternet(ip, new Set()), true, ip);
  for (const ip of ["10.1.1.1", "172.16.0.1", "172.31.255.255", "192.168.0.1", "100.64.0.1", "127.0.0.1", "169.254.1.1", "0.0.0.0",
    "192.0.2.1", "198.51.100.1", "203.0.113.80", "198.18.0.1", "224.0.0.1", "255.255.255.255", "::", "::1", "fe80::1", "fc00::1",
    "fd12:3456::1", "ff02::1", "2001:db8::1", "2002:c0a8:101::1", "64:ff9b::a00:1", "::ffff:10.0.0.1", "::ffff:a00:1", "::127.0.0.1",
    "::ffff:0:7f00:1", "not an address"]) {
    assert.equal(onInternet(ip, new Set()), false, ip);
  }
  assert.equal(onInternet("93.184.215.14", new Set(["93.184.215.14"])), false, "this machine's own address");
});

test("http, another origin and a subdomain of the origin are refused before anything is asked", async () => {
  for (const [request, reason] of [
    [{ ...weather, url: "http://api.weather.test/weatherapi/locationforecast/2.0/compact" }, /only https/],
    [{ ...weather, url: "https://other.example.test/x" }, /not one of this source's addresses/],
    [feed("/feed.rss", ["https://example.test"]), /not one of this source's addresses/],
    [{ ...feed("/feed.rss"), url: "https://sub.news.example.test/feed.rss" }, /not one of this source's addresses/],
    [{ ...weather, url: "https://user:pw@api.weather.test/x" }, /user name or password/],
  ] as const) {
    const options = standIn.options();
    const answer = await fetchOpen(request, options);
    assert.ok(!answer.ok && answer.reason === "outside-origins");
    assert.match(answer.detail, reason);
    assert.deepEqual(options.looked, []);
  }
});

test("a redirect inside the origins is followed by hand and checked again, up to three", async () => {
  const options = standIn.options();
  const answer = await fetchOpen({ url: `${NEWS}/hop?n=${MAX_REDIRECTS}`, origins: [NEWS], body: "json" }, options);
  assert.ok(answer.ok && answer.status === 200);
  assert.equal(answer.url, `${NEWS}/hop?n=0`);
  assert.equal(options.looked.length, 4, "each hop's name is resolved and checked again");
  assert.ok(standIn.seen.slice(-4).every((s) => s.headers.cookie === undefined), "a cookie a hop sets is never sent");
  const fourth = await fetchOpen({ url: `${NEWS}/hop?n=${MAX_REDIRECTS + 1}`, origins: [NEWS], body: "json" }, standIn.options());
  assert.ok(!fourth.ok && fourth.reason === "too-many-redirects");
});

test("a redirect to another origin fails with that address, for the person to approve", async () => {
  const options = standIn.options();
  const answer = await fetchOpen(feed("/away"), options);
  assert.ok(!answer.ok && answer.reason === "moved");
  assert.match(answer.detail, /https:\/\/other\.example\.test\/feed\.rss/);
  assert.deepEqual(options.looked, ["news.example.test"], "the other origin is never asked");
  const plain = await fetchOpen(feed("/plain"), standIn.options());
  assert.ok(!plain.ok && plain.reason === "outside-origins");
});

test("a redirect into the home network is refused at its own hop", async () => {
  const answer = await fetchOpen({ url: `${NEWS}/hop?n=1`, origins: [NEWS], body: "json" }, standIn.options({
    lookup: (() => {
      let n = 0;
      return async () => (n++ === 0 ? [PLAYED] : ["192.168.1.10"]);
    })(),
  }));
  assert.ok(!answer.ok && answer.reason === "refused-address");
});

test("too large, too slow, an error page and no JSON fail with their reasons", async () => {
  const large = await fetchOpen({ url: `${NEWS}/large`, origins: [NEWS], body: "json" }, standIn.options({ maxBytes: 100_000 }));
  assert.ok(!large.ok && large.reason === "too-large");
  const told = await fetchOpen({ url: `${NEWS}/large-told`, origins: [NEWS], body: "json" }, standIn.options());
  assert.ok(!told.ok && told.reason === "too-large", "a length over the cap is refused before the body");
  const started = Date.now();
  const slow = await fetchOpen({ url: `${NEWS}/slow`, origins: [NEWS], body: "json" }, standIn.options({ timeoutMs: 300 }));
  assert.ok(!slow.ok && slow.reason === "too-slow");
  assert.ok(Date.now() - started < 2000);
  const gone = await fetchOpen({ url: `${NEWS}/gone`, origins: [NEWS], body: "json" }, standIn.options());
  assert.deepEqual(gone, { ok: false, reason: "service-error", detail: "The service answered 500." });
  const notJson = await fetchOpen({ url: `${NEWS}/notjson`, origins: [NEWS], body: "json" }, standIn.options());
  assert.ok(!notJson.ok && notJson.reason === "not-data");
  const notFeed = await fetchOpen(feed("/notjson"), standIn.options());
  assert.ok(!notFeed.ok && notFeed.reason === "not-data");
});

test("a 429 or 503 says how long its Retry-After asks to wait: seconds, or a date on the service's own clock", () => {
  const date = "Sun, 06 Dec 2026 10:00:00 GMT";
  assert.equal(retryAfterMs(429, { "retry-after": "120" }), 120_000);
  assert.equal(retryAfterMs(503, { "retry-after": "Sun, 06 Dec 2026 10:05:00 GMT", date }), 300_000);
  assert.equal(retryAfterMs(503, { "retry-after": "Sun, 06 Dec 2026 10:05:00 GMT" }, Date.parse(date) + 60_000), 240_000);
  for (const [status, value] of [[500, "120"], [429, "0"], [429, "-5"], [429, "soon"], [503, "Sun, 06 Dec 2026 09:00:00 GMT"]] as const) {
    assert.equal(retryAfterMs(status, { "retry-after": value, date }), undefined, `${status} ${value}`);
  }
});

test("a certificate that is not for the name is refused", async () => {
  const answer = await fetchOpen({ url: "https://elsewhere.example.test/feed.rss", origins: ["https://elsewhere.example.test"], body: "feed" },
    standIn.options({ lookup: async () => [PLAYED] }));
  assert.ok(!answer.ok && answer.reason === "unreachable");
  const untrusted = await fetchOpen(weather, standIn.options({ ca: undefined }));
  assert.ok(!untrusted.ok && untrusted.reason === "unreachable", "the stand-in's own certificate is trusted only when given");
});

test("the engine takes from the fetcher's program only an answer of the right shape", () => {
  assert.deepEqual(checkedAnswer({ ok: false, reason: "too-slow", detail: "x" }), { ok: false, reason: "too-slow", detail: "x" });
  assert.deepEqual(checkedAnswer({ ok: false, reason: "service-error", detail: "x", retryAfterMs: 5000 }), { ok: false, reason: "service-error", detail: "x", retryAfterMs: 5000 });
  for (const bad of [null, "x", { ok: true, status: 200, url: "u", headers: { cookie: "a" }, doc: 1, bytes: 1 }, { ok: false, reason: "pwned", detail: "x" },
    { ok: true, status: 201, url: "u", headers: {}, doc: 1, bytes: 1 }, { ok: false, reason: "too-slow", detail: "x".repeat(5000) },
    { ok: false, reason: "service-error", detail: "x", retryAfterMs: "5" }, { ok: false, reason: "service-error", detail: "x", retryAfterMs: -1 }]) {
    assert.deepEqual(checkedAnswer(bad), { ok: false, reason: "unreachable", detail: "The engine's fetcher gave an answer it does not take." });
  }
});

test("every number in the fetcher's answer is a real one: NaN, an infinity or a negative is refused", () => {
  const ok = { ok: true, status: 200, url: "u", headers: {}, doc: 1, bytes: 1 };
  const failed = { ok: false, reason: "service-error", detail: "x", retryAfterMs: 5000 };
  assert.equal(checkedAnswer(ok).ok, true);
  assert.equal("retryAfterMs" in checkedAnswer(failed), true);
  for (const n of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1]) {
    for (const bad of [{ ...ok, bytes: n }, { ...failed, retryAfterMs: n }]) {
      const got = checkedAnswer(bad);
      assert.equal(got.ok ? "taken" : got.reason, "unreachable", `${JSON.stringify(Object.keys(bad))} with ${n}`);
    }
  }
  assert.equal(checkedAnswer({ ...ok, bytes: 1.5 }).ok, false, "a byte count is a whole number");
});

test("the fetcher's own program refuses loopback and this machine with the system's resolver", async () => {
  const main = path.join(import.meta.dirname, "../src/open/fetcher-main.ts");
  const run = (request: FetchRequest) => new Promise<any>((resolve, reject) => {
    const child = spawn(process.execPath, [main], { stdio: ["pipe", "pipe", "inherit"] });
    let out = "";
    child.stdout.on("data", (c) => (out += c));
    child.on("close", () => resolve(JSON.parse(out)));
    child.on("error", reject);
    child.stdin.end(JSON.stringify(request));
  });
  const local = `https://localhost:${standIn.port}`;
  assert.equal((await run({ url: `${local}/feed.rss`, origins: [local], body: "feed" })).reason, "refused-address");
  const literal = `https://127.0.0.1:${standIn.port}`;
  assert.equal((await run({ url: `${literal}/feed.rss`, origins: [literal], body: "feed" })).reason, "refused-address");
  assert.equal(standIn.seen.filter((s) => s.path === "/feed.rss" && s.headers.host?.startsWith("localhost")).length, 0);
});
