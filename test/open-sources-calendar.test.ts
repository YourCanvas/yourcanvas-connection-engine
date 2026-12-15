import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { body, readFixture, startStandIn, type StandIn } from "../fixtures/open/standin.ts";
import { createKey, EngineClient } from "../src/client/client.ts";
import { fetchOpen } from "../src/open/fetcher.ts";
import { testEngine } from "./support/engine.ts";
import { gallerySource } from "./support/gallery.ts";

const SECRET = "/owa/calendar/5f2b9c1e4d7a4f0e9b3c8a6d2e1f0a9b@outlook.com/8c7d6e5f4a3b2c1d0e9f8a7b6c5d4e3f19283746556473829/calendar.ics";
const ADDRESS = `https://outlook.live.com${SECRET}`;
let standIn: StandIn;

before(async () => {
  standIn = await startStandIn(["outlook.live.com"], {
    [SECRET]: body(readFixture("outlook.ics"), "text/calendar; charset=utf-8", { "cache-control": "private, max-age=3600" }),
    "/owa/calendar/not-a-calendar.ics": body("<html><body>Sign in</body></html>", "text/html"),
    "/owa/calendar/large.ics": body(readFixture("outlook.ics").replace("END:VCALENDAR", `X-PAD:${"x".repeat(3 * 1024 * 1024)}\r\nEND:VCALENDAR`), "text/calendar"),
  });
});
after(() => standIn.close());

test("an Outlook.com calendar by its secret address: today's events with a repeating one and one in New York right, the address never given back", async (t) => {
  let now = Date.parse("2026-12-08T10:00:00Z");
  const engine = await testEngine(t, { packages: [gallerySource("calendar")], timeZone: "Europe/Amsterdam", now: () => now, fetcher: (request) => fetchOpen(request, standIn.options()) });
  const device = new EngineClient(engine.url, createKey());
  await engine.add(device);
  const connection = await device.json("POST", "/accounts", { source: "calendar", name: "outlook.live.com", settings: { calendar: ADDRESS } });
  assert.deepEqual([connection.settings, connection.secret], [{}, ["calendar"]]);

  const got = await device.json("POST", "/tryouts", { account: connection.id, operation: "events.list", input: {} });
  assert.equal(got.result.outcome, "verified", JSON.stringify(got.result));
  const items = got.result.output.items;
  assert.deepEqual(items.slice(0, 2).map((e: any) => [e.title, e.start, e.end, e.allDay]), [
    ["Day off", "2026-12-08", "2026-12-08", true],
    ["Call with the New York office", "2026-12-08T16:00:00.000Z", "2026-12-08T16:30:00.000Z", false],
  ]);
  assert.deepEqual(items.find((e: any) => e.title === "Stand-up (later today)") && items.filter((e: any) => e.title.startsWith("Stand-up")).length, 9);
  assert.equal(items[1].organizer, "Marcus Bell");
  assert.equal(items[1].calendar, "Calendar");
  assert.equal(standIn.seen.at(-1)!.headers.accept, "text/calendar, text/plain;q=0.5");

  const asked = standIn.seen.length;
  await device.json("POST", "/tryouts", { account: connection.id, operation: "events.list", input: { limit: 3 } });
  assert.equal(standIn.seen.length, asked, "the same day's answer is kept");
  now += 24 * 3_600_000;
  const tomorrow = await device.json("POST", "/tryouts", { account: connection.id, operation: "events.list", input: { limit: 3 } });
  assert.equal(standIn.seen.length, asked + 1, "a new day reads the calendar again");
  assert.equal(tomorrow.result.output.items[0].start, "2026-12-10T11:00:00.000Z", "the cancelled lunch, nothing of yesterday");

  const all = JSON.stringify([got, tomorrow, await device.json("GET", "/accounts"), await device.json("GET", "/log")]);
  assert.doesNotMatch(all, /5f2b9c1e4d7a|calendar\.ics/);
  await assert.rejects(device.json("POST", "/accounts", { source: "calendar", name: "outlook.live.com", settings: { calendar: ADDRESS } }),
    new RegExp(`"code":"account exists","account":"${connection.id}"`), "the same calendar again names the connection that is there");
});

test("today is the person's: a calendar read on a token, or tried, with a time zone counts its days there; the engine's own zone without one", async (t) => {
  const now = Date.parse("2026-12-07T23:30:00Z");
  const engine = await testEngine(t, { packages: [gallerySource("calendar")], timeZone: "UTC", now: () => now, fetcher: (request) => fetchOpen(request, standIn.options()) });
  const device = new EngineClient(engine.url, createKey());
  await engine.add(device);
  const connection = await device.json("POST", "/accounts", { source: "calendar", name: "outlook.live.com", settings: { calendar: ADDRESS } });
  const first = (got: any) => [got.result.outcome, got.result.output?.items[0]?.title];
  const tried = (more: object = {}) => device.json("POST", "/tryouts", { account: connection.id, operation: "events.list", input: { limit: 3 }, ...more });
  assert.notEqual(first(await tried())[1], "Day off");
  assert.deepEqual(first(await tried({ timeZone: "Europe/Amsterdam" })), ["verified", "Day off"]);
  await assert.rejects(tried({ timeZone: "PST" }), (e: Error & { status?: number }) => e.status === 400 && /timeZone is an IANA time zone/.test(e.message));

  const assistant = await engine.assistant();
  await assert.rejects(assistant.json("POST", "/tokens", { kind: "run", accounts: [connection.id], timeZone: "+01:00" }), (e: Error & { status?: number }) => e.status === 400);
  const { token } = await assistant.json("POST", "/tokens", { kind: "run", accounts: [connection.id], timeZone: "Europe/Amsterdam" });
  const client = new Client({ name: "test assistant", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${engine.url}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  t.after(() => client.close());
  const read = await client.callTool({ name: "run_read", arguments: { account: connection.id, operation: "events.list", input: { limit: 3 } } });
  assert.equal((read.structuredContent as any).output.items[0].title, "Day off");
});

test("what is no calendar fails as not data, and a calendar may be larger than other answers, up to 8 MB", async () => {
  const at = (pathname: string) => fetchOpen({ url: `https://outlook.live.com${pathname}`, origins: ["https://outlook.live.com"], body: "ics", window: { today: "2026-12-08", timeZone: "Europe/Amsterdam" } }, standIn.options());
  const html = await at("/owa/calendar/not-a-calendar.ics");
  assert.deepEqual(!html.ok && [html.reason, html.detail], ["not-data", "The answer is not an iCalendar file."]);
  const large = await at("/owa/calendar/large.ics");
  assert.ok(large.ok && large.status === 200 && (large.doc as { events: unknown[] }).events.length > 0, JSON.stringify(large).slice(0, 300));
  const json = await fetchOpen({ url: `https://outlook.live.com/owa/calendar/large.ics`, origins: ["https://outlook.live.com"], body: "json" }, standIn.options());
  assert.equal(!json.ok && json.reason, "too-large");
});
