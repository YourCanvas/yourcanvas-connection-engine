import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { chromium } from "playwright-core";
import { startDisplay } from "../support/display.ts";
import { testHome } from "../support/home.ts";

test("the image's Chromium opens with a window, as an ordinary user, with its sandbox on", async (t) => {
  assert.notEqual(os.userInfo().uid, 0, "the browser suite runs as root");
  const { home } = testHome(t);
  const display = await startDisplay(t, home);
  const context = await chromium.launchPersistentContext(path.join(home, "profile"), {
    executablePath: "/usr/bin/chromium",
    headless: false,
    chromiumSandbox: true,
    env: { ...process.env, ...display.env },
  });
  t.after(() => context.close());
  const page = context.pages()[0] ?? (await context.newPage());
  await page.goto("chrome://sandbox");
  await page.getByText("adequately sandboxed").waitFor({ timeout: 10_000 });
  const report = await page.locator("body").innerText();
  assert.match(report, /You are adequately sandboxed\./, report);
});
