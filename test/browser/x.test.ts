import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { after, before, beforeEach, test } from "node:test";
import { startX, type XSite } from "../../fixtures/x/server.ts";
import { checkAccount, listen } from "../../src/sign-in.ts";
import { siteHost } from "../support/lab.ts";
import { outputOf, socialSetup } from "../support/social.ts";

const SHORT = 8000;
let x: XSite;

before(async () => (x = await startX({ host: await siteHost() })));
after(() => x.close());
beforeEach(() => x.reset());

const setup = (t: Parameters<typeof socialSetup>[0]) => socialSetup(t, "x", x.origin, "annadewit", "xsid");
const OLIEBOLLEN_TEXT = "Vanaf morgen weer verse oliebollen.\nOp zaterdag ook met krenten.";
const named = (handle: string, id: string) => ({ handle, id, link: `${x.origin}/${handle}/status/${id}` });
const OLIEBOLLEN = { handle: "bakkerijdevries", id: "2129480388980642082" };
const RIT = "De rit van zondag gaat door. We vertrekken om 9 uur bij de molen en rijden via Maarssen terug, ongeveer zestig kilometer in een rustig tempo, met koffie halverwege bij de pannenkoekenboerderij.";

test("the reads: who you follow newest first, a search, the bookmarks, the notifications, and a post with its replies", async (t) => {
  const s = await setup(t);
  const following = outputOf(await s.read("following.list", { limit: 10 })).items;
  assert.deepEqual(following.map((r: any) => [r.handle, r.id]), [
    ["bakkerijdevries", "2129480388980642110"], ["bakkerijdevries", "2129480388980642082"], ["fietsclub030", "2129480388980642090"],
  ], "only who you follow, newest first, no replies, the quoted post no row");
  assert.equal(following[1].text, OLIEBOLLEN_TEXT, "a post's lines");
  assert.equal(following[0].text, "Dit gaan we zaterdag proeven.", "a quoted post's text is not the post's");
  assert.ok(following[2].text.length < RIT.length && RIT.startsWith(following[2].text.trim()), "a long post cut where X cuts it, without its button");
  assert.equal(following[1].name, "Bakkerij De Vries");
  assert.ok(Math.abs(Date.parse(following[1].created) - (Date.now() - 50 * 60_000)) < 3 * 60_000, `50 min is ${following[1].created}`);

  const found = outputOf(await s.read("search.list", { query: "Weerdsluis", latest: true, limit: 5 })).items;
  assert.deepEqual(found.map((r: any) => r.id), ["2129480388980642095"]);
  assert.deepEqual(outputOf(await s.read("search.list", { query: "geen zulke post", limit: 5 })).items, [], "a search that finds nothing is an empty list");

  const bookmarks = outputOf(await s.read("bookmarks.list", { limit: 5 })).items;
  assert.deepEqual(bookmarks.map((r: any) => r.id), ["2129480388980642095"], "through X's move of bookmarks to History");

  const notes = outputOf(await s.read("notifications.list", { limit: 5 })).items;
  assert.deepEqual(notes.map((n: any) => [n.summary, n.id, n.handle, n.text]), [
    ["Recente post van Bakkerij De Vries", OLIEBOLLEN.id, "bakkerijdevries", OLIEBOLLEN_TEXT],
    ["Nieuwe meldingen voor posts van Fietsclub Utrecht", null, null, ""],
  ]);
  assert.match(notes[1].link, /\/notifications\/device_follow$/);
  // "4 u" is how Dutch X writes four hours.
  assert.ok(Math.abs(Date.parse(notes[1].created) - (Date.now() - 4 * 3_600_000)) < 3 * 60_000, `4 u is ${notes[1].created}`);

  const post = outputOf(await s.read("post.thread", { handle: OLIEBOLLEN.handle, id: OLIEBOLLEN.id }));
  assert.deepEqual([post.id, post.handle, post.name, post.text, post.created, post.bookmarked, post.replies],
    [OLIEBOLLEN.id, "bakkerijdevries", "Bakkerij De Vries", OLIEBOLLEN_TEXT, "2026-12-06", false, 2]);
  assert.deepEqual(post.thread.map((r: any) => [r.handle, r.text]), [["fietsclub030", "Wie fietst er mee?"], ["annadewit", "Twee zakken voor mij graag!"]]);
  const whole = outputOf(await s.read("post.thread", { handle: "fietsclub030", id: "2129480388980642090" }));
  assert.equal(whole.text, RIT, "the post's page has its whole text");
  const quoting = outputOf(await s.read("post.thread", { handle: "bakkerijdevries", id: "2129480388980642110" }));
  assert.equal(quoting.text, "Dit gaan we zaterdag proeven.", "not the quoted post's");
  const edited = outputOf(await s.read("post.thread", { handle: "historyutrecht", id: "2129480388980642095" }));
  assert.deepEqual([edited.id, edited.handle, edited.link, edited.created, edited.bookmarked], ["2129480388980642095", "historyutrecht", `${x.origin}/historyutrecht/status/2129480388980642095`, "2026-12-06", true],
    "an edited post, whose page links its time to its history, by an author whose handle starts with history");
  const reply = outputOf(await s.read("post.thread", { handle: "fietsclub030", id: "2129480388980642101" }));
  assert.deepEqual([reply.text, reply.thread], ["Wie fietst er mee?", []], "the post it replies to, shown above it, is not one of its replies");
  x.state.bookmarks = [];
  x.state.notifications = [];
  assert.deepEqual(outputOf(await s.read("bookmarks.list", { limit: 5 })).items, [], "no bookmarks is an empty list");
  assert.deepEqual(outputOf(await s.read("notifications.list", { limit: 5 })).items, [], "no notifications is an empty list");
  assert.deepEqual(x.state.writes, [], "reading wrote nothing");
});

test("a bookmark goes on, confirmed in your bookmarks, and comes off; each once, nothing else", async (t) => {
  const s = await setup(t);
  const on = await s.run("bookmark.add", named(OLIEBOLLEN.handle, OLIEBOLLEN.id));
  assert.equal(on.outcome, "done", JSON.stringify(on));
  assert.deepEqual((on as { receipt?: unknown }).receipt, { id: OLIEBOLLEN.id, bookmarked: true });
  assert.deepEqual(x.state.bookmarks, [OLIEBOLLEN.id, "2129480388980642095"]);
  const off = await s.run("bookmark.remove", named(OLIEBOLLEN.handle, OLIEBOLLEN.id));
  assert.equal(off.outcome, "done", JSON.stringify(off));
  assert.deepEqual((off as { receipt?: unknown }).receipt, { id: OLIEBOLLEN.id, bookmarked: false });
  const long = await s.run("bookmark.add", named("fietsclub030", "2129480388980642090"));
  assert.equal(long.outcome, "done", JSON.stringify(long));
  const quoting = await s.run("bookmark.add", named("bakkerijdevries", "2129480388980642110"));
  assert.equal(quoting.outcome, "done", JSON.stringify(quoting));
  const edited = await s.run("bookmark.remove", named("historyutrecht", "2129480388980642095"));
  assert.equal(edited.outcome, "done", JSON.stringify(edited));
  assert.deepEqual((edited as { receipt?: unknown }).receipt, { id: "2129480388980642095", bookmarked: false }, "an edited post");
  const again = await s.run("bookmark.add", named("historyutrecht", "2129480388980642095"));
  assert.equal(again.outcome, "done", JSON.stringify(again));
  assert.deepEqual(x.state.writes, [
    { op: "BookmarkAdd", id: OLIEBOLLEN.id }, { op: "BookmarkDelete", id: OLIEBOLLEN.id }, { op: "BookmarkAdd", id: "2129480388980642090" },
    { op: "BookmarkAdd", id: "2129480388980642110" }, { op: "BookmarkDelete", id: "2129480388980642095" }, { op: "BookmarkAdd", id: "2129480388980642095" },
  ]);
});

test("a post named by another post's link, by another author, or already in the asked state is not clicked", async (t) => {
  const s = await setup(t);
  const wrong = [
    { ...named(OLIEBOLLEN.handle, OLIEBOLLEN.id), link: named("bakkerijdevries", "2129480388980642110").link },
    // Another author's handle for the same id: X sends it on to the real author, whose post is not the approved one.
    named("fietsclub030", OLIEBOLLEN.id),
    { ...named("bakkerijdevries", "2129480388980642110"), link: named("historyutrecht", "2129480388980642095").link },
  ];
  for (const [input, reason] of wrong.map((w, i) => [w, i === 1 ? undefined : "read-back"] as const)) {
    const result = await s.run("bookmark.add", input, SHORT);
    assert.deepEqual([result.outcome, result.clicked], ["failed", false], JSON.stringify(result));
    if (reason) assert.equal((result as { reason?: string }).reason, reason, JSON.stringify(result));
  }
  const twice = await s.run("bookmark.add", named("historyutrecht", "2129480388980642095"), SHORT);
  assert.deepEqual([twice.outcome, twice.clicked], ["failed", false], "a bookmark already on is not taken off");
  const none = await s.run("bookmark.remove", named(OLIEBOLLEN.handle, OLIEBOLLEN.id), SHORT);
  assert.deepEqual([none.outcome, none.clicked], ["failed", false], "nor one that is off put on");
  assert.deepEqual(x.state.writes, [], "nothing reached the site");
});

test("warming loads the page a read starts from, and the person's read after it verifies", async (t) => {
  const s = await setup(t);
  const pages = await s.warm("bookmarks.list", { limit: 5 });
  assert.ok(pages.some((u) => u.startsWith(x.origin)), JSON.stringify(pages));
  assert.deepEqual(outputOf(await s.read("bookmarks.list", { limit: 5 }, true)).items.map((r: any) => r.id), ["2129480388980642095"]);
  assert.deepEqual(x.state.writes, []);
});

const WHERE = { locale: "nl-NL", timeZone: "Europe/Amsterdam" };

test("an account named \"compose/articles\" from the link X shows before the profile reads on, and takes its handle from the first page it reads (owner, 10 December 2026)", async (t) => {
  const s = await setup(t);
  s.db.prepare("update accounts set name = 'compose/articles', named = 0 where id = ?").run(s.account.id);
  s.account.name = "compose/articles";
  outputOf(await s.read("following.list", { limit: 3 }));
  assert.deepEqual({ ...s.db.prepare("select name, named from accounts where id = ?").get(s.account.id) as object }, { name: "annadewit", named: 1 });
  outputOf(await s.read("following.list", { limit: 3 }));
});

test("signing in: the handle from X's own viewerQuery, the same as its pages show; another account's page is refused", async (t) => {
  const s = await setup(t);
  const found = await s.profiles.task(s.account, s.pkg, async (held) => {
    const page = await (await held.automated()).context.newPage();
    const heard = listen(page, held.source);
    await page.goto(`${x.origin}/home`);
    const byResponse = await checkAccount(page, held.source, undefined, WHERE, SHORT, { heard: heard.name });
    heard.stop();
    const byPage = await checkAccount(page, held.source, undefined, WHERE, SHORT);
    const other = await checkAccount(page, held.source, "bakkerijdevries", WHERE, SHORT);
    return { byResponse, byPage, other, heard: heard.name() };
  });
  assert.equal(found.heard, "annadewit", "the response gave the name");
  assert.deepEqual(found.byResponse, { state: "account", name: "annadewit" });
  assert.deepEqual(found.byPage, { state: "account", name: "annadewit" }, "the menu's handle, not the link before it");
  assert.deepEqual(found.other, { state: "otherAccount" });
});

test("the status address: its 2xx with a name signs in and names, its 401 signs out, when the page itself says neither", async (t) => {
  const s = await socialSetup(t, "x", x.origin, "annadewit", "xsid", (dir) => {
    const file = `${dir}/source.json`;
    const source = JSON.parse(readFileSync(file, "utf8"));
    delete source.accountResponse;
    writeFileSync(file, JSON.stringify({
      ...source, account: { page: "#nowhere" }, signedOut: "#nowhere-either",
      accountStatus: { url: `${x.origin}/graphql/q1/viewerQuery`, name: { path: "data.viewer.user_results.result.core.screen_name" } },
    }));
  });
  const ask = (cookie: boolean) => s.profiles.task(s.account, s.pkg, async (held) => {
    const context = (await held.automated()).context;
    if (!cookie) await context.clearCookies();
    const page = await context.newPage();
    await page.goto(`${x.origin}/home`);
    return checkAccount(page, held.source, undefined, WHERE, SHORT + 4000, { status: true });
  });
  assert.deepEqual(await ask(true), { state: "account", name: "annadewit" });
  assert.deepEqual(await ask(false), { state: "signedOut" });
});
