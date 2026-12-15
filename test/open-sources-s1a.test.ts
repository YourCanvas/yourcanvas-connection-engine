import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import { days } from "@yourcanvas/protocol/format/templates";
import { body, readFixture, startStandIn, type StandIn } from "../fixtures/open/standin.ts";
import { createKey, EngineClient } from "../src/client/client.ts";
import { fetchOpen } from "../src/open/fetcher.ts";
import { testEngine } from "./support/engine.ts";
import { PNG } from "./support/pictures.ts";
import { gallerySource } from "./support/gallery.ts";

const ZONE = "Europe/Amsterdam";
const PICTURES = new Set(["i1.ytimg.com", "i2.ytimg.com", "i4.ytimg.com", "shared.akamai.steamstatic.com", "clan.akamai.steamstatic.com", "cdn.bsky.app"]);
const json = (name: string) => body(readFixture(name), "application/json");
/** The channel's page: large, its feed link after a megabyte, as YouTube's is. */
const PAGE = `<!doctype html><html><head><title>YouTube</title></head><body>${"<div>x</div>".repeat(90_000)}<link rel="alternate" type="application/rss+xml" title="RSS" href="https://www.youtube.com/feeds/videos.xml?channel_id=UCBR8-60-B28hp2BmDPdntcQ"></body></html>`;
const pic = (n: number) => createHash("sha256").update(PNG(n)).digest("hex");
let standIn: StandIn;

before(async () => {
  standIn = await startStandIn(["www.youtube.com", "i1.ytimg.com", "i2.ytimg.com", "i4.ytimg.com", "store.steampowered.com", "api.steampowered.com", "shared.akamai.steamstatic.com",
    "public.api.bsky.app", "api.bsky.app", "cdn.bsky.app", "dataportal-api.nordpoolgroup.com"], {
    "/%40YouTube": body(PAGE, "text/html; charset=utf-8", { "cache-control": "no-cache, no-store" }),
    "/%40nobody": (_req, res) => void res.writeHead(404, { "content-type": "text/html" }).end("<html>404</html>"),
    "/feeds/videos.xml": body(readFixture("youtube-feed.xml"), "text/xml; charset=UTF-8", { "cache-control": "public, max-age=900" }),
    "/vi/lMQ9JW-MGCk/hqdefault.jpg": body(Buffer.from(PNG(1)), "image/jpeg"),
    "/api/featuredcategories": json("steam-featured.json"),
    "/api/appdetails": json("steam-appdetails.json"),
    "/ISteamUserStats/GetNumberOfCurrentPlayers/v1/": json("steam-players.json"),
    "/IWishlistService/GetWishlistSortedFiltered/v1/": json("steam-wishlist.json"),
    "/feeds/news/app/413150/": body(readFixture("steam-news.rss"), "text/xml; charset=UTF-8"),
    "/xrpc/app.bsky.feed.getAuthorFeed": json("bluesky-author.json"),
    "/xrpc/app.bsky.feed.searchPosts": json("bluesky-search.json"),
    "/xrpc/app.bsky.feed.getPostThread": json("bluesky-thread.json"),
    "/xrpc/app.bsky.actor.getProfile": json("bluesky-profile.json"),
    "/api/DayAheadPriceIndices": json("nordpool-nl.json"),
  });
});
after(() => standIn.close());

async function read(t: TestContext, source: string, operation: string, input: Record<string, unknown>) {
  const engine = await testEngine(t, { packages: [gallerySource(source)], timeZone: ZONE, fetcher: (request) => fetchOpen(request, standIn.options()) });
  const device = new EngineClient(engine.url, createKey());
  await engine.add(device);
  const connection = await device.json("POST", "/accounts", { source });
  const before = standIn.seen.length;
  const got = await device.json("POST", "/tryouts", { account: connection.id, operation, input });
  const asked = standIn.seen.slice(before).filter((r) => !PICTURES.has(String(r.headers.host)));
  const listed = (await device.json("GET", "/packages")).find((p: any) => p.id === source);
  return { result: got.result, output: got.result.output, asked: asked.map((r) => `${r.headers.host}${r.path}`), listed, device, connection };
}

test("YouTube: a channel's newest videos by its handle, through the feed its page names; Shorts by their link", async (t) => {
  const { result, output, asked, listed } = await read(t, "youtube", "channel.videos", { channel: "@YouTube", limit: 3 });
  assert.equal(result.outcome, "verified", JSON.stringify(result));
  assert.deepEqual([listed.kind, listed.category], ["open", "media"]);
  assert.deepEqual(asked, ["www.youtube.com/%40YouTube?ucbcb=1", "www.youtube.com/feeds/videos.xml?channel_id=UCBR8-60-B28hp2BmDPdntcQ"]);
  assert.deepEqual(output.items[0], {
    id: "yt:video:lMQ9JW-MGCk", title: "Een kort filmpje over de winter", published: "2026-12-06T02:00:20.000Z",
    link: "https://www.youtube.com/shorts/lMQ9JW-MGCk", channel: "YouTube", thumbnail: pic(1),
  });
  assert.deepEqual(output.items.map((v: any) => [v.link.includes("/shorts/"), v.thumbnail === null]), [[true, false], [true, true], [false, true]], "a thumbnail the service does not give is null");
});

test("YouTube: the same channel by its id reads its feed straight; a handle YouTube does not know, or one that is no handle, is not read", async (t) => {
  const byId = await read(t, "youtube", "channel-id.videos", { channel: "UCBR8-60-B28hp2BmDPdntcQ", limit: 2 });
  assert.deepEqual(byId.asked, ["www.youtube.com/feeds/videos.xml?channel_id=UCBR8-60-B28hp2BmDPdntcQ"]);
  assert.equal(byId.output.items.length, 2);
  const none = await read(t, "youtube", "channel.videos", { channel: "@nobody" });
  assert.deepEqual([none.result.outcome, none.result.reason], ["failed", "service-error"]);
  const other = await none.device.json("POST", "/tryouts", { account: none.connection.id, operation: "channel.videos", input: { channel: "@ヒカキン_ñandú" } });
  assert.deepEqual([other.result.outcome, other.result.reason], ["failed", "service-error"], "a handle in another script is asked for, encoded");
  assert.equal(standIn.seen.at(-1)!.path, `/${encodeURIComponent("@ヒカキン_ñandú")}?ucbcb=1`);
  const short = await none.device.json("POST", "/tryouts", { account: none.connection.id, operation: "channel.videos", input: { channel: "@東京" } });
  assert.equal(short.result.reason, "service-error", "a handle of two characters in Japanese is asked for too");
  await assert.rejects(none.device.json("POST", "/tryouts", { account: none.connection.id, operation: "channel.videos", input: { channel: "YouTube/../x" } }), /does not fit/);
});

test("Steam: the deals, each price made whole from cents with its currency; a game by its number; players now; its news from its feed", async (t) => {
  const deals = await read(t, "steam", "deals.list", { country: "NL", limit: 2 });
  assert.deepEqual(deals.asked, ["store.steampowered.com/api/featuredcategories?cc=NL&l=english"]);
  assert.deepEqual(deals.output.items.map(({ cover: _, ...d }: any) => d), [
    { app: "5275590", name: "Dirt Town", price: 19.59, before: 24.49, currency: "EUR", discount: 20 },
    { app: "1174180", name: "Red Dead Redemption 2", price: 14.99, before: 59.99, currency: "EUR", discount: 75 },
  ]);
  assert.deepEqual((await read(t, "steam", "deals.list", {})).asked, ["store.steampowered.com/api/featuredcategories?l=english"], "without a country, Steam picks the store");
  const game = await read(t, "steam", "app.details", { app: "413150" });
  const { cover: _c, about, ...rest } = game.output.items[0];
  assert.deepEqual(rest, { app: "413150", name: "Stardew Valley", price: "13,99€", before: "", discount: 0, released: "26 Feb, 2016", developer: "ConcernedApe", recommendations: 909731 });
  assert.match(about, /^You've inherited your grandfather's old farm plot/);
  assert.deepEqual((await read(t, "steam", "app.players", { app: "413150" })).output, { players: 46945 });
  const news = await read(t, "steam", "app.news", { app: "413150", limit: 2 });
  assert.deepEqual(news.asked, ["store.steampowered.com/feeds/news/app/413150/?l=english"]);
  assert.deepEqual(news.output.items.map((n: any) => [n.title, n.published]), [["Stardew Valley Merchandise Spotlight", "2026-11-20T21:02:25.000Z"], ["Stardew Valley 10-year Anniversary", "2026-02-26T23:40:00.000Z"]]);
  assert.ok(news.output.items.every((n: any) => !/<[a-z]/i.test(n.text)), "plain text");
});

test("Steam: a public wishlist's games on sale, asked by SteamID and country as JSON in one query value, with the store's own prices", async (t) => {
  const { output, asked, device, connection } = await read(t, "steam", "wishlist.sale", { steamid: "76561198000000001", country: "NL" });
  const url = new URL(`https://${asked[0]}`);
  assert.equal(url.pathname, "/IWishlistService/GetWishlistSortedFiltered/v1/");
  assert.deepEqual(JSON.parse(url.searchParams.get("input_json")!), {
    steamid: "76561198000000001", context: { language: "english", country_code: "NL" },
    data_request: { include_basic_info: true, include_all_purchase_options: true }, filters: { min_discount_percent: 1 }, page_size: 100,
  });
  assert.deepEqual(output.items, [{ app: "1059570", name: "Valve Index® Base Station", price: "127,20€", before: "159,00€", discount: 20 }]);
  for (const input of [{ steamid: "7656119800000000\",\"x\":\"1", country: "NL" }, { steamid: "76561198000000001", country: "nl\"}" }]) {
    await assert.rejects(device.json("POST", "/tryouts", { account: connection.id, operation: "wishlist.sale", input }), /does not fit/, "no value can leave its place in the JSON");
  }
});

test("Bluesky: someone's posts, a hashtag on api.bsky.app, a post opened with a reply it does not show, a profile", async (t) => {
  const posts = await read(t, "bluesky", "author.posts", { actor: "bsky.app", limit: 3 });
  assert.deepEqual(posts.asked, ["public.api.bsky.app/xrpc/app.bsky.feed.getAuthorFeed?actor=bsky.app&limit=50&filter=posts_no_replies"]);
  assert.deepEqual(posts.output.items.map((p: any) => [p.handle, p.name, p.repostedBy]), [["lotte.example", "Lotte van Dijk", "Bluesky"], ["sanne.example", "Sanne Bakker", "Bluesky"], ["bsky.app", "Bluesky", null]]);
  const tag = await read(t, "bluesky", "tag.posts", { tag: "fotografie", limit: 4 });
  assert.deepEqual(tag.asked, ["api.bsky.app/xrpc/app.bsky.feed.searchPosts?q=%23fotografie&limit=100"], "Bluesky's own order, the newest first, when no sort is given");
  assert.deepEqual(tag.output.items.map((p: any) => [p.name, p.handle]), [["", "fietsersbond.example"], ["Joris Hendriks", "joris.example"], ["Noor el Amrani", "noor.example"], ["Lotte van Dijk", "lotte.example"]], "a name left empty stays empty: the widget shows the handle");
  const top = await read(t, "bluesky", "tag.posts", { tag: "fotografie", sort: "top", limit: 4 });
  assert.deepEqual(top.asked, ["api.bsky.app/xrpc/app.bsky.feed.searchPosts?q=%23fotografie&sort=top&limit=100"]);
  const open = await read(t, "bluesky", "post.open", { uri: "at://did:plc:z72i7hdynmk6r22z27h6tvur/app.bsky.feed.post/3n3fbpqxoj227" });
  assert.equal(open.result.outcome, "verified", JSON.stringify(open.result));
  assert.deepEqual(open.output.thread.map((r: any) => [r.handle, r.text, r.created]), [
    ["sanne.example", "De Domtoren is weer helemaal vrij van steigers.", "2026-11-28T18:21:14.777Z"],
    ["fietsersbond.example", "Vanaf maandag is de fietsenstalling onder Vredenburg 24 uur per dag open.", "2026-12-02T06:23:08.691Z"],
    ["", "", null],
  ], "a blocked reply comes without text and time");
  const profile = await read(t, "bluesky", "profile.about", { actor: "bsky.app" });
  assert.deepEqual([profile.output.name, profile.output.followers, profile.output.posts], ["Bluesky", 36045409, 930]);
});

test("electricity prices: today's 24 hours of one area at Nord Pool, in euros per kWh to four decimals, the area's price found by its name", async (t) => {
  const { output, asked, listed, device, connection } = await read(t, "electricity-prices", "today.prices", { area: "NL" });
  const today = days(Date.now(), ZONE)["0"]!.date;
  assert.deepEqual(asked, [`dataportal-api.nordpoolgroup.com/api/DayAheadPriceIndices?date=${today}&market=DayAhead&indexNames=NL&currency=EUR&resolutionInMinutes=60`]);
  assert.deepEqual(listed.credit, { text: "Day-ahead prices from Nord Pool", licence: "https://www.nordpoolgroup.com/en/About-us/terms-and-conditions-for-use/" });
  assert.equal(output.hours.length, 24);
  assert.deepEqual(output.hours[0], { start: "2026-12-05T23:00:00.000Z", end: "2026-12-06T00:00:00.000Z", price: 0.2352 });
  assert.deepEqual(output.hours[23], { start: "2026-12-06T22:00:00.000Z", end: "2026-12-06T23:00:00.000Z", price: 0.2542 });
  await assert.rejects(device.json("POST", "/tryouts", { account: connection.id, operation: "today.prices", input: { area: "XX" } }), /does not fit/);
  const before = standIn.seen.length;
  await device.json("POST", "/tryouts", { account: connection.id, operation: "tomorrow.prices", input: { area: "NL" } });
  const tomorrow = days(Date.now(), ZONE)["1"]!.date;
  assert.deepEqual(standIn.seen.slice(before).map((r) => `${r.headers.host}${r.path}`), [`dataportal-api.nordpoolgroup.com/api/DayAheadPriceIndices?date=${tomorrow}&market=DayAhead&indexNames=NL&currency=EUR&resolutionInMinutes=60`], "tomorrow's prices: Nord Pool's next day");
});
