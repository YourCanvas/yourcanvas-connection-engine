import assert from "node:assert/strict";
import dgram from "node:dgram";
import { existsSync } from "node:fs";
import os from "node:os";
import http from "node:http";
import type net from "node:net";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { after, before, test, type TestContext } from "node:test";
import { startWebmail, WEBMAIL_USERS, type Webmail } from "../../fixtures/webmail/server.ts";
import { openProfile, type ProfileOptions, type Refused } from "../../src/browser/profile.ts";
import { testHome } from "../support/home.ts";
import { siteHost, startLab, type Lab } from "../support/lab.ts";

let host: string;
let lab: Lab;
let other: Lab;
let webmail: Webmail;

before(async () => {
  host = await siteHost();
  [lab, other, webmail] = await Promise.all([startLab(host), startLab(host, os.hostname()), startWebmail({ host })]);
});
after(() => Promise.all([lab.close(), other.close(), webmail.close()]));

async function profileFor(t: TestContext, options: Partial<ProfileOptions> = {}, dir?: string) {
  const refused: Refused[] = [];
  const profile = await openProfile({
    dir: dir ?? path.join(testHome(t).home, "profiles", "a-1"),
    source: { origins: [lab.origin, other.origin], loginOrigins: [], requests: [] },
    enginePorts: [],
    language: "nl-NL",
    timeZone: "Europe/Amsterdam",
    onRefused: (r) => refused.push(r),
    // The lab is plain http on an IP address, and a service worker needs a secure origin.
    extraArgs: [`--unsafely-treat-insecure-origin-as-secure=${lab.origin},${other.origin}`],
    ...options,
  });
  t.after(() => profile.close());
  return { profile, refused };
}

const changing = () => [...lab.changing(), ...other.changing()];

test("without a request list nothing changing leaves a page, its frame of another site, its worker or its service worker", async (t) => {
  const { profile, refused } = await profileFor(t);
  const browser = await profile.launchAutomated();
  const before = changing().length;
  const page = browser.context.pages()[0] ?? (await browser.context.newPage());
  await page.goto(`${lab.origin}/hostile?frame=${encodeURIComponent(other.origin)}`);
  await Promise.all(["page", "worker", "sw-install", "no-shared-worker"].map((p) => lab.ran(p)));
  await other.ran("frame");
  const targets = await (await browser.context.browser()!.newBrowserCDPSession()).send("Target.getTargets");
  assert.ok(targets.targetInfos.some((i) => i.type === "iframe" && i.url.startsWith(other.origin)), "the frame is a target of its own");
  assert.ok(targets.targetInfos.some((i) => i.type === "service_worker"), "the service worker runs");
  await page.goto(`${lab.origin}/page`);
  await sleep(1000);
  assert.deepEqual(changing().slice(before), []);
  assert.equal(lab.sockets.opened, 0);
  const posts = refused.filter((r) => r.method === "POST").map((r) => new URL(r.address).pathname);
  for (const part of ["page", "beacon-now", "beacon", "keepalive", "form", "worker", "sw-install"]) assert.ok(posts.includes(`/post/${part}`), `${part} refused: ${posts}`);
  assert.ok(posts.includes("/post/frame"), "the frame's POST refused");
  assert.ok(refused.some((r) => r.method === "WEBSOCKET"), "the WebSockets refused");
  assert.ok(refused.every((r) => ["address,by,method", "address,by,method,unlisted"].includes(Object.keys(r).sort().join())), "a refusal is its method and address, and its origin when off the list");
});

test("a read through POST passes only for the address its list names; the shared read-and-write address stays refused", async (t) => {
  const sid = await webmailSession();
  const strict = await profileFor(t, { source: { origins: [webmail.origin], loginOrigins: [], requests: [] } });
  const first = await strict.profile.launchAutomated();
  await first.context.addCookies([{ name: "sid", value: sid, url: webmail.origin }]);
  const page = first.context.pages()[0] ?? (await first.context.newPage());
  await page.goto(`${webmail.origin}/starred`);
  await page.locator("#starred-error").waitFor();
  await strict.profile.close();

  const { profile, refused } = await profileFor(t, {
    source: { origins: [webmail.origin], loginOrigins: [], requests: [{ method: "POST", origin: webmail.origin, path: "/api/rows/*" }] },
  });
  const browser = await profile.launchAutomated();
  await browser.context.addCookies([{ name: "sid", value: sid, url: webmail.origin }]);
  const listed = browser.context.pages()[0] ?? (await browser.context.newPage());
  await listed.goto(`${webmail.origin}/starred`);
  await listed.locator("li.starred").nth(1).waitFor();
  await sleep(500);
  assert.equal(await listed.locator("#counts").textContent(), "", "the counts come from /api/sync, which is not listed");
  assert.deepEqual(refused.filter((r) => r.by === "gate").map((r) => `${r.method} ${r.address}`), [`POST ${webmail.origin}/api/sync`]);
});

test("a launch restores no tab, and the session cookie stays", async (t) => {
  const dir = path.join(testHome(t).home, "profiles", "a-1");
  const first = await profileFor(t, {}, dir);
  const browser = await first.profile.launchAutomated();
  const page = browser.context.pages()[0] ?? (await browser.context.newPage());
  await page.goto(`${lab.origin}/session`);
  await page.goto(`${lab.origin}/restore-me`);
  await lab.ran("restore-me");
  await first.profile.close();
  const before = { changing: changing().length, ran: lab.seen.filter((s) => s.startsWith("GET /restore-me")).length };

  const again = await profileFor(t, {}, dir);
  const restarted = await again.profile.launchAutomated();
  await sleep(1500);
  assert.deepEqual(changing().slice(before.changing), []);
  assert.equal(lab.seen.filter((s) => s.startsWith("GET /restore-me")).length, before.ran, "the last page was not loaded again");
  assert.ok(!again.refused.some((r) => r.address.includes("/restore-me")), "nor tried before the gate was on");
  const next = restarted.context.pages()[0] ?? (await restarted.context.newPage());
  await next.goto(`${lab.origin}/whoami`);
  assert.match(lab.cookies.at(-1)!, /lab-session=signed-in/, "the session cookie survived the restart");
});

test("a page cannot reach the engine: loopback and the engine's ports are refused, also when listed", async (t) => {
  const seen: string[] = [];
  const engine = http.createServer((req, res) => (seen.push(`${req.method} ${req.url}`), res.end("engine")));
  await new Promise<void>((resolve) => engine.listen(0, "0.0.0.0", resolve));
  t.after(() => new Promise<void>((resolve) => engine.close(() => resolve())));
  const port = (engine.address() as net.AddressInfo).port;
  const addresses = [`http://${host}:${port}`, `http://127.0.0.1:${port}`, `http://localhost:${port}`];
  const { profile } = await profileFor(t, {
    source: { origins: [lab.origin, ...addresses], loginOrigins: [], requests: [] },
    enginePorts: [port],
  });
  const browser = await profile.launchAutomated();
  const page = browser.context.pages()[0] ?? (await browser.context.newPage());
  const reach = new URLSearchParams([...addresses.flatMap((a) => [["to", `${a}/openapi.json`], ["to", `${a}/mcp`]]), ["done", "reach-engine"]]);
  await page.goto(`${lab.origin}/reach?${reach}`);
  await lab.ran("reach-engine");
  for (const address of addresses) await page.goto(`${address}/`).catch(() => {});
  assert.deepEqual(seen, []);
});

test("an address outside the origins is never reached, also through a redirect, and WebRTC sends no UDP", async (t) => {
  const foreign = await startLab(host);
  t.after(() => foreign.close());
  const stun = dgram.createSocket("udp4");
  let packets = 0;
  stun.on("message", () => packets++);
  await new Promise<void>((resolve) => stun.bind(0, host, resolve));
  t.after(() => stun.close());
  const { profile, refused } = await profileFor(t);
  const browser = await profile.launchAutomated();
  let page = browser.context.pages()[0] ?? (await browser.context.newPage());
  await page.goto(`${lab.origin}/redirect?to=${encodeURIComponent(`${foreign.origin}/page`)}`).catch(() => {});
  // The refused navigation becomes an error page, which would interrupt the next one: the runner closes it. The next
  // page opens first, so the context never stands without a page.
  const next = await browser.context.newPage();
  await page.close();
  page = next;
  await page.goto(`${lab.origin}/reach?done=reach-redirect&to=${encodeURIComponent(`${lab.origin}/redirect?to=${foreign.origin}/image`)}`);
  await lab.ran("reach-redirect");
  await page.goto(`${lab.origin}/rtc?stun=${host}:${(stun.address() as net.AddressInfo).port}`);
  await lab.ran("rtc");
  assert.deepEqual(foreign.seen, []);
  assert.equal(packets, 0);
  assert.ok(refused.some((r) => r.by === "filter" && r.address.startsWith(foreign.origin)));
});

test("the acting window lets the click's requests through until the next page, then closes its WebSockets", async (t) => {
  const { profile, refused } = await profileFor(t);
  const browser = await profile.launchAutomated();
  const page = browser.context.pages()[0] ?? (await browser.context.newPage());
  const before = lab.changing().length;
  const sent = () => lab.changing().slice(before);
  await page.goto(`${lab.origin}/act`);
  await page.click("#act");
  await sleep(500);
  assert.deepEqual(sent(), [], "outside the window the click sends nothing");

  await page.goto(`${lab.origin}/act`);
  const window = await browser.openActingWindow();
  await page.click("#act");
  await waitFor(() => sent().includes("POST /post/act"), "the click's POST passes in the window");
  await waitFor(() => lab.sockets.bytes > 0, "the WebSocket opened in the window talks");
  assert.deepEqual(sent().sort(), ["POST /post/act", "UPGRADE /ws"], JSON.stringify(refused));
  await page.goto(`${lab.origin}/act`);
  assert.equal(window.open, false, "the next page closed the window");
  await sleep(300);
  const bytes = lab.sockets.bytes;
  await page.click("#act");
  await sleep(500);
  assert.equal(lab.sockets.bytes, bytes, "the window's WebSocket is closed");
  assert.deepEqual(sent().sort(), ["POST /post/act", "UPGRADE /ws"], "after the window nothing changing passes");

  const second = await browser.openActingWindow();
  await second.close();
  await page.click("#act");
  await sleep(500);
  assert.deepEqual(sent().sort(), ["POST /post/act", "UPGRADE /ws"], "a window closed by the runner is shut");
});

test("the plain launch has nothing automated attached, the same language and zone, the sign-in origins, and hands its session over", async (t) => {
  const login = await startLab(host);
  t.after(() => login.close());
  const { profile, refused } = await profileFor(t, { source: { origins: [lab.origin], loginOrigins: [login.origin], requests: [] } });
  const plain = await profile.launchPlain(`${lab.origin}/session`);
  await waitFor(() => lab.seen.includes("GET /session"), "the plain browser opens the sign-in page");
  await plain.close();
  assert.ok(lab.seen.includes("GET /session"));

  const reportPlain = await profile.launchPlain(`${lab.origin}/report`);
  await lab.ran("report");
  const plainReport = lab.seen.filter((s) => s.startsWith("GET /ran/report")).at(-1)!;
  await reportPlain.close();
  const reach = await profile.launchPlain(`${lab.origin}/reach?done=reach-sign-in&to=${encodeURIComponent(`${login.origin}/during-sign-in`)}`);
  await waitFor(() => login.seen.includes("GET /during-sign-in"), "a sign-in origin is reachable while signing in");
  await reach.close();

  const browser = await profile.launchAutomated();
  const page = browser.context.pages()[0] ?? (await browser.context.newPage());
  await page.goto(`${lab.origin}/whoami`);
  assert.match(lab.cookies.at(-1)!, /lab-session=signed-in/, "the session cookie survived the handover");
  const reports = lab.seen.filter((s) => s.startsWith("GET /ran/report")).length;
  await page.goto(`${lab.origin}/report`);
  await waitFor(() => lab.seen.filter((s) => s.startsWith("GET /ran/report")).length > reports, "the automated report");
  const automatedReport = lab.seen.filter((s) => s.startsWith("GET /ran/report")).at(-1)!;
  const fields = (s: string) => Object.fromEntries(new URLSearchParams(s.split("?")[1]));
  assert.deepEqual(fields(plainReport), { lang: "nl-NL", intl: "nl", tz: "Europe/Amsterdam", webdriver: "false" });
  assert.deepEqual(fields(automatedReport), { lang: "nl-NL", intl: "nl", tz: "Europe/Amsterdam", webdriver: "true" });
  await page.goto(`${lab.origin}/reach?done=reach-run&to=${encodeURIComponent(`${login.origin}/during-run`)}`);
  await lab.ran("reach-run");
  assert.ok(!login.seen.includes("GET /during-run"), "a sign-in origin is refused in a run");
  assert.ok(refused.some((r) => r.by === "filter" && r.address.includes("/during-run")));
});

test("two profiles open at once each have their own display", async (t) => {
  const a = await profileFor(t);
  const b = await profileFor(t);
  assert.notEqual(a.profile.display.name, b.profile.display.name);
  assert.notEqual(a.profile.display.socket, b.profile.display.socket);
});

async function waitFor(check: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > end) throw new Error(`Timed out: ${what}`);
    await sleep(50);
  }
}

async function webmailSession(): Promise<string> {
  const [anna] = WEBMAIL_USERS;
  const res = await fetch(`${webmail.origin}/login`, {
    method: "POST",
    body: new URLSearchParams({ username: anna.email, password: anna.password }),
    redirect: "manual",
  });
  return /sid=([0-9a-f]+)/.exec(res.headers.get("set-cookie") ?? "")![1]!;
}

test("the browser's cache holds across a close: a script or style the site lets keep is not fetched again, one it asks to check is checked", async (t) => {
  const hits: string[] = [];
  const kept = Array.from({ length: 20 }, (_, i) => `/static/v1/s${i}.js`).concat(Array.from({ length: 5 }, (_, i) => `/static/v1/c${i}.css`));
  const checked = Array.from({ length: 10 }, (_, i) => `/etag/e${i}.js`);
  const server = http.createServer((req, res) => {
    const where = new URL(req.url ?? "/", "http://site").pathname;
    hits.push(`${req.headers["if-none-match"] ? "check" : "get"} ${where}`);
    if (where === "/app") {
      res.setHeader("content-type", "text/html");
      return void res.end(`<!doctype html><meta charset="utf-8">${kept.concat(checked).map((p) => (p.endsWith(".css") ? `<link rel="stylesheet" href="${p}">` : `<script src="${p}"></script>`)).join("")}<p id="done">done</p>`);
    }
    if (where.startsWith("/static/")) {
      res.setHeader("cache-control", "public, max-age=31536000, immutable");
    } else if (where.startsWith("/etag/")) {
      res.setHeader("cache-control", "no-cache");
      res.setHeader("etag", `"${where}"`);
      if (req.headers["if-none-match"] === `"${where}"`) return void res.writeHead(304).end();
    } else return void res.writeHead(404).end();
    res.setHeader("content-type", where.endsWith(".css") ? "text/css" : "text/javascript");
    res.end(`/* ${where} */ ${"x".repeat(20_000)}`.replace(/x+/, (x) => (where.endsWith(".css") ? `/* ${x} */` : `// ${x}`)));
  });
  await new Promise<void>((resolve) => server.listen(0, host, resolve));
  t.after(() => new Promise<void>((resolve) => (server.closeAllConnections(), server.close(() => resolve()))));
  const origin = `http://${host}:${(server.address() as net.AddressInfo).port}`;
  const dir = path.join(testHome(t).home, "profiles", "a-1");
  const load = async () => {
    const { profile } = await profileFor(t, { source: { origins: [origin], loginOrigins: [], requests: [] } }, dir);
    const browser = await profile.launchAutomated();
    const page = await browser.context.newPage();
    await page.goto(`${origin}/app`, { waitUntil: "load" });
    await profile.close();
  };
  await load();
  const first = hits.splice(0);
  await load();
  const of = (list: string[], kind: string, paths: string[]) => list.filter((h) => paths.some((p) => h === `${kind} ${p}`)).length;
  t.diagnostic(`first load: ${first.length} requests; second load: ${of(hits, "get", kept)} of ${kept.length} kept files fetched again, ${of(hits, "check", checked)} of ${checked.length} checked (304), ${of(hits, "get", checked)} fetched whole`);
  assert.equal(of(first, "get", kept) + of(first, "get", checked), kept.length + checked.length, "the first load fetched them all");
  assert.equal(of(hits, "get", kept), 0, "what the site lets keep came from the cache, through the gate and a closed browser");
  assert.equal(of(hits, "check", checked), checked.length, "what it asks to check was checked, not fetched whole");
  assert.ok(existsSync(path.join(dir, "Default", "Cache")), "in the profile's own folder, on the data disk");
});

test("the image's policy refuses the browser's own pages, DevTools' pages, files and page source, also in a run", async (t) => {
  const { profile } = await profileFor(t);
  const browser = await profile.launchAutomated();
  for (const address of ["chrome://settings", "chrome://version", "devtools://devtools/bundled/devtools_app.html", "file:///etc/passwd", `view-source:${lab.origin}/page`]) {
    const page = await browser.context.newPage();
    await assert.rejects(page.goto(address), /ERR_BLOCKED_BY_ADMINISTRATOR/, address);
  }
  const page = await browser.context.newPage();
  await page.goto(`${lab.origin}/page`);
  assert.equal(new URL(page.url()).origin, lab.origin, "the site itself still opens");
});
