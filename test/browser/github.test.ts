import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { startGitHub, type GitHubSite } from "../../fixtures/github/server.ts";
import { siteHost } from "../support/lab.ts";
import { outputOf, socialSetup } from "../support/social.ts";

const SHORT = 8000;
let gh: GitHubSite;

before(async () => (gh = await startGitHub({ host: await siteHost() })));
after(() => gh.close());
beforeEach(() => gh.reset());

const setup = (t: Parameters<typeof socialSetup>[0]) => socialSetup(t, "github", gh.origin, "annadewit", "gh_session");

test("pull requests waiting on your review, oldest first, across pages; a team's by its search", async (t) => {
  const s = await setup(t);
  const items = outputOf(await s.read("reviews.list", { limit: 10 })).items;
  assert.deepEqual(items.map((p: any) => [p.repo, p.number, p.author, p.draft, p.checks, p.comments]), [
    ["bakkerij/webshop", 498, "emrekaya", false, "2/2 checks passing", 3],
    ["bakkerij/webshop", 503, "kubanowak", false, "1/3 checks passing", 0],
    ["bakkerij/api", 507, "meilin", false, "", 0],
    ["bakkerij/api", 511, "ravipatel", true, "", 0],
  ], "the second page read on");
  assert.equal(items[0].title, "Webhooks voor bestellingen");
  assert.equal(items[0].opened, "2026-12-03T09:12:00.000Z");
  assert.equal(items[0].link, "https://github.com/bakkerij/webshop/pull/498");
  assert.equal(items[0].id, items[0].link);
  assert.deepEqual(outputOf(await s.read("reviews.list", { limit: 2 })).items.map((p: any) => p.number), [498, 503], "as many as asked");
  const team = outputOf(await s.read("reviews.list", { query: "team-review-requested:bakkerij/mobiel" })).items;
  assert.deepEqual(team.map((p: any) => p.number), [640]);
  assert.ok(gh.state.seen.some((u) => u.startsWith("/pulls/search?q=is%3Apr+is%3Aopen+archived%3Afalse+team-review-requested%3Abakkerij%2Fmobiel+sort%3Acreated-asc")), gh.state.seen.join("\n"));
  gh.state.pulls = [];
  assert.deepEqual(outputOf(await s.read("reviews.list")).items, [], "nothing waiting is an empty list");
});

test("your open issues, with their labels; a search for the team's bugs", async (t) => {
  const s = await setup(t);
  const mine = outputOf(await s.read("issues.list")).items;
  assert.deepEqual(mine.map((x: any) => [x.repo, x.number, x.title, x.labels.map((l: any) => l.name), x.author, x.updated, x.comments]), [
    ["bakkerij/webshop", 1176, "Btw op verzendkosten klopt niet", ["bug", "prio:hoog"], "thijsdb", "2026-12-07T11:20:00.000Z", 4],
    ["bakkerij/api", 2290, "Bestellingen naar UUID's", [], "annadewit", "2026-12-06T09:00:00.000Z", 0],
  ]);
  assert.deepEqual(mine.map((x: any) => [x.owner, x.name]), [["bakkerij", "webshop"], ["bakkerij", "api"]], "the repository's owner and name apart, for issue.close");
  const bugs = outputOf(await s.read("issues.list", { query: "org:bakkerij label:bug" })).items;
  assert.deepEqual(bugs.map((x: any) => x.number), [1176, 1179]);
  gh.state.issues = [];
  assert.deepEqual(outputOf(await s.read("issues.list")).items, [], "no issues is an empty list");
});

test("how many issues are open, by GitHub's own count of the whole search, not the rows of its first page", async (t) => {
  const s = await setup(t);
  assert.deepEqual(outputOf(await s.read("issues.count")), { open: 2 }, "yours");
  assert.deepEqual(outputOf(await s.read("issues.count", { query: "org:bakkerij label:bug" })), { open: 2 });
  gh.state.issues = Array.from({ length: 1234 }, (_, i) => ({ repo: "bakkerij/webshop", number: 3000 + i, title: `Bug ${i}`, author: "thijsdb", updated: "2026-12-07T11:20:00Z", labels: ["bug"], assignee: "thijsdb" }));
  assert.deepEqual(outputOf(await s.read("issues.count", { query: "org:bakkerij label:bug" })), { open: 1234 }, "1,234 read as a number");
  gh.state.issues = [];
  assert.deepEqual(outputOf(await s.read("issues.count")), { open: 0 }, "none open is 0");
});

test("failed runs, Dependabot alerts and releases from the notifications, page by page, nothing marked read", async (t) => {
  const s = await setup(t);
  const runs = outputOf(await s.read("runs.failed", { limit: 10 })).items;
  assert.deepEqual(runs.map((r: any) => [r.repo, r.workflow, r.run, r.branch, r.unread]), [
    ["bakkerij/webshop", "ci", 812, "main", true],
    ["bakkerij/api", "ci", 2301, "release/3.13", false],
    ["bakkerij/app", "e2e", 91, "dark-mode", false],
    ["bakkerij/app", "ci", 90, "v2.0", false],
  ], "only the failed ones, across both pages");
  assert.equal(runs[0].title, "ci workflow run failed for main branch");
  assert.equal(runs[0].at, "2026-12-07T02:14:00.000Z");
  assert.match(runs[0].link, /^https:\/\/github\.com\/bakkerij\/webshop\/actions\/runs\/47839998491\?notification_referrer_id=/);
  const alerts = outputOf(await s.read("alerts.list")).items;
  assert.deepEqual(alerts.map((a: any) => [a.id, a.repo, a.title, a.unread]), [
    ["NT_dep_1", "bakkerij/webshop", "Your repository has a dependency with a high severity vulnerability: axios", true],
  ]);
  const releases = outputOf(await s.read("releases.list")).items;
  assert.deepEqual(releases.map((r: any) => [r.repo, r.title, r.at]), [["jackc/pgx", "v5.8.0", "2026-12-06T21:00:00.000Z"], ["sqlc-dev/sqlc", "v1.30.1", "2026-12-02T09:00:00.000Z"]]);
  assert.ok(gh.state.seen.some((u) => u === "/notifications?query=is%3Arelease"), gh.state.seen.join("\n"));
  gh.state.notes = gh.state.notes.filter((n) => n.kind === "ci-ok");
  assert.deepEqual(outputOf(await s.read("runs.failed")).items, [], "only good runs is an empty list");
  gh.state.notes = [];
  for (const op of ["runs.failed", "alerts.list", "releases.list"]) assert.deepEqual(outputOf(await s.read(op)).items, [], `${op}: none is an empty list`);
});

const NOTE = { id: "NT_rel_2", repo: "jackc/pgx", title: "v5.8.0" };

test("a notification is marked done with its own row's Done: it leaves the inbox, once, and nothing else", async (t) => {
  const s = await setup(t);
  const done = await s.run("notification.done", NOTE);
  assert.equal(done.outcome, "done", JSON.stringify(done));
  assert.ok(done.clicked);
  assert.deepEqual((done as { receipt?: unknown }).receipt, { left: 0 });
  assert.deepEqual(gh.state.writes, [{ op: "done", id: NOTE.id }]);
  assert.ok(gh.state.seen.includes("/issues/assigned?notification_referrer_id=NT_rel_2"), gh.state.seen.join("\n"));
  const releases = outputOf(await s.read("releases.list")).items;
  assert.deepEqual(releases.map((r: any) => r.id), ["NT_rel_1"], "gone from the inbox");
});

test("a notification no longer there, or never there, is not clicked", async (t) => {
  const s = await setup(t);
  for (const input of [{ ...NOTE, id: "NT_rel_9" }]) {
    const result = await s.run("notification.done", input, SHORT);
    assert.deepEqual([result.outcome, result.clicked], ["failed", false], JSON.stringify(result));
  }
  gh.state.notes = gh.state.notes.filter((n) => n.id !== NOTE.id);
  const gone = await s.run("notification.done", NOTE, SHORT);
  assert.deepEqual([gone.outcome, gone.clicked], ["failed", false], JSON.stringify(gone));
  assert.deepEqual(gh.state.writes, [], "nothing reached the site");
});

test("a notification of any page is done on its own bar, as many pages of the same repository and kind as there are (review S7)", async (t) => {
  const s = await setup(t);
  const newer = Array.from({ length: 7 }, (_, i) => ({ id: `NT_rel_p${i}`, repo: "jackc/pgx", sub: `v6.${i}.0`, title: `v6.${i}.0`, at: `2026-12-07T1${i}:00:00Z`, unread: true, href: `https://github.com/jackc/pgx/releases/tag/v6.${i}.0`, kind: "release" as const }));
  gh.state.notes = [...newer, ...gh.state.notes];
  const done = await s.run("notification.done", NOTE);
  assert.equal(done.outcome, "done", JSON.stringify(done));
  assert.deepEqual(gh.state.writes, [{ op: "done", id: NOTE.id }]);
  assert.ok(!gh.state.notes.some((n) => n.id === NOTE.id));
});

const ISSUE = { owner: "bakkerij", name: "webshop", number: 1176, title: "Btw op verzendkosten klopt niet" };

test("an open issue is closed with its page's Close issue: once, and it leaves the open issues", async (t) => {
  const s = await setup(t);
  const closed = await s.run("issue.close", ISSUE);
  assert.equal(closed.outcome, "done", JSON.stringify(closed));
  assert.ok(closed.clicked);
  assert.deepEqual((closed as { receipt?: unknown }).receipt, { title: ISSUE.title, closed: true });
  assert.deepEqual(gh.state.writes, [{ op: "close", id: "bakkerij/webshop#1176" }]);
  assert.deepEqual(outputOf(await s.read("issues.list")).items.map((x: any) => x.number), [2290]);
});

test("an issue named by another title, or already closed, is not clicked", async (t) => {
  const s = await setup(t);
  const other = await s.run("issue.close", { ...ISSUE, title: "Schermlezer leest totaal niet voor" }, SHORT);
  assert.deepEqual([other.outcome, (other as { reason?: string }).reason, other.clicked], ["failed", "read-back", false], JSON.stringify(other));
  gh.state.issues[0]!.closed = true;
  const again = await s.run("issue.close", ISSUE, SHORT);
  assert.deepEqual([again.outcome, again.clicked], ["failed", false], "a closed issue is not reopened");
  assert.deepEqual(gh.state.writes, [], "nothing reached the site");
});
