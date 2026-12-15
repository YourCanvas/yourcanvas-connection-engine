import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import path from "node:path";
import { after, before, test, type TestContext } from "node:test";
import { body, readFixture, startStandIn, type StandIn } from "../fixtures/open/standin.ts";
import { createKey, EngineClient } from "../src/client/client.ts";
import { days } from "@yourcanvas/protocol/format/templates";
import { fetchOpen } from "../src/open/fetcher.ts";
import { testEngine } from "./support/engine.ts";
import { PNG } from "./support/pictures.ts";
import { gallerySource } from "./support/gallery.ts";

const ids = ["exchange-rates", "mortgage-rate", "wikipedia"];
const packages = ids.map(gallerySource);
const ZONE = "Europe/Amsterdam";
const json = (name: string, headers: Record<string, string> = {}) => body(readFixture(name), "application/json", headers);
let standIn: StandIn;
const FEATURED = new URL(JSON.parse(readFixture("wikipedia-featured.json")).tfa.thumbnail.source).pathname;
const THUMBS = (JSON.parse(readFixture("wikipedia-onthisday.json")).selected as any[]).slice(0, 2).map((e) => new URL(e.pages[0].thumbnail.source).pathname);

before(async () => {
  // Wikipedia's addresses name the day: today's and tomorrow's, so a test that runs over midnight finds its answer too.
  const wiki: Record<string, ReturnType<typeof json>> = {};
  for (const d of Object.values(days(Date.now(), ZONE)).slice(0, 2)) {
    wiki[`/api/rest_v1/feed/onthisday/selected/${d.month}/${d.day}`] = json("wikipedia-onthisday.json", { "cache-control": "s-maxage=300, max-age=60" });
    wiki[`/api/rest_v1/feed/featured/${d.year}/${d.month}/${d.day}`] = json("wikipedia-featured.json", { "cache-control": "s-maxage=300, max-age=60" });
  }
  standIn = await startStandIn(["data-api.ecb.europa.eu", "en.wikipedia.org", "thumb.wikimedia.org"], {
    [THUMBS[0]]: body(Buffer.from(PNG(7)), "image/png"),
    [THUMBS[1]]: body(Buffer.from("<svg/>"), "image/svg+xml"),
    [FEATURED]: body(Buffer.from(PNG(9)), "image/png"),
    "/service/data/EXR/D.USD.EUR.SP00.A": json("ecb-exr-usd.json", { "cache-control": "max-age=30" }),
    "/service/data/MIR/M.NL.B.A2C.A.R.A.2250.EUR.N": json("ecb-mir-nl.json", { "cache-control": "max-age=30" }),
    ...wiki,
  });
});
after(() => standIn.close());

async function setup(t: TestContext) {
  const engine = await testEngine(t, { packages, timeZone: ZONE, fetcher: (request) => fetchOpen(request, standIn.options()) });
  const device = new EngineClient(engine.url, createKey());
  await engine.add(device);
  engines.set(device, engine);
  return device;
}
const engines = new WeakMap<EngineClient, Awaited<ReturnType<typeof testEngine>>>();

async function read(t: TestContext, source: string, operation: string, input: Record<string, unknown>) {
  const device = await setup(t);
  const connection = await device.json("POST", "/accounts", { source });
  const before = standIn.seen.length;
  const today = days(Date.now(), ZONE);
  const got = await device.json("POST", "/tryouts", { account: connection.id, operation, input });
  const asked = standIn.seen.slice(before).filter((r) => r.headers.host !== "thumb.wikimedia.org");
  assert.equal(asked.length, 1, "one request to the service");
  assert.equal(got.result.outcome, "verified", JSON.stringify(got.result));
  const listed = (await device.json("GET", "/packages")).find((p: any) => p.id === source);
  const op = (await device.json("GET", "/operations")).find((o: any) => o.id === operation);
  return { output: got.result.output, asked: asked[0]!, listed, op, today, device, connection };
}

const noContact = (asked: StandIn["seen"][number]) =>
  assert.match(String(asked.headers["user-agent"]), /^yourcanvas-connection-engine\/\S+$/, "no contact: the service asks none");
const ECB = { text: "Source: ECB Data Portal (European Central Bank)", licence: "https://www.ecb.europa.eu/services/disclaimer/html/index.en.html" };

test("euro exchange rates: the euro against one currency, the ECB's reference rate of its latest day", async (t) => {
  const { output, asked, listed, op, device, connection } = await read(t, "exchange-rates", "rate.latest", { currency: "USD" });
  assert.deepEqual(listed.credit, ECB);
  assert.equal(asked.path, "/service/data/EXR/D.USD.EUR.SP00.A?lastNObservations=1&format=jsondata", "the series key read by its colons");
  noContact(asked);
  assert.match(op.sends, /currency you ask for goes to the European Central Bank/);
  assert.deepEqual(output, { currency: "USD", name: "US dollar", day: "2026-11-26", rate: 1.0975 });
  for (const currency of ["usd", "US", "USD/../X"]) {
    await assert.rejects(device.json("POST", "/tryouts", { account: connection.id, operation: "rate.latest", input: { currency } }), /does not fit/, currency);
  }
});

test("mortgage rate: the average rate on new mortgages in the country you pick, the ECB's latest month", async (t) => {
  const { output, asked, listed, device, connection } = await read(t, "mortgage-rate", "rate.latest", { country: "NL" });
  assert.deepEqual(listed.credit, ECB);
  assert.equal(asked.path, "/service/data/MIR/M.NL.B.A2C.A.R.A.2250.EUR.N?lastNObservations=1&format=jsondata");
  noContact(asked);
  assert.deepEqual(output, { month: "2026-09", rate: 3.9 });
  for (const country of ["nl", "GB", "NL.B"]) {
    await assert.rejects(device.json("POST", "/tryouts", { account: connection.id, operation: "rate.latest", input: { country } }), /does not fit/, country);
  }
});

test("Wikipedia: on this day, in English, with the contact its User-Agent rule asks", async (t) => {
  const { output, asked, listed, op, today } = await read(t, "wikipedia", "onthisday.list", { limit: 2 });
  assert.deepEqual(listed.credit, { text: "From Wikipedia, the free encyclopedia, under CC BY-SA 4.0", licence: "https://creativecommons.org/licenses/by-sa/4.0/" });
  assert.equal(asked.path, `/api/rest_v1/feed/onthisday/selected/${today["0"]!.month}/${today["0"]!.day}`);
  assert.match(String(asked.headers["user-agent"]), /^yourcanvas-connection-engine\/\S+ \(https:\/\/yourcanvas\.ai\)$/, "a contact, no person");
  assert.match(op.sends, /Today's date goes to Wikipedia/);
  assert.deepEqual(output.events[0], {
    year: 2011, text: "In a friendly-fire incident, a skirmish occurred between U.S.-led NATO forces and Pakistani security forces at two military checkposts along the Afghanistan–Pakistan border.",
    article: "Friendly fire", link: "https://en.wikipedia.org/wiki/Friendly_fire", picture: createHash("sha256").update(PNG(7)).digest("hex"),
  });
  assert.equal(output.events.length, 2);
});

test("Wikipedia: today's featured article, its title, description, opening, address and picture", async (t) => {
  const { output, asked, today } = await read(t, "wikipedia", "featured.today", {});
  const d = today["0"]!;
  assert.equal(asked.path, `/api/rest_v1/feed/featured/${d.year}/${d.month}/${d.day}`);
  assert.equal(output.title, "Tabancale language");
  assert.equal(output.description, "Extinct language of Peru and Ecuador");
  assert.equal(output.link, "https://en.wikipedia.org/wiki/Tabancale_language");
  assert.match(output.summary, /^Tabancale is an extinct language formerly spoken in the village of Aconipa/);
  assert.equal(output.image, createHash("sha256").update(PNG(9)).digest("hex"), "its picture, taken by the fetcher, as its id");
});

test("Wikipedia: each event's picture is taken by the fetcher from thumb.wikimedia.org, once a day, and a person's device gets it by its id", async (t) => {
  const { output, device, connection } = await read(t, "wikipedia", "onthisday.list", { limit: 2 });
  const id = createHash("sha256").update(PNG(7)).digest("hex");
  assert.deepEqual(output.events.map((e: any) => e.picture), [id, null], "what is no picture is null, and the read still verified");
  const thumbs = () => standIn.seen.filter((r) => r.headers.host === "thumb.wikimedia.org" && THUMBS.includes(r.path.split("?")[0]!));
  const before = thumbs().length;
  const again = await device.json("POST", "/tryouts", { account: connection.id, operation: "onthisday.list", input: { limit: 2 } });
  assert.equal(again.result.output.events[0].picture, id);
  assert.equal(thumbs().length, before + 1, "the picture's address is not asked again within a day; the one that was no picture is");
  assert.match(String(thumbs().at(-1)!.headers["user-agent"]), /\(https:\/\/yourcanvas\.ai\)$/);
  const got = await device.call("GET", `/pictures/${id}`);
  assert.equal(got.status, 200);
  assert.deepEqual([got.headers.get("content-type"), got.headers.get("x-content-type-options"), got.headers.get("cache-control")], ["image/png", "nosniff", "private, max-age=31536000, immutable"]);
  assert.deepEqual(new Uint8Array(await got.arrayBuffer()), PNG(7));
  assert.equal((await device.call("GET", `/pictures/${"0".repeat(64)}`)).status, 404);
  assert.equal((await device.call("GET", "/pictures/not-an-id")).status, 404);
  const assistant = await engines.get(device)!.assistant();
  assert.equal((await assistant.call("GET", `/pictures/${id}`)).status, 403, "the assistant engine never gets a picture");
});
