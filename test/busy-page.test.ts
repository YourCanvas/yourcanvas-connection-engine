import assert from "node:assert/strict";
import { test } from "node:test";
import { busyPage } from "../src/runner/read.ts";

test("a page's own answer: Retry-After counts only on a 429 or 503, as a number of seconds, zero too (owner, 10 December 2026)", () => {
  assert.deepEqual(busyPage(429, { "retry-after": "120" }), { reason: "rate-limited", waitMs: 120_000 });
  assert.deepEqual(busyPage(429, { "retry-after": "0" }), { reason: "rate-limited", waitMs: 0 });
  assert.deepEqual(busyPage(429, { "retry-after": "00" }), { reason: "rate-limited", waitMs: 0 });
  assert.deepEqual(busyPage(429, {}), { reason: "rate-limited", waitMs: 60_000 }, "a minute when the site gives no time");
  assert.deepEqual(busyPage(503, { "retry-after": "0" }), { reason: "rate-limited", waitMs: 0 });
  assert.deepEqual(busyPage(503, {}), { reason: "service-error" });
  for (const status of [500, 502, 504]) {
    assert.deepEqual(busyPage(status, { "retry-after": "0" }), { reason: "service-error" }, `${status}`);
    assert.deepEqual(busyPage(status, { "retry-after": "30" }), { reason: "service-error" }, `${status}`);
  }
  assert.equal(busyPage(503, { "cf-mitigated": "challenge" }), undefined, "a robot check is judged as one");
  assert.equal(busyPage(404, { "retry-after": "0" }), undefined);
});
