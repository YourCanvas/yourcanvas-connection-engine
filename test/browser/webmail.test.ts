import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { chromium, type BrowserContext, type Page } from "playwright-core";
import { dateLabel } from "../../fixtures/webmail/client.ts";
import { startWebmail, WEBMAIL_USERS, type Webmail } from "../../fixtures/webmail/server.ts";
import { startDisplay } from "../support/display.ts";
import { testHome } from "../support/home.ts";

const [anna] = WEBMAIL_USERS;
let webmail: Webmail;
let context: BrowserContext;
let page: Page;

test("the test webmail's page script, signed in as anna", async (t) => {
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
  page = context.pages()[0] ?? (await context.newPage());
  await page.goto(`${webmail.origin}/login`);
  await page.fill("#username", anna.email);
  await page.fill("#password", anna.password);
  t.after(() => context.close());
  await Promise.all([page.waitForURL("**/inbox"), page.click("#login-submit")]);
  for (const [name, fn] of parts) await t.test(name, fn);
});

const parts: [string, () => Promise<void>][] = [];
const part = (name: string, fn: () => Promise<void>) => void parts.push([name, fn]);

part("All mail loads by scrolling, drops rows far above, and ends with its notice", async () => {
  await page.goto(`${webmail.origin}/all`);
  await page.locator("#all-rows li.mail").nth(9).waitFor();
  const seen = new Set<string>();
  let most = 0;
  for (let i = 0; i < 20 && !(await page.locator("#all-end").isVisible()); i++) {
    for (const id of await page.locator("#all-rows li.mail").evaluateAll((rows) => rows.map((r) => (r as HTMLElement).dataset.id!))) seen.add(id);
    most = Math.max(most, await page.locator("#all-rows li.mail").count());
    await page.locator("#all").evaluate((box) => box.scrollTo(0, box.scrollHeight));
    await page.waitForTimeout(150);
  }
  for (const id of await page.locator("#all-rows li.mail").evaluateAll((rows) => rows.map((r) => (r as HTMLElement).dataset.id!))) seen.add(id);
  assert.ok(await page.locator("#all-end").isVisible(), "the end notice shows");
  assert.equal(seen.size, 35);
  assert.equal(most, 20);
  assert.equal(await page.locator("#all-rows li.mail").count(), 20);
  assert.equal(await page.locator('#all-rows li.mail[data-id="a-035"]').count(), 0, "the first rows are gone from the page");
});

part("Contacts are inside open shadow roots, and the closed one shows nothing to the page", async () => {
  await page.goto(`${webmail.origin}/contacts`);
  assert.equal(await page.locator("li.contact").count(), 4);
  assert.equal(await page.locator("li.contact .state").first().textContent(), "online");
  assert.equal(await page.evaluate(() => document.querySelector("li.contact")), null, "not reachable without entering the shadow root");
  assert.equal(await page.evaluate(() => document.getElementById("notes")!.shadowRoot), null);
  assert.equal(await page.locator("#notes .note").count(), 0);
});

part("Updates labels its times in the browser's language and time zone", async () => {
  await page.goto(`${webmail.origin}/updates`);
  const times = await page.locator("time.when").evaluateAll((els) => els.map((e) => [(e as HTMLTimeElement).dateTime, e.textContent!]));
  assert.equal(times.length, 6);
  for (const [iso, label] of times) assert.equal(label, dateLabel(iso!, Date.now(), "nl-NL", "Europe/Amsterdam"));
  assert.equal(times[0]![1], "5m");
  assert.equal(times[5]![1], "3 mrt 2025");
});

part("Snoozed shows the first batch, then the second once the server lets it go", async () => {
  webmail.control.setSecondBatchDelayMs(1000);
  await page.goto(`${webmail.origin}/snoozed`);
  await page.locator("li.snoozed").nth(2).waitFor();
  assert.equal(await page.locator("li.snoozed").count(), 3);
  await page.locator("li.snoozed").nth(5).waitFor({ timeout: 5000 });
  assert.deepEqual(await page.locator("li.snoozed").evaluateAll((rows) => rows.map((r) => (r as HTMLElement).dataset.id)), ["z-1", "z-2", "z-3", "z-4", "z-5", "z-6"]);
});

part("Starred loads its rows and counts through POST, and Mark read writes through the same address", async () => {
  const posts: string[] = [];
  page.on("request", (r) => r.method() === "POST" && posts.push(new URL(r.url()).pathname));
  await page.goto(`${webmail.origin}/starred`);
  await page.locator("li.starred").nth(1).waitFor();
  assert.deepEqual(await page.locator("li.starred").evaluateAll((rows) => rows.map((r) => (r as HTMLElement).dataset.id)), ["m-1003", "m-1001"]);
  await page.locator("#counts", { hasText: "Inbox:" }).waitFor();
  assert.equal(await page.locator("#counts").textContent(), "Inbox: 2 unread of 3");
  await page.click('li.starred[data-id="m-1003"] .mark-read');
  await page.locator('li.starred[data-id="m-1003"] .mark-read').waitFor({ state: "detached" });
  assert.deepEqual(posts.sort(), ["/api/rows/starred", "/api/sync", "/api/sync"]);
  const inbox = await (await fetch(`${webmail.origin}/api/rows/inbox`, { method: "POST", headers: { cookie: await cookie() } })).json();
  assert.equal((inbox as { rows: { id: string; unread: boolean }[] }).rows.find((r) => r.id === "m-1003")!.unread, false);
});

part("with draft saving on, typing into the compose form saves a draft", async () => {
  webmail.control.setDraftAutosave(anna.email, true);
  await page.goto(`${webmail.origin}/compose`);
  await page.fill("#to", "sanne@bakkerij-devries.test");
  await page.fill("#subject", "Taart om 10 uur");
  await page.locator("#draft-status", { hasText: "Draft saved" }).waitFor();
  await page.goto(`${webmail.origin}/drafts`);
  assert.equal(await page.locator("li.draft").count(), 1);
  assert.equal(await page.locator("li.draft .subject").textContent(), "Taart om 10 uur");
});

async function cookie(): Promise<string> {
  const sid = (await context.cookies(webmail.origin)).find((c) => c.name === "sid")!;
  return `sid=${sid.value}`;
}
