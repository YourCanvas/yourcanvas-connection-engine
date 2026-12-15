import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { startWebmail, WEBMAIL_USERS, type Webmail } from "../fixtures/webmail/server.ts";

const [anna, bram] = WEBMAIL_USERS;
let webmail: Webmail;

before(async () => {
  webmail = await startWebmail({ foreignOrigin: "http://127.0.0.1:9" });
});
after(() => webmail.close());
beforeEach(() => webmail.control.reset());

async function signIn(user: { email: string; password: string }, on: Webmail = webmail): Promise<string> {
  const res = await fetch(`${on.origin}/login`, {
    method: "POST",
    body: new URLSearchParams({ username: user.email, password: user.password }),
    redirect: "manual",
  });
  assert.equal(res.status, 303);
  assert.equal(res.headers.get("location"), "/inbox");
  const cookie = res.headers.get("set-cookie");
  assert.match(cookie ?? "", /^sid=[0-9a-f]+; Path=\/; HttpOnly/);
  return cookie!.split(";")[0]!;
}

async function get(pathname: string, cookie?: string, headers: Record<string, string> = {}) {
  const res = await fetch(webmail.origin + pathname, { headers: { ...headers, ...(cookie ? { cookie } : {}) }, redirect: "manual" });
  return { status: res.status, location: res.headers.get("location"), type: res.headers.get("content-type"), html: await res.text() };
}

async function post(pathname: string, cookie: string | undefined, body: string | URLSearchParams) {
  const res = await fetch(webmail.origin + pathname, { method: "POST", headers: cookie ? { cookie } : {}, body, redirect: "manual" });
  return { status: res.status, location: res.headers.get("location"), type: res.headers.get("content-type"), text: await res.text() };
}

const count = (html: string, re: RegExp) => html.match(new RegExp(re, "g"))?.length ?? 0;

test("signs in with the right password and shows the account and its inbox", async () => {
  const cookie = await signIn(anna);
  const inbox = await get("/inbox", cookie);
  assert.equal(inbox.status, 200);
  assert.match(inbox.html, /<span class="account" id="account-email">anna@webmail\.test<\/span>/);
  assert.equal(count(inbox.html, /<li class="message"/), 3);
  assert.doesNotMatch(inbox.html, /inbox-empty/);
  assert.match((await get("/login", cookie)).html, /id="account-email">anna@webmail\.test/);
});

test("a wrong password shows an error and stays signed out", async () => {
  const res = await post("/login", undefined, new URLSearchParams({ username: anna.email, password: "wrong" }));
  assert.equal(res.status, 200);
  assert.match(res.text, /id="login-error"/);
  assert.doesNotMatch(res.text, /data-signed-in/);
});

test("signed out, every mail page redirects to the login page, which has the sign-in form", async () => {
  for (const pathname of ["/inbox", "/sent", "/compose", "/message/m-1003"]) {
    const res = await get(pathname);
    assert.equal(res.status, 303, pathname);
    assert.equal(res.location, "/login", pathname);
  }
  const login = await get("/login");
  for (const id of ["login-form", "username", "password", "login-submit"]) assert.match(login.html, new RegExp(`id="${id}"`));
});

test("signing out through the link ends the session", async () => {
  const cookie = await signIn(anna);
  assert.equal((await get("/logout", cookie)).location, "/login");
  assert.equal((await get("/inbox", cookie)).location, "/login");
});

test("the second user sees their own inbox, and an empty one with its marker when started so", async () => {
  const cookie = await signIn(bram);
  const inbox = await get("/inbox", cookie);
  assert.match(inbox.html, /id="account-email">bram@webmail\.test/);
  assert.equal(count(inbox.html, /<li class="message"/), 2);
  assert.match((await get("/sent", cookie)).html, /<p id="sent-empty">/);

  const other = await startWebmail({ emptyInboxFor: bram.email });
  try {
    const res = await fetch(`${other.origin}/inbox`, { headers: { cookie: await signIn(bram, other) } });
    const html = await res.text();
    assert.match(html, /<p id="inbox-empty">/);
    assert.doesNotMatch(html, /class="message"/);
  } finally {
    await other.close();
  }
});

test("the unread filter is done by the site and keeps the empty marker", async () => {
  const cookie = await signIn(anna);
  assert.equal(count((await get("/inbox?unread=1", cookie)).html, /<li class="message"/), 2);
  webmail.control.clearInbox(anna.email);
  webmail.control.addMessage(anna.email, { from: "Oma <oma@familie.test>", subject: "Zondag koffie?", unread: false });
  assert.match((await get("/inbox?unread=1", cookie)).html, /<p id="inbox-empty">No unread messages\.<\/p>/);
});

test("a message has its own page with sender, subject, time and body, and opening it marks it read", async () => {
  const cookie = await signIn(anna);
  const inbox = (await get("/inbox", cookie)).html;
  assert.match(inbox, /<a class="subject" href="\/message\/m-1003">Bestelling taart voor zaterdag<\/a>/);
  assert.match(inbox, /data-id="m-1003" data-unread="true"/);
  const message = await get("/message/m-1003", cookie);
  assert.equal(message.status, 200);
  assert.match(message.html, /<article id="message" data-id="m-1003">/);
  assert.match(message.html, /<span class="from">Sanne de Vries &lt;sanne@bakkerij-devries\.test&gt;<\/span>/);
  assert.match(message.html, /<h1 class="subject">Bestelling taart voor zaterdag<\/h1>/);
  assert.match(message.html, /<time class="received" datetime="2026-11-19T15:42:00.000Z">2026-11-19 15:42<\/time>/);
  assert.match(message.html, /<div class="body">Hoi Anna, je appeltaart voor twaalf personen/);
  assert.match(message.html, /id="account-email">anna@webmail\.test/);
  assert.match((await get("/inbox", cookie)).html, /data-id="m-1003" data-unread="false"/);
});

test("a message page is only for its signed-in owner", async () => {
  const other = await get("/message/m-1003", await signIn(bram));
  assert.equal(other.status, 404);
  assert.doesNotMatch(other.html, /appeltaart/);
  assert.equal((await get("/message/m-9999", await signIn(anna))).status, 404);
});

test("expireSessions signs everyone out", async () => {
  const cookie = await signIn(anna);
  webmail.control.expireSessions();
  assert.equal((await get("/inbox", cookie)).location, "/login");
});

test("setChallenge shows the challenge on every page, also right after sign-in", async () => {
  const cookie = await signIn(anna);
  webmail.control.setChallenge(true);
  for (const pathname of ["/login", "/inbox", "/sent", "/compose", "/updates", "/archive"]) {
    const page = await get(pathname, cookie);
    assert.match(page.html, /<section id="challenge">/, pathname);
    assert.doesNotMatch(page.html, /data-signed-in|class="message"/, pathname);
  }
  assert.match((await get("/inbox", await signIn(anna))).html, /id="challenge"/);
  webmail.control.setChallenge(false);
  assert.match((await get("/inbox", cookie)).html, /class="message"/);
});

test("setRedesigned redesigns inbox and sent, without the old classes or an empty marker", async () => {
  const cookie = await signIn(anna);
  webmail.control.setRedesigned(true);
  const inbox = await get("/inbox", cookie);
  assert.match(inbox.html, /class="mx-row/);
  assert.doesNotMatch(inbox.html, /id="messages"|class="message"|inbox-empty/);
  assert.match(inbox.html, /id="account-email">anna@webmail\.test/);
  const sent = await get("/sent", cookie);
  assert.match(sent.html, /class="sx-row"/);
  assert.doesNotMatch(sent.html, /id="sent"|sent-message|sent-empty/);
  webmail.control.clearInbox(anna.email);
  assert.doesNotMatch((await get("/inbox", cookie)).html, /inbox-empty/);
});

async function sendMail(cookie: string, fields: Record<string, string>) {
  const res = await post("/send", cookie, new URLSearchParams({ body: "Tot zaterdag!", ...fields }));
  return { html: res.text, id: /<span id="sent-id">([^<]+)<\/span>/.exec(res.text)?.[1] };
}

test("a sent message gets a receipt with recipient, subject, time and id, and appears in Sent", async () => {
  const cookie = await signIn(anna);
  const before = Date.now();
  const { html, id } = await sendMail(cookie, { to: "sanne@bakkerij-devries.test", subject: "Taart om 10 uur" });
  assert.match(id ?? "", /^s-\d+$/);
  assert.match(html, /<span class="to">sanne@bakkerij-devries\.test<\/span>/);
  assert.match(html, /<span class="subject">Taart om 10 uur<\/span>/);
  const sentAt = /<time class="sent-at" datetime="([^"]+)">/.exec(html)![1]!;
  assert.ok(Date.parse(sentAt) >= before - 1000 && Date.parse(sentAt) <= Date.now());
  const sent = await get("/sent", cookie);
  assert.match(sent.html, new RegExp(`data-id="${id}">\\s*<span class="to">sanne@bakkerij-devries\\.test</span> <span class="subject">Taart om 10 uur</span>\\s*<time class="sent-at" datetime="${sentAt}">`));
});

test("setSendDrops answers with an id but stores nothing", async () => {
  const cookie = await signIn(anna);
  webmail.control.setSendDrops(true);
  const { id } = await sendMail(cookie, { to: "sanne@bakkerij-devries.test", subject: "Komt nooit aan" });
  assert.ok(id);
  assert.doesNotMatch((await get("/sent", cookie)).html, new RegExp(`data-id="${id}"`));
});

test("setSendInPage sends from the compose page's script, which gets the receipt alone", async () => {
  const cookie = await signIn(anna);
  webmail.control.setSendInPage(true);
  const compose = await get("/compose", cookie);
  assert.match(compose.html, /<form id="compose-form"[^>]* data-in-page>/);
  assert.match(compose.html, /data-page="compose"/);
  const res = await fetch(`${webmail.origin}/send`, {
    method: "POST", headers: { cookie, "x-in-page": "1" }, body: new URLSearchParams({ to: "sanne@bakkerij-devries.test", subject: "Hier", body: "x" }),
  });
  const html = await res.text();
  assert.match(html, /^<p id="send-result">/);
  assert.doesNotMatch(html, /<html/);
  const id = /<span id="sent-id">([^<]+)</.exec(html)![1]!;
  assert.match((await get("/sent", cookie)).html, new RegExp(`data-id="${id}"`));
});

test("setDelayMs slows every page down", async () => {
  webmail.control.setDelayMs(150);
  const started = performance.now();
  await get("/login");
  assert.ok(performance.now() - started >= 140);
});

test("addMessage, clearInbox and reset change the inbox", async () => {
  const cookie = await signIn(anna);
  const id = webmail.control.addMessage(anna.email, { from: "Pieter <pieter@buren.test>", subject: "Pakketje voor jou" });
  assert.match((await get("/inbox", cookie)).html, new RegExp(`data-id="${id}" data-unread="true"`));
  webmail.control.clearInbox(anna.email);
  assert.match((await get("/inbox", cookie)).html, /inbox-empty/);
  webmail.control.reset();
  assert.equal((await get("/inbox", cookie)).location, "/login");
  assert.equal(count((await get("/inbox", await signIn(anna))).html, /<li class="message"/), 3);
});

test("the HTTP control endpoint runs the same switches", async () => {
  const cookie = await signIn(anna);
  const call = (name: string, args?: unknown[]) =>
    fetch(`${webmail.origin}/__control/${name}`, { method: "POST", body: args ? JSON.stringify(args) : undefined });
  const added = await call("addMessage", [anna.email, { from: "Bank <info@bank.test>", subject: "Nieuw afschrift" }]);
  assert.equal(added.status, 200);
  const { result: id } = (await added.json()) as { result: string };
  assert.match((await get("/inbox", cookie)).html, new RegExp(`data-id="${id}"`));
  assert.equal((await call("setChallenge", [true])).status, 200);
  assert.match((await get("/inbox", cookie)).html, /id="challenge"/);
  assert.equal((await call("reset")).status, 200);
  assert.equal((await get("/inbox", cookie)).location, "/login");
  assert.equal((await call("nope")).status, 404);
  assert.equal((await call("clearInbox", ["nobody@webmail.test"])).status, 400);
});

test("with a foreign origin, signed-in pages load from it and the inbox links to it", async () => {
  const inbox = (await get("/inbox", await signIn(anna))).html;
  assert.match(inbox, /<img class="tracker" src="http:\/\/127\.0\.0\.1:9\/pixel\.png"/);
  assert.match(inbox, /<script src="http:\/\/127\.0\.0\.1:9\/track\.js">/);
  assert.match(inbox, /<a id="foreign-link" href="http:\/\/127\.0\.0\.1:9\/">/);
  assert.doesNotMatch((await get("/login")).html, /127\.0\.0\.1:9/);
});

test("several webmails run at once, each on the port it is given, each with its own sessions", async () => {
  const a = await startWebmail();
  const free = a.port;
  await a.close();
  const [one, two] = await Promise.all([startWebmail({ port: free }), startWebmail({ port: 0 })]);
  try {
    assert.equal(one.port, free);
    assert.equal(one.origin, `http://127.0.0.1:${free}`);
    assert.notEqual(two.port, one.port);
    const cookie = await signIn(anna, one);
    const here = await fetch(`${one.origin}/inbox`, { headers: { cookie }, redirect: "manual" });
    const there = await fetch(`${two.origin}/inbox`, { headers: { cookie }, redirect: "manual" });
    assert.equal(here.status, 200);
    assert.equal(there.headers.get("location"), "/login");
  } finally {
    await Promise.all([one.close(), two.close()]);
  }
});

const ids = (html: string, cls: string) => [...html.matchAll(new RegExp(`<li class="${cls}" data-id="([^"]+)"`, "g"))].map((m) => m[1]);

test("the archive has 35 messages, 10 a page, newest first, with an Older link up to the last page", async () => {
  const cookie = await signIn(anna);
  const first = await get("/archive", cookie);
  assert.deepEqual(ids(first.html, "archived"), Array.from({ length: 10 }, (_, i) => `a-${String(35 - i).padStart(3, "0")}`));
  assert.match(first.html, /<a id="older" rel="next" href="\/archive\?page=2">Older<\/a>/);
  assert.doesNotMatch(first.html, /id="newer"/);
  assert.match(first.html, /<span id="page-info">Page 1 of 4<\/span>/);
  assert.match(first.html, /id="account-email">anna@webmail\.test/);
  const seen = new Set<string>();
  for (let n = 1; n <= 4; n++) for (const id of ids((await get(`/archive?page=${n}`, cookie)).html, "archived")) seen.add(id!);
  assert.equal(seen.size, 35);
  const last = await get("/archive?page=4", cookie);
  assert.deepEqual(ids(last.html, "archived"), ["a-005", "a-004", "a-003", "a-002", "a-001"]);
  assert.doesNotMatch(last.html, /id="older"/);
  assert.match(last.html, /<a id="newer" href="\/archive\?page=3">Newer<\/a>/);
  assert.match(first.html, /<li class="archived" data-id="a-035">\s*<span class="from">[^<]+<\/span> <span class="subject">[^<]+<\/span>\s*<time class="received" datetime="[^"]+">/);
  assert.equal((await get("/archive?page=5", cookie)).status, 404);
  assert.equal((await get("/archive")).location, "/login");
});

async function getJson(pathname: string, cookie?: string) {
  const res = await fetch(webmail.origin + pathname, { headers: cookie ? { cookie } : {}, redirect: "manual" });
  return { status: res.status, type: res.headers.get("content-type"), body: res.status === 200 ? await res.json() : undefined };
}

test("All mail is a scrolling box that loads the archive in batches of 10 by GET until there is no next batch", async () => {
  const cookie = await signIn(anna);
  const page = await get("/all", cookie);
  assert.match(page.html, /<body data-page="all">/);
  assert.match(page.html, /<div id="all" [^>]*style="[^"]*overflow-y: auto[^"]*"><ul id="all-rows"><\/ul><p id="all-end" hidden>That is all your mail\.<\/p><\/div>/);
  assert.match(page.html, /<script type="module" src="\/app\.js"><\/script>/);
  assert.match(page.html, /id="account-email">anna@webmail\.test/);
  const seen: string[] = [];
  let from: number | null = 0;
  while (from !== null) {
    const batch = await getJson(`/api/all?from=${from}`, cookie);
    assert.equal(batch.status, 200);
    assert.match(batch.type ?? "", /^application\/json/);
    const { rows, next } = batch.body as { rows: { id: string; from: string; subject: string; receivedAt: string }[]; next: number | null };
    assert.ok(rows.length <= 10);
    seen.push(...rows.map((r) => r.id));
    from = next;
  }
  assert.equal(seen.length, 35);
  assert.equal(new Set(seen).size, 35);
  assert.equal(seen[0], "a-035");
  assert.equal(seen.at(-1), "a-001");
  assert.equal((await getJson("/api/all?from=0")).status, 401);
});

test("Contacts sit in open shadow roots, one nested in each row, beside a closed one", async () => {
  const cookie = await signIn(anna);
  const { html } = await get("/contacts", cookie);
  assert.match(html, /id="account-email">anna@webmail\.test/);
  const book = /<wm-addressbook id="addressbook"><template shadowrootmode="open">([^]*?)<\/template><\/wm-addressbook>\n/.exec(html)?.[1];
  assert.ok(book, "an open shadow root holds the address book");
  assert.match(book, /<ul class="contacts">/);
  assert.equal(count(book, /<li class="contact" data-id="c-\d+">/), 4);
  assert.match(
    book,
    /<li class="contact" data-id="c-1"><span class="name">Sanne de Vries<\/span> <span class="email">sanne@bakkerij-devries\.test<\/span> <wm-presence><template shadowrootmode="open"><span class="state">online<\/span><\/template><\/wm-presence><\/li>/,
  );
  assert.match(html, /<wm-notes id="notes"><template shadowrootmode="closed"><p class="note">[^<]+<\/p><\/template><\/wm-notes>/);
  assert.doesNotMatch(html, /app\.js/, "the shadow roots need no page script");
});

test("Updates groups rows under a list name, with times the page labels itself, sizes like 1.2k, a tag inside a subject and an ad row told apart only by its text", async () => {
  const cookie = await signIn(anna);
  const requested = Date.now();
  const { html } = await get("/updates", cookie);
  assert.match(html, /<body data-page="updates">/);
  assert.match(html, /<script type="module" src="\/app\.js"><\/script>/);
  const groups = [...html.matchAll(/<section class="list"><h2 class="list-name">([^<]+)<\/h2>\n<ul>([^]*?)<\/ul><\/section>/g)];
  assert.deepEqual(groups.map((g) => g[1]), ["Fietsclub De Molen", "Gemeente Utrecht"]);
  const rows = [...html.matchAll(/<li class="update" data-id="([^"]+)">([^]*?)<\/li>/g)].map(([, id, inner]) => ({
    id,
    inner: inner!,
    ago: requested - Date.parse(/<time class="when" datetime="([^"]+)"><\/time>/.exec(inner!)![1]!),
  }));
  assert.deepEqual(rows.map((r) => r.id), ["u-1", "u-90", "u-2", "u-3", "u-4", "u-5"]);
  const row = (id: string) => rows.find((r) => r.id === id)!;
  assert.match(row("u-1").inner, /<span class="from">Joris Bakker<\/span> <span class="subject">Nieuwe route voor zondag <span class="tag">Nieuwsbrief<\/span><\/span> <time class="when"/);
  assert.match(row("u-1").inner, /<span class="size">1\.2k<\/span>/);
  assert.ok(Math.abs(row("u-1").ago - 5 * 60_000) < 5_000);
  assert.ok(Math.abs(row("u-2").ago - 3 * 3_600_000) < 5_000);
  assert.ok(Math.abs(row("u-4").ago - 9 * 86_400_000) < 5_000);
  assert.match(row("u-5").inner, /datetime="2025-03-03T10:00:00\.000Z"/);
  assert.match(row("u-90").inner, /<span class="from">FietsXL<\/span> <span class="badge">Ad<\/span> <span class="subject">/);
  assert.doesNotMatch(row("u-90").inner, /class="size"/);
  for (const r of rows.filter((r) => r.id !== "u-90")) assert.doesNotMatch(r.inner, /badge/);
  assert.deepEqual([...html.matchAll(/<span class="size">([^<]+)<\/span>/g)].map((m) => m[1]), ["1.2k", "860", "14k", "3.4k", "2.1k"]);
});

async function postJson(pathname: string, cookie: string | undefined, body: unknown) {
  const res = await fetch(webmail.origin + pathname, {
    method: "POST",
    headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
}

test("Starred is an empty shell whose rows come from a POST to /api/rows/<folder>", async () => {
  const cookie = await signIn(anna);
  const { html } = await get("/starred", cookie);
  assert.match(html, /<body data-page="starred">/);
  assert.match(html, /<ul id="starred"><\/ul>/);
  assert.match(html, /<p id="counts"><\/p>/);
  assert.doesNotMatch(html, /m-1003/);
  const starred = await postJson("/api/rows/starred", cookie, { page: 0 });
  assert.equal(starred.status, 200);
  assert.deepEqual(starred.body.rows.map((r: { id: string }) => r.id), ["m-1003", "m-1001"]);
  assert.deepEqual(Object.keys(starred.body.rows[0]).sort(), ["from", "id", "receivedAt", "subject", "unread"]);
  assert.equal((await postJson("/api/rows/inbox", cookie, {})).body.rows.length, 3);
  assert.equal((await postJson("/api/rows/nope", cookie, {})).status, 404);
  assert.equal((await postJson("/api/rows/starred/extra", cookie, {})).status, 404);
  assert.equal((await getJson("/api/rows/starred", cookie)).status, 405);
  assert.equal((await postJson("/api/rows/starred", undefined, {})).status, 401);
});

test("/api/sync reads the counts and marks a message read, on the same address and query", async () => {
  const cookie = await signIn(anna);
  assert.deepEqual((await postJson("/api/sync", cookie, { op: "counts" })).body, { inbox: { total: 3, unread: 2 }, starred: 2 });
  assert.deepEqual((await postJson("/api/sync", cookie, { op: "markRead", id: "m-1003" })).body, { ok: true });
  assert.match((await get("/inbox", cookie)).html, /data-id="m-1003" data-unread="false"/);
  assert.deepEqual((await postJson("/api/sync", cookie, { op: "counts" })).body.inbox, { total: 3, unread: 1 });
  assert.equal((await postJson("/api/sync", cookie, { op: "markRead", id: "m-9999" })).status, 404);
  assert.equal((await postJson("/api/sync", cookie, { op: "delete" })).status, 400);
});

test("Snoozed shows the account at once and its rows in two batches, the second held back by the server", async () => {
  const cookie = await signIn(anna);
  const { html } = await get("/snoozed", cookie);
  assert.match(html, /<body data-page="snoozed">/);
  assert.match(html, /id="account-email">anna@webmail\.test/);
  assert.match(html, /<ul id="snoozed"><\/ul>/);
  webmail.control.setSecondBatchDelayMs(250);
  const timed = async (batch: number) => {
    const started = performance.now();
    const res = await getJson(`/api/snoozed?batch=${batch}`, cookie);
    const rows = (res.body as { rows: { id: string; receivedAt?: string }[] }).rows;
    for (const r of rows) assert.ok(!Number.isNaN(Date.parse(r.receivedAt ?? "")), `${r.id} has the time it was received`);
    return { ms: performance.now() - started, ids: rows.map((r) => r.id) };
  };
  const [first, second] = await Promise.all([timed(1), timed(2)]);
  assert.deepEqual(first.ids, ["z-1", "z-2", "z-3"]);
  assert.deepEqual(second.ids, ["z-4", "z-5", "z-6"]);
  assert.ok(first.ms < 150, `first batch took ${first.ms} ms`);
  assert.ok(second.ms >= 240, `second batch took ${second.ms} ms`);
  assert.equal((await getJson("/api/snoozed?batch=3", cookie)).status, 404);
});

test("Spam is an empty folder that says so only in text", async () => {
  const cookie = await signIn(anna);
  const { status, html } = await get("/spam", cookie);
  assert.equal(status, 200);
  assert.match(html, /id="account-email">anna@webmail\.test/);
  assert.match(html, /<main><h1>Spam<\/h1>\n<p class="notice">Nothing in Spam\. Nice and tidy\.<\/p><\/main>/);
  assert.doesNotMatch(html, /<ul|<li|id="[^"]*empty/);
});

test("/out sends the browser on to any address, as a link redirector does", async () => {
  const res = await get(`/out?to=${encodeURIComponent("http://127.0.0.1:9/landing?x=1")}`);
  assert.equal(res.status, 303);
  assert.equal(res.location, "http://127.0.0.1:9/landing?x=1");
  assert.equal((await get("/out")).status, 400);
});

test("an identity with a Cc puts it into every new message's form, and the Cc is sent along", async () => {
  const cookie = await signIn(anna);
  assert.match((await get("/compose", cookie)).html, /<input id="cc" name="cc" type="email" value="">/);
  webmail.control.setIdentityCc(anna.email, "archief@webmail.test");
  assert.match((await get("/compose", cookie)).html, /<input id="cc" name="cc" type="email" value="archief@webmail\.test">/);
  assert.match((await get("/compose", await signIn(bram))).html, /id="cc" name="cc" type="email" value=""/);
  const { id } = await sendMail(cookie, { to: "sanne@bakkerij-devries.test", cc: "archief@webmail.test", subject: "Met kopie" });
  assert.match((await get("/sent", cookie)).html, new RegExp(`data-id="${id}">\\s*<span class="to">sanne@bakkerij-devries\\.test</span> <span class="cc">archief@webmail\\.test</span>`));
  webmail.control.setIdentityCc(anna.email, null);
  assert.match((await get("/compose", cookie)).html, /id="cc" name="cc" type="email" value=""/);
});

test("with draft saving on, the compose form saves drafts by POST while it is filled in, and Drafts lists them", async () => {
  const cookie = await signIn(anna);
  const plain = (await get("/compose", cookie)).html;
  assert.doesNotMatch(plain, /data-autosave|app\.js/);
  webmail.control.setDraftAutosave(anna.email, true);
  const saving = (await get("/compose", cookie)).html;
  assert.match(saving, /<body data-page="compose">/);
  assert.match(saving, /<form id="compose-form" method="post" action="\/send" data-autosave>/);
  assert.match(saving, /<p id="draft-status"><\/p>/);
  assert.match((await get("/drafts", cookie)).html, /<p id="drafts-empty">No drafts\.<\/p>/);
  const first = await post("/api/draft", cookie, new URLSearchParams({ to: "sanne@bakkerij-devries.test", cc: "", subject: "Taa", body: "" }));
  assert.equal(first.status, 200);
  const { id } = JSON.parse(first.text) as { id: string };
  assert.match(id, /^d-\d+$/);
  await post("/api/draft", cookie, new URLSearchParams({ draft: id, to: "sanne@bakkerij-devries.test", cc: "", subject: "Taart", body: "Hoi" }));
  const drafts = (await get("/drafts", cookie)).html;
  assert.equal(count(drafts, /<li class="draft"/), 1);
  assert.match(drafts, new RegExp(`<li class="draft" data-id="${id}"><span class="to">sanne@bakkerij-devries\\.test</span> <span class="subject">Taart</span></li>`));
  assert.match((await get("/drafts", await signIn(bram))).html, /drafts-empty/);
});
