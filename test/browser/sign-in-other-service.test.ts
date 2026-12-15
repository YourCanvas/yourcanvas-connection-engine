import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { after, before, test, type TestContext } from "node:test";
import { PROVIDER_USERS, startOtherService, type OtherService, type Variant, type WindowReport } from "../../fixtures/other-service/server.ts";
import type { Account } from "../../src/accounts.ts";
import { loadPackage, type LoadedOperation } from "@yourcanvas/protocol/format";
import { withBrowser } from "../../src/packages.ts";
import { Profiles } from "../../src/runner/profiles.ts";
import { runRead } from "../../src/runner/read.ts";
import { openStore } from "../../src/store.ts";
import { signedInAccount } from "../support/accounts.ts";
import type { TestEngine } from "../support/engine.ts";
import { siteHost } from "../support/lab.ts";
import { personsBrowser } from "../support/person.ts";
import { onPage, signInThroughView, viewSetup, type View } from "../support/view.ts";

const [anna, bram] = PROVIDER_USERS;
const PLANBORD = path.join(import.meta.dirname, "../../fixtures/catalogue/planbord");
const pkg = withBrowser(loadPackage(PLANBORD));
const BROWSER = { language: "en-US", timeZone: "Europe/Amsterdam" };
const SHOTS = process.env.YCE_SHOTS;

const shared = personsBrowser();
let service: OtherService;
before(async () => (service = await startOtherService({ host: await siteHost() })));
after(() => service?.close());

async function setup(t: TestContext) {
  const env = await viewSetup(t, shared.browser, { packages: [PLANBORD], ...BROWSER });
  const account: Account = signedInAccount(env.engine.dirs.home, {
    source: "planbord", name: anna, settings: { server: service.site.origin, provider: service.provider.origin },
  });
  return { ...env, account };
}

async function clickDisplay(view: View, x: number, y: number) {
  const box = await view.page.evaluate(() => {
    const c = document.querySelector("#view canvas") as HTMLCanvasElement;
    const r = c.getBoundingClientRect();
    return { left: r.left, top: r.top, sx: r.width / c.width, sy: r.height / c.height };
  });
  await view.page.mouse.click(box.left + x * box.sx, box.top + y * box.sy);
  await sleep(300);
}

async function reported(side: WindowReport["side"], page: string, since: number, timeoutMs = 20_000): Promise<WindowReport> {
  for (const end = Date.now() + timeoutMs; Date.now() < end; await sleep(100)) {
    const found = service.reports.findLast((r) => r.side === side && r.page === page && r.at >= since);
    if (found) return found;
  }
  throw new Error(`No report from the ${side}'s ${page} page; reports: ${JSON.stringify(service.reports.slice(-5))}`);
}

function lately(): WindowReport[] {
  const recent = service.reports.filter((r) => r.at >= Date.now() - 1000);
  const byPage = new Map(recent.map((r) => [`${r.side} ${r.page}`, r]));
  return [...byPage.values()];
}

function xWindows(engine: TestEngine, account: Account) {
  const auth = path.join(engine.dirs.home, "profiles", account.id, "Xauthority");
  if (!existsSync(auth) || !existsSync("/tmp/.X11-unix")) return undefined;
  const x = (display: string, args: string[]) =>
    spawnSync("xdotool", args, { env: { ...process.env, DISPLAY: display, XAUTHORITY: auth }, encoding: "utf8", timeout: 5000 });
  const display = readdirSync("/tmp/.X11-unix").map((n) => `:${n.slice(1)}`).find((d) => x(d, ["getdisplaygeometry"]).status === 0);
  if (!display) return undefined;
  const ids = x(display, ["search", "--onlyvisible", "--name", "."]).stdout.split("\n").filter(Boolean);
  const windows = ids.map((id) => {
    const name = x(display, ["getwindowname", id]).stdout.trim();
    const g = x(display, ["getwindowgeometry", id]).stdout;
    const [, px, py] = /Position: (-?\d+),(-?\d+)/.exec(g) ?? [];
    const [, w, h] = /Geometry: (\d+)x(\d+)/.exec(g) ?? [];
    return { id, name, x: Number(px), y: Number(py), width: Number(w), height: Number(h) };
  }).filter((w) => w.name && w.width > 1);
  const focusId = x(display, ["getwindowfocus", "-f"]).stdout.trim();
  const focus = x(display, ["getwindowname", focusId]).stdout.trim() || `(window ${focusId} without a name)`;
  return { windows, focus };
}

interface Measured {
  moment: string;
  reports: WindowReport[];
  x?: ReturnType<typeof xWindows>;
  signInPage?: unknown;
}

async function measure(env: Awaited<ReturnType<typeof setup>>, view: View, variant: Variant, moment: string, log?: Measured[]) {
  // The sign-in's page comes from the session file, which Chromium writes about 2.5 s after a page moves.
  await sleep(log ? 3000 : 700);
  const m: Measured = {
    moment, reports: lately(), x: xWindows(env.engine, env.account),
    signInPage: (await env.client.json("GET", `/sign-ins/${view.signIn}`)).page,
  };
  if (!log) return m;
  log.push(m);
  if (SHOTS) {
    mkdirSync(SHOTS, { recursive: true });
    await view.page.locator("#view canvas").screenshot({ path: path.join(SHOTS, `${variant}-${moment}.png`) });
    writeFileSync(path.join(SHOTS, `${variant}.json`), JSON.stringify(log, null, 2));
  }
  return m;
}

async function continueWithProvider(env: Awaited<ReturnType<typeof setup>>, view: View, variant: Variant, email: string, log?: Measured[]) {
  const providerHost = new URL(service.provider.origin).host;
  await onPage(env.client, view.signIn, new URL(service.site.origin).host);
  const start = Date.now();
  await reported("site", "login", start - 60_000);
  await measure(env, view, variant, "1-site", log);
  await clickDisplay(view, 900, 700);
  await view.page.keyboard.press("Tab");
  await sleep(200);
  await view.page.keyboard.press("Enter");
  const form = await reported("provider", "sign-in", start);
  if (variant === "redirect") await onPage(env.client, view.signIn, providerHost);
  const opened = await measure(env, view, variant, "2-provider", log);
  const provider = opened.reports.find((r) => r.side === "provider" && r.page === "sign-in") ?? form;
  const chrome = provider.outerHeight - provider.innerHeight;
  await clickDisplay(view, provider.screenX + provider.outerWidth - 30, provider.screenY + chrome + provider.innerHeight - 30);
  await view.page.keyboard.press("Tab");
  await sleep(200);
  await view.page.keyboard.type(email, { delay: 30 });
  await view.page.keyboard.press("Enter");
  return { opened, home: await reported("site", "home", start) };
}

async function readBoards(engine: TestEngine, account: Account) {
  const db = openStore(engine.dirs.home);
  const profiles = new Profiles({ home: engine.dirs.home, db, enginePorts: [], ...BROWSER });
  try {
    const operation = pkg.operations.find((o) => o.id === "boards.list")! as LoadedOperation;
    const before = (db.prepare("select coalesce(max(id), 0) as id from log").get() as { id: number }).id;
    const result = await runRead({ db, profiles }, { who: "test", account, pkg, operation, input: {} });
    const refused = (db.prepare("select detail from log where event = 'refused' and id > ?").all(before) as Array<{ detail: string }>).map((l) => JSON.parse(l.detail) as { by: string; address: string });
    return { result, refused };
  } finally {
    await profiles.close();
    db.close();
  }
}

test("the sign-in view is the site's window alone: no tabs, address bar or menu; DevTools and page source stay shut; the header names the page", async (t) => {
  service.reset();
  service.setVariant("popup");
  const env = await setup(t);
  const view = await signInThroughView(env, env.account);
  const site = new URL(service.site.origin).host;
  assert.deepEqual(await onPage(env.client, view.signIn, site), { host: site, https: false }, "the header has the page, from the sign-in window's session file");
  const first = await reported("site", "login", Date.now() - 60_000);
  const windows = () => xWindows(env.engine, env.account)?.windows.map((w) => `${w.name} ${w.width}x${w.height}`);
  const alone = [`Planbord: sign in ${first.outerWidth}x${first.outerHeight}`];
  assert.deepEqual(windows(), alone, "one window, named by its page alone: a tabbed window's name ends in \"- Chromium\"");
  assert.ok(first.outerHeight - first.innerHeight < 48, `no tab strip, address bar or menu above the page: ${JSON.stringify(first)}`);
  await clickDisplay(view, 400, 400);
  // Not Control+N, T, O, H, J or Shift+O: Chromium opens a window of its own for those, which no policy turns off; its
  // browser pages show as blocked, and the window is gone at the next launch.
  for (const key of ["F12", "Control+Shift+I", "Control+Shift+J", "Control+Shift+C", "Control+U", "Control+S"]) {
    const since = Date.now();
    await view.page.keyboard.press(key);
    await sleep(1500);
    const now = await reported("site", "login", since);
    assert.deepEqual([now.innerWidth, now.innerHeight], [first.innerWidth, first.innerHeight], `${key}: no DevTools beside the page`);
    assert.deepEqual(windows(), alone, `${key}: no other window`);
  }
  if (SHOTS) {
    mkdirSync(SHOTS, { recursive: true });
    await view.page.locator("#view canvas").screenshot({ path: path.join(SHOTS, "view-alone.png") });
  }
});

for (const variant of ["redirect", "popup", "tab"] as const) {
  test(`${variant}: signed in through the provider, the account checked; a run never reaches the provider and reads signed out when sent there`, async (t) => {
    service.reset();
    service.setVariant(variant);
    const env = await setup(t);
    const view = await signInThroughView(env, env.account);
    const log: Measured[] = [];
    await continueWithProvider(env, view, variant, anna, log);
    assert.ok(service.providerSeen.includes("POST /authorize"), "the person's typing reached the provider and was sent");
    await measure(env, view, variant, "3-back-on-site", log);
    const since = Date.now();
    await view.page.keyboard.press("Tab");
    await view.page.keyboard.type("keuken", { delay: 30 });
    let typed = "";
    for (let i = 0; i < 30 && typed !== "keuken"; i++, await sleep(200)) typed = service.reports.findLast((r) => r.page === "home" && r.at > since)?.typed ?? "";
    t.diagnostic(`${variant}: ${JSON.stringify(log)}`);
    assert.equal(typed, "keuken", "after the provider, the person's keys reach the site's window without a click");
    await view.press("I am signed in");
    const ended = await env.client.json("GET", `/sign-ins/${view.signIn}`);
    assert.equal(ended.state, "signed in", JSON.stringify(ended.reason));

    await env.engine.close();
    const seen = service.providerSeen.length;
    const { result: boards, refused } = await readBoards(env.engine, env.account);
    assert.equal(boards.outcome, "verified", JSON.stringify(boards));
    assert.ok(refused.some((r) => r.by === "filter" && r.address === `${service.provider.origin}/client.js`), `the provider's script was refused: ${JSON.stringify(refused)}`);
    assert.deepEqual(boards.outcome === "verified" && boards.output.items, [
      { id: "b-1", name: "Verbouwing keuken" }, { id: "b-2", name: "Vakantie Texel" }, { id: "b-3", name: "Moestuin 2027" },
    ]);
    service.expireSessions();
    const { result: out } = await readBoards(env.engine, env.account);
    assert.equal(out.outcome === "failed" && out.reason, "signed-out", JSON.stringify(out));
    assert.equal(service.providerSeen.length, seen, "no request of a run reached the provider");
  });

  test(`${variant}: signing in as another existing account at the provider ends refused`, async (t) => {
    service.reset();
    service.setVariant(variant);
    const env = await setup(t);
    signedInAccount(env.engine.dirs.home, { source: "planbord", name: bram, settings: env.account.settings });
    const view = await signInThroughView(env, env.account);
    await continueWithProvider(env, view, variant, bram);
    await view.press("I am signed in");
    const ended = await env.client.json("GET", `/sign-ins/${view.signIn}`);
    assert.equal(ended.state, "refused", JSON.stringify(ended.reason));
    assert.deepEqual(ended.reason, { code: "account exists" });
  });
}
