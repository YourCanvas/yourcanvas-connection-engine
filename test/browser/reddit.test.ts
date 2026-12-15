import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { startReddit, type RedditSite } from "../../fixtures/reddit/server.ts";
import { siteHost } from "../support/lab.ts";
import { outputOf, socialSetup } from "../support/social.ts";

const SHORT = 8000;
let reddit: RedditSite;

before(async () => (reddit = await startReddit({ host: await siteHost() })));
after(() => reddit.close());
beforeEach(() => reddit.reset());

const setup = (t: Parameters<typeof socialSetup>[0]) => socialSetup(t, "reddit", reddit.origin, "anna_dewit", "reddit_session");
const POST = { id: "t3_1y2i2uj", post: "1y2i2uj", title: "Beste oliebollen van de stad?", author: "sanne_bakt" };
const COMMENT = { id: "t1_p6675v1", post: "1y2i2uj", comment: "p6675v1", title: "Beste oliebollen van de stad?", author: "joris_fietst", text: "Bakkerij De Vries, zonder twijfel." };

test("the reads: the inbox, left unread; what you saved; your own posts and comments", async (t) => {
  const s = await setup(t);
  const inbox = outputOf(await s.read("inbox.list", { limit: 5 })).items;
  assert.deepEqual(inbox.map((m: any) => [m.id, m.type, m.subject, m.title, m.author, m.subreddit, m.text, m.unread, m.post, m.comment]), [
    ["t1_p6675v1", "comment", "reactie plaatsen", "Beste oliebollen van de stad?", "joris_fietst", "Utrecht", "Bakkerij De Vries, zonder twijfel.", true, "1y2i2uj", "p6675v1"],
    ["t4_2abcde", "message", "Fietsbel gevonden", "", "lotte_j", "", "Is deze van jou?", false, null, null],
  ]);
  assert.equal(inbox[0].created, "2026-12-05T11:00:00.000Z");
  assert.match(inbox[0].link, /\/r\/Utrecht\/comments\/1y2i2uj\/x\/p6675v1\/\?context=3$/);
  assert.equal(reddit.state.inbox[0]!.unread, true, "reading the inbox did not mark it read");

  const saved = outputOf(await s.read("saved.list", { limit: 5 })).items;
  assert.deepEqual(saved.map((r: any) => [r.id, r.type, r.post, r.comment, r.title, r.author, r.text, r.score]), [
    ["t1_p6675v1", "comment", "1y2i2uj", "p6675v1", "Beste oliebollen van de stad?", "joris_fietst", "Bakkerij De Vries, zonder twijfel.", 12],
  ], "through /user/me/saved/, the person's own");

  const history = outputOf(await s.read("user.history", { limit: 5 })).items;
  assert.deepEqual(history.map((r: any) => [r.id, r.type, r.post, r.comment, r.title, r.subreddit, r.score]), [
    ["t1_p6675v2", "comment", "1y2i2uj", "p6675v2", "Beste oliebollen van de stad?", "Utrecht", 4],
    ["t3_1y2i2uk", "link", "1y2i2uk", null, "Fietsenmaker gezocht in Zuilen", "fietsen", 8],
  ]);
  assert.match(history[1].permalink, /\/r\/fietsen\/comments\/1y2i2uk\/x\/$/);

  reddit.state.saved = [];
  assert.deepEqual(outputOf(await s.read("saved.list", { limit: 5 })).items, [], "nothing saved is an empty list");
  assert.deepEqual(reddit.state.writes, [], "reading wrote nothing");
});

test("a post and a comment are saved, confirmed in what you saved, and unsaved; each once, nothing else", async (t) => {
  const s = await setup(t);
  const post = await s.run("item.save", POST);
  assert.equal(post.outcome, "done", JSON.stringify(post));
  assert.deepEqual((post as { receipt?: unknown }).receipt, { id: POST.id, saved: true });
  const off = await s.run("item.unsave", COMMENT);
  assert.equal(off.outcome, "done", JSON.stringify(off));
  assert.deepEqual((off as { receipt?: unknown }).receipt, { id: COMMENT.id, saved: false });
  const again = await s.run("item.save", COMMENT);
  assert.equal(again.outcome, "done", JSON.stringify(again));
  assert.deepEqual(reddit.state.writes, [{ op: "save", id: POST.id }, { op: "unsave", id: COMMENT.id }, { op: "save", id: COMMENT.id }]);
  assert.deepEqual(reddit.state.saved, [COMMENT.id, POST.id]);
});

test("a post or comment named by another title or author, or already in the asked state, is not clicked", async (t) => {
  const s = await setup(t);
  const { text: _, ...noText } = COMMENT;
  for (const input of [{ ...POST, title: "Beste appelflappen van de stad?" }, { ...POST, author: "joris_fietst" }, { ...COMMENT, author: "sanne_bakt" },
    { ...COMMENT, text: "Eens, en de appelflappen ook." }, noText, { ...POST, text: "Bakkerij De Vries, zonder twijfel." }]) {
    const result = await s.run("item.save", input, SHORT);
    assert.deepEqual([result.outcome, (result as { reason?: string }).reason, result.clicked], ["failed", "read-back", false], JSON.stringify(result));
  }
  const reply = await s.run("item.save", { id: "t1_p6675v3", post: "1y2i2uj", comment: "p6675v1", title: COMMENT.title, author: "lotte_j", text: "Daar haal ik ze ook." }, SHORT);
  assert.deepEqual([reply.outcome, reply.clicked], ["failed", false], JSON.stringify(reply));
  const twice = await s.run("item.save", COMMENT, SHORT);
  assert.deepEqual([twice.outcome, twice.clicked], ["failed", false], "a saved comment is not unsaved by item.save");
  const none = await s.run("item.unsave", POST, SHORT);
  assert.deepEqual([none.outcome, none.clicked], ["failed", false], "nor an unsaved post saved by item.unsave");
  assert.deepEqual(reddit.state.writes, [], "nothing reached the site");
});

test("warming loads the page a read starts from, and the person's read after it verifies", async (t) => {
  const s = await setup(t);
  const pages = await s.warm("inbox.list", { limit: 5 });
  assert.ok(pages.some((u) => u.startsWith(`${reddit.origin}/message/inbox/`)), JSON.stringify(pages));
  assert.equal(outputOf(await s.read("inbox.list", { limit: 5 }, true)).items.length, 2);
  assert.deepEqual(reddit.state.writes, []);
});
