import { runsIn, versionsOf, type LoadedPackage } from "@yourcanvas/protocol/format";
import type { ImapOperation, OpenOperation, Operation, Version } from "@yourcanvas/protocol/format/types";
import type { Versions } from "@yourcanvas/protocol/contracts/connection-engine";
import { wordsChain } from "@yourcanvas/protocol/format/words";
import { getAccount, type Account } from "./accounts.ts";
import { Refusal } from "./errors.ts";
import type { EventHub } from "./protocol/events.ts";
import { addLog, inTransaction, type Store } from "./store.ts";
import type { TestAll } from "./test-all.ts";

export function versionOf(db: Store, account: string, pkg: LoadedPackage | undefined): Version | undefined {
  if (!versionsOf(pkg)) return undefined;
  return (db.prepare("select version from accounts where id = ?").get(account) as { version: Version } | undefined)?.version;
}

const generations = new Map<string, number>();
export const generationOf = (account: string): number => generations.get(account) ?? 0;

type Held = { account: { id: string }; pkg: LoadedPackage | { kind: "mcp" }; operation: { manifest: unknown } };

export function heldReason(db: Store, { account, pkg, operation }: Held): "only via browser" | "only via mcp" | undefined {
  if (pkg.kind === "mcp") return undefined;
  const version = versionOf(db, account.id, pkg);
  if (version === undefined || runsIn(operation.manifest as Operation | OpenOperation, version)) return undefined;
  return version === "mcp" ? "only via browser" : "only via mcp";
}

export const isHeld = (db: Store, target: Held): boolean => heldReason(db, target) !== undefined;

export function refuseHeld(db: Store, target: Held): void {
  const code = heldReason(db, target);
  if (!code) return;
  const detail = code === "only via browser"
    ? "This account runs Via MCP, and this works only Via browser. Switch the account to Via browser to use it."
    : "This account runs Via browser, and this works only Via MCP. Switch the account to Via MCP to use it.";
  throw new Refusal(409, detail, { code });
}

export const mcpHostOf = (pkg: LoadedPackage): string => new URL(versionsOf(pkg)!.mcp.url).host;

export const versionsListed = (pkg: LoadedPackage, operation: { manifest: Operation | OpenOperation | ImapOperation }): { versions?: Version[] } =>
  versionsOf(pkg) ? { versions: (["browser", "mcp"] as const).filter((v) => runsIn(operation.manifest, v)) } : {};

export function versionsIn(pkg: LoadedPackage, language?: string): { versions?: Versions } {
  const versions = versionsOf(pkg);
  if (!versions || pkg.kind !== "signed-in") return {};
  const chain = wordsChain(pkg.words, language);
  const said = (version: Version, key: "about" | "limits") => chain.find((c) => c.words.versions?.[version]?.[key])?.words.versions?.[version]?.[key] ?? versions[version][key];
  const words = (version: Version) => {
    const limits = said(version, "limits");
    return { about: said(version, "about")!, ...(limits ? { limits } : {}) };
  };
  const { needs, help, url, scopes, authorize, account } = versions.mcp;
  const mcp = {
    ...words("mcp"), needs, ...(help ? { help } : {}), url, ...(scopes ? { scopes } : {}), ...(authorize ? { authorize } : {}),
    ...("claim" in account ? { claim: account.claim } : {}),
  };
  return { versions: { browser: words("browser"), mcp } };
}

export function switchVersion(parts: { db: Store; packages: LoadedPackage[]; events: EventHub; testAll: TestAll }, by: string, id: string | undefined, version: unknown): Account {
  const { db, packages, events, testAll } = parts;
  const account = id === undefined ? undefined : getAccount(db, id);
  if (!account) throw new Refusal(404, "There is no account with this id.", { code: "no such account" });
  const before = versionOf(db, account.id, account.kind === "open" ? undefined : packages.find((p) => p.source.id === account.source));
  if (!before) throw new Refusal(400, "This account's source has one version.");
  if (version !== "browser" && version !== "mcp") throw new Refusal(400, "version is browser or mcp.");
  if (version === before) return account;
  inTransaction(db, () => {
    if (db.prepare("select 1 from actions where account = ? and status = 'running'").get(account.id)) {
      throw new Refusal(409, "An action is running on this account. Switch once it has finished.", { code: "version busy" });
    }
    const detail = `The account switched to ${version === "mcp" ? "Via MCP" : "Via browser"} before the action was approved.`;
    const cancelled = db.prepare(`update actions set status = 'failed', reason = 'changed', detail = ?, finished_at = ?
                                  where account = ? and status = 'pending' returning id`).all(detail, Date.now(), account.id) as Array<{ id: string }>;
    db.prepare("update accounts set version = ? where id = ?").run(version, account.id);
    generations.set(account.id, generationOf(account.id) + 1);
    db.prepare(`update read_switches set tested_digest = null, tested_by = null, tested_at = null, tested_outcome = null, tested_reason = null
                where account = ?`).run(account.id);
    addLog(db, by, "account version set", { account: account.id, source: account.source, version });
    for (const { id: action } of cancelled) addLog(db, "engine", "action cancelled", { action, why: "version" });
  });
  testAll.stop(account.id);
  events.emit("account changed", { account: account.id });
  return getAccount(db, account.id)!;
}
