import assert from "node:assert/strict";
import { test } from "node:test";
import vm from "node:vm";
import { dateLabel } from "../fixtures/webmail/client.ts";
import { APP_JS } from "../fixtures/webmail/server.ts";

const now = Date.parse("2026-11-21T18:30:00Z");
const ams = "Europe/Amsterdam";

test("under an hour ago reads as minutes, the same in Dutch and English", () => {
  assert.equal(dateLabel("2026-11-21T18:25:00Z", now, "nl-NL", ams), "5m");
  assert.equal(dateLabel("2026-11-21T18:25:00Z", now, "en-US", ams), "5m");
  assert.equal(dateLabel("2026-11-21T17:31:00Z", now, "en", ams), "59m");
  assert.equal(dateLabel("2026-11-21T18:29:30Z", now, "en", ams), "1m");
});

test("earlier today reads as Today and the local time", () => {
  assert.equal(dateLabel("2026-11-21T15:02:00Z", now, "en-GB", ams), "Today 16:02");
  assert.equal(dateLabel("2026-11-21T15:02:00Z", now, "nl", ams), "Vandaag 16:02");
  assert.equal(dateLabel("2026-11-21T17:30:00Z", now, "en", ams), "Today 18:30");
});

test("an earlier day this year reads as weekday, day and month", () => {
  assert.equal(dateLabel("2026-11-20T10:00:00Z", now, "nl-NL", ams), "vr 20 nov");
  assert.equal(dateLabel("2026-11-20T10:00:00Z", now, "en-US", ams), "Fri 20 Nov");
  assert.equal(dateLabel("2026-03-03T10:00:00Z", now, "nl", ams), "di 3 mrt");
});

test("another year reads as day, month and year", () => {
  assert.equal(dateLabel("2025-03-03T10:00:00Z", now, "nl", ams), "3 mrt 2025");
  assert.equal(dateLabel("2025-09-30T10:00:00Z", now, "en", ams), "30 Sep 2025");
});

test("the day is the one in the browser's time zone", () => {
  assert.equal(dateLabel("2026-11-20T23:30:00Z", now, "en", ams), "Today 00:30");
  assert.equal(dateLabel("2026-11-20T23:30:00Z", now, "en", "UTC"), "Fri 20 Nov");
});

test("the page script is plain JavaScript a browser can run", () => {
  assert.doesNotThrow(() => new vm.Script(APP_JS));
  assert.match(APP_JS, /^function dateLabel\(/);
});
