import { pacingOf, type Account, type Pacing } from "./accounts.ts";
import type { LoadedPackage } from "@yourcanvas/protocol/format";
import { isMcpAccount } from "./mcp-servers.ts";
import type { EventHub } from "./protocol/events.ts";
import type { ReadResult } from "./runner/read.ts";
import type { Store } from "./store.ts";

type SessionState = "signed-in" | "signed-out" | "other-account" | "challenge" | "never-signed-in";

export interface Session {
  state: SessionState;
  since: string;
  evidence?: { kind: "sign-in" | "read" | "try-out"; at: string };
}

interface Row { state: SessionState; since: string; evidence: "sign-in" | "read" | "try-out" | null; evidence_at: string | null }

export function sessionOf(db: Store, account: string): Session {
  const row = db.prepare("select state, since, evidence, evidence_at from sessions where account = ?").get(account) as Row | undefined;
  if (!row) throw new Error(`The account ${account} has no session state.`);
  return { state: row.state, since: row.since, ...(row.evidence ? { evidence: { kind: row.evidence, at: row.evidence_at! } } : {}) };
}

export function withSession<A extends Account>(db: Store, packages: LoadedPackage[], account: A, kind?: LoadedPackage["kind"]): A & { session?: Session; pacing?: Pacing } {
  if (isMcpAccount(account)) return { ...account, kind: "mcp" };
  const pkg = packages.find((p) => p.source.id === account.source);
  const resolvedKind = pkg?.kind ?? kind;
  if (account.kind === "open" || resolvedKind === "open") return account;
  return {
    ...account,
    ...(resolvedKind === "imap" ? { kind: "imap" as const } : {}),
    session: sessionOf(db, account.id),
    ...(pkg ? { pacing: pacingOf(db, account.id, pkg) } : {}),
  };
}

export function stateOfRead(result: ReadResult): SessionState | undefined {
  if (result.outcome === "verified") return "signed-in";
  return result.reason === "signed-out" || result.reason === "other-account" || result.reason === "challenge" ? result.reason : undefined;
}

export function noteSession(db: Store, events: EventHub, account: string, state: SessionState, kind: "sign-in" | "read" | "try-out"): void {
  const at = new Date().toISOString();
  // In an upsert's update every column on the right is the row as it was. An account removed meanwhile keeps nothing.
  const kept = db.prepare(`insert into sessions (account, state, since, evidence, evidence_at)
              select ?, ?, ?, ?, ? where exists (select 1 from accounts where id = ?)
              on conflict (account) do update set
                since = case when state = excluded.state then since else excluded.since end,
                state = excluded.state, evidence = excluded.evidence, evidence_at = excluded.evidence_at`)
    .run(account, state, at, kind, at, account);
  if (kept.changes !== 1) return;
  events.emit("session state", { account, ...sessionOf(db, account) });
}
