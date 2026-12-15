import assert from "node:assert/strict";
import path from "node:path";
import { after, before, test, type TestContext } from "node:test";
import { body, readFixture, startStandIn, type StandIn } from "../fixtures/open/standin.ts";
import { createKey, EngineClient } from "../src/client/client.ts";
import { fetchOpen } from "../src/open/fetcher.ts";
import { testEngine } from "./support/engine.ts";
import { gallerySource } from "./support/gallery.ts";

const ids = ["weather", "air-quality", "fuel-prices", "house-prices", "outages", "school-holidays", "earthquakes", "parliament"];
const packages = ids.map(gallerySource);
const LIANDER = "/v6W5HAVrpgSg3vts/ArcGIS/rest/services/IStoringen_Productie_V7/FeatureServer/0/query";
const json = (name: string, headers: Record<string, string> = {}) => body(readFixture(name), "application/json", headers);
let standIn: StandIn;

before(async () => {
  standIn = await startStandIn(
    ["api.met.no", "api.luchtmeetnet.nl", "datasets.cbs.nl", "services1.arcgis.com", "opendata.rijksoverheid.nl", "www.seismicportal.eu", "gegevensmagazijn.tweedekamer.nl"],
    {
      "/weatherapi/sunrise/3.0/sun": json("met-sunrise.json", { expires: new Date(Date.now() + 400_000).toUTCString() }),
      "/open_api/concentrations": json("luchtmeetnet-lki.json"),
      "/odata/v1/CBS/80416ned/Observations": json("cbs-euro95.json"),
      "/odata/v1/CBS/85773NED/Observations": json("cbs-house-price.json"),
      [LIANDER]: json("liander-outages.json", { "cache-control": "public, max-age=30, s-maxage=30" }),
      "/v1/infotypes/schoolholidays": json("rijksoverheid-schoolholidays.json", { "cache-control": "max-age=287" }),
      "/fdsnws/event/1/query": json("emsc-quakes.json", { "cache-control": "max-age=15" }),
      "/OData/v4/2.0/Besluit": json("tk-votes.json"),
      "/OData/v4/2.0/Activiteit": json("tk-agenda.json"),
    },
  );
});
after(() => standIn.close());

async function setup(t: TestContext) {
  const engine = await testEngine(t, { packages, fetcher: (request) => fetchOpen(request, standIn.options()) });
  const device = new EngineClient(engine.url, createKey());
  await engine.add(device);
  return device;
}

async function read(t: TestContext, source: string, operation: string, input: Record<string, unknown>) {
  const device = await setup(t);
  const connection = await device.json("POST", "/accounts", { source });
  const before = standIn.seen.length;
  const got = await device.json("POST", "/tryouts", { account: connection.id, operation, input });
  const asked = standIn.seen.slice(before);
  assert.equal(asked.length, 1, "one request to the service");
  assert.equal(got.result.outcome, "verified", JSON.stringify(got.result));
  assert.equal(got.test.outcome, "verified");
  const listed = (await device.json("GET", "/packages")).find((p: any) => p.id === source);
  const op = (await device.json("GET", "/operations")).find((o: any) => o.id === operation);
  return { output: got.result.output, asked: asked[0]!, listed, op, device, connection };
}

const noContact = (asked: StandIn["seen"][number]) =>
  assert.match(String(asked.headers["user-agent"]), /^yourcanvas-connection-engine\/\S+$/, "no contact: the service asks none");

test("daylight: sunrise and sunset today, from MET Norway's sunrise service under the weather source", async (t) => {
  const { output, asked, listed, op } = await read(t, "weather", "sun.today", { lat: 52.367891, lon: 4.904138 });
  assert.deepEqual(listed.operations, ["forecast.hours", "forecast.now", "sun.today"]);
  assert.equal(asked.path, "/weatherapi/sunrise/3.0/sun?lat=52.3678&lon=4.9041", "coordinates cut to four decimals; the service's day is today");
  assert.match(String(asked.headers["user-agent"]), /\(https:\/\/yourcanvas\.ai\)$/, "MET Norway asks for a contact");
  assert.match(op.sends, /coordinates, cut to four decimals, go to MET Norway's sunrise service/);
  assert.deepEqual(output, {
    sunrise: "2026-11-26T07:20:00.000Z", sunset: "2026-11-26T15:34:00.000Z", noon: "2026-11-26T11:27:00.000Z", noonElevation: 16.64,
  });
});

test("air quality: the index near you hour by hour, from Luchtmeetnet, coordinates cut to three decimals", async (t) => {
  const { output, asked, listed, op } = await read(t, "air-quality", "index.hours", { lat: 52.367891, lon: 4.904138, hours: 3 });
  assert.deepEqual(listed.credit, { text: "Air quality from Luchtmeetnet (www.luchtmeetnet.nl)", licence: "https://creativecommons.org/licenses/by-nd/4.0/" });
  assert.equal(asked.path, "/open_api/concentrations?formula=LKI&latitude=52.367&longitude=4.904");
  noContact(asked);
  assert.match(op.sends, /cut to three decimals/);
  assert.deepEqual(output.hours, [
    { at: "2026-11-26T17:00:00.000Z", index: 3.0899999141693115 },
    { at: "2026-11-26T18:00:00.000Z", index: 2.5999999046325684 },
    { at: "2026-11-26T19:00:00.000Z", index: 2.5999999046325684 },
  ]);
});

test("fuel prices: one fuel's national average per day from CBS, the fuel an input, filtered so the answer stays small", async (t) => {
  const { output, asked, listed, device, connection } = await read(t, "fuel-prices", "prices.days", { fuel: "A047220", days: 2 });
  assert.deepEqual(listed.operations, ["prices.days"]);
  assert.equal(listed.credit.text, "Fuel prices from CBS (Statistics Netherlands)");
  assert.deepEqual(listed.countries, ["NL"], "about the Netherlands only");
  assert.equal(asked.path, "/odata/v1/CBS/80416ned/Observations?%24filter=Measure+eq+%27A047220%27&%24orderby=Perioden+desc&%24top=31&%24select=Perioden%2CValue");
  noContact(asked);
  assert.deepEqual(output.days, [{ day: "2026-11-23", price: 2.104 }, { day: "2026-11-22", price: 2.114 }]);
  await device.json("POST", "/tryouts", { account: connection.id, operation: "prices.days", input: { fuel: "A019275" } });
  assert.match(standIn.seen.at(-1)!.path, /Measure\+eq\+%27A019275%27/, "diesel asks for its own measure");
  await device.json("POST", "/tryouts", { account: connection.id, operation: "prices.days", input: { fuel: "A027841" } });
  assert.match(standIn.seen.at(-1)!.path, /Measure\+eq\+%27A027841%27/, "LPG asks for its own measure");
  await assert.rejects(device.json("POST", "/tryouts", { account: connection.id, operation: "prices.days", input: { fuel: "A999999" } }), /does not fit/, "a measure that is not a fuel is refused");
});

test("house prices: the average sale price per month from CBS, months only", async (t) => {
  const { output, asked, device, connection } = await read(t, "house-prices", "price.months", { months: 2 });
  assert.equal(asked.path, "/odata/v1/CBS/85773NED/Observations?%24filter=Measure+eq+%27M001534%27+and+contains%28Perioden%2C%27MM%27%29&%24orderby=Perioden+desc&%24top=24&%24select=Perioden%2CValue");
  assert.deepEqual(output.months, [{ month: "2026-10", price: 508793 }, { month: "2026-09", price: 504658 }]);
  await device.json("POST", "/tryouts", { account: connection.id, operation: "change.months", input: { months: 1 } });
  assert.match(standIn.seen.at(-1)!.path, /Measure\+eq\+%27M005355%27/, "the change against a year before asks for its own measure");
});

test("power outages: Liander's outages and work touching a postcode area, the four digits sent and nothing else", async (t) => {
  const { output, asked, op, device, connection } = await read(t, "outages", "outages.list", { postcode: "7361", limit: 2 });
  assert.match(asked.path, /^\/v6W5HAVrpgSg3vts\/ArcGIS\/rest\/services\/IStoringen_Productie_V7\/FeatureServer\/0\/query\?where=STORING_GETROFFEN_POSTCODES\+LIKE\+%27%257361%25%27&/);
  assert.match(asked.path, /&returnGeometry=false&f=json$/);
  noContact(asked);
  assert.match(op.sends, /four digits of your postcode go to Liander's map service, hosted by Esri/);
  assert.deepEqual(output.outages[0], {
    number: 8538833, kind: "S", energy: "Elektriciteit", status: "monteur ter plaatse", cause: "Spontane storing",
    reported: "2026-11-26T17:27:00.000Z", expectedEnd: "2026-11-26T20:30:00.000Z", ended: null, customers: "< 50", places: "BEEKBERGEN",
    postcodes: "7361GG;7361GH;7361GJ;7361GM;7361GN",
  });
  assert.equal(output.outages.length, 2);
  for (const postcode of ["736", "07361", "7361AB", "0361", "7361' OR '1'='1"]) {
    await assert.rejects(device.json("POST", "/tryouts", { account: connection.id, operation: "outages.list", input: { postcode } }), /does not fit/, postcode);
  }
});

test("school holidays: every school year Rijksoverheid.nl has set, each holiday per region", async (t) => {
  const { output, asked, listed } = await read(t, "school-holidays", "holidays.list", {});
  assert.equal(listed.credit.licence, "https://creativecommons.org/publicdomain/zero/1.0/");
  assert.equal(asked.path, "/v1/infotypes/schoolholidays?output=json");
  noContact(asked);
  assert.equal(output.years.length, 6);
  const year = output.years[2];
  assert.equal(year.schoolyear, "2026-2027", "without the spaces the service writes around it");
  assert.equal(year.holidays[0].name, "Herfstvakantie");
  assert.equal(year.holidays[0].compulsory, "false");
  assert.deepEqual(year.holidays[0].regions[1], { region: "midden", start: "2026-10-17T00:00:00.000Z", end: "2026-10-25T22:59:00.000Z" });
});

test("earthquakes: the newest quakes around a place from the EMSC, its coordinates cut to two decimals, with its credit line", async (t) => {
  const { output, asked, listed, device, connection } = await read(t, "earthquakes", "quakes.list", { lat: 52.3676, lon: 4.9041, radius: 2, limit: 1 });
  assert.deepEqual(listed.credit, { text: "Credit: EMSC-CSEM SeismicPortal, https://www.seismicportal.eu", licence: "https://creativecommons.org/licenses/by/4.0/" });
  assert.equal(listed.countries, undefined, "about everywhere");
  assert.equal(asked.path, "/fdsnws/event/1/query?format=json&lat=52.36&lon=4.9&maxradius=2&orderby=time&limit=20");
  noContact(asked);
  assert.deepEqual(output.quakes, [{
    id: "20261108_0000310", at: "2026-11-08T16:00:07.400Z", magnitude: 0.7, magnitudeType: "ml", region: "GERMANY",
    latitude: 50.597, longitude: 6.82, depth: 5,
  }]);
  await device.json("POST", "/tryouts", { account: connection.id, operation: "quakes.list", input: { lat: -36.8485, lon: 174.7633, radius: 5, minMagnitude: 2.5 } });
  assert.match(standIn.seen.at(-1)!.path, /\?format=json&lat=-36\.84&lon=174\.76&maxradius=5&orderby=time&limit=20&minmag=2\.5$/);
});

test("Tweede Kamer: the newest votes with each party's vote, and the agenda from now on", async (t) => {
  const { output, asked, device, connection } = await read(t, "parliament", "votes.list", { limit: 1 });
  assert.match(asked.path, /^\/OData\/v4\/2\.0\/Besluit\?%24filter=Verwijderd\+eq\+false\+and\+Stemming%2Fany%28%29&%24orderby=GewijzigdOp\+desc&%24top=20&/);
  noContact(asked);
  const [vote] = output.votes;
  assert.equal(output.votes.length, 1);
  assert.deepEqual({ ...vote, parties: vote.parties.slice(0, 2) }, {
    decided: "2026-11-24T15:10:07.327Z", outcome: "Verworpen.", kind: "Stemmen - verworpen", how: "Met handopsteken",
    number: "2026Z25754", caseKind: "Motie",
    subject: "Motie van het lid Lammers over terrorisme- en extremismescreening van migranten onmiddellijk op orde brengen", // the space the Kamer writes after it is gone
    parties: [{ party: "50PLUS", vote: "Voor", seats: 2, mistake: false }, { party: "SP", vote: "Tegen", seats: 3, mistake: false }],
  });
  assert.equal(vote.parties.length, 17);

  const agenda = await device.json("POST", "/tryouts", { account: connection.id, operation: "agenda.list", input: { limit: 2 } });
  assert.equal(agenda.result.outcome, "verified");
  assert.match(standIn.seen.at(-1)!.path, /^\/OData\/v4\/2\.0\/Activiteit\?%24filter=Verwijderd\+eq\+false\+and\+%28Datum\+ge\+now%28%29\+or\+Eindtijd\+ge\+now%28%29%29&/);
  assert.deepEqual(agenda.result.output.activities[0], {
    kind: "Werkbezoek", subject: "Mexico", day: "2026-11-24T21:00:00.000Z", start: "2026-11-24T21:00:00.000Z", end: "2026-11-28T14:00:00.000Z",
    place: "Mexico", status: "Gepland", chamber: "Tweede Kamer", committee: "vaste commissie voor Buitenlandse Zaken", closed: true, number: "2026A07763",
  });
});
