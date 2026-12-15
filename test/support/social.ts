import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";
import { loadPackage, type LoadedOperation, type SignedInPackage } from "@yourcanvas/protocol/format";
import type { Account } from "../../src/accounts.ts";
import type { ActionResult, ActionRun } from "../../src/actions.ts";
import { withBrowser } from "../../src/packages.ts";
import { actionRunner } from "../../src/runner/action.ts";
import { Profiles } from "../../src/runner/profiles.ts";
import { runRead, warmRead, type ReadResult } from "../../src/runner/read.ts";
import { openStore, type Store } from "../../src/store.ts";
import { gallerySource } from "./gallery.ts";
import { testHome } from "./home.ts";

const SITE: Record<string, string> = { x: "https://x.com", reddit: "https://old.reddit.com", github: "https://github.com", "search-console": "https://search.google.com", whatsapp: "https://web.whatsapp.com",
  spotify: "https://open.spotify.com", telegram: "https://web.telegram.org", discord: "https://discord.com" };

export function sourceOn(t: TestContext, id: string, origin: string, edit?: (dir: string) => void): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), `yce-${id}-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(gallerySource(id), dir, { recursive: true });
  const file = path.join(dir, "source.json");
  const { loginOrigins: _, ...source } = JSON.parse(readFileSync(file, "utf8"));
  const moved = (list: Array<{ origin: string; path: string }> | undefined, to: string) =>
    list && [...new Map(list.map((r) => ({ ...r, origin: to })).map((r) => [JSON.stringify(r), r])).values()];
  const sockets = moved(source.sockets, origin.replace(/^http/, "ws"));
  const accountResponse = moved(source.accountResponse, origin);
  const requests = moved(source.requests, origin);
  writeFileSync(file, JSON.stringify({ ...source, origins: [origin], operationOrigins: [origin], login: { url: `${origin}/` }, ...(sockets ? { sockets } : {}), ...(accountResponse ? { accountResponse } : {}), ...(requests ? { requests } : {}) }));
  const site = SITE[id]!.replaceAll(".", "\\\\.");
  for (const name of readdirSync(path.join(dir, "operations"))) {
    const op = path.join(dir, "operations", name);
    writeFileSync(op, readFileSync(op, "utf8").replaceAll(`^${site}/`, `^${origin.replaceAll(".", "\\\\.")}/`));
  }
  edit?.(dir);
  return dir;
}

export interface SocialSetup {
  db: Store;
  account: Account;
  pkg: SignedInPackage;
  profiles: Profiles;
  read(id: string, input?: Record<string, unknown>, person?: boolean, budgetMs?: number): Promise<ReadResult>;
  warm(id: string, input?: Record<string, unknown>): Promise<string[]>;
  run(id: string, input: Record<string, unknown>, budgetMs?: number): Promise<ActionResult & { clicked: boolean }>;
}

export async function socialSetup(t: TestContext, id: string, origin: string, name: string, cookie: string, edit?: (dir: string) => void): Promise<SocialSetup> {
  const pkg = withBrowser(loadPackage(sourceOn(t, id, origin, edit)));
  const { home } = testHome(t);
  const db = openStore(home);
  const profiles = new Profiles({ home, db, enginePorts: [], language: "nl-NL", timeZone: "Europe/Amsterdam" });
  t.after(async () => (await profiles.close(), db.close()));
  const account: Account = { id: "a-1", source: id, name, settings: {}, addedAt: "" };
  db.prepare("insert into accounts (id, source, name, settings, added_at, added_by) values (?, ?, ?, ?, '', 'test')").run(account.id, account.source, account.name, "{}");
  await profiles.task(account, pkg, async (held) => (await held.automated()).context.addCookies([{ name: cookie, value: name, url: origin }]));
  const operation = (op: string) => pkg.operations.find((o) => o.id === op)! as LoadedOperation;
  return {
    db,
    account,
    pkg,
    profiles,
    read: (op, input = {}, person, budgetMs) => runRead({ db, profiles }, { who: "device-1", account, pkg, operation: operation(op), input, person, budgetMs }),
    async warm(op, input = {}) {
      await warmRead({ db, profiles }, { account, pkg, operation: operation(op), input });
      return profiles.task(account, pkg, async (held) => (await held.automated()).context.pages().map((p) => p.url()));
    },
    async run(op, input, budgetMs) {
      let clicked = 0;
      const run: ActionRun = { action: "x-1", account, pkg, operation: operation(op), input, aboutToClick: () => void clicked++ };
      const result = await profiles.task(account, pkg, (held) => actionRunner({ budgetMs })(held, run), { paced: true });
      assert.ok(clicked <= 1, "one acting click at most");
      return { ...result, clicked: clicked === 1 };
    },
  };
}

export function outputOf(result: ReadResult): any {
  assert.equal(result.outcome, "verified", JSON.stringify(result));
  return (result as unknown as { output: unknown }).output;
}
