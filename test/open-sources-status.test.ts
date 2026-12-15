import assert from "node:assert/strict";
import { after, before, test, type TestContext } from "node:test";
import { readFixture, startStandIn, type StandIn } from "../fixtures/open/standin.ts";
import { createKey, EngineClient } from "../src/client/client.ts";
import { fetchOpen } from "../src/open/fetcher.ts";
import { testEngine } from "./support/engine.ts";
import { gallerySource } from "./support/gallery.ts";

let standIn: StandIn;
const STATUSPAGE = "status.example.test";
const INCIDENTIO = "incidents.example.test";
const answer = (kind: string) => (req: { headers: { host?: string } }, res: { writeHead: Function }) =>
  (res.writeHead(200, { "content-type": "application/json" }) as any).end(readFixture(`${req.headers.host?.startsWith(STATUSPAGE) ? "statuspage" : "incidentio"}-${kind}.json`));

before(async () => {
  standIn = await startStandIn([STATUSPAGE, INCIDENTIO], { "/api/v2/summary.json": answer("summary"), "/api/v2/incidents.json": answer("incidents") });
});
after(() => standIn.close());

async function page(t: TestContext, host: string) {
  const engine = await testEngine(t, { packages: [gallerySource("status-page")], fetcher: (request) => fetchOpen(request, standIn.options()) });
  const device = new EngineClient(engine.url, createKey());
  await engine.add(device);
  const connection = await device.json("POST", "/accounts", { source: "status-page", settings: { page: `https://${host}` } });
  const read = async (operation: string, input: Record<string, unknown> = {}) => {
    const before = standIn.seen.length;
    const got = await device.json("POST", "/tryouts", { account: connection.id, operation, input });
    assert.equal(got.result.outcome, "verified", JSON.stringify(got.result));
    return { output: got.result.output, asked: standIn.seen.slice(before).map((r) => `${r.headers.host?.replace(/:\d+$/, "")}${r.path}`) };
  };
  return { device, read };
}

test("a Statuspage page: its state in its own words, its incidents each with its own status and link", async (t) => {
  const { read } = await page(t, STATUSPAGE);
  const now = await read("status.now");
  assert.deepEqual(now.asked, [`${STATUSPAGE}/api/v2/summary.json`]);
  assert.deepEqual(now.output, { name: "Cloudflare Status", state: "minor", description: "Partially Degraded Service" });
  const recent = await read("incidents.list", { limit: 2 });
  assert.deepEqual(recent.asked, [`${STATUSPAGE}/api/v2/incidents.json`]);
  assert.deepEqual(recent.output.items[0], {
    id: "bo4qdywxb4v1", name: "Stream Subscription Update Issue", status: "resolved", impact: "minor",
    started: "2026-12-07T20:20:41.362Z", resolved: "2026-12-07T21:01:10.008Z", updated: recent.output.items[0].updated,
    latest: "This incident has been resolved.", link: "https://www.cloudflarestatus.com/incidents/bo4qdywxb4v1",
  });
  assert.equal(recent.output.items.length, 2);
});

test("an incident.io page answers alike: no incidents in its summary, no link or start of its own", async (t) => {
  const { read } = await page(t, INCIDENTIO);
  assert.deepEqual((await read("status.now")).output, { name: "OpenAI", state: "none", description: "All Systems Operational" });
  const [first] = (await read("incidents.list", { limit: 1 })).output.items;
  assert.deepEqual([first.status, first.impact, first.started, first.resolved, first.link], ["resolved", "none", "2026-12-04T19:10:39.000Z", "2026-12-07T17:38:05.000Z", null]);
  assert.match(first.latest, /^All affected services are operating normally again/);
});

test("the page is a whole origin: an address with a path is refused when it is added", async (t) => {
  const { device } = await page(t, STATUSPAGE);
  await assert.rejects(device.json("POST", "/accounts", { source: "status-page", settings: { page: `https://${STATUSPAGE}/` } }), /whole origin/);
});
