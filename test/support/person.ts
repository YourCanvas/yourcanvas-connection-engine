import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before } from "node:test";
import { chromium, type Browser } from "playwright-core";
import { startWebmail, type Webmail } from "../../fixtures/webmail/server.ts";
import { startDisplay, type Display } from "../../src/browser/display.ts";
import { siteHost } from "./lab.ts";

interface PersonsBrowser {
  webmail: Webmail;
  browser: Browser;
}

export function personsBrowser(): PersonsBrowser {
  const it = {} as PersonsBrowser;
  const dir = mkdtempSync(path.join(os.tmpdir(), "yce-person-"));
  let display: Display | undefined;
  before(async () => {
    it.webmail = await startWebmail({ host: await siteHost() });
    display = await startDisplay(dir);
    it.browser = await chromium.launch({ executablePath: "/usr/bin/chromium", headless: false, chromiumSandbox: true, env: { ...process.env, ...display.env } });
  });
  after(async () => {
    await it.browser?.close();
    await display?.close();
    rmSync(dir, { recursive: true, force: true });
    await it.webmail?.close();
  });
  return it;
}
