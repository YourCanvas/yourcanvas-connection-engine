import assert from "node:assert/strict";
import { after, before, test, type TestContext } from "node:test";
import { body, readFixture, startStandIn, type StandIn } from "../fixtures/open/standin.ts";
import { createKey, EngineClient } from "../src/client/client.ts";
import { fetchOpen } from "../src/open/fetcher.ts";
import { testEngine } from "./support/engine.ts";
import { gallerySource } from "./support/gallery.ts";

const json = (text: string) => body(text, "application/json");
const front = JSON.parse(readFixture("hn-front.json"));
const item = JSON.parse(readFixture("hn-item.json"));
const ASK = {
  ...front.hits[1], objectID: "50769999", title: "Ask HN: Which <b>tools</b> do you keep?", url: undefined,
  story_text: `I keep a <i>notebook</i>.<p>And you?<script>steal()</script><img src=x onerror=alert(1)> <a href="javascript:alert(2)">link</a>`,
};
let standIn: StandIn;

before(async () => {
  standIn = await startStandIn(["hn.algolia.com"], {
    "/api/v1/search": json(JSON.stringify({ ...front, hits: [...front.hits, ASK] })),
    [`/api/v1/items/${item.id}`]: json(readFixture("hn-item.json")),
  });
});
after(() => standIn.close());

async function setup(t: TestContext) {
  const engine = await testEngine(t, { packages: [gallerySource("hacker-news")], fetcher: (request) => fetchOpen(request, standIn.options()) });
  const device = new EngineClient(engine.url, createKey());
  await engine.add(device);
  const connection = await device.json("POST", "/accounts", { source: "hacker-news" });
  const tryOut = async (operation: string, input: Record<string, unknown>) => {
    const got = await device.json("POST", "/tryouts", { account: connection.id, operation, input });
    assert.equal(got.result.outcome, "verified", JSON.stringify(got.result));
    return got.result.output;
  };
  return { device, connection, tryOut };
}

test("Hacker News: the front page, each story with its points, comments, time, link and site; a story of text as plain text", async (t) => {
  const { device, connection, tryOut } = await setup(t);
  assert.equal(connection.name, "Hacker News");
  const listed = (await device.json("GET", "/packages")).find((p: any) => p.id === "hacker-news");
  assert.deepEqual([listed.kind, listed.category, listed.operations], ["open", "news", ["front.list", "item.open"]]);
  const before = standIn.seen.length;
  const { items } = await tryOut("front.list", { limit: 6 });
  const asked = standIn.seen.slice(before);
  assert.deepEqual(asked.map((r) => r.path), ["/api/v1/search?tags=front_page&hitsPerPage=30"]);
  assert.match(String(asked[0]!.headers["user-agent"]), /\(https:\/\/yourcanvas\.ai\)$/, "with the contact the package names");
  assert.equal(items.length, 6);
  assert.deepEqual(items[0], {
    id: "50762585", title: "Did AI rediscover a cryptographic attack NSA had known since 2015?", author: "cbeuw", points: 955, comments: 644,
    created: "2026-12-04T16:00:11.000Z", link: "https://an.dywa.ng/ecc.html", host: "an.dywa.ng", text: "",
  });
  assert.deepEqual(items.map((s: any) => s.host), ["an.dywa.ng", "echo.ls", "noemamag.com", "tornikeo.com", "cleanyour.tv", null], "without www., null without a link");
  assert.deepEqual([items[5].link, items[5].text], [null, "I keep a notebook.\n\nAnd you? link"], "no element, script or picture of the story's text");
  assert.equal((await tryOut("front.list", { limit: 2 })).items.length, 2);
});

test("Hacker News: a story opened with its comments, three levels deep, each comment's HTML as plain text", async (t) => {
  const { tryOut } = await setup(t);
  const story = await tryOut("item.open", { id: String(item.id) });
  const { comments, ...rest } = story;
  assert.deepEqual(rest, {
    id: "50762585", title: "Did AI rediscover a cryptographic attack NSA had known since 2015?", author: "cbeuw", points: 955,
    created: "2026-12-04T16:00:11.000Z", link: "https://an.dywa.ng/ecc.html", host: "an.dywa.ng", text: "",
  });
  assert.deepEqual(comments.map((c: any) => [c.id, c.author, c.replies.length]), [["50762914", "somewatson", 3], ["50762994", "ysleepy", 3], ["50763052", "tptacek", 15]]);
  assert.deepEqual(comments[0], {
    id: "50762914", author: "somewatson", created: "2026-12-04T16:23:49.000Z",
    text: "My mental model of an LLM is search.\n\nRediscovery fits quite well in that mental model.",
    replies: comments[0].replies,
  });
  const third = comments[0].replies[0].replies[0];
  assert.deepEqual(Object.keys(third).sort(), ["author", "created", "id", "text"], "the third level has no replies of its own");
  const all = JSON.stringify(story);
  assert.ok(!/<[a-z]|&#x27;|&quot;/i.test(all), "no tag or character reference is left in any text");
  assert.match(comments[1].replies[1].text, /^There is no "anti-hybrid push"\./, "references read as their characters");
  await assert.rejects(tryOut("item.open", { id: "1/../../search" }), /does not fit/);
});
