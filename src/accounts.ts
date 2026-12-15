import { randomUUID } from "node:crypto";
import { canonical } from "@yourcanvas/protocol/canonical";
import { openPart, versionsOf, type LoadedPackage } from "@yourcanvas/protocol/format";
import { secretSettings } from "@yourcanvas/protocol/format/rules";
import { Refusal } from "./errors.ts";
import { addLog, inTransaction, type Store } from "./store.ts";

export interface Account {
  id: string;
  source: string;
  name: string;
  settings: Record<string, unknown>;
  addedAt: string;
  kind?: "open" | "mcp" | "imap";
  secret?: string[];
}

interface AccountRow { id: string; source: string; name: string; settings: string; added_at: string; kind: "open" | null; secret: string | null }
const toAccount = (r: AccountRow): Account => ({
  id: r.id, source: r.source, name: r.name, settings: JSON.parse(r.settings), addedAt: r.added_at, ...(r.kind ? { kind: r.kind } : {}),
  ...(r.secret ? { secret: JSON.parse(r.secret) as string[] } : {}),
});

export const secretNames = (account: Account, source: LoadedPackage["source"]): string[] =>
  [...new Set([...(account.secret ?? []), ...secretSettings(source)])].filter((name) => Object.hasOwn(account.settings, name));

export function asListed(account: Account, pkg: LoadedPackage | undefined): Account & { secret?: string[] } {
  if (!pkg) return account.source === `mcp:${account.id}` ? account : { ...account, settings: {} };
  const secret = secretNames(account, pkg.source);
  if (!secret.length) return (({ secret: _, ...rest }) => rest)(account);
  return { ...account, settings: Object.fromEntries(Object.entries(account.settings).filter(([name]) => !secret.includes(name))), secret };
}

export const OWN_INTERVAL_MS = { min: 500, max: 10_000 } as const;
export const OWN_ACTIONS_PER_DAY = { min: 0, max: 100 } as const;
export const OWN_ACTION_INTERVAL_MS = { min: 0, max: 3_600_000 } as const;

export const READ_INTERVAL_MS = 1000;

export interface Pacing {
  minIntervalMs: number;
  own: boolean;
  actionsPerDay: number;
  actionsPerDayOwn: boolean;
  minActionIntervalMs: number;
  minActionIntervalOwn: boolean;
}

export function pacingOf(db: Store, accountId: string, pkg: LoadedPackage): Pacing {
  const row = db.prepare("select min_interval_ms, actions_per_day, min_action_interval_ms from accounts where id = ?").get(accountId) as
    { min_interval_ms: number | null; actions_per_day: number | null; min_action_interval_ms: number | null } | undefined;
  const source = pkg.source.pacing as { minIntervalMs?: number; actionsPerDay?: number; minActionIntervalMs?: number } | undefined;
  const pick = (own: number | null | undefined, theirs: number | undefined, none = 0) => (own == null ? [theirs ?? none, false] as const : [own, true] as const);
  const [minIntervalMs, own] = pick(row?.min_interval_ms, source?.minIntervalMs, READ_INTERVAL_MS);
  const [actionsPerDay, actionsPerDayOwn] = pick(row?.actions_per_day, source?.actionsPerDay);
  const [minActionIntervalMs, minActionIntervalOwn] = pick(row?.min_action_interval_ms, source?.minActionIntervalMs);
  return { minIntervalMs, own, actionsPerDay, actionsPerDayOwn, minActionIntervalMs, minActionIntervalOwn };
}

const SETTINGS = {
  minIntervalMs: { column: "min_interval_ms", ...OWN_INTERVAL_MS },
  actionsPerDay: { column: "actions_per_day", ...OWN_ACTIONS_PER_DAY },
  minActionIntervalMs: { column: "min_action_interval_ms", ...OWN_ACTION_INTERVAL_MS },
} as const;

export function setPacing(db: Store, by: string, packages: LoadedPackage[], id: string, body: Record<string, unknown>): Account {
  const account = getAccount(db, id);
  if (!account) throw new Refusal(404, "There is no account with this id.", { code: "no such account" });
  const pkg = packages.find((p) => p.source.id === account.source);
  if (!pkg || pkg.kind === "open" || account.kind === "open") throw new Refusal(400, "A connection without an account has no pacing of its own.");
  const given = (Object.keys(SETTINGS) as Array<keyof typeof SETTINGS>).filter((k) => Object.hasOwn(body, k));
  if (!given.length) throw new Refusal(400, "Give minIntervalMs, actionsPerDay or minActionIntervalMs.");
  for (const key of given) {
    const value = body[key];
    const { min, max } = SETTINGS[key];
    if (!(value === null || (Number.isInteger(value) && (value as number) >= min && (value as number) <= max))) {
      throw new Refusal(400, `${key} is null or a whole number from ${min} to ${max}.`);
    }
  }
  for (const key of given) {
    const value = body[key] as number | null;
    db.prepare(`update accounts set ${SETTINGS[key].column} = ? where id = ?`).run(value, id);
    addLog(db, by, "pacing set", { account: id, source: account.source, [key]: value === null ? "source" : String(value) });
  }
  return account;
}

export interface ReadQuestions {
  allowed: boolean;
  question?: string;
}

export function readQuestionsOf(db: Store, id: string): ReadQuestions | undefined {
  const row = db.prepare("select read_questions, read_question from accounts where id = ?").get(id) as { read_questions: number | null; read_question: string | null } | undefined;
  if (!row || row.read_questions === null) return undefined;
  return { allowed: row.read_questions === 1, ...(row.read_question !== null ? { question: row.read_question } : {}) };
}

export function noteReadQuestion(db: Store, id: string, question: string): void {
  db.prepare("update accounts set read_questions = coalesce(read_questions, 0), read_question = ? where id = ?").run(question, id);
}

export function setReadQuestions(db: Store, by: string, id: string, body: Record<string, unknown>, readsMcp: boolean): Account {
  const account = getAccount(db, id);
  if (!account) throw new Refusal(404, "There is no account with this id.", { code: "no such account" });
  if (!readsMcp) throw new Refusal(400, "Only an account that reads through an MCP server answers its server's questions.");
  if (typeof body.allowed !== "boolean" || Object.keys(body).some((k) => k !== "allowed")) throw new Refusal(400, "Give allowed, true or false.");
  db.prepare("update accounts set read_questions = ? where id = ?").run(body.allowed ? 1 : 0, id);
  addLog(db, by, "read questions set", { account: id, source: account.source, allowed: body.allowed });
  return account;
}

export function addAccount(db: Store, by: string, packages: LoadedPackage[], request: { source: unknown; name?: unknown; settings?: unknown; version?: unknown }): Account {
  const { pkg, settings } = sourceAndSettings(packages, request);
  if (request.version !== undefined) {
    if (request.version !== "mcp" || !versionsOf(pkg)) throw new Refusal(400, "Only a source with versions is added Via MCP, as version mcp; Via browser an account is added by signing in: POST /sign-ins.");
    if (request.name !== undefined) throw new Refusal(400, "An account Via MCP is named by its sign-in: give no name.");
    return addSignedIn(db, by, pkg, { id: randomUUID(), name: undefined, settings, version: "mcp" });
  }
  if (pkg.kind === "imap") {
    const name = typeof request.name === "string" ? request.name.trim() : "";
    if (!name || !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(name)) {
      throw new Refusal(400, "Give the mail account's email address as name.", { code: "connection name missing" });
    }
    const normalized = {
      ...settings,
      ...(typeof settings.imapHost === "string" ? { imapHost: settings.imapHost.trim().toLowerCase() } : {}),
      ...(typeof settings.smtpHost === "string" ? { smtpHost: settings.smtpHost.trim().toLowerCase() } : {}),
    };
    return addSignedIn(db, by, pkg, { id: randomUUID(), name, settings: normalized, personNamed: true });
  }
  const open = openPart(pkg);
  if (!open) throw new Refusal(400, `An account of ${pkg.source.name} is added by signing in to it: POST /sign-ins.`);
  const name = request.name === undefined ? pkg.source.name : request.name;
  if (typeof name !== "string" || !name.trim()) throw new Refusal(400, "Give the connection a name.", { code: "connection name missing" });
  return addSignedIn(db, by, open, { id: randomUUID(), name, settings, ...(pkg.kind === "signed-in" ? { kind: "open" as const } : {}), personNamed: request.name !== undefined });
}

export function sourceAndSettings(packages: LoadedPackage[], request: { source: unknown; settings?: unknown }): { pkg: LoadedPackage; settings: Record<string, unknown> } {
  const { source, settings = {} } = request;
  const pkg = packages.find((p) => p.source.id === source);
  if (typeof source !== "string" || !pkg) throw new Refusal(400, "There is no source with this id.");
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) throw new Refusal(400, "The settings must be an object.");
  const problem = pkg.settingsProblem(settings);
  if (problem) throw new Refusal(400, problem, { code: "settings invalid", detail: problem });
  return { pkg, settings: settings as Record<string, unknown> };
}

export interface Locale {
  language: string;
  timeZone: string;
}

export function localeOf(db: Store, id: string, fallback: Locale): Locale {
  db.prepare("update accounts set language = coalesce(language, ?), time_zone = coalesce(time_zone, ?) where id = ? and (language is null or time_zone is null)")
    .run(fallback.language, fallback.timeZone, id);
  const row = db.prepare("select language, time_zone from accounts where id = ?").get(id) as { language: string; time_zone: string } | undefined;
  return row ? { language: row.language, timeZone: row.time_zone } : { language: fallback.language, timeZone: fallback.timeZone };
}

function switchOnOwn(db: Store, account: string, pkg: LoadedPackage): void {
  const insert = db.prepare("insert into read_switches (account, operation, is_on) values (?, ?, 1) on conflict do nothing");
  for (const operation of pkg.operations) insert.run(account, operation.id);
}

export function addSignedIn(db: Store, by: string, pkg: LoadedPackage, account: { id: string; name: string | undefined; settings: Record<string, unknown>; kind?: "open"; version?: "mcp"; personNamed?: boolean; locale?: Locale }): Account {
  const { id, settings } = account;
  const source = pkg.source.id;
  db.exec("begin immediate");
  try {
    const secret = secretSettings(pkg.source).filter((name) => Object.hasOwn(settings, name));
    const trimmed = account.name?.trim();
    const name = trimmed || freeName(db, source, pkg.source.name);
    const done = db.prepare("insert into accounts (id, source, name, settings, added_at, added_by, kind, secret, named, version, person_named, language, time_zone) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) on conflict do nothing")
      .run(id, source, name, canonical(settings), new Date().toISOString(), by, account.kind ?? null, secret.length ? JSON.stringify(secret) : null, trimmed ? 1 : 0, account.version ?? "browser", account.personNamed ? 1 : 0, account.locale?.language ?? null, account.locale?.timeZone ?? null);
    if (done.changes !== 1) {
      const there = db.prepare("select id from accounts where source = ? and name = ? and settings = ?").get(source, name, canonical(settings)) as { id: string } | undefined;
      throw new Refusal(409, "This account, with these settings, is already there.", { code: "account exists", ...(there ? { account: there.id } : {}) });
    }
    db.prepare("insert into sessions (account, state, since) select id, 'never-signed-in', added_at from accounts where id = ?").run(id);
    switchOnOwn(db, id, pkg);
    addLog(db, by, "account added", { account: id, source, ...(account.version ? { version: account.version } : {}) });
    db.exec("commit");
  } catch (error) {
    db.exec("rollback");
    throw error;
  }
  return getAccount(db, id)!;
}

function freeName(db: Store, source: string, base: string): string {
  const taken = new Set((db.prepare("select name from accounts where source = ?").all(source) as Array<{ name: string }>).map((r) => r.name));
  for (let n = 1; ; n++) if (!taken.has(n === 1 ? base : `${base} ${n}`)) return n === 1 ? base : `${base} ${n}`;
}

export const isUnnamed = (db: Store, id: string): boolean =>
  (db.prepare("select named from accounts where id = ?").get(id) as { named: number } | undefined)?.named === 0;

export const isPersonNamed = (db: Store, id: string): boolean =>
  (db.prepare("select person_named from accounts where id = ?").get(id) as { person_named: number } | undefined)?.person_named === 1;

function revokeRenamedGrants(db: Store, id: string): Array<{ id: string; operation: string }> {
  const back = db.prepare(`update read_switches set mode = 'ask', grant_by = null, grant_fields = null, grant_sig = null
                           where account = ? and mode = 'free' and grant_sig is not null returning operation`).all(id) as Array<{ operation: string }>;
  for (const { operation } of back) addLog(db, "engine", "action set to ask first", { account: id, operation, why: "renamed" });
  const detail = "The account's name changed before the action was approved.";
  const cancelled = (db.prepare(`update actions set status = 'failed', reason = 'changed', detail = ?, finished_at = ?
                                where account = ? and status = 'pending' returning id, operation`)
    .all(detail, Date.now(), id) as Array<{ id: string; operation: string }>).map(({ id: action, operation }) => ({ id: action, operation }));
  for (const { id: action } of cancelled) addLog(db, "engine", "action cancelled", { action, why: "renamed" });
  return cancelled;
}

export function nameAccount(db: Store, id: string, name: string): boolean {
  const trimmed = name.trim();
  if (!trimmed) return false;
  try {
    let done = false;
    inTransaction(db, () => {
      const before = db.prepare("select name from accounts where id = ? and named = 0 and person_named = 0").get(id) as { name: string } | undefined;
      if (!before) return;
      done = db.prepare("update accounts set name = ?, named = 1 where id = ? and named = 0 and person_named = 0").run(trimmed, id).changes === 1;
      if (!done) return;
      addLog(db, "engine", "account named", { account: id });
      if (before.name !== trimmed) revokeRenamedGrants(db, id);
    });
    return done || !isUnnamed(db, id);
  } catch (error) {
    if (error instanceof Error && /UNIQUE constraint failed/.test(error.message)) return false;
    throw error;
  }
}

export function refreshAccountName(db: Store, id: string, name: string): { ok: boolean; changed: boolean; cancelled: Array<{ id: string; operation: string }> } {
  const trimmed = name.trim();
  if (!trimmed) return { ok: true, changed: false, cancelled: [] };
  const row = db.prepare("select name, named, person_named from accounts where id = ?").get(id) as
    { name: string; named: number; person_named: number } | undefined;
  if (!row) return { ok: false, changed: false, cancelled: [] };
  if (row.person_named === 1) return { ok: true, changed: false, cancelled: [] };
  if (row.name === trimmed && row.named === 1) return { ok: true, changed: false, cancelled: [] };
  const renamed = row.name !== trimmed;
  let cancelled: Array<{ id: string; operation: string }> = [];
  try {
    inTransaction(db, () => {
      db.prepare("update accounts set name = ?, named = 1 where id = ? and person_named = 0").run(trimmed, id);
      addLog(db, "engine", "account named", { account: id });
      if (renamed) cancelled = revokeRenamedGrants(db, id);
    });
    return { ok: true, changed: renamed, cancelled };
  } catch (error) {
    if (error instanceof Error && /UNIQUE constraint failed/.test(error.message)) return { ok: false, changed: false, cancelled: [] };
    throw error;
  }
}

export function getAccount(db: Store, id: string): Account | undefined {
  const row = db.prepare("select * from accounts where id = ?").get(id) as AccountRow | undefined;
  return row && toAccount(row);
}

export function listAccounts(db: Store): Account[] {
  return (db.prepare("select * from accounts order by added_at, rowid").all() as unknown as AccountRow[]).map(toAccount);
}
