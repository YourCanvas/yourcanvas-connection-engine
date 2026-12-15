import { randomBytes, randomUUID } from "node:crypto";
import { listAccounts } from "./accounts.ts";
import { Refusal } from "./errors.ts";
import { sha256hex } from "./sha256.ts";
import { givenZone } from "./time-zone.ts";
import { addLog, type Store } from "./store.ts";

const MAX_TOKEN_EXPIRY_MS = 24 * 3600_000;
const DEFAULT_TOKEN_EXPIRY_MS = MAX_TOKEN_EXPIRY_MS;

interface Token {
  id: string;
  kind: "run";
  accounts: string[];
  issuedBy: string;
  issuedAt: string;
  expiresAt: string;
  state: "unused" | "in use" | "ended";
  endedWhy: string | null;
  scope?: string;
  person?: true;
}

interface Row {
  id: string; secret_sha256: string; kind: Token["kind"]; accounts: string; issued_by: string; issued_at: number;
  expires_at: number; session: string | null; ended_at: number | null; ended_why: string | null; scope: string | null; person: number; time_zone: string | null;
}

const iso = (ms: number) => new Date(ms).toISOString();

function toToken(r: Row, now: number): Token {
  const endedWhy = r.ended_why ?? (now >= r.expires_at ? "expired" : null);
  return {
    id: r.id, kind: r.kind, accounts: JSON.parse(r.accounts), issuedBy: r.issued_by, issuedAt: iso(r.issued_at), expiresAt: iso(r.expires_at),
    state: endedWhy ? "ended" : r.session ? "in use" : "unused", endedWhy, ...(r.scope !== null ? { scope: r.scope } : {}), ...(r.person ? { person: true as const } : {}),
  };
}

export const tokenWho = (id: string) => `token:${id}`;

export function issueToken(db: Store, by: string, request: { kind?: unknown; accounts?: unknown; expiresInMs?: unknown; scope?: unknown; person?: unknown; timeZone?: unknown }, now: number): Token & { token: string } {
  const { kind, accounts, expiresInMs = DEFAULT_TOKEN_EXPIRY_MS, scope, person } = request;
  const timeZone = givenZone(request.timeZone);
  if (scope !== undefined && (typeof scope !== "string" || !scope || scope.length > 200)) throw new Refusal(400, "A token's scope is a name of 1 to 200 characters.");
  if (person !== undefined && person !== true) throw new Refusal(400, "A token's person is true or left out.");
  if (kind !== "run") throw new Refusal(400, "A token is a run token.");
  const known = new Set(listAccounts(db).map((a) => a.id));
  if (!Array.isArray(accounts) || accounts.length === 0 || !accounts.every((a) => typeof a === "string" && known.has(a))) {
    throw new Refusal(400, "Give the token a list of accounts, each the id of an account of this engine.");
  }
  if (typeof expiresInMs !== "number" || !Number.isInteger(expiresInMs) || expiresInMs <= 0) {
    throw new Refusal(400, "expiresInMs must be a whole number of milliseconds, more than 0.");
  }
  if (expiresInMs > MAX_TOKEN_EXPIRY_MS) {
    throw new Refusal(400, `A token lasts at most 24 hours: give an expiresInMs of at most ${MAX_TOKEN_EXPIRY_MS}.`);
  }
  const id = randomUUID();
  const secret = `yce_${randomBytes(32).toString("base64url")}`;
  db.prepare("insert into tokens (id, secret_sha256, kind, accounts, issued_by, issued_at, expires_at, scope, person, time_zone) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run(id, sha256hex(secret), kind, JSON.stringify([...new Set(accounts)]), by, now, now + expiresInMs, scope ?? null, person ? 1 : 0, timeZone ?? null);
  addLog(db, by, "token issued", { token: id, kind, accounts: [...new Set(accounts)].join(" "), expiresAt: iso(now + expiresInMs) });
  return { ...getToken(db, id, now)!, token: secret };
}

function getToken(db: Store, id: string, now: number): Token | undefined {
  const row = db.prepare("select * from tokens where id = ?").get(id) as Row | undefined;
  return row && toToken(row, now);
}

export function listTokens(db: Store, now: number): Token[] {
  return (db.prepare("select * from tokens order by issued_at, rowid").all() as unknown as Row[]).map((r) => toToken(r, now));
}

export function revokeToken(db: Store, by: string, id: string, now: number): Token {
  const done = db.prepare("update tokens set ended_at = ?, ended_why = 'revoked' where id = ? and ended_at is null").run(now, id);
  if (done.changes !== 1) throw new Refusal(404, "There is no token with this id that has not ended.");
  addLog(db, by, "token revoked", { token: id });
  return getToken(db, id, now)!;
}

export interface Holder {
  id: string;
  kind: Token["kind"];
  accounts: string[];
  session: string | null;
  issuedBy: string;
  scope?: string;
  person?: true;
  timeZone?: string;
}

export const scopeOf = (holder: Pick<Holder, "id" | "issuedBy" | "scope">) => (holder.scope ? `${holder.issuedBy}\n${holder.scope}` : `token:${holder.id}`);

export function tokenFor(db: Store, secret: string, now: number): Holder {
  const row = db.prepare("select * from tokens where secret_sha256 = ?").get(sha256hex(secret)) as Row | undefined;
  if (!row) throw new Refusal(401, "This token is not known to the engine.");
  if (row.ended_at !== null) throw new Refusal(401, `This token has ended (${row.ended_why}). Ask the person for a new one.`);
  if (now >= row.expires_at) throw new Refusal(401, "This token has expired. Ask the person for a new one.");
  return { id: row.id, kind: row.kind, accounts: JSON.parse(row.accounts), session: row.session, issuedBy: row.issued_by, ...(row.scope !== null ? { scope: row.scope } : {}), ...(row.person ? { person: true as const } : {}), ...(row.time_zone !== null ? { timeZone: row.time_zone } : {}) };
}

export function bindToken(db: Store, id: string, session: string): boolean {
  return db.prepare("update tokens set session = ? where id = ? and session is null and ended_at is null").run(session, id).changes === 1;
}

export function endSession(db: Store, session: string, now: number): void {
  const row = db.prepare("update tokens set ended_at = ?, ended_why = 'session closed' where session = ? and ended_at is null returning id").get(now, session) as { id: string } | undefined;
  if (row) addLog(db, tokenWho(row.id), "token ended", { token: row.id, why: "session closed" });
}
