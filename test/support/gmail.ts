import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";
import { gallerySource } from "./gallery.ts";
import assert from "node:assert/strict";
import type { Webmail } from "../../fixtures/webmail/server.ts";
import type { Account } from "../../src/accounts.ts";
import type { ActionResult, ActionRun } from "../../src/actions.ts";
import { loadPackage, type LoadedOperation } from "@yourcanvas/protocol/format";
import { withBrowser } from "../../src/packages.ts";
import { actionRunner } from "../../src/runner/action.ts";
import { Profiles } from "../../src/runner/profiles.ts";
import { runRead, type ReadResult } from "../../src/runner/read.ts";
import { openStore, type Store } from "../../src/store.ts";
import { testHome } from "./home.ts";

export function gmailOn(t: TestContext, origin: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "yce-gmail-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(gallerySource("gmail"), dir, { recursive: true });
  const file = path.join(dir, "source.json");
  const source = JSON.parse(readFileSync(file, "utf8"));
  const { loginOrigins: _, ...rest } = source;
  writeFileSync(file, JSON.stringify({
    ...rest,
    origins: [origin, ...(source.versions?.mcp ? [new URL(source.versions.mcp.url).origin] : [])],
    operationOrigins: [origin],
    login: { url: `${origin}/mail/u/0/` },
    requests: source.requests.filter((r: { origin: string }) => r.origin === "https://mail.google.com").map((r: object) => ({ ...r, origin })),
  }));
  return dir;
}

export interface GmailSetup {
  pkg: ReturnType<typeof withBrowser>;
  db: Store;
  account: Account;
  read(id: string, input?: Record<string, unknown>): Promise<ReadResult>;
  run(op: string | LoadedOperation, input: Record<string, unknown>, budgetMs?: number): Promise<ActionResult & { clicked: boolean }>;
}

export async function gmailSetup(t: TestContext, webmail: Webmail, user: { email: string; password: string }): Promise<GmailSetup> {
  const pkg = withBrowser(loadPackage(gmailOn(t, webmail.origin)));
  const { home } = testHome(t);
  const db = openStore(home);
  const profiles = new Profiles({ home, db, enginePorts: [], language: "en-US", timeZone: "Europe/Amsterdam" });
  t.after(async () => (await profiles.close(), db.close()));
  const account: Account = { id: "a-1", source: "gmail", name: user.email, settings: {}, addedAt: "" };
  db.prepare("insert into accounts (id, source, name, settings, added_at, added_by) values (?, ?, ?, ?, '', 'test')").run(account.id, account.source, account.name, "{}");
  const res = await fetch(`${webmail.origin}/login`, { method: "POST", body: new URLSearchParams({ username: user.email, password: user.password }), redirect: "manual" });
  const sid = /sid=([0-9a-f]+)/.exec(res.headers.get("set-cookie") ?? "")![1]!;
  await profiles.task(account, pkg, async (held) => (await held.automated()).context.addCookies([{ name: "sid", value: sid, url: webmail.origin }]));
  const operation = (id: string) => pkg.operations.find((o) => o.id === id)! as LoadedOperation;
  return {
    pkg, db, account,
    read: (id, input = {}) => runRead({ db, profiles }, { who: "device-1", account, pkg, operation: operation(id), input }),
    async run(op, input, budgetMs) {
      let clicked = 0;
      const run: ActionRun = { action: "x-1", account, pkg, operation: typeof op === "string" ? operation(op) : op, input, aboutToClick: () => void clicked++ };
      const result = await profiles.task(account, pkg, (held) => actionRunner({ budgetMs })(held, run), { paced: true });
      assert.ok(clicked <= 1, "one acting click at most");
      return { ...result, clicked: clicked === 1 };
    },
  };
}

export function rowsOf(result: ReadResult): Array<Record<string, unknown>> {
  assert.equal(result.outcome, "verified", JSON.stringify(result));
  return (result as unknown as { output: { items: Array<Record<string, unknown>> } }).output.items;
}

export const reasonOf = (result: ActionResult) => (result as { reason?: string }).reason;
export const receiptOf = (result: ActionResult) => (result as { receipt?: Record<string, unknown> }).receipt;
