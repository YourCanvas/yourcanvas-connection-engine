import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { after, before, beforeEach, test } from "node:test";
import { loadPackage } from "@yourcanvas/protocol/format";
import { SP_ALBUMS, SP_PLAYLISTS, SP_TRACKS as T, startSpotify, type SpotifySite } from "../../fixtures/spotify/server.ts";
import { createKey, EngineClient } from "../../src/client/client.ts";
import { Profiles } from "../../src/runner/profiles.ts";
import { checkAccount, listen } from "../../src/sign-in.ts";
import { openStore } from "../../src/store.ts";
import { signedInAccount } from "../support/accounts.ts";
import { testEngine } from "../support/engine.ts";
import { gallerySource } from "../support/gallery.ts";
import { siteHost } from "../support/lab.ts";
import { outputOf, socialSetup, sourceOn } from "../support/social.ts";

const SHORT = 8000;
let sp: SpotifySite;

before(async () => (sp = await startSpotify({ host: await siteHost() })));
after(() => sp.close());
beforeEach(() => sp.reset());

const setup = (t: Parameters<typeof socialSetup>[0], edit?: (dir: string) => void) => socialSetup(t, "spotify", sp.origin, "lantern_listener", "sp_dc", edit);
const song = (r: any) => [r.id, r.title, r.artists, r.album, r.duration, r.explicit, r.saved];
const day = (days: number, now = Date.now()) => new Date(now - days * 864e5).toLocaleDateString("en-CA", { timeZone: "Europe/Amsterdam" });
const dayOf = (at: string, days: number, since: number) => at === day(days, since) || at === day(days);
const listed = (): Set<string> => new Set(JSON.parse(readFileSync(`${gallerySource("spotify")}/source.json`, "utf8")).requests
  .filter((r: { json?: { operationName?: string } }) => r.json?.operationName).map((r: { json: { operationName: string } }) => r.json.operationName));

test("the reads: Your Library, Liked Songs, a playlist, an album, a search and What's New, each drawn from the queries the source lists", async (t) => {
  const s = await setup(t);
  const library = outputOf(await s.read("library.list", { limit: 10 })).items;
  assert.deepEqual(library.map((r: any) => [r.id, r.kind, r.title, r.subtitle, r.pinned]), [
    ["collection:tracks", "collection", "Liked Songs", "Playlist • 3 songs", true],
    [SP_PLAYLISTS.cycling, "playlist", "Sunday Cycling", "Playlist • Mira", true],
    [SP_PLAYLISTS.focus, "playlist", "Rainy Day Focus", "Playlist • Spotify", false],
    [SP_ALBUMS.tide, "album", "Low Tide Letters", "Album • Harbour Lights", false],
    ["u96iiKpEq8QFdrCPdudWLJ", "artist", "Harbour Lights", "Artist", false],
    ["B8L86EjFYBw4XA9T3EQWZt", "show", "The Allotment Hour", "Podcast • Greenfinger Media", false],
  ]);

  const liked = outputOf(await s.read("liked.list", { limit: 10 })).items;
  assert.deepEqual(liked.map(song), [
    [T.nightBus, "Night Bus Home", "Nova Quay, Juniper Marsh", "Glasshouse", "3:12", true, true],
    [T.lantern, "Lantern Weather", "Harbour Lights", "Low Tide Letters", "3:41", false, true],
    [T.greenhouse, "Greenhouse Effect", "Nova Quay", "Glasshouse", "3:20", false, true],
  ], "the newest first; two artists as one line; the explicit badge");

  const cycling = outputOf(await s.read("playlist.tracks", { playlist: SP_PLAYLISTS.cycling, limit: 10 })).items;
  assert.deepEqual(cycling.map((r: any) => [r.id, r.saved]), [[T.salt, true], [T.nightBus, true], [T.breakwater, true]],
    "as live, a song in one of your own playlists shows as saved, also when it is not in Liked Songs");
  const focus = outputOf(await s.read("playlist.tracks", { playlist: SP_PLAYLISTS.focus, limit: 1 })).items;
  assert.deepEqual(focus.map((r: any) => r.id), [T.greenhouse], "the limit");

  const album = outputOf(await s.read("album.tracks", { album: SP_ALBUMS.glass })).items;
  assert.deepEqual(album.map((r: any) => [r.id, r.title, r.artists, r.duration, r.explicit, r.saved]), [
    [T.greenhouse, "Greenhouse Effect", "Nova Quay", "3:20", false, true],
    [T.nightBus, "Night Bus Home", "Nova Quay, Juniper Marsh", "3:12", true, true],
  ]);

  const found = outputOf(await s.read("search.list", { query: "paper boats", limit: 5 })).items;
  assert.deepEqual(found.map(song), [[T.boats, "Paper Boats", "Juniper Marsh", "Paper Boats", "2:47", false, false]], "a query with a space");
  assert.deepEqual(outputOf(await s.read("search.list", { query: "harbour", limit: 2 })).items.map((r: any) => r.id), [T.lantern, T.salt], "by artist, the limit");
  assert.deepEqual(outputOf(await s.read("search.list", { query: "no such song", limit: 5 })).items, [], "a search that finds nothing is an empty list");

  const since = Date.now();
  const news = outputOf(await s.read("new.list", { limit: 5 })).items;
  assert.deepEqual(news.map(({ at: _, ...rest }: any) => rest), [
    { id: "ooVOfPkiRCd5fuXLLzDSn5", kind: "episode", title: "Winter Beds and Broad Beans", subtitle: "The Allotment Hour" },
    { id: SP_ALBUMS.boats, kind: "album", title: "Paper Boats", subtitle: "Juniper Marsh" },
  ]);
  assert.ok(dayOf(news[0].at, 2, since) && dayOf(news[1].at, 6, since), JSON.stringify(news.map((n: any) => n.at)));

  sp.state.liked = [];
  sp.state.feed = [];
  assert.deepEqual(outputOf(await s.read("liked.list", { limit: 5 })).items, [], "no Liked Songs is an empty list");
  assert.deepEqual(outputOf(await s.read("new.list", { limit: 5 })).items, [], "nothing new is an empty list");

  assert.deepEqual(sp.state.writes, [], "reading saved nothing");
  const names = listed();
  assert.deepEqual([...new Set(sp.state.queries)].filter((q) => !names.has(q)), [], "every query that reached the site is one the source lists");
});

test("a song goes into Liked Songs and comes out again, each once, confirmed in Liked Songs; its playlists keep it", async (t) => {
  const s = await setup(t);
  const saved = await s.run("track.save", { track: T.boats, title: "Paper Boats" });
  assert.equal(saved.outcome, "done", JSON.stringify(saved));
  assert.equal(saved.clicked, true);
  assert.deepEqual((saved as { receipt?: unknown }).receipt, { title: "Paper Boats", saved: true });
  assert.deepEqual(sp.state.liked, [T.boats, T.nightBus, T.lantern, T.greenhouse]);

  const removed = await s.run("track.unsave", { track: T.nightBus, title: "Night Bus Home" });
  assert.equal(removed.outcome, "done", JSON.stringify(removed));
  assert.equal(removed.clicked, true, "the menu's Done is the acting click; the heart and the tick before it are not");
  assert.deepEqual((removed as { receipt?: unknown }).receipt, { title: "Night Bus Home" });
  assert.deepEqual(sp.state.liked, [T.boats, T.lantern, T.greenhouse]);
  assert.deepEqual(sp.state.playlists[SP_PLAYLISTS.cycling]!.tracks, [T.salt, T.nightBus, T.breakwater], "Sunday Cycling keeps it");
  assert.deepEqual(sp.state.writes, [{ op: "addToLibrary", track: T.boats }, { op: "removeFromLibrary", track: T.nightBus }]);
});

test("not clicked: another title than the track's, a song already saved in a playlist, and a removal of a song not in Liked Songs", async (t) => {
  const s = await setup(t);
  const wrong = await s.run("track.save", { track: T.boats, title: "Paper Planes" }, SHORT);
  assert.deepEqual([wrong.outcome, (wrong as { reason?: string }).reason, wrong.clicked], ["failed", "read-back", false], JSON.stringify(wrong));
  const inPlaylist = await s.run("track.save", { track: T.salt, title: "Salt in the Radio" }, SHORT);
  assert.deepEqual([inPlaylist.outcome, inPlaylist.clicked], ["failed", false], JSON.stringify(inPlaylist));
  const notLiked = await s.run("track.unsave", { track: T.salt, title: "Salt in the Radio" }, SHORT);
  assert.deepEqual([notLiked.outcome, notLiked.clicked], ["failed", false], JSON.stringify(notLiked));
  assert.deepEqual(sp.state.writes, [], "nothing reached the site");
});

test("a query is let through by its JSON body: with libraryV3 left off the list the library is refused, and the read says so", async (t) => {
  const s = await setup(t, (dir) => {
    const file = `${dir}/source.json`;
    const source = JSON.parse(readFileSync(file, "utf8"));
    source.requests = source.requests.filter((r: { json?: { operationName?: string } }) => r.json?.operationName !== "libraryV3");
    writeFileSync(file, JSON.stringify(source));
  });
  const refused = await s.read("library.list", { limit: 5 }, false, SHORT);
  assert.equal(refused.outcome, "failed", JSON.stringify(refused));
  assert.equal((refused as { reason?: string }).reason, "incomplete");
  assert.match((refused as { detail?: string }).detail ?? "", /POST http:\/\/[^ ]+\/pathfinder\/v2\/query/);
  assert.ok(!sp.state.queries.includes("libraryV3"), "the refused query never reached the site");
  assert.ok(sp.state.queries.includes("profileAttributes"), "the same address with a listed operationName did");
  assert.equal(outputOf(await s.read("liked.list", { limit: 5 })).items.length, 3, "the other queries still pass");
});

test("signing in: the username from Spotify's own profileAttributes query; signed out without the cookie", async (t) => {
  const s = await setup(t);
  const where = { locale: "nl-NL", timeZone: "Europe/Amsterdam" };
  const found = await s.profiles.task(s.account, s.pkg, async (held) => {
    const context = (await held.automated()).context;
    const page = await context.newPage();
    const heard = listen(page, held.source);
    await page.goto(`${sp.origin}/`);
    const named = await checkAccount(page, held.source, undefined, where, SHORT, { heard: heard.name });
    heard.stop();
    const again = listen(page, held.source);
    await page.reload();
    const other = await checkAccount(page, held.source, "someone_else", where, SHORT, { heard: again.name });
    again.stop();
    await context.clearCookies();
    await page.goto(`${sp.origin}/`);
    const out = await checkAccount(page, held.source, undefined, where, SHORT);
    return { named, other, out, heard: heard.name() };
  });
  assert.equal(found.heard, "lantern_listener");
  assert.deepEqual(found.named, { state: "account", name: "lantern_listener" });
  assert.equal(found.other.state, "otherAccount");
  assert.equal(found.out.state, "signedOut");
});

test("a test read on Spotify sends its listed JSON-matched POSTs, returns only shapes, and refuses unlisted writes", async (t) => {
  const dir = sourceOn(t, "spotify", sp.origin);
  const engine = await testEngine(t, { packages: [dir], language: "nl-NL", timeZone: "Europe/Amsterdam" });
  const device = new EngineClient(engine.url, createKey());
  await engine.add(device);
  const assistant = await engine.assistant();
  const account = signedInAccount(engine.dirs.home, { source: "spotify", name: "lantern_listener", settings: {} });
  const db = openStore(engine.dirs.home);
  const profiles = new Profiles({ home: engine.dirs.home, db, enginePorts: [], language: "nl-NL", timeZone: "Europe/Amsterdam" });
  await profiles.task(account, loadPackage(dir), async (held) => {
    await (await held.automated()).context.addCookies([{ name: "sp_dc", value: "lantern_listener", url: sp.origin }]);
  });
  await profiles.close();
  db.close();

  const read = await assistant.json("POST", "/test-reads", { account: account.id, operation: "library.list", input: { limit: 10 } });
  assert.equal(read.outcome, "verified", JSON.stringify(read));
  assert.equal(read.output.items.list, 6);
  assert.match(read.page, /listrow-title-spotify/);
  assert.doesNotMatch(JSON.stringify(read), /lantern_listener|Sunday Cycling|Rainy Day Focus|Harbour Lights|Night Bus Home|Allotment/i);
  const names = listed();
  assert.deepEqual([...new Set(sp.state.queries)].filter((q) => !names.has(q)), [], "only listed queries reached Spotify");
  assert.deepEqual(sp.state.writes, []);

  const likeDraft = {
    id: "track.like-draft",
    title: "Try like",
    description: "Tries clicking save in a test read.",
    effect: "read",
    input: { type: "object", properties: {}, additionalProperties: false },
    output: { type: "object", properties: { liked: { type: "string" } }, required: ["liked"], additionalProperties: false },
    steps: [
      { goto: `/track/${T.boats}` },
      { click: "[data-testid=action-bar-row-actions] > button[aria-checked='false']" },
      { extract: { liked: { page: "[data-testid=action-bar-row-actions] > button[aria-checked='true']", get: "@aria-checked" } }, as: "r" },
    ],
    returns: "r",
  };
  await assert.rejects(assistant.json("POST", "/test-reads", { account: account.id, draft: likeDraft, input: {} }), /may not click, hover or type/, "Spotify lists dealer sockets, so a clicking draft is refused before it runs");
  await assert.rejects(assistant.json("POST", "/test-reads", { account: account.id, operation: "track.save", input: { track: T.boats, title: "Paper Boats" } }), /Only a read is tried/);

  const noSockets = sourceOn(t, "spotify", sp.origin, (d) => {
    const file = `${d}/source.json`;
    const { sockets: _, ...rest } = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify(rest));
  });
  const engine2 = await testEngine(t, { packages: [noSockets], language: "nl-NL", timeZone: "Europe/Amsterdam" });
  const device2 = new EngineClient(engine2.url, createKey());
  await engine2.add(device2);
  const assistant2 = await engine2.assistant();
  const account2 = signedInAccount(engine2.dirs.home, { source: "spotify", name: "lantern_listener", settings: {} });
  const db2 = openStore(engine2.dirs.home);
  const profiles2 = new Profiles({ home: engine2.dirs.home, db: db2, enginePorts: [], language: "nl-NL", timeZone: "Europe/Amsterdam" });
  await profiles2.task(account2, loadPackage(noSockets), async (held) => {
    await (await held.automated()).context.addCookies([{ name: "sp_dc", value: "lantern_listener", url: sp.origin }]);
  });
  await profiles2.close();
  db2.close();

  const writeDraft = await assistant2.json("POST", "/test-reads", { account: account2.id, draft: likeDraft, input: {} });
  assert.equal(writeDraft.outcome, "failed", "without sockets, clicking Like triggers an unlisted POST that the JSON body matcher refuses");
  assert.deepEqual(sp.state.writes, [], "no write reached Spotify during a test read");
  const refused = (await device2.json("GET", "/log")).filter((l: { event: string }) => l.event === "refused");
  assert.ok(refused.some((l: { detail?: { by?: string; method?: string; address?: string } }) => l.detail?.by === "gate" && l.detail?.method === "POST" && l.detail?.address?.endsWith("/pathfinder/v2/query")));
});
