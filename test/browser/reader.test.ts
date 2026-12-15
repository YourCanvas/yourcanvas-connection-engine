import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { chromium, type BrowserContext, type Page } from "playwright-core";
import { startWebmail, WEBMAIL_USERS, type Webmail } from "../../fixtures/webmail/server.ts";
import { loadPackage, type LoadedOperation } from "@yourcanvas/protocol/format";
import { withBrowser } from "../../src/packages.ts";
import type { Fields } from "@yourcanvas/protocol/format/types";
import { MissingValue, shape } from "@yourcanvas/protocol/format/conversions";
import { accountState, hasClosedShadowRoot, read, type Raw } from "../../src/reader/reader.ts";
import { startDisplay } from "../support/display.ts";
import { testHome } from "../support/home.ts";
import { gallerySource } from "../support/gallery.ts";

const [anna, bram] = WEBMAIL_USERS;
const pkg = withBrowser(loadPackage(path.join(import.meta.dirname, "../../fixtures/catalogue/webmail")));
const check = { challenge: pkg.source.challenge, signedOut: pkg.source.signedOut, account: pkg.source.account };
const extractOf = (id: string) => {
  const step = pkg.operations.find((o) => o.id === id)!.manifest.steps!.find((s) => "extract" in s)!;
  return (step as { extract: Fields }).extract;
};
const clock = () => ({ now: Date.now(), locale: "nl-NL", timeZone: "Europe/Amsterdam" });
const result = (raw: Raw, fields: Fields) => shape(fields, raw.values!, { url: raw.url, clock: clock(), closedShadowRoot: raw.closedShadowRoot });

let webmail: Webmail;
let context: BrowserContext;
let page: Page;

test("the reader on the test webmail, signed in as anna", async (t) => {
  webmail = await startWebmail();
  t.after(() => webmail.close());
  const { home } = testHome(t);
  const display = await startDisplay(t, home);
  context = await chromium.launchPersistentContext(path.join(home, "profile"), {
    executablePath: "/usr/bin/chromium",
    headless: false,
    chromiumSandbox: true,
    locale: "nl-NL",
    timezoneId: "Europe/Amsterdam",
    env: { ...process.env, ...display.env },
  });
  t.after(() => context.close());
  page = context.pages()[0] ?? (await context.newPage());
  await page.goto(`${webmail.origin}/login`);
  await page.fill("#username", anna.email);
  await page.fill("#password", anna.password);
  await Promise.all([page.waitForURL("**/inbox"), page.click("#login-submit")]);
  for (const [name, fn] of parts) await t.test(name, fn);
});

const parts: [string, () => Promise<void>][] = [];
const part = (name: string, fn: () => Promise<void>) => void parts.push([name, fn]);

part("the account check and extract return from one call, with a marker of the document", async () => {
  await page.goto(`${webmail.origin}/inbox`);
  const fields = extractOf("inbox.list");
  const raw = await read(page, { check, extract: fields });
  assert.equal(raw.state, "account");
  assert.equal(raw.url, `${webmail.origin}/inbox`);
  assert.equal(accountState(raw, check.account, anna.email, clock()), "account");
  assert.equal(accountState(raw, check.account, bram.email, clock()), "otherAccount");
  const { items } = result(raw, fields) as { items: { id: string; unread: boolean }[] };
  assert.deepEqual(items.map((i) => i.id), ["m-1003", "m-1002", "m-1001"]);
  assert.deepEqual(await read(page, { check, extract: fields }), raw, "two reads of a still page give the same raw output");
  await page.goto(`${webmail.origin}/inbox`);
  assert.notEqual((await read(page, { check, extract: fields })).document, raw.document, "another document, another marker");
});

part("Gmail's account check: a sign-in link inside the open mail is the mail's, not Gmail's", async () => {
  const gmail = withBrowser(loadPackage(gallerySource("gmail"))).source;
  const gmailCheck = { challenge: gmail.challenge, signedOut: gmail.signedOut, account: gmail.account };
  const me = "anna@gmail.test";
  const signedIn = `<header><a href="https://accounts.google.com/SignOutOptions?hl=nl" aria-label="Google-account: Anna (${me})">A</a></header>`;
  const mail = `<div role="main"><div class="a3s"><p>Nieuwe inlog</p><a href="https://accounts.google.com/AccountChooser?Email=${me}">Activiteit bekijken</a>
    <a href="https://accounts.google.com/ServiceLogin?continue=x">Inloggen</a><input type="email" value="${me}"></div></div>`;
  await page.setContent(`${signedIn}${mail}`);
  const opened = await read(page, { check: gmailCheck });
  assert.equal(accountState(opened, gmailCheck.account, me, clock()), "account");
  await page.setContent(`${mail}<a href="https://accounts.google.com/ServiceLogin?continue=x">Inloggen</a>`);
  assert.equal((await read(page, { check: gmailCheck })).state, "signedOut", "Gmail's own sign-in link still says signed out");
});

part("a list read's ids go into the read it leads to as they are: Reddit's post into post.comments, Gmail's id into mail.open", async () => {
  const chain = async (id: string, list: string, detail: string, at: string, markup: string, into: (row: Record<string, unknown>) => Record<string, unknown>) => {
    const p = withBrowser(loadPackage(gallerySource(id)));
    const op = (o: string) => p.operations.find((x) => x.id === o)!;
    const fields = (op(list).manifest.steps!.find((s) => "extract" in s) as { extract: Fields }).extract;
    await page.setContent(markup);
    const raw = await read(page, { check: { challenge: p.source.challenge, signedOut: p.source.signedOut, account: p.source.account }, extract: fields });
    assert.equal(raw.state, "account", `${id}'s account shows`);
    // setContent leaves the page at about:blank; the site's own address resolves its relative links.
    const output = result({ ...raw, url: at }, fields) as { items: Record<string, unknown>[] };
    assert.equal(op(list).validateOutput(output), true, `${list} fits its output: ${JSON.stringify(op(list).validateOutput.errors)}`);
    assert.ok(output.items.length > 0, `${list} read a row`);
    for (const row of output.items) assert.equal(op(detail).validateInput(into(row)), true, `${list}'s ${JSON.stringify(into(row))} fits ${detail}`);
    return output.items;
  };
  const redditHeader = `<div id="header"><span class="user"><a href="https://old.reddit.com/user/anna_test/">anna_test</a></span></div>`;
  const feed = await chain("reddit", "feed.list", "post.comments", "https://old.reddit.com/r/Netherlands/", `${redditHeader}<div id="siteTable">
    <div class="thing link" data-fullname="t3_1y2i2uj" data-subreddit="Netherlands" data-author="sanne_dv" data-score="1234" data-comments-count="87"
      data-url="https://old.reddit.com/r/Netherlands/comments/1y2i2uj/fietsen_in_de_regen/" data-permalink="/r/Netherlands/comments/1y2i2uj/fietsen_in_de_regen/">
      <p class="title"><a class="title" href="/r/Netherlands/comments/1y2i2uj/fietsen_in_de_regen/">Fietsen in de regen</a></p>
      <p class="tagline"><time datetime="2026-11-23T08:00:00+00:00">3 hours ago</time></p></div></div>`, (row) => ({ post: row.post, limit: 20 }));
  assert.deepEqual(feed.map((r) => [r.id, r.post]), [["t3_1y2i2uj", "1y2i2uj"]]);
  const search = await chain("reddit", "search.list", "post.comments", "https://old.reddit.com/search?q=fiets", `${redditHeader}<div class="search-result search-result-link" data-fullname="t3_1x9k0ab">
    <a class="search-title" href="https://old.reddit.com/r/Utrecht/comments/1x9k0ab/nieuwe_fietsenstalling/">Nieuwe fietsenstalling</a>
    <span class="search-score">512 points</span> <a class="search-comments" href="https://old.reddit.com/r/Utrecht/comments/1x9k0ab/nieuwe_fietsenstalling/">40 comments</a>
    <time datetime="2026-11-22T19:30:00+00:00">yesterday</time> <span class="search-author"><a href="https://old.reddit.com/user/piet_u">piet_u</a></span>
    <a class="search-subreddit-link" href="https://old.reddit.com/r/Utrecht/">r/Utrecht</a></div>`, (row) => ({ post: row.post, limit: 20 }));
  assert.deepEqual(search.map((r) => [r.id, r.post]), [["t3_1x9k0ab", "1x9k0ab"]]);
  const inbox = await chain("gmail", "inbox.list", "mail.open", "https://mail.google.com/mail/u/0/", `<header><a href="https://accounts.google.com/SignOutOptions?hl=en" aria-label="Google Account: Anna (anna@gmail.test)">A</a></header>
    <div role="main"><table><tbody><tr class="zA zE"><td><span class="zF" name="Sanne de Vries" email="sanne@example.test">Sanne de Vries</span></td>
      <td><div data-legacy-thread-id="19a8c3f2b1d4e5f6"><span class="bog">Bestelling taart</span><span class="y2"> - Kun je zaterdag ophalen?</span></div></td>
      <td class="xW"><span title="Mon, Nov 23, 2026, 9:12 AM">9:12 AM</span></td></tr></tbody></table></div>`, (row) => ({ id: row.id }));
  assert.deepEqual(inbox.map((r) => r.id), ["19a8c3f2b1d4e5f6"]);
});

part("the richer reads of Gmail, Reddit and X give their fields from the sites' markup as it was live on 5 December 2026, and a post's HTML as plain text", async () => {
  const shaped = async (id: string, operation: string, at: string, markup: string) => {
    const p = withBrowser(loadPackage(gallerySource(id)));
    const op = p.operations.find((o) => o.id === operation)!;
    const fields = (op.manifest.steps!.find((s) => "extract" in s) as { extract: Fields }).extract;
    await page.route(/^https?:\/\/(?!127\.0\.0\.1[:/])/, (r) => r.abort());
    try {
      await page.setContent(markup);
    } finally {
      await page.unrouteAll();
    }
    const raw = await read(page, { check: { challenge: p.source.challenge, signedOut: p.source.signedOut, account: p.source.account }, extract: fields });
    assert.equal(raw.state, "account", `${id}'s account shows`);
    const output = result({ ...raw, url: at }, fields) as Record<string, any>;
    assert.equal(op.validateOutput(output), true, `${operation} fits its output: ${JSON.stringify(op.validateOutput.errors)}`);
    return output;
  };

  // Gmail lists a conversation's people twice in one cell (a hidden label first, then div.yW), all in one span.bA4 with
  // a comma span between them; the count follows in span.bx0. It showed no sender's picture in the list.
  const gmailHeader = `<header><a href="https://accounts.google.com/SignOutOptions?hl=nl" aria-label="Google-account: Anna (anna@gmail.test)">A</a></header>`;
  const person = (name: string, email: string) => `<span translate="no" class="yP" email="${email}" name="${name}" data-hovercard-id="${email}">${name}</span>`;
  const people = (list: Array<[string, string]>) => `<span class="bA4">${list.map(([n, e]) => person(n, e)).join(`<span translate="no" class="yP">,</span>`)}</span>`;
  const row = (id: string, list: Array<[string, string]>, { count = 0, unread = false, cell = "", title = "ma 23 nov 2026, 09:12" } = {}) => {
    const many = count ? `<span class="bx0">${count}</span>` : "";
    const subject = `<span data-thread-id="#thread-f:1850000000000000001" data-legacy-thread-id="${id}" data-legacy-last-message-id="${id}">Fietstocht zondag</span>`;
    return `<tr class="zA ${unread ? "zE" : "yO"}" role="row" tabindex="-1"><td class="PF xY"></td>
      <td class="oZ-x3 xY aid"><div class="oZ-jc T-Jo J-J5-Ji" role="checkbox" aria-checked="false" tabindex="-1"><div class="T-Jo-auh"></div></div></td>
      <td class="apU xY"><span class="aXw T-KT" role="button"><img class="T-KT-JX" src="images/cleardot.gif" alt="Niet met ster"></span></td>
      <td class="yX xY" role="gridcell" tabindex="-1">${cell}<div class="afn">${people(list)}${many},${subject},<span>09:12</span>, Gaan we om tien uur?</div><div class="yW">${people(list)}${many}</div></td>
      <td class="xY a4W" role="gridcell" tabindex="-1"><div class="xS" role="link"><div class="xT"><div class="y6"><span class="bog">${subject}</span></div>
        <span class="y2"><span class="Zt">&nbsp;-&nbsp;</span>Gaan we om tien uur?</span></div></div></td>
      <td class="byZ xY" role="gridcell"></td><td class="yf xY"></td>
      <td class="xW xY" role="gridcell" tabindex="-1"><span title="${title}" aria-label="${title}"><span>09:12</span></span></td></tr>`;
  };
  const me: [string, string] = ["ik", "anna@gmail.test"], sanne: [string, string] = ["Sanne de Vries", "sanne@example.test"], piet: [string, string] = ["Piet", "piet@example.test"];
  const inbox = await shaped("gmail", "inbox.list", "https://mail.google.com/mail/u/0/", `${gmailHeader}<div role="main"><table><tbody>
    ${row("19a8c3f2b1d4e5f6", [sanne, me], { count: 3 })}
    ${row("19a8c3f2b1d4e5f7", [me, piet], { count: 2, unread: true })}
    ${row("19a8c3f2b1d4e5f8", [piet], { cell: `<img src="https://lh3.googleusercontent.com/a/piet=s40-p" alt="">` })}</tbody></table></div>`);
  assert.deepEqual(inbox.items.map((r: any) => [r.id, r.from, r.fromAddress, r.subject, r.snippet, r.receivedAt, r.unread, r.messages, r.lastFromMe, r.picture]), [
    ["19a8c3f2b1d4e5f6", "Sanne de Vries", "sanne@example.test", "Fietstocht zondag", "Gaan we om tien uur?", "2026-11-23T08:12:00.000Z", false, 3, true, null],
    ["19a8c3f2b1d4e5f7", "ik", "anna@gmail.test", "Fietstocht zondag", "Gaan we om tien uur?", "2026-11-23T08:12:00.000Z", true, 2, false, null],
    ["19a8c3f2b1d4e5f8", "Piet", "piet@example.test", "Fietstocht zondag", "Gaan we om tien uur?", "2026-11-23T08:12:00.000Z", false, 1, false, "https://lh3.googleusercontent.com/a/piet=s40-p"],
  ], "the count, whether the last one listed is you (not only someone listed), a Dutch time, and a picture where Gmail shows one");
  // An empty list: Gmail shows the list's grid without rows and, below it, one cell td.TC (empty for an empty folder, a
  // line for a search that found nothing).
  const gmailPkg = withBrowser(loadPackage(gallerySource("gmail")));
  const gmailInbox = (gmailPkg.operations.find((o) => o.id === "inbox.list")! as LoadedOperation).manifest;
  const listShows = async (rows: string) => {
    await page.setContent(`${gmailHeader}<div role="main"><div class="a0V"><h2 tabindex="-1">Gesprekken</h2></div><div class="ae4 UI" gh="tl">
      <div class="Cp"><div><table cellpadding="0" class="F cf zt" role="grid" aria-readonly="true"><tbody>${rows}</tbody></table></div></div>
      ${rows ? "" : `<div><table cellpadding="0" class="cf TB"><tbody><tr class="TD" tabindex="-1"><td class="TC" colspan="3" style="text-align:center"></td></tr></tbody></table></div>`}</div></div>`);
    const waited = await page.locator((gmailInbox.steps!.find((s) => "wait" in s) as { wait: string }).wait).count();
    const fields: Fields = { empty: { page: gmailInbox.empty!.selector!, get: "exists" } };
    const raw = await read(page, { check: { challenge: gmailPkg.source.challenge, signedOut: gmailPkg.source.signedOut, account: gmailPkg.source.account }, extract: fields });
    return [waited > 0, (result({ ...raw, url: "https://mail.google.com/mail/u/0/" }, fields) as { empty: boolean }).empty];
  };
  assert.deepEqual(await listShows(""), [true, true], "an empty inbox ends the wait and shows that it is empty");
  assert.deepEqual(await listShows(row("19a8c3f2b1d4e5f6", [sanne, me])), [true, false], "an inbox with a row does not show empty");

  // Old Reddit's list holds a post's text only in the cached HTML of its preview: a post with a picture or a gallery
  // and text has it there, beside the gallery's buttons and a script; a text post's is empty until it is opened.
  const redditHeader = `<div id="header"><span class="user"><a href="https://old.reddit.com/user/anna_test/">anna_test</a></span></div>`;
  const md = `<div class="md"><p>Wie weet een <a href="javascript:alert(1)">goede</a> fietsenmaker?</p>` +
    `<p>Liefst in het <strong>centrum</strong>.<br>Dank!</p><script>steal()</script><img src="https://evil.example.test/x.gif" onerror="alert(2)"></div>`;
  const preview = `<div class="media-preview" style="max-width: 640px"><div class="media-preview-content"><a href="https://i.redd.it/fiets.jpeg" class="may-blank">` +
    `<img class="preview" src="https://preview.redd.it/fiets.jpeg?width=640&amp;auto=webp" width="640" height="480"></a></div></div>`;
  const gallery = `<div class="media-preview"><div class="media-gallery"><div class="gallery-tiles"><div class="gallery-tile"><div class="media-preview-content">` +
    `<img class="preview" src="https://preview.redd.it/dom.jpeg?width=640"></div><div class="gallery-preview"><div>Uitzicht vanaf de Dom</div></div></div></div>` +
    `<ul class="gallery-nav-bar"><li class="gallery-nav-prev"><a href="#">Previous</a></li><li class="gallery-nav-next"><a href="#">Next</a></li>` +
    `<li class="gallery-nav-back"><a href="#">Back to Grid View</a></li></ul></div></div>`;
  const withText = (before: string, text: string, after = "") => `${before}<div class="usertext"><div class="usertext-body"><!-- SC_OFF -->${text}<!-- SC_ON --></div></div>${after}`;
  const flair = (label: string) => ` <span class="flairrichtext flaircolordark linkflairlabel " title="${label}"><span>${label}</span></span>`;
  const thing = (id: string, kind: "self" | "picture", title: string, { label = "", cached = "", thumb = "", expando = "" } = {}) =>
    `<div class="thing id-t3_${id} odd link ${kind === "self" ? "self" : ""}" data-fullname="t3_${id}" data-type="link" data-subreddit="Utrecht" data-author="sanne_dv"
      data-score="42" data-comments-count="7" data-url="${kind === "self" ? `/r/Utrecht/comments/${id}/x/` : "https://i.redd.it/fiets.jpeg"}" data-permalink="/r/Utrecht/comments/${id}/x/">
      <a class="thumbnail invisible-when-pinned ${kind === "self" ? "self" : ""} may-blank loggedin" href="/r/Utrecht/comments/${id}/x/">${thumb}</a>
      <div class="entry unvoted"><div class="top-matter"><p class="title"><a class="title may-blank loggedin" href="/r/Utrecht/comments/${id}/x/">${title}</a>${label ? flair(label) : ""}</p>
      <p class="tagline">submitted <time title="Mon Nov 23 08:00:00 2026 UTC" datetime="2026-11-23T08:00:00+00:00" class="live-timestamp">3 hours ago</time> by
        <a href="https://old.reddit.com/user/sanne_dv" class="author may-blank">sanne_dv</a><span class="flairrichtext flair flair-Utrecht" title="Utrecht"><span>Utrecht</span></span></p></div>
      ${expando || `<div class="expando expando-uninitialized" style="display: none" data-cachedhtml="${cached.replace(/&/g, "&amp;").replace(/"/g, "&quot;")}"></div>`}</div></div>`;
  const feed = await shaped("reddit", "feed.list", "https://old.reddit.com/r/Utrecht/", `${redditHeader}<div id="siteTable" class="sitetable linklisting">
    ${thing("1y2i2uj", "self", "Fietsenmaker gezocht", { label: "Vraag" })}
    ${thing("1y2i2uk", "picture", "Mijn nieuwe fiets", { cached: withText(preview, md), thumb: `<img src="//preview.redd.it/fiets.jpeg?width=140" width="70" height="52" alt="">` })}
    ${thing("1y2i2ul", "picture", "Negen keer Utrecht", { label: "Foto's", cached: withText(gallery, `<div class="md"><p>Negen foto's van mijn fietstocht.</p></div>`, `<script type="text/javascript" src="//www.redditstatic.com/media-galleries.js"></script>`) })}
    ${thing("1y2i2um", "picture", "Filmpje", { cached: `<div class="media-preview"><div class="media-preview-content"><script>(function() { var cfg = {"autoplay": true}; })()</script></div></div>` })}</div>`);
  assert.deepEqual(feed.items.map((r: any) => [r.flair, r.text, r.thumbnail]), [
    ["Vraag", "", null],
    [null, "Wie weet een goede fietsenmaker?\n\nLiefst in het centrum.\nDank!", "https://preview.redd.it/fiets.jpeg?width=140"],
    ["Foto's", "Negen foto's van mijn fietstocht.", null],
    [null, "", null],
  ], "the post's flair, not its author's; the post's own text as plain text, without a gallery's buttons, a script or a picture of it");

  const search = await shaped("reddit", "search.list", "https://old.reddit.com/search?q=fiets", `${redditHeader}
    <div class=" search-result search-result-link has-thumbnail has-linkflair linkflair-vraag" data-fullname="t3_1x9k0ab"><a href="/r/Utrecht/comments/1x9k0ab/x/" class="may-blank thumbnail self"></a><div>
    <header class="search-result-header"><a href="https://old.reddit.com/r/Utrecht/comments/1x9k0ab/x/" class="search-title may-blank">Nieuwe <mark>fiets</mark>enstalling</a>${flair("Nieuws")}</header>
    <div class="search-result-meta"><span class="search-result-icon search-result-icon-score"></span><span class="search-score">512 punten</span>
      <a href="https://old.reddit.com/r/Utrecht/comments/1x9k0ab/x/" class="search-comments may-blank">40 reacties</a>
      <span class="search-time">ingezonden <time title="Sun Nov 22 19:30:00 2026 UTC" datetime="2026-11-22T19:30:00+00:00">gisteren</time></span>
      <span class="search-author">door <a href="https://old.reddit.com/user/piet_u" class="author may-blank">piet_u</a><span class="userattrs"></span></span>
      <span>naar <a href="https://old.reddit.com/r/Utrecht/" class="search-subreddit-link may-blank">r/Utrecht</a></span></div>
    <div class="search-expando collapsed"><div class="search-result-body"><div class="md"><p>Vanaf maandag open.</p><p>Gratis.</p></div></div></div>
    <div class="search-expando-button collapsed"><span class="search-expando-button-label-collapsed">meer</span><span class="search-expando-button-label-expanded">minder</span></div></div></div>`);
  assert.deepEqual(search.items.map((r: any) => [r.title, r.subreddit, r.author, r.score, r.comments, r.flair, r.text]),
    [["Nieuwe fietsenstalling", "Utrecht", "piet_u", 512, 40, "Nieuws", "Vanaf maandag open.\n\nGratis."]]);

  // A post's own page: its text in the expando, open; a comment's score in three spans, the unvoted one read.
  const comment = (id: string, author: string, text: string, replies = "") => `<div class="thing id-${id} comment" data-fullname="${id}" data-type="comment" data-author="${author}"
      data-permalink="/r/Utrecht/comments/1y2i2uk/x/${id.slice(3)}/"><div class="entry unvoted"><p class="tagline"><a href="https://old.reddit.com/user/${author}" class="author may-blank">${author}</a>
      <span class="score dislikes" title="4">4 points</span><span class="score unvoted" title="5">5 points</span><span class="score likes" title="6">6 points</span>
      <time title="Mon Nov 23 09:00:00 2026 UTC" datetime="2026-11-23T09:00:00+00:00" class="live-timestamp">2 hours ago</time></p>
      <form class="usertext warn-on-unload"><div class="usertext-body may-blank-within md-container"><div class="md"><p>${text}</p></div></div></form></div>
      <div class="child">${replies ? `<div class="sitetable listing">${replies}</div>` : ""}</div></div>`;
  const comments = `<div class="commentarea"><div class="sitetable nestedlisting">${comment("t1_c1", "piet_u", "Bij het station.", comment("t1_c2", "sanne_dv", "Dank je!"))}</div></div>`;
  const opened = await shaped("reddit", "post.comments", "https://old.reddit.com/comments/1y2i2uk/", `${redditHeader}<div id="siteTable" class="sitetable linklisting">
    ${thing("1y2i2uk", "picture", "Mijn nieuwe fiets", { thumb: `<img src="//preview.redd.it/fiets.jpeg?width=140" width="70" height="52" alt="">`,
      expando: `<div class="expando">${preview}<div class="usertext usertext-body">${md}</div></div>` })}</div>${comments}`);
  const { comments: read1, ...ownPost } = opened;
  assert.deepEqual(ownPost, {
    title: "Mijn nieuwe fiets", subreddit: "Utrecht", author: "sanne_dv", score: 42, created: "2026-11-23T08:00:00.000Z",
    text: "Wie weet een goede fietsenmaker?\n\nLiefst in het centrum.\nDank!", picture: "https://preview.redd.it/fiets.jpeg?width=140",
    link: "https://i.redd.it/fiets.jpeg", permalink: "https://old.reddit.com/r/Utrecht/comments/1y2i2uk/x/", commentCount: 7,
  }, "the post beside its comments; its text as the page shows it, no script of it");
  assert.deepEqual(read1.map((c: any) => [c.id, c.author, c.text, c.score, c.created, c.parentId]), [
    ["t1_c1", "piet_u", "Bij het station.", 5, "2026-11-23T09:00:00.000Z", ""],
    ["t1_c2", "sanne_dv", "Dank je!", 5, "2026-11-23T09:00:00.000Z", "t1_c1"],
  ]);
  const selfPost = await shaped("reddit", "post.comments", "https://old.reddit.com/comments/1y2i2uj/", `${redditHeader}<div id="siteTable" class="sitetable linklisting">
    ${thing("1y2i2uj", "self", "Fietsenmaker gezocht", { label: "Vraag", expando: `<div class="expando"><form class="usertext warn-on-unload"><div class="usertext-body may-blank-within md-container">${md}</div></form></div>` })}</div>${comments}`);
  assert.deepEqual([selfPost.text, selfPost.picture, selfPost.link], ["Wie weet een goede fietsenmaker?\n\nLiefst in het centrum.\nDank!", null,
    "https://old.reddit.com/r/Utrecht/comments/1y2i2uj/x/"], "a text post's own text, and no picture");

  // X: a post is div[role=article][data-href], a quoted post inside it div[role=link]. The author's picture in div.x-avatar (data-post-avatar holds an empty placeholder), no <time> but the shown age
  // or day as the post's link, and each count in its button's label within [data-engagement-action].
  const xNav = `<nav><a href="/home">Home</a><a href="/explore">Explore</a><a href="/anna_test" aria-label="Profile">Profile</a></nav>`;
  const count = (action: string, label: string) => `<div class="min-w-0 flex-1" data-engagement-action="${action}"><button data-base-ui-tooltip-trigger="" aria-label="${label}" class="group x-engagement-button" type="button">` +
    `<span class="x-engagement-pill"><svg></svg><span class="inline-flex"><span class="x-animated-count-visual" dir="ltr">${label.split(" ")[0]}</span></span></span></button></div>`;
  const post = (handle: string, name: string, id: string, when: string, media: string, counts: [string, string, string], text = "Mooie ochtend aan de Oudegracht", more = "") =>
    `<div role="article" data-href="/${handle}/status/${id}" tabindex="0" data-navigation-stop="" class="outline-focus"><a aria-hidden="true" class="absolute inset-0" href="/${handle}/status/${id}" tabindex="-1"></a>
    <article role="none" class="flex flex-col gap-1"><div class="flex gap-2"><div class="relative flex w-10 shrink-0"><div data-post-avatar="true" class="relative z-10"><div class="size-10"></div></div></div>
    <div class="flex min-w-0 flex-1 flex-col gap-3"><div class="flex flex-col gap-0.5"><div class="flex items-start justify-between"><div class="x-middot-group">
      <div class="-ms-12 flex min-w-0 items-start gap-2" data-anchor-to-hovered-child=""><div class="relative z-10 shrink-0"><a class="x-link" href="/${handle}">
        <div class="x-avatar rounded-full size-10"><img draggable="false" alt="@${handle}" class="size-full object-cover" src="https://pbs.twimg.com/profile_images/1/${handle}_normal.jpg"></div></a></div>
      <div class="flex items-center gap-1 min-w-0"><span class="max-w-full min-w-0 flex"><a class="rounded-xs x-link" href="/${handle}"><div class="max-w-full text-body font-semibold" dir="auto"><span>${name}</span></div></a></span>
      <span class="flex max-w-full min-w-0"><a class="rounded-xs x-link" href="/${handle}"><span class="max-w-full text-body" dir="ltr">@${handle}</span></a></span></div></div>
      <span class="inline-flex w-fit shrink-0"><a class="rounded-xs x-link" data-base-ui-tooltip-trigger="" href="/${handle}/status/${id}">${when}</a></span></div>
      <div class="flex shrink-0 items-center"><button data-slot="xds-button" aria-label="Explain this post" data-base-ui-tooltip-trigger="" type="button" class="group x-button"></button>
      <button data-slot="xds-menu-trigger" aria-haspopup="menu" aria-label="More" type="button" class="group x-button"></button></div></div>
      ${text && `<div class="max-w-full text-body font-normal whitespace-pre-wrap" dir="auto" lang="nl"><span>${text}</span>${more}</div>`}</div>
    <div class="flex flex-col gap-3 empty:hidden">${media}</div>
    <div class="@container"><div aria-label="${counts.join(", ")}" class="-mx-2 flex h-5" role="group">${count("reply", counts[0])}${count("retweet", counts[1])}${count("like", counts[2])}
      <div class="min-w-0 flex-1"><a class="x-link" aria-label="View count" href="/${handle}/status/${id}/analytics"><span class="x-animated-count-visual" dir="ltr">12K</span></a></div>
      <span class="contents" data-engagement-action="bookmark"><button aria-label="Bookmark" class="group x-engagement-button" type="button"></button></span>
      <button data-engagement-action="share" type="button" aria-label="Share" class="group x-engagement-button"></button></div></div></div></div></article></div>`;
  const photo = `<div class="relative overflow-hidden"><a class="rounded-xs x-link" aria-label="Image" data-engagement-action="media" href="/sanne/status/1866001/photo/1">` +
    `<img alt="Image" class="w-full" src="https://pbs.twimg.com/media/GdX1?format=jpg&amp;name=small"></a></div>`;
  const card = `<a class="x-link" href="https://t.co/abc"><img alt="" src="https://pbs.twimg.com/card_img/1/abc?format=jpg&amp;name=small"></a>`;
  const video = `<div class="relative"><img alt="" src="https://pbs.twimg.com/amplify_video_thumb/1/img/abc.jpg"><button aria-label="Play" type="button"></button></div>`;
  // A quoted post sits in the post's media part as a post of its own (data-slot="embedded-tweet-frame"), with its own
  // author, time, text and photo, and no counts.
  const quote = `<div role="link" data-slot="embedded-tweet-frame" data-href="/bram/status/1865990" tabindex="0" class="relative overflow-hidden rounded-2xl border">
    <a aria-hidden="true" class="absolute inset-0 pointer-events-none" href="/bram/status/1865990" tabindex="-1"></a><article><div class="flex flex-col gap-1 p-3">
    <div class="flex min-w-0 flex-1 flex-col gap-1"><div class="flex min-w-0 items-center gap-1"><div class="x-middot-group"><div class="flex min-w-0 items-center gap-1">
      <a class="x-link" href="/bram"><div class="x-avatar rounded-full size-6"><img draggable="false" alt="@bram" class="size-full object-cover" src="https://pbs.twimg.com/profile_images/1/bram_normal.jpg"></div></a>
      <div class="flex items-center gap-1 min-w-0"><span class="flex"><a class="rounded-xs x-link" href="/bram"><div class="max-w-full text-body font-semibold" dir="auto"><span>Bram</span></div></a></span>
      <span class="flex"><a class="rounded-xs x-link" href="/bram"><span class="max-w-full text-body" dir="ltr">@bram</span></a></span></div></div>
      <span class="inline-flex w-fit shrink-0"><a class="rounded-xs x-link" data-base-ui-tooltip-trigger="" href="/bram/status/1865990">2h</a></span></div></div>
    <div class="max-w-full text-body font-normal" dir="auto" lang="nl"><span>Zonsopkomst boven de Dom</span></div></div></div>
    <div class="mx-auto relative overflow-hidden"><a class="rounded-xs x-link" aria-label="Image" data-engagement-action="media" href="/bram/status/1865990/photo/1">
      <img alt="Image" class="w-full" src="https://pbs.twimg.com/media/QuOt?format=jpg&amp;name=small"></a></div></article></div>`;
  const posts = [
    post("sanne", "Sanne", "1866001", "3h", photo, ["12 Replies. Reply", "3 reposts. Repost", "1234 Likes. Like"]),
    post("piet", "Piet", "1866002", "Nov 23, 2025", card, ["Reply", "Repost", "Like"]),
    post("joris", "Joris", "1866003", "Dec 1", video, ["1 Reply. Reply", "0 reposts. Repost", "7 Likes. Like"]),
    post("lotte", "Lotte", "1866004", "1h", quote, ["Reply", "Repost", "2 Likes. Like"], ""),
    post("eva", "Eva", "1866005", "1h", photo + quote, ["Reply", "Repost", "Like"]),
    // A long post: X shows its start, line breaks kept (white-space: pre-wrap), and its own button to show the rest
    // inside the text block, worded in the person's language.
    post("noor", "Noor", "1866006", "2h", "", ["Reply", "Repost", "Like"], "De nieuwe fietsbrug gaat in maart open.\n\nEerst nog de leuning en",
      ` <button class="max-w-full text-[length:inherit] font-normal text-brand hover:underline" lang="nl" type="button">Meer weergeven</button>`),
  ];
  const xStyle = `<style>.whitespace-pre-wrap { white-space: pre-wrap; }</style>`;
  const timeline = await shaped("x", "home.list", "https://x.com/home", `${xStyle}${xNav}<main>${posts.join("")}</main>`);
  assert.ok(Math.abs(Date.parse(timeline.items[0].created) - (Date.now() - 3 * 3_600_000)) < 120_000, `3h is ${timeline.items[0].created}`);
  assert.deepEqual(timeline.items.map((r: any) => [r.id, r.handle, r.name, r.text, r.avatar, r.image, r.replies, r.reposts, r.likes]), [
    ["1866001", "sanne", "Sanne", "Mooie ochtend aan de Oudegracht", "https://pbs.twimg.com/profile_images/1/sanne_normal.jpg", "https://pbs.twimg.com/media/GdX1?format=jpg&name=small", 12, 3, 1234],
    ["1866002", "piet", "Piet", "Mooie ochtend aan de Oudegracht", "https://pbs.twimg.com/profile_images/1/piet_normal.jpg", null, null, null, null],
    ["1866003", "joris", "Joris", "Mooie ochtend aan de Oudegracht", "https://pbs.twimg.com/profile_images/1/joris_normal.jpg", "https://pbs.twimg.com/amplify_video_thumb/1/img/abc.jpg", 1, 0, 7],
    ["1866004", "lotte", "Lotte", "", "https://pbs.twimg.com/profile_images/1/lotte_normal.jpg", null, null, null, 2],
    ["1866005", "eva", "Eva", "Mooie ochtend aan de Oudegracht", "https://pbs.twimg.com/profile_images/1/eva_normal.jpg", "https://pbs.twimg.com/media/GdX1?format=jpg&name=small", null, null, null],
    ["1866006", "noor", "Noor", "De nieuwe fietsbrug gaat in maart open.\n\nEerst nog de leuning en", "https://pbs.twimg.com/profile_images/1/noor_normal.jpg", null, null, null, null],
  ], "the author's picture, a photo or a video's still but not a link's card, and the counts from their labels; a quoted post's text and photo are not the post's, nor is it a row; a long post's start with its line breaks, without X's button to show the rest");
  assert.equal(timeline.items[1].created, "2025-11-23", "an older post's shown day");
  assert.match(timeline.items[2].created, /^\d{4}-12-01$/, "a day of this year as X shows it");
  const profile = await shaped("x", "profile.posts", "https://x.com/sanne", `${xStyle}${xNav}<main>${posts[0]}${posts[3]}${posts[5]}</main>`);
  assert.deepEqual(profile.items.map((r: any) => [r.id, r.text, r.avatar, r.image, r.likes]), [
    ["1866001", "Mooie ochtend aan de Oudegracht", "https://pbs.twimg.com/profile_images/1/sanne_normal.jpg", "https://pbs.twimg.com/media/GdX1?format=jpg&name=small", 1234],
    ["1866004", "", "https://pbs.twimg.com/profile_images/1/lotte_normal.jpg", null, 2],
    ["1866006", "De nieuwe fietsbrug gaat in maart open.\n\nEerst nog de leuning en", "https://pbs.twimg.com/profile_images/1/noor_normal.jpg", null, null],
  ], "a quoted post on a profile too: not the post's text or photo, and no row; a long post without X's button");
  // A post's own page: the post in div[data-navigation-stop] with no role, its link aria-current; a quoted post's photo
  // is not the post's picture when the post has none of its own.
  const thread = withBrowser(loadPackage(gallerySource("x"))).operations.find((o) => o.id === "post.thread")!;
  const threadFields = (thread.manifest.steps!.find((s) => "extract" in s) as { extract: Fields }).extract;
  await page.route(/^https?:\/\/(?!127\.0\.0\.1[:/])/, (r) => r.abort());
  try {
    await page.setContent(`${xNav}<main><ul><li data-index="0"><div><div tabindex="-1" data-navigation-stop=""><article>
      <a class="x-link" href="/lotte"><div dir="auto"><span>Lotte</span></div></a><div dir="auto" lang="nl"><span>Kijk eens</span></div>${quote}
      <span><a class="x-link" data-base-ui-tooltip-trigger="" href="/lotte/status/1866004" aria-current="page">8:37 · 6 dec 2026</a></span></article></div></div></li></ul></main>`);
  } finally {
    await page.unrouteAll();
  }
  const own = await read(page, { check: { signedOut: "a[href='/login']", account: { page: "nav a[aria-label='Profile']", get: "@href", after: "/" } }, extract: threadFields, input: { handle: "lotte", id: "1866004" } });
  assert.deepEqual([own.values!.text, own.values!.image], [["Kijk eens"], [null]], "a post's own page: its text, and no picture from the post it quotes");
});

part("the page's own overrides do not reach the reader", async () => {
  await page.goto(`${webmail.origin}/inbox`);
  await page.evaluate(() => {
    Element.prototype.querySelectorAll = () => [] as unknown as NodeListOf<Element>;
    Object.defineProperty(HTMLElement.prototype, "innerText", { get: () => "nagemaakt" });
  });
  const raw = await read(page, { check, extract: extractOf("inbox.list") });
  assert.equal(accountState(raw, check.account, anna.email, clock()), "account");
  const { items } = result(raw, extractOf("inbox.list")) as { items: { subject: string }[] };
  assert.equal(items[0]!.subject, "Bestelling taart voor zaterdag");
});

part("{input.x} in a selector finds its element, and a value with quotes cannot change the selector", async () => {
  await page.goto(`${webmail.origin}/inbox`);
  const fields: Fields = { subject: { page: "li.message[data-id='{input.id}'] .subject", default: null } };
  const one = await read(page, { check, extract: fields, input: { id: "m-1001" } });
  assert.deepEqual(result(one, fields), { subject: "Rit van zondag gaat door" });
  const hostile = await read(page, { check, extract: fields, input: { id: "x'], li.message[data-id='m-1002" } });
  assert.deepEqual(result(hostile, fields), { subject: null });
});

part("shadow DOM: css and page reach into open roots, nested ones too, and up climbs to the host", async () => {
  await page.goto(`${webmail.origin}/contacts`);
  const fields = extractOf("contacts.list");
  const raw = await read(page, { check, extract: fields });
  assert.deepEqual(result(raw, fields), {
    items: [
      { id: "c-1", name: "Sanne de Vries", email: "sanne@bakkerij-devries.test", state: "online" },
      { id: "c-2", name: "Joris Bakker", email: "joris@fietsclub.test", state: "away" },
      { id: "c-3", name: "Lotte Jansen", email: "lotte@werk.test", state: "offline" },
      { id: "c-4", name: "Pieter de Buurman", email: "pieter@buren.test", state: "online" },
    ],
  });
  const up: Fields = { items: { page: "li.contact", each: { book: { up: "wm-addressbook", get: "@id" }, inBook: { up: "#addressbook", get: "count" } } } };
  const climbed = result(await read(page, { check, extract: up }), up) as { items: { book: string; inBook: number }[] };
  assert.equal(climbed.items.length, 4);
  for (const row of climbed.items) assert.deepEqual(row, { book: "addressbook", inBook: 1 });
});

part("a closed shadow root fails the read with a plain reason", async () => {
  await page.goto(`${webmail.origin}/contacts`);
  const fields: Fields = { note: { page: "#notes .note" } };
  const raw = await read(page, { check, extract: fields });
  assert.equal(raw.closedShadowRoot, undefined, "read() does not run the slow DOM walk eagerly");
  const closed = await hasClosedShadowRoot(page);
  assert.equal(closed, true);
  assert.throws(() => shape(fields, raw.values!, { url: raw.url, clock: clock(), closedShadowRoot: closed }), (e: unknown) =>
    e instanceof MissingValue && e.reason === "closed-shadow-root" && /closed shadow root/.test(e.message) && !e.message.includes("slagroom"));
  await page.goto(`${webmail.origin}/inbox`);
  const plain = await read(page, { check, extract: { nothing: { page: ".nothing-here" } } });
  assert.equal(plain.closedShadowRoot, undefined);
  assert.equal(await hasClosedShadowRoot(page), false, "a page without one reports nothing of the kind");
});

part("updates: the ad row skipped, text without its tag, up then css, 1.2k, and local and relative dates", async () => {
  await page.goto(`${webmail.origin}/updates`);
  await page.locator("time.when", { hasText: "5m" }).waitFor();
  const fields = extractOf("updates.list");
  const withIso: Fields = { items: { ...(fields.items as object), each: { ...(fields.items as { each: Fields }).each, iso: { css: "time.when", get: "@datetime" }, label: { css: "time.when" } } } };
  const { items } = result(await read(page, { check, extract: withIso }), withIso) as {
    items: { id: string; list: string; from: string; subject: string; at: string; size: number | null; iso: string; label: string }[];
  };
  assert.deepEqual(items.map((i) => i.id), ["u-1", "u-2", "u-3", "u-4", "u-5"], "the ad row u-90 is left out");
  assert.deepEqual(items.map((i) => i.list), ["Fietsclub De Molen", "Fietsclub De Molen", "Gemeente Utrecht", "Gemeente Utrecht", "Gemeente Utrecht"]);
  assert.equal(items[0]!.subject, "Nieuwe route voor zondag", "without its tag");
  assert.equal(items[2]!.subject, "Afvalkalender 2027");
  assert.deepEqual(items.map((i) => i.size), [1200, 860, 14000, 3400, 2100]);
  const localDate = (iso: string) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Amsterdam" }).format(Date.parse(iso));
  for (const i of items) {
    if (/^\d+m$/.test(i.label)) assert.ok(Math.abs(Date.parse(i.at) - Date.parse(i.iso)) < 120_000, `${i.label} is ${i.at}`);
    else if (/\d:\d/.test(i.label)) assert.equal(i.at, new Date(Math.floor(Date.parse(i.iso) / 60_000) * 60_000).toISOString(), i.label);
    else assert.equal(i.at, localDate(i.iso), i.label);
  }
  assert.equal(items[4]!.at, "2025-03-03");
  const only: Fields = { items: { css: "li.update", only: { css: ".from", text: "Gemeente" }, each: { id: { get: "@data-id" } } } };
  assert.deepEqual(result(await read(page, { check, extract: only }), only), { items: [{ id: "u-3" }, { id: "u-4" }, { id: "u-5" }] });
});

part("text without a child keeps the line breaks the page shows: a <br>, or a newline where white-space keeps it", async () => {
  await page.setContent(`<span id="account-email">anna@webmail.test</span>
    <p id="a">Fiets\n  te koop<br>in Utrecht <button>Meer</button></p><p id="b" style="white-space: pre-wrap">Fiets\n\nte koop <button>Meer</button></p>`);
  const fields: Fields = { a: { css: "#a", without: "button" }, b: { css: "#b", without: "button" } };
  assert.deepEqual(result(await read(page, { check, extract: fields }), fields), { a: "Fiets te koop\nin Utrecht", b: "Fiets\n\nte koop" });
  await page.setContent(`<span id="account-email">anna@webmail.test</span><p id="c">Fiets<br>te koop</p>`);
  const br: Fields = { c: { css: "#c", without: "br" } };
  assert.deepEqual(result(await read(page, { check, extract: br }), br), { c: "Fiets\nte koop" }, "a <br> stays a line break, also where without matches it");
});

part("a read back without a child lays its text out as a read does, and keeps a line per block", async () => {
  await page.setContent(`<span id="account-email">anna@webmail.test</span>
    <p id="a">Fiets\n  te koop<br>in Utrecht <button>Meer</button></p><p id="b" style="white-space: pre-wrap">Fiets\n\nte koop <button>Meer</button></p>
    <div id="c" contenteditable>
      <div>Hoi Bram,</div>
      <div><br></div>
      <div>Tot zondag</div>
      <div class="sig">Anna</div>
    </div>`);
  const raw = await read(page, { check, readBack: [{ selector: "#a", without: "button" }, { selector: "#b", without: "button" }, { selector: "#c", without: ".sig" }] });
  assert.deepEqual(raw.readBack, [{ text: "Fiets te koop\nin Utrecht" }, { text: "Fiets\n\nte koop" }, { text: "Hoi Bram,\n\nTot zondag" }]);
});

part("a challenge, then signed out, is what the check reports before the account", async () => {
  webmail.control.setChallenge(true);
  await page.goto(`${webmail.origin}/inbox`);
  const challenged = await read(page, { check, extract: extractOf("inbox.list") });
  assert.equal(challenged.state, "challenge");
  assert.equal(challenged.values, undefined, "nothing is read past the check");
  webmail.control.setChallenge(false);
  await page.goto(`${webmail.origin}/logout`);
  await page.goto(`${webmail.origin}/inbox`);
  const out = await read(page, { check, extract: extractOf("inbox.list") });
  assert.equal(out.state, "signedOut");
  assert.equal(accountState(out, check.account, anna.email, clock()), "signedOut");
});
