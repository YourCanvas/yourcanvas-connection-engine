import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { startSearchConsole, type SearchConsoleSite } from "../../fixtures/search-console/server.ts";
import { siteHost } from "../support/lab.ts";
import { outputOf, socialSetup } from "../support/social.ts";

let sc: SearchConsoleSite;

before(async () => (sc = await startSearchConsole({ host: await siteHost() })));
after(() => sc.close());
beforeEach(() => sc.reset());

const setup = (t: Parameters<typeof socialSetup>[0]) => socialSetup(t, "search-console", sc.origin, "anna.dewit@gmail.com", "gsc");
const SITE = "https://www.bakkerijdevries.nl/";
const EMPTY = "sc-domain:nieuwewinkel.nl";

test("a property's clicks and impressions over 28 days, with each day for the trend", async (t) => {
  const s = await setup(t);
  assert.deepEqual(outputOf(await s.read("property.current")), { property: SITE }, "the property Search Console opens, in the form the reads take");
  const out = outputOf(await s.read("performance.get", { property: SITE, days: 28 }));
  const days = sc.state.properties[SITE]!.days.slice(0, 28);
  assert.equal(out.days.length, 28, "every day, the ones the report hides too");
  assert.equal(out.clicks, days.reduce((n, d) => n + d.clicks, 0), "the card's total, past its thousands separator");
  assert.equal(out.impressions, days.reduce((n, d) => n + d.impressions, 0));
  assert.equal(typeof out.ctr, "number");
  assert.deepEqual([out.days[0].date, out.days[27].date], ["2026-12-05", "2026-11-08"], "newest first, as dates");
  assert.equal(out.days[0].clicks, days[0]!.clicks);
  assert.ok(sc.state.seen.some((u) => u === `/search-console/performance/search-analytics?resource_id=${encodeURIComponent(SITE)}&num_of_days=28&breakdown=date&hl=en`), sc.state.seen.join("\n"));
  const none = outputOf(await s.read("performance.get", { property: EMPTY, days: 7 }));
  assert.deepEqual([none.clicks, none.impressions, none.days], [0, 0, []], "no data yet");
});

test("top queries and top pages, most clicks first, as many as asked; none is an empty list", async (t) => {
  const s = await setup(t);
  const queries = outputOf(await s.read("queries.list", { property: SITE, days: 90, limit: 3 })).items;
  assert.deepEqual(queries.map((q: any) => [q.query, q.clicks, q.impressions, q.position]), [
    ["oliebollen utrecht", 183, 2520, 2.1], ["bakkerij de vries", 132, 360, 1], ["appelflappen bestellen", 54, 1830, 5.4],
  ]);
  assert.equal(queries[0].ctr, 7.3);
  const pages = outputOf(await s.read("pages.list", { property: SITE, days: 7 })).items;
  assert.deepEqual(pages.map((p: any) => p.page), ["https://www.bakkerijdevries.nl/oliebollen/", "https://www.bakkerijdevries.nl/", "https://www.bakkerijdevries.nl/bestellen/", "https://www.bakkerijdevries.nl/kerst/stol/"]);
  assert.ok(sc.state.seen.some((u) => u.includes("num_of_days=7&breakdown=page&hl=en")), sc.state.seen.join("\n"));
  assert.deepEqual(outputOf(await s.read("queries.list", { property: EMPTY, days: 28 })).items, [], "no queries yet");
  assert.deepEqual(outputOf(await s.read("pages.list", { property: EMPTY, days: 28 })).items, [], "no pages yet");
});

test("why pages are not indexed, each reason with its pages, the eleventh too; none is an empty list", async (t) => {
  const s = await setup(t);
  const reasons = outputOf(await s.read("indexing.problems", { property: SITE })).items;
  assert.equal(reasons.length, 11);
  assert.deepEqual(reasons[0], { reason: "Not found (404)", source: "Website", validation: "Not Started", pages: 41 });
  assert.deepEqual(reasons[10], { reason: "Crawled - currently not indexed", source: "Google systems", validation: "Not Started", pages: 230 }, "a row past the first ten, hidden");
  assert.equal(reasons[1].validation, "Passed");
  assert.deepEqual(outputOf(await s.read("indexing.problems", { property: EMPTY })).items, [], "every page indexed");
});
