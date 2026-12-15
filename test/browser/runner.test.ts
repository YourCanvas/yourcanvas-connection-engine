import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync, cpSync } from "node:fs";
import http from "node:http";
import type net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, test, type TestContext } from "node:test";
import { startWebmail, WEBMAIL_USERS, type Webmail } from "../../fixtures/webmail/server.ts";
import type { Account } from "../../src/accounts.ts";
import { loadPackage, type LoadedOperation, type SignedInPackage } from "@yourcanvas/protocol/format";
import { withBrowser } from "../../src/packages.ts";
import type { Operation, Source } from "@yourcanvas/protocol/format/types";
import { Profiles, Stopped } from "../../src/runner/profiles.ts";
import { LONG_REQUEST_MS, runRead, warmRead, type ReadResult } from "../../src/runner/read.ts";
import { openStore, type Store } from "../../src/store.ts";
import { createHash } from "node:crypto";
import { Pictures } from "../../src/pictures.ts";
import { testHome } from "../support/home.ts";
import { PIXEL, PNG } from "../support/pictures.ts";
import { HELD_EACH, HELD_MEDIA } from "../support/held-media.ts";
import { siteHost, startLab } from "../support/lab.ts";

const [anna, bram] = WEBMAIL_USERS;
type User = { email: string; password: string };
const WEBMAIL_PACKAGE = path.join(import.meta.dirname, "../../fixtures/catalogue/webmail");
const webmailPackage = withBrowser(loadPackage(WEBMAIL_PACKAGE));
let host: string;
let webmail: Webmail;

before(async () => {
  host = await siteHost();
  webmail = await startWebmail({ host });
});
after(() => webmail.close());
beforeEach(() => webmail.control.reset());

async function sessionOf(mail: Webmail, user: { email: string; password: string }): Promise<string> {
  const res = await fetch(`${mail.origin}/login`, {
    method: "POST",
    body: new URLSearchParams({ username: user.email, password: user.password }),
    redirect: "manual",
  });
  return /sid=([0-9a-f]+)/.exec(res.headers.get("set-cookie") ?? "")![1]!;
}

function packageWith(t: TestContext, change: { source?: Partial<Source>; operations?: Operation[] }): SignedInPackage {
  const dir = mkdtempSync(path.join(os.tmpdir(), "yce-package-"));
  t.after(() => import("node:fs").then((fs) => fs.rmSync(dir, { recursive: true, force: true })));
  cpSync(WEBMAIL_PACKAGE, dir, { recursive: true });
  if (change.source) writeFileSync(path.join(dir, "source.json"), JSON.stringify({ ...webmailPackage.source, ...change.source }));
  mkdirSync(path.join(dir, "operations"), { recursive: true });
  for (const op of change.operations ?? []) writeFileSync(path.join(dir, "operations", `${op.id}.json`), JSON.stringify(op));
  return withBrowser(loadPackage(dir));
}

const readOp = (id: string, steps: Operation["steps"], extra: Partial<Operation> = {}): Operation => ({
  id, title: id, description: id, effect: "read",
  input: { type: "object", properties: { to: { type: "string" } }, additionalProperties: false },
  output: { type: "object" }, steps, returns: "out", ...extra,
});

interface Setup {
  read(id: string, input?: Record<string, unknown>, options?: { budgetMs?: number; person?: boolean; signal?: AbortSignal }): Promise<ReadResult>;
  pkg: SignedInPackage;
  db: Store;
  profiles: Profiles;
  account: Account;
}

async function setup(t: TestContext, options: { pkg?: SignedInPackage; as?: User; session?: User | null; mail?: Webmail; language?: string } = {}): Promise<Setup> {
  const pkg = options.pkg ?? webmailPackage;
  const mail = options.mail ?? webmail;
  const { home } = testHome(t);
  const db = openStore(home);
  const profiles = new Profiles({ home, db, enginePorts: [], language: options.language ?? "nl-NL", timeZone: "Europe/Amsterdam" });
  t.after(async () => (await profiles.close(), db.close()));
  const account: Account = { id: "a-1", source: "webmail", name: (options.as ?? anna).email, settings: { server: mail.origin }, addedAt: "" };
  db.prepare("insert into accounts (id, source, name, settings, added_at, added_by) values (?, ?, ?, ?, '', 'test')")
    .run(account.id, account.source, account.name, JSON.stringify(account.settings));
  const session = options.session === undefined ? (options.as ?? anna) : options.session;
  if (session) {
    const sid = await sessionOf(mail, session);
    await profiles.task(account, pkg, async (held) => (await held.automated()).context.addCookies([{ name: "sid", value: sid, url: mail.origin }]));
  }
  const read = (id: string, input: Record<string, unknown> = {}, more: { budgetMs?: number; person?: boolean; signal?: AbortSignal } = {}) =>
    runRead({ db, profiles }, { who: "device-1", account, pkg, operation: pkg.operations.find((o) => o.id === id)! as LoadedOperation, input, ...more });
  return { read, db, profiles, account, pkg };
}

const items = (result: ReadResult) => {
  assert.equal(result.outcome, "verified", JSON.stringify(result));
  return (result as unknown as { output: { items: Array<Record<string, unknown>> } }).output.items;
};
const reason = (result: ReadResult) => (result.outcome === "failed" ? result.reason : `verified ${JSON.stringify(result)}`);

test("a read is verified for the right account on a complete page, and the log keeps no result", async (t) => {
  const { read, db, account } = await setup(t);
  const inbox = items(await read("inbox.list"));
  assert.deepEqual(inbox.map((i) => i.id), ["m-1003", "m-1002", "m-1001"]);
  assert.equal(inbox[0]!.receivedAt, "2026-11-19T15:42:00.000Z");
  const unread = items(await read("inbox.list", { unreadOnly: true }));
  assert.deepEqual(unread.map((i) => i.id), ["m-1003", "m-1002"]);
  const lines = db.prepare("select who, event, detail from log where event = 'read'").all() as Array<{ who: string; detail: string }>;
  assert.equal(lines.length, 2);
  const op = webmailPackage.operations.find((o) => o.id === "inbox.list")!;
  const { queued, launch, steps, ...detail } = JSON.parse(lines[0]!.detail);
  assert.deepEqual(detail, { account: account.id, source: "webmail", operation: "inbox.list", digest: op.digest, outcome: "verified" });
  assert.equal(typeof queued, "number", "how long it waited for its turn");
  assert.equal(launch, undefined, "the browser was open already");
  assert.match(steps, /^goto \d+, extract \d+$/, "and each step, by its kind");
  assert.equal(lines[0]!.who, "device-1");
  const all = JSON.stringify(db.prepare("select * from log").all());
  for (const text of ["Bestelling", "Sanne", "m-1003", "unreadOnly"]) assert.ok(!all.includes(text), `the log holds no ${text}`);
});

test("a written date is read in the page's declared language: Dutch Gmail titles under an English profile, English ones under a Dutch profile (D30)", async (t) => {
  const dated = readOp("dated.list", [
    { goto: "/dates", query: { lang: "{input.lang}" } },
    { extract: { items: { css: "#dated tr.dated", each: { id: { get: "@data-id" }, at: { css: "td.xW span", get: "@title", type: "date" } } } }, as: "out" },
  ], { input: { type: "object", properties: { lang: { type: "string" } }, additionalProperties: false } });
  const pkg = packageWith(t, { operations: [dated] });
  const expected = [{ id: "d-1", at: "2026-12-02T14:39:00.000Z" }, { id: "d-2", at: "2026-12-01T08:05:00.000Z" }];
  const english = await setup(t, { pkg, language: "en-US" });
  assert.deepEqual(items(await english.read("dated.list", { lang: "nl" })), expected);
  assert.deepEqual(items(await english.read("dated.list", { lang: "en" })), expected);
  const dutch = await setup(t, { pkg, language: "nl-NL" });
  assert.deepEqual(items(await dutch.read("dated.list", { lang: "en" })), expected);
});

test("another account's page never passes, and the log says why", async (t) => {
  const { read, db } = await setup(t, { as: anna, session: bram });
  const result = await read("inbox.list");
  assert.equal(reason(result), "other-account");
  assert.ok(!JSON.stringify(result).includes(bram.email), "the reason does not repeat what the page shows");
  const line = db.prepare("select detail from log where event = 'read'").get() as { detail: string };
  assert.deepEqual([JSON.parse(line.detail).outcome, JSON.parse(line.detail).reason], ["failed", "other-account"]);
});

test("the list whose rows arrive in a second batch is never returned half-full", async (t) => {
  const { read } = await setup(t);
  webmail.control.setSecondBatchDelayMs(1500);
  const rows = items(await read("snoozed.list"));
  assert.deepEqual(rows.map((i) => i.id), ["z-1", "z-2", "z-3", "z-4", "z-5", "z-6"]);
  assert.equal(rows[0]!.receivedAt, "2026-11-12T10:15:00.000Z");
});

test("a page with relative dates still completes; the ad row, text without its tag and 1.2k read as specified", async (t) => {
  const { read } = await setup(t);
  const updates = items(await read("updates.list"));
  assert.deepEqual(updates.map((i) => i.id), ["u-1", "u-2", "u-3", "u-4", "u-5"]);
  assert.equal(updates[0]!.subject, "Nieuwe route voor zondag");
  assert.deepEqual(updates.map((i) => i.size), [1200, 860, 14000, 3400, 2100]);
  assert.ok(Math.abs(Date.parse(updates[0]!.at as string) - (Date.now() - 5 * 60_000)) < 3 * 60_000, `5m is ${updates[0]!.at}`);
  assert.equal(updates[4]!.at, "2025-03-03");
});

test("shadow DOM reads through open roots; a closed one fails with its reason", async (t) => {
  const { read } = await setup(t);
  assert.deepEqual(items(await read("contacts.list")).map((c) => `${c.id} ${c.state}`), ["c-1 online", "c-2 away", "c-3 offline", "c-4 online"]);
  assert.equal(reason(await read("notes.list")), "closed-shadow-root");
});

test("an empty list is verified only with its empty notice", async (t) => {
  const bare = readOp("spam.bare", [{ goto: "/spam" }, { extract: { items: { css: "#spam li.message", each: { id: { get: "@data-id" } } } }, as: "out" }]);
  const { read } = await setup(t, { pkg: packageWith(t, { operations: [bare] }) });
  assert.deepEqual(items(await read("spam.list")), [], "the notice's text shows");
  webmail.control.clearInbox(anna.email);
  assert.deepEqual(items(await read("inbox.list")), [], "the notice's element shows");
  const result = await read("spam.bare");
  assert.equal(reason(result), "incomplete", JSON.stringify(result));
});

test("an expired session and a robot check never pass", async (t) => {
  const { read } = await setup(t);
  webmail.control.setChallenge(true);
  assert.equal(reason(await read("inbox.list")), "challenge");
  webmail.control.setChallenge(false);
  webmail.control.expireSessions();
  assert.equal(reason(await read("inbox.list")), "signed-out");
});

test("a wait step before extract skips the pre-wait check yet stops immediately on challenge, signed-out or other-account", async (t) => {
  const waited = readOp("inbox.waited", [
    { goto: "/inbox" },
    { wait: "#messages li.message" },
    { extract: { items: { css: "#messages li.message", each: { id: { get: "@data-id" } } } }, as: "out" },
  ]);
  const pkg = packageWith(t, { operations: [waited] });
  const { read } = await setup(t, { pkg });
  assert.deepEqual(items(await read("inbox.waited")).map((i) => i.id), ["m-1003", "m-1002", "m-1001"]);
  webmail.control.setChallenge(true);
  const t0 = Date.now();
  assert.equal(reason(await read("inbox.waited")), "challenge");
  assert.ok(Date.now() - t0 < 10_000, "challenge stops promptly without waiting out the budget");
  webmail.control.setChallenge(false);
  webmail.control.expireSessions();
  const t1 = Date.now();
  assert.equal(reason(await read("inbox.waited")), "signed-out");
  assert.ok(Date.now() - t1 < 10_000, "signed-out stops promptly without waiting out the budget");
  const wrong = await setup(t, { pkg, as: anna, session: bram });
  const t2 = Date.now();
  assert.equal(reason(await wrong.read("inbox.waited")), "other-account");
  assert.ok(Date.now() - t2 < 10_000, "other-account stops promptly without waiting out the budget");
});

test("a page that says too many requests ends the read as rate-limited and holds the account's next run for its time; another server error ends it at once (owner, 10 December 2026)", async (t) => {
  const { read } = await setup(t);
  webmail.control.setBusy({ status: 429, retryAfter: 3 });
  let asked = Date.now();
  assert.equal(reason(await read("inbox.list")), "rate-limited");
  assert.ok(Date.now() - asked < 10_000, `the read did not wait for its page: ${Date.now() - asked} ms`);
  webmail.control.setBusy(null);
  asked = Date.now();
  items(await read("inbox.list", {}, { person: true }));
  assert.ok(Date.now() - asked >= 2_500, `the next read waited for the site's three seconds: ${Date.now() - asked} ms`);
  webmail.control.setBusy({ status: 502 });
  asked = Date.now();
  assert.equal(reason(await read("inbox.list")), "service-error");
  assert.ok(Date.now() - asked < 10_000, `${Date.now() - asked} ms`);
  webmail.control.setBusy(null);
  asked = Date.now();
  items(await read("inbox.list", {}, { person: true }));
  assert.ok(Date.now() - asked < 2_000, `a server error asks for no wait: ${Date.now() - asked} ms`);
});

test("the read through POST passes for the address its list names; without a list it is incomplete, naming the refused request", async (t) => {
  const { read } = await setup(t);
  assert.deepEqual(items(await read("starred.list")).map((i) => i.id), ["m-1003", "m-1001"]);
  const strict = await setup(t, { pkg: packageWith(t, { source: { requests: undefined } }) });
  const result = await strict.read("starred.list");
  assert.equal(reason(result), "incomplete", "a refused request is a possible cause, not the read's reason");
  assert.match((result as { detail: string }).detail, /^Step 2 \(extract\): the list is empty, .* While it ran, the page's POST \S+\/api\/rows\/starred(, \S+ \S+)* (was|were) refused, which may have kept it from completing\.$/);
});

test("scroll collects up to the limit without duplicates, keeps rows the page removed, and says where it ended", async (t) => {
  const { read } = await setup(t);
  const all = await read("all.list", { limit: 100 });
  const ids = items(all).map((i) => i.id);
  assert.equal(ids.length, 35, "more than the 20 the page holds at once");
  assert.deepEqual(ids, Array.from({ length: 35 }, (_, i) => `a-${String(35 - i).padStart(3, "0")}`));
  assert.equal((all as { end?: boolean }).end, true);
  const some = await read("all.list", { limit: 15 });
  assert.deepEqual(items(some).map((i) => i.id), ids.slice(0, 15));
  assert.equal((some as { end?: boolean }).end, false);
});

test("next follows the pages up to the limit and says where it ended", async (t) => {
  const { read } = await setup(t);
  const archive = await read("archive.list", { limit: 100 });
  assert.equal(new Set(items(archive).map((i) => i.id)).size, 35);
  assert.equal((archive as { end?: boolean }).end, true);
  const some = await read("archive.list", { limit: 12 });
  assert.deepEqual(items(some).map((i) => i.id), Array.from({ length: 12 }, (_, i) => `a-${String(35 - i).padStart(3, "0")}`));
  assert.equal((some as { end?: boolean }).end, false);
});

test("more stops at the time budget with the rows read so far, end false", async (t) => {
  const { read } = await setup(t);
  webmail.control.setMoreDelayMs(2000);
  const result = await read("all.list", { limit: 100 }, { budgetMs: 5000 });
  const n = items(result).length;
  assert.ok(n > 0 && n < 35, `${n} rows`);
  assert.equal((result as { end?: boolean }).end, false);
});

test("an operation sent or redirected outside operationOrigins is stopped, and the next read still runs", async (t) => {
  const [foreign, elsewhere] = await Promise.all([startLab(host), startLab(host, os.hostname())]);
  const mail = await startWebmail({ host, foreignOrigin: foreign.origin });
  t.after(() => Promise.all([foreign.close(), elsewhere.close(), mail.close()]));
  const inboxRead = { extract: { items: { css: "#messages li.message", each: { id: { get: "@data-id" } } } }, as: "out" } as const;
  const pkg = packageWith(t, {
    source: { origins: ["{settings.server}", foreign.origin] },
    operations: [
      readOp("out", [{ goto: "/out", query: { to: "{input.to}" } }, inboxRead]),
      readOp("link", [{ goto: "/inbox" }, { click: "a#foreign-link" }, inboxRead]),
      readOp("away", [{ goto: `${foreign.origin}/page` }, inboxRead]),
    ],
  });
  const { read } = await setup(t, { pkg, mail });
  assert.equal(reason(await read("out", { to: `${foreign.origin}/page` })), "outside-origins", "redirected to a site the browser may load");
  assert.equal(reason(await read("out", { to: `${elsewhere.origin}/page` })), "outside-origins", "redirected to a site the browser may not load");
  assert.equal(reason(await read("link")), "outside-origins", "a click");
  const pages = () => foreign.seen.filter((s) => s === "GET /page").length;
  const before = pages();
  assert.equal(reason(await read("away")), "outside-origins", "sent there");
  assert.equal(pages(), before, "a goto outside is refused before it goes");
  assert.deepEqual(elsewhere.seen, []);
  assert.deepEqual(items(await read("inbox.list")).map((i) => i.id), ["m-1003", "m-1002", "m-1001"]);
});

test("a page that does not close takes its browser with it, and the next read still runs", async (t) => {
  const { read, profiles, account } = await setup(t);
  const browser = () => profiles.task(account, webmailPackage, async (held) => (await held.automated()).context);
  const stuck = (page: { close(): Promise<void> }) => void (page.close = () => new Promise<void>(() => {}));
  const first = await browser();
  const firstClosed = new Promise((resolve) => first.once("close", resolve));
  first.once("page", stuck);
  const started = Date.now();
  assert.equal(reason(await read("inbox.list", {}, { budgetMs: 1 })), "incomplete");
  assert.ok(Date.now() - started < 15_000, `${Date.now() - started} ms`);
  await firstClosed;
  assert.deepEqual(items(await read("inbox.list")).map((i) => i.id), ["m-1003", "m-1002", "m-1001"]);
  const second = await browser();
  const secondClosed = new Promise((resolve) => second.once("close", resolve));
  for (const page of second.pages()) stuck(page);
  assert.deepEqual(items(await read("inbox.list")).map((i) => i.id), ["m-1003", "m-1002", "m-1001"]);
  await secondClosed;
});

test("a page that changes between the account check and a click never passes", async (t) => {
  const origin = await site(t, {
    "/mine": `${header(anna.email)}<div style="height:3000px"></div><button id="go">Go</button>
      <script>addEventListener("scroll", () => location.replace("/other"), { once: true });</script>`,
    "/other": `${header(bram.email)}<button id="go">Go</button><p id="data">B</p>`,
  });
  const pkg = packageWith(t, {
    operations: [readOp("flip", [{ goto: "/mine" }, { click: "#go" }, { extract: { data: { page: "#data", default: null } }, as: "out" }])],
  });
  const { read } = await setup(t, { pkg, mail: { origin } as Webmail, session: null });
  const result = await read("flip");
  assert.equal(result.outcome, "failed", JSON.stringify(result));
  assert.ok(["incomplete", "other-account"].includes(reason(result)), JSON.stringify(result));
});

test("a refused request is in the log as its method and address, without its query", async (t) => {
  const origin = await site(t, {
    "/page": `${header(anna.email)}<p id="data">A</p><script>fetch("/track?who=anna&n=1#x", { method: "POST", body: "x" }).catch(() => {});</script>`,
  });
  const pkg = packageWith(t, { operations: [readOp("page", [{ goto: "/page" }, { extract: { data: { page: "#data" } }, as: "out" }])] });
  const { read, db } = await setup(t, { pkg, mail: { origin } as Webmail, session: null });
  assert.deepEqual(await read("page"), { outcome: "verified", output: { data: "A" } });
  const refused = (db.prepare("select who, detail from log where event = 'refused'").all() as Array<{ who: string; detail: string }>)
    .map((l) => ({ who: l.who, ...JSON.parse(l.detail) })).filter((d) => d.by === "gate");
  const { digest } = pkg.operations.find((o) => o.id === "page")!;
  assert.deepEqual(refused, [{ who: "device-1", account: "a-1", operation: "page", digest, by: "gate", method: "POST", address: `${origin}/track` }], "with who asked, the operation and its digest");
});

test("an address the page asks for off the source's lists is refused and named in the result; once listed it loads (owner, 8 December 2026)", async (t) => {
  const other: string[] = [];
  const elsewhere = await site(t, { "/pic.png": { type: "image/png", body: PIXEL } }, other);
  const origin = await site(t, { "/page": `${header(anna.email)}<p id="data">A</p><img src="${elsewhere}/pic.png">` });
  const op = readOp("page", [{ goto: "/page" }, { extract: { data: { page: "#data" } }, as: "out" }]);
  const off = packageWith(t, { operations: [op] });
  const { read } = await setup(t, { pkg: off, mail: { origin } as Webmail, session: null });
  assert.deepEqual(await read("page"), { outcome: "verified", output: { data: "A" }, unlisted: [elsewhere] });
  assert.deepEqual(other, [], "refused before it reached the other site");
  const listed = packageWith(t, { source: { origins: ["{settings.server}", elsewhere] }, operations: [op] });
  const again = await setup(t, { pkg: listed, mail: { origin } as Webmail, session: null });
  assert.deepEqual(await again.read("page"), { outcome: "verified", output: { data: "A" } });
  assert.deepEqual(other, ["/pic.png"]);
});

test("a WebSocket the page opens to an address off the source's lists is named in the result too, by the scheme and port the page used", async (t) => {
  const origin = await site(t, { "/page": `${header(anna.email)}<p id="data">A</p><script>new WebSocket("wss://socket.unlisted.test/live"); new WebSocket("ws://plain.unlisted.test:8080/live"); new WebSocket("wss://plain.unlisted.test:8080/live");</script>` });
  const pkg = packageWith(t, { operations: [readOp("page", [{ goto: "/page" }, { extract: { data: { page: "#data" } }, as: "out" }])] });
  const { read } = await setup(t, { pkg, mail: { origin } as Webmail, session: null });
  assert.deepEqual(await read("page"), { outcome: "verified", output: { data: "A" }, unlisted: ["http://plain.unlisted.test:8080", "https://plain.unlisted.test:8080", "https://socket.unlisted.test"] });
});

test("an event stream the page keeps open, fetched as X does, does not keep the page from being complete", async (t) => {
  const origin = await site(t, {
    "/page": `${header(anna.email)}<p id="data">A</p><script>fetch("/stream").then((r) => r.body.getReader().read()).catch(() => {});</script>`,
  });
  const pkg = packageWith(t, { operations: [readOp("page", [{ goto: "/page" }, { extract: { data: { page: "#data" } }, as: "out" }])] });
  const { read } = await setup(t, { pkg, mail: { origin } as Webmail, session: null });
  assert.deepEqual(await read("page", {}, { budgetMs: LONG_REQUEST_MS }), { outcome: "verified", output: { data: "A" } });
});

test("a goto with a # part opens the page there, also when a later goto changes only that part", async (t) => {
  const origin = await site(t, {
    "/app": `${header(anna.email)}<p id="data"></p>
      <script>const show = () => (document.getElementById("data").textContent = decodeURIComponent(location.hash.slice(1)));
      show(); addEventListener("hashchange", show);</script>`,
  });
  const data = (as: string) => ({ extract: { data: { page: "#data" } }, as }) as const;
  const pkg = packageWith(t, {
    operations: [readOp("hash", [{ goto: "/app#all/{input.to}" }, data("first"), { goto: "/app#{first.data}-again" }, data("out")], {
      output: { type: "object", properties: { data: { const: "all/m 7-again" } } },
    })],
  });
  const { read } = await setup(t, { pkg, mail: { origin } as Webmail, session: null });
  const result = await read("hash", { to: "m 7" });
  assert.deepEqual(result, { outcome: "verified", output: { data: "all/m 7-again" } }, "the second address is made from what the first page showed");
});

const header = (who: string) => `<header><span id="account-email">${who}</span></header>`;

async function site(t: TestContext, pages: Record<string, string | { type: string; body: Uint8Array; stall?: true }>, asked: string[] = []): Promise<string> {
  const server = http.createServer((req, res) => {
    const where = new URL(req.url ?? "/", "http://site").pathname;
    asked.push(where);
    if (where === "/stream") return void res.writeHead(200, { "content-type": "text/event-stream" }).write(": open\n\n");
    const page = pages[where];
    if (!page) return void res.writeHead(404).end();
    if (typeof page !== "string" && page.stall) return void res.writeHead(200, { "content-type": page.type }).write(page.body.slice(0, 4));
    if (typeof page !== "string") return void res.writeHead(200, { "content-type": page.type }).end(page.body);
    res.setHeader("content-type", "text/html");
    res.end(`<!doctype html><meta charset="utf-8">${page}`);
  });
  await new Promise<void>((resolve) => server.listen(0, host, resolve));
  t.after(() => new Promise<void>((resolve) => (server.closeAllConnections(), server.close(() => resolve()))));
  return `http://${host}:${(server.address() as net.AddressInfo).port}`;
}

test("a picture is the image the page itself loaded at its address, kept by its id; one it did not load, or no picture, is null and asked for by nobody", async (t) => {
  const asked: string[] = [];
  const origin = await site(t, {
    "/posts": `${header(anna.email)}<ul>
      <li><a>One</a><img src="/pic/1.png"></li>
      <li><a>Two</a><img src="/pic/svg"></li>
      <li><a>Three</a><img data-src="/pic/never.png"></li>
      <li><a>Four</a></li></ul>`,
    "/pic/1.png": { type: "image/png", body: PIXEL },
    "/pic/svg": { type: "image/svg+xml", body: new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>") },
    "/pic/never.png": { type: "image/png", body: PNG(2) },
  }, asked);
  const each = { title: { css: "a" }, picture: [{ css: "img[src]", get: "@src", type: "picture", default: null }, { css: "img", get: "@data-src", type: "picture", default: null }] };
  const pkg = packageWith(t, { operations: [readOp("posts", [{ goto: "/posts" }, { extract: { items: { css: "li", each } }, as: "out" } as any])] });
  const { read, db } = await setup(t, { pkg, mail: { origin } as Webmail, session: null });
  const rows = items(await read("posts"));
  const id = createHash("sha256").update(PIXEL).digest("hex");
  assert.deepEqual(rows.map((r) => r.picture), [id, null, null, null]);
  assert.deepEqual(new Pictures(db).get(id), { type: "image/png", bytes: PIXEL });
  assert.equal(asked.filter((a) => a === "/pic/1.png").length, 1, "the page's own request, no second one");
  assert.ok(!asked.includes("/pic/never.png"), "an address the page did not load is never asked for");
  assert.ok(!JSON.stringify(db.prepare("select * from log").all()).includes("/pic/"), "the log holds no picture's address");
});

test("a picture the page holds is taken without a request: a blob or data image, a canvas, a video's frame, a background; a short clip it holds is kept as one", async (t) => {
  const asked: string[] = [];
  const origin = await site(t, { "/chat": `${header(anna.email)}${HELD_MEDIA}` }, asked);
  const pkg = packageWith(t, { operations: [readOp("chat", [{ goto: "/chat" }, { wait: "body[data-ready]" }, { extract: { items: { css: "li", each: HELD_EACH } }, as: "out" } as any])] });
  const { read, db } = await setup(t, { pkg, mail: { origin } as Webmail, session: null });
  const rows = items(await read("chat"));
  const pixel = createHash("sha256").update(PIXEL).digest("hex");
  assert.deepEqual(rows.slice(0, 2).map((r) => r.picture), [pixel, pixel], "a blob: and a data: picture, its own bytes");
  const pictures = new Pictures(db);
  assert.equal(pictures.get(rows[2]!.picture as string)?.type, "image/webp", "what the canvas draws");
  assert.equal(pictures.get(rows[3]!.picture as string)?.type, "image/webp", "the frame the video shows, its still");
  assert.equal(pictures.get(rows[3]!.clip as string)?.type, "video/webm", "the clip itself");
  assert.equal(rows[4]!.picture, pixel, "a background a style sets");
  assert.deepEqual(rows.filter((_, i) => i !== 3).map((r) => r.clip), [null, null, null, null]);
  assert.deepEqual(asked.filter((a) => a !== "/chat" && a !== "/favicon.ico"), [], "nothing asked for but the page");
  assert.ok(!JSON.stringify(db.prepare("select * from log").all()).includes("blob:"), "the log holds no address");
});

test("an image whose body never ends is no picture, and the read still ends within its budget", async (t) => {
  const origin = await site(t, {
    "/posts": `${header(anna.email)}<ul><li><a>One</a><img src="/pic/stall.png"></li></ul>`,
    "/pic/stall.png": { type: "image/png", body: PIXEL, stall: true },
  });
  const each = { title: { css: "a" }, picture: { css: "img", get: "@src", type: "picture", default: null } };
  const pkg = packageWith(t, { operations: [readOp("posts", [{ goto: "/posts" }, { extract: { items: { css: "li", each } }, as: "out" } as any])] });
  const { read } = await setup(t, { pkg, mail: { origin } as Webmail, session: null });
  const started = Date.now();
  const rows = items(await read("posts", {}, { budgetMs: 15_000 }));
  assert.deepEqual(rows.map((r) => r.picture), [null]);
  assert.ok(Date.now() - started < 16_000, `${Date.now() - started} ms`);
});

test("a read nobody waits for any more stops, is logged as stopped, and frees the account for the next", async (t) => {
  const { read, db } = await setup(t);
  webmail.control.setDelayMs(4000);
  t.after(() => webmail.control.setDelayMs(0));
  const gone = new AbortController();
  const since = Date.now();
  const first = read("inbox.list", {}, { person: true, signal: gone.signal });
  setTimeout(() => gone.abort(), 500);
  await assert.rejects(first, Stopped);
  webmail.control.setDelayMs(0);
  assert.deepEqual(items(await read("inbox.list", {}, { person: true })).map((i) => i.id), ["m-1003", "m-1002", "m-1001"]);
  assert.ok(Date.now() - since < 4000, `the next read did not wait for the slow page: ${Date.now() - since} ms`);
  const outcomes = (db.prepare("select detail from log where event = 'read'").all() as Array<{ detail: string }>).map((l) => JSON.parse(l.detail));
  assert.deepEqual(outcomes.map((d) => [d.outcome, d.person]), [["stopped", true], ["verified", true]]);
});

test("warming starts the browser at the page the read starts from, reads nothing, and the read after it is a person's", async (t) => {
  const { read, db, profiles, account, pkg } = await setup(t);
  const operation = pkg.operations.find((o) => o.id === "inbox.list")! as LoadedOperation;
  await warmRead({ db, profiles }, { account, pkg, operation, input: {} });
  const url = await profiles.task(account, pkg, async (held) => (await held.automated()).context.pages().map((p) => p.url()));
  assert.ok(url.some((u) => u.startsWith(`${webmail.origin}/`) && !u.endsWith("/login")), JSON.stringify(url));
  assert.equal(db.prepare("select count(*) as n from log where event = 'read'").get()!.n, 0, "warming is no read");
  assert.equal(items(await read("inbox.list", {}, { person: true })).length, 3);
  const mail = pkg.operations.find((o) => o.id === "inbox.list")!;
  const withInput = await warmRead({ db, profiles }, { account, pkg, operation: { ...mail, manifest: { ...mail.manifest, steps: [{ goto: "/mail/{input.id}" }, ...mail.manifest.steps!.slice(1)] } } as LoadedOperation, input: {} });
  assert.equal(withInput, undefined, "a start page that needs an input it was not given loads nothing, and fails nothing");
});

test("the read log names the request that kept the page from being quiet, by its address without its query", async (t) => {
  const origin = await site(t, {
    "/page": `${header(anna.email)}<p id="data">A</p><script>fetch("/poll?secret=1").then((r) => r.body.getReader().read()).catch(() => {});</script>`,
    "/poll": { type: "text/plain", body: new TextEncoder().encode("hold on"), stall: true },
  });
  const pkg = packageWith(t, { operations: [readOp("page", [{ goto: "/page" }, { extract: { data: { page: "#data" } }, as: "out" }])] });
  const { read, db } = await setup(t, { pkg, mail: { origin } as Webmail, session: null });
  assert.deepEqual(await read("page", {}, { budgetMs: LONG_REQUEST_MS + 5000 }), { outcome: "verified", output: { data: "A" } });
  const { quiet } = JSON.parse((db.prepare("select detail from log where event = 'read'").get() as { detail: string }).detail);
  const [address, ms] = quiet.split(" ");
  assert.equal(address, `${origin}/poll`);
  assert.ok(Number(ms) >= LONG_REQUEST_MS - 1000, quiet);
});
