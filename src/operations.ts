import { setTimeout as sleep } from "node:timers/promises";
import { getAccount, listAccounts, pacingOf, type Account } from "./accounts.ts";
import { refuseWithdrawn } from "./bundle.ts";
import type { Reason } from "@yourcanvas/protocol/codes";
import { Refusal } from "./errors.ts";
import { IMPORTED_PREFIX, isOpenOperation, openPart, type ImapPackage, type LoadedOperation, type LoadedPackage, type OpenPackage, type SignedInPackage } from "@yourcanvas/protocol/format";
import type { ImapOperation, OpenOperation } from "@yourcanvas/protocol/format/types";
import { pagesOf } from "@yourcanvas/protocol/format/rules";
import { operationIn, wordsChain } from "@yourcanvas/protocol/format/words";
import { packageCall, toolOf, versionsOf } from "@yourcanvas/protocol/format";
import { CallFailed, isMcpAccount, MAX_FREE_ANSWER, MAX_TYPED_ANSWER, mcpTarget, toolOperations, withJson, type Answered, type McpServers, type McpTarget, type Ran } from "./mcp-servers.ts";
import { hasPictures } from "./pictures.ts";
import { checkGrant, grantHolder, type KeptGrant } from "./grants.ts";
import type { Keys } from "./keys.ts";
import type { EventHub } from "./protocol/events.ts";
import type { MailRunner } from "./mail/runner.ts";
import type { OpenReads } from "./open/reads.ts";
import { Stopped, type Profiles } from "./runner/profiles.ts";
import { runRead, type ReadResult } from "./runner/read.ts";
import { noteSession, stateOfRead } from "./sessions.ts";
import { addLog, inTransaction, type Store } from "./store.ts";
import { listLimit } from "./open/values.ts";
import { generationOf, isHeld, refuseHeld, versionOf, versionsListed } from "./versions.ts";

export type Target = BrowserTarget | OpenTarget | ImapTarget;
export type AnyTarget = Target | McpTarget;
export type { McpTarget };

export interface BrowserTarget {
  account: Account;
  pkg: SignedInPackage;
  operation: LoadedOperation;
}

export interface OpenTarget {
  account: Account;
  pkg: OpenPackage;
  operation: LoadedOperation<OpenOperation>;
}

export interface ImapTarget {
  account: Account;
  pkg: ImapPackage;
  operation: LoadedOperation<ImapOperation>;
}

export const isOpen = (target: AnyTarget): target is OpenTarget => target.pkg.kind === "open";
export const isMcp = (target: AnyTarget): target is McpTarget => target.pkg.kind === "mcp";
export const isImap = (target: AnyTarget): target is ImapTarget => target.pkg.kind === "imap";
export const isBrowser = (target: AnyTarget): target is BrowserTarget => target.pkg.kind === "signed-in";
export const isViaMcp = (db: Store, target: AnyTarget): boolean => isBrowser(target) && versionOf(db, target.account.id, target.pkg) === "mcp";

function findAccount(db: Store, id: unknown): Account {
  const account = typeof id === "string" ? getAccount(db, id) : undefined;
  if (!account) throw new Refusal(404, "There is no account with this id.", { code: "no such account" });
  return account;
}

export const packageOf = (packages: LoadedPackage[], account: Account): LoadedPackage | undefined => {
  const pkg = packages.find((p) => p.source.id === account.source);
  return pkg && account.kind === "open" ? openPart(pkg) : pkg;
};

export function findAccountPackage(db: Store, packages: LoadedPackage[], accountId: unknown): { account: Account; pkg: LoadedPackage } {
  const account = findAccount(db, accountId);
  const pkg = packageOf(packages, account);
  if (!pkg) {
    refuseWithdrawn(db, account.source);
    throw new Refusal(404, "This account's source is not loaded.");
  }
  return { account, pkg };
}

export function findAnyTarget(db: Store, packages: LoadedPackage[], accountId: unknown, operationId: unknown, effect?: "action", servers?: McpServers): AnyTarget {
  const mcp = typeof accountId === "string" ? getAccount(db, accountId) : undefined;
  if (mcp && isMcpAccount(mcp)) return servers?.typedTarget(mcp, operationId) ?? mcpTarget(db, mcp, operationId, effect);
  return findTarget(db, packages, accountId, operationId);
}

export function findTarget(db: Store, packages: LoadedPackage[], accountId: unknown, operationId: unknown): Target {
  const { account, pkg } = findAccountPackage(db, packages, accountId);
  const operation = (pkg.operations as LoadedPackage["operations"][number][]).find((o) => o.id === operationId);
  if (!operation) throw new Refusal(404, "This account's source has no operation with this id.");
  return targetOf(account, pkg, operation);
}

export function targetOf(account: Account, pkg: LoadedPackage, operation: LoadedPackage["operations"][number]): Target {
  if (pkg.kind === "open") return { account, pkg, operation: operation as LoadedOperation<OpenOperation> };
  if (pkg.kind === "imap") return { account, pkg, operation: operation as LoadedOperation<ImapOperation> };
  if (isOpenOperation(operation)) return { account, pkg: openPart(pkg)!, operation };
  return { account, pkg, operation: operation as LoadedOperation };
}

interface OperationView {
  source: string;
  id: string;
  title: string;
  description: string;
  effect: "read" | "action";
  digest: string;
  input: unknown;
  output: unknown;
  sends?: string;
  language?: string;
  on?: string[];
  test?: Record<string, TestView>;
  free?: string[];
  last?: Record<string, LastView>;
  sendsOut?: true;
  versions?: Array<"browser" | "mcp">;
  pages?: { input: string; most: number; step: number; key?: string };
}

interface LastView {
  action: string;
  status: "done" | "failed" | "uncertain";
  at: string;
}

interface TestView {
  at: string;
  outcome: "verified" | "failed";
  reason?: string;
}

export function listOperations(db: Store, packages: LoadedPackage[], keys: Keys, language?: string, servers?: McpServers): OperationView[] {
  const rows = switchRows(db);
  const accounts = new Map(listAccounts(db).map((a) => [a.id, a]));
  const lasts = lastActions(db);
  return [...packages.flatMap((pkg) => {
    const chain = wordsChain(pkg.words, language);
    return pkg.operations.map((o) => {
      const said = operationIn(chain, o.id);
      const listed = versionsListed(pkg, o).versions;
      const own = rows.filter((r) => r.operation === o.id && r.source === pkg.source.id)
        .map((r) => {
          const v = listed ? versionOf(db, r.account, pkg) : undefined;
          return v && !listed!.includes(v) ? { ...r, is_on: 0 as const } : r;
        });
      return {
        source: pkg.source.id, id: o.id, title: said?.title ?? o.manifest.title, description: o.manifest.description, effect: o.manifest.effect,
        digest: o.digest, input: o.manifest.input, output: o.manifest.output,
        ...("sends" in o.manifest ? { sends: said?.sends ?? o.manifest.sends } : {}),
        ...(o.manifest.effect === "action" && "sendsOut" in o.manifest && o.manifest.sendsOut ? { sendsOut: true as const } : {}),
        ...(language ? { language: said?.tag ?? "en" } : {}),
        ...(o.manifest.effect === "read" ? readState(own, o.digest) : actionState(db, keys, own, (account) => {
          const a = accounts.get(account);
          if (!a || a.source !== pkg.source.id) return undefined;
          if (pkg.kind === "signed-in") return { account: a, pkg, operation: o as LoadedOperation };
          if (pkg.kind === "imap") return { account: a, pkg, operation: o as LoadedOperation<ImapOperation> };
          return undefined;
        }, lasts.filter((l) => l.operation === o.id && l.digest === o.digest))),
        ...pages(o),
        ...versionsListed(pkg, o),
      };
    });
  }), ...(servers?.typedOperations(language) ?? []), ...toolOperations(db)];
}

function actionState(db: Store, keys: Keys, rows: SwitchRow[], targetOf: (account: string) => BrowserTarget | ImapTarget | undefined, lasts: LastRow[]): { on: string[]; free: string[]; last: Record<string, LastView> } {
  const free = rows.filter((r) => {
    const target = targetOf(r.account);
    return target !== undefined && grantHolder(db, keys, target, r) !== undefined;
  });
  return {
    on: rows.filter((r) => r.is_on === 1).map((r) => r.account),
    free: free.map((r) => r.account),
    last: Object.fromEntries(lasts.filter((l) => targetOf(l.account)).map((l) => [l.account, lastOf(l)])),
  };
}

interface LastRow {
  account: string;
  operation: string;
  digest: string;
  id: string;
  status: "done" | "failed" | "uncertain";
  finished_at: number;
}

const lastOf = (l: LastRow): LastView => ({ action: l.id, status: l.status, at: new Date(l.finished_at).toISOString() });

function lastActions(db: Store, where: { account: string; operation: string } | undefined = undefined): LastRow[] {
  return db.prepare(`select account, operation, digest, id, status, finished_at from (
                       select *, row_number() over (partition by account, operation, digest order by finished_at desc, rowid desc) as n
                       from actions where status in ('done', 'failed', 'uncertain') and finished_at is not null
                         and (? is null or (account = ? and operation = ?)))
                     where n = 1`).all(where ? 1 : null, where?.account ?? null, where?.operation ?? null) as unknown as LastRow[];
}

function pages(o: LoadedOperation | LoadedOperation<OpenOperation> | LoadedOperation<ImapOperation>): { pages?: { input: string; most: number; step: number; key?: string } } {
  const found = o.manifest.effect === "read" ? pagesOf(o.manifest as Parameters<typeof pagesOf>[0]) : undefined;
  return found ? { pages: found } : {};
}

function readState(rows: SwitchRow[], digest: string): { on: string[]; test: Record<string, TestView> } {
  return {
    on: rows.filter((r) => r.is_on === 1).map((r) => r.account),
    test: Object.fromEntries(rows.filter((r) => r.tested_digest === digest).map((r) => [r.account, testOf(r)!])),
  };
}

interface SwitchRow extends KeptGrant {
  account: string;
  source: string;
  operation: string;
  is_on: 0 | 1;
  tested_digest: string | null;
  tested_at: string | null;
  tested_outcome: "verified" | "failed" | null;
  tested_reason: string | null;
}

const testOf = (r: SwitchRow): TestView | undefined => r.tested_at && r.tested_outcome
  ? { at: r.tested_at, outcome: r.tested_outcome, ...(r.tested_reason ? { reason: r.tested_reason } : {}) }
  : undefined;

function switchRows(db: Store): SwitchRow[] {
  return db.prepare(`select s.*, a.source from read_switches s join accounts a on a.id = s.account
                     order by a.added_at, a.rowid`).all() as unknown as SwitchRow[];
}

const rowOf = (db: Store, account: string, operation: string) =>
  db.prepare("select s.*, a.source from read_switches s join accounts a on a.id = s.account where s.account = ? and s.operation = ?")
    .get(account, operation) as SwitchRow | undefined;

export function isOn(db: Store, { account, operation }: { account: Account; operation: { id: string } }): boolean {
  return rowOf(db, account.id, operation.id)?.is_on === 1;
}

export function seedActionSwitches(db: Store, packages: LoadedPackage[]): void {
  inTransaction(db, () => {
    const first = db.prepare("insert into engine (key, value) values ('action switches seeded', ?) on conflict do nothing").run(new Date().toISOString());
    if (first.changes !== 1) return;
    const insert = db.prepare("insert into read_switches (account, operation, is_on) values (?, ?, 1) on conflict do nothing");
    for (const pkg of packages) {
      if (pkg.kind !== "signed-in" && pkg.kind !== "imap") continue;
      const accounts = db.prepare("select id from accounts where source = ? and kind is null").all(pkg.source.id) as Array<{ id: string }>;
      for (const account of accounts) {
        for (const o of pkg.operations.filter((o) => o.manifest.effect === "action")) insert.run(account.id, o.id);
      }
    }
  });
}

export function replaceSwitches(db: Store, next: LoadedPackage, before?: LoadedPackage): Array<{ account: string; operation: string; on: boolean }> {
  const accounts = "account in (select id from accounts where source = ?)";
  const asking: Array<{ account: string; operation: string; on: boolean }> = [];
  inTransaction(db, () => {
    for (const o of next.operations.filter((o) => o.manifest.effect === "action")) {
      const back = db.prepare(`update read_switches set mode = 'ask', grant_by = null, grant_fields = null, grant_sig = null
                               where operation = ? and mode = 'free' and json_extract(grant_fields, '$.digest') is not ? and ${accounts}
                               returning account, is_on`).all(o.id, o.digest, next.source.id) as Array<{ account: string; is_on: number }>;
      for (const { account, is_on } of back) {
        addLog(db, "engine", "action set to ask first", { account, operation: o.id, digest: o.digest, why: "changed" });
        asking.push({ account, operation: o.id, on: is_on === 1 });
      }
    }
    const ids = next.operations.map((o) => o.id);
    db.prepare(`delete from read_switches where operation not in (select value from json_each(?)) and ${accounts}`)
      .run(JSON.stringify(ids), next.source.id);
    const open = openPart(next)?.operations.map((o) => o.id) ?? [];
    db.prepare("delete from read_switches where operation not in (select value from json_each(?)) and account in (select id from accounts where source = ? and kind = 'open')")
      .run(JSON.stringify(open), next.source.id);
    if (!before) return;
    const had = new Set(before.operations.map((o) => o.id));
    const startsOn = (o: { id: string; manifest: { effect: string } }) => !had.has(o.id) && (o.manifest.effect === "action" || !next.source.id.startsWith(IMPORTED_PREFIX));
    const insert = db.prepare("insert into read_switches (account, operation, is_on) values (?, ?, 1) on conflict do nothing");
    const of = (kind: string) => db.prepare(`select id from accounts where source = ? and kind ${kind}`).all(next.source.id) as Array<{ id: string }>;
    for (const { id } of of("is null")) for (const o of next.operations.filter(startsOn)) insert.run(id, o.id);
    for (const { id } of of("= 'open'")) for (const o of (openPart(next)?.operations ?? []).filter(startsOn)) insert.run(id, o.id);
  });
  return asking;
}

interface SwitchView {
  account: string;
  operation: string;
  on: boolean;
  test?: TestView;
  mode?: "ask" | "free";
  last?: LastView;
}

export interface SwitchRequest {
  on?: unknown;
  mode?: unknown;
  fields?: unknown;
  signature?: unknown;
}

export function runsFree(db: Store, keys: Keys, target: BrowserTarget | ImapTarget): string | undefined {
  const row = rowOf(db, target.account.id, target.operation.id);
  return row?.is_on === 1 ? grantHolder(db, keys, target, row) : undefined;
}

export function switchOperation(parts: { db: Store; events: EventHub; keys: Keys }, by: string, target: Target, body: SwitchRequest, grant: { expiryMs: number; now: number }): SwitchView {
  const { db, events, keys } = parts;
  const { account, operation } = target;
  const action = operation.manifest.effect === "action";
  const { on, mode } = body;
  if (on === undefined && mode === undefined) throw new Refusal(400, "Give on, mode, or both.");
  if (on !== undefined && typeof on !== "boolean") throw new Refusal(400, "on must be true or false.");
  if (mode !== undefined && !action) throw new Refusal(400, "A read has no mode: it runs without asking while it is on.");
  if (mode !== undefined && mode !== "ask" && mode !== "free") throw new Refusal(400, "mode is ask or free.");
  const actionable = action ? (target as BrowserTarget | ImapTarget) : undefined;
  if (mode === "free") refuseHeld(db, target);
  const signed = mode === "free" ? checkGrant(db, keys, by, actionable!, body.fields, body.signature, grant.expiryMs, grant.now) : undefined;
  const before = viewOf(db, keys, target);
  const what = action ? "action" : "read";
  const detail = { account: account.id, operation: operation.id, digest: operation.digest };
  inTransaction(db, () => {
    db.prepare("insert into read_switches (account, operation, is_on) values (?, ?, 0) on conflict do nothing").run(account.id, operation.id);
    if (on !== undefined && before.on !== on) {
      db.prepare("update read_switches set is_on = ? where account = ? and operation = ?").run(on ? 1 : 0, account.id, operation.id);
      addLog(db, by, `${what} switched ${on ? "on" : "off"}`, detail);
    }
    if (signed) {
      db.prepare("update read_switches set mode = 'free', grant_by = ?, grant_fields = ?, grant_sig = ? where account = ? and operation = ?")
        .run(by, signed.fields, signed.signature, account.id, operation.id);
      addLog(db, by, "action set without asking", detail);
    } else if (mode === "ask" && rowOf(db, account.id, operation.id)?.mode !== "ask") {
      db.prepare("update read_switches set mode = 'ask', grant_by = null, grant_fields = null, grant_sig = null where account = ? and operation = ?")
        .run(account.id, operation.id);
      addLog(db, by, "action set to ask first", detail);
    }
  });
  const after = viewOf(db, keys, target);
  if (after.on !== before.on || after.mode !== before.mode || signed) {
    events.emit("read switched", { account: account.id, operation: operation.id, on: after.on, ...(after.mode ? { mode: after.mode } : {}) });
  }
  return after;
}

function viewOf(db: Store, keys: Keys, target: Target): SwitchView {
  const { account, operation } = target;
  const row = rowOf(db, account.id, operation.id);
  const on = row?.is_on === 1;
  if (operation.manifest.effect === "action") {
    const free = grantHolder(db, keys, target as BrowserTarget | ImapTarget, row) !== undefined;
    const last = lastActions(db, { account: account.id, operation: operation.id }).find((l) => l.digest === operation.digest);
    return { account: account.id, operation: operation.id, on, mode: free ? "free" : "ask", ...(last ? { last: lastOf(last) } : {}) };
  }
  const test = row && row.tested_digest === operation.digest ? testOf(row) : undefined;
  return { account: account.id, operation: operation.id, on, ...(test ? { test } : {}) };
}

export interface RunParts {
  db: Store;
  packages: LoadedPackage[];
  profiles: Profiles;
  events: EventHub;
  open: OpenReads;
  mcpServers?: McpServers;
  mail?: MailRunner;
}

const allowedQuestions = (answered: Answered[]): Record<string, number> => {
  const n = answered.filter((a) => a.by === "grant").length;
  return n ? { allowedQuestions: n } : {};
};

export const TYPED_RETRY_MS = 750;

async function typedCallRead(log: (fields: Record<string, unknown>) => void, run: () => Promise<Ran>, paged: boolean, signal?: AbortSignal): Promise<ReadResult<Reason>> {
  for (let tries = 1; ; tries++) {
    if (signal?.aborted) throw new Stopped();
    try {
      const ran = await run();
      if (signal?.aborted) throw new Stopped();
      if (!ran.ok) {
        const reason = ran.error ? "tool-error" : "missing-value";
        log({ failed: reason });
        return { outcome: "failed", reason, detail: ran.why };
      }
      log(allowedQuestions(ran.elicitations));
      return { outcome: "verified", output: ran.output, ...(paged ? { end: ran.end } : {}), ...(ran.partial ? { partial: true as const } : {}) };
    } catch (error) {
      if (signal?.aborted) throw new Stopped();
      if (!(error instanceof CallFailed)) throw error;
      if (error.reason === "mcp unreachable" && tries === 1) {
        await sleep(TYPED_RETRY_MS, undefined, { signal }).catch(() => {});
        if (signal?.aborted) throw new Stopped();
        continue;
      }
      log({ failed: error.reason });
      return { outcome: "failed", reason: error.reason, detail: error.message };
    }
  }
}

async function typedRead(parts: RunParts, who: string, target: McpTarget, input: Record<string, unknown>, timeZone?: string, signal?: AbortSignal): Promise<ReadResult<Reason>> {
  const { op } = target.operation.typed!;
  if (!op.validateInput(input)) throw new Refusal(400, "The input does not fit this operation.");
  const servers = parts.mcpServers;
  if (!servers) throw new Refusal(503, "This engine reaches no MCP server.", { code: "mcp unreachable" });
  const log = (fields: Record<string, unknown>) => addLog(parts.db, who, "mcp tool called", { account: target.account.id, tool: op.manifest.tool, operation: op.id, digest: op.digest, ...fields });
  const limit = listLimit({ input: op.manifest.input }, { input });
  const days = parts.open.today(timeZone);
  return typedCallRead(log, () => servers.runTyped(who, target, input, { limit, days, signal }), op.manifest.more !== undefined, signal);
}

async function versionRead(parts: RunParts, who: string, target: BrowserTarget, input: Record<string, unknown>, person: boolean, generation: number, timeZone?: string, signal?: AbortSignal): Promise<ReadResult<Reason>> {
  const { account, pkg, operation } = target;
  const call = packageCall(operation.manifest)!;
  if (!operation.validateInput(input)) throw new Refusal(400, "The input does not fit this operation.");
  const servers = parts.mcpServers;
  if (!servers) throw new Refusal(503, "This engine reaches no MCP server.", { code: "mcp unreachable" });
  const limit = listLimit(operation.manifest, { input, settings: account.settings });
  await parts.open.turn(account.id, pacingOf(parts.db, account.id, pkg).minIntervalMs, person, signal);
  if (generationOf(account.id) !== generation) return { outcome: "failed", reason: "changed", detail: "The account switched version while the read waited its turn." };
  const log = (fields: Record<string, unknown>) => addLog(parts.db, who, "mcp tool called", { account: account.id, source: pkg.source.id, tool: toolOf(call, input), operation: operation.id, digest: operation.digest, ...fields });
  const days = parts.open.today(timeZone);
  const result = await typedCallRead(log, () => servers.runVersion(account, versionsOf(pkg)!, call, input, operation.validateOutput, { limit, days, signal }), true, signal);
  if (result.outcome !== "verified" || !call.map || !hasPictures(call.map)) return result;
  return { ...result, output: await parts.open.pictures(account.id, result.output, call.map, pkg.source.pictureOrigins ?? [], limit) };
}

async function toolRead(parts: RunParts, who: string, target: McpTarget, input: Record<string, unknown>, timeZone?: string, signal?: AbortSignal): Promise<ReadResult<Reason>> {
  if (target.operation.typed) return typedRead(parts, who, target, input, timeZone, signal);
  if (target.operation.mode !== "free") throw new Refusal(400, "This tool asks the person first: use ask_action.");
  if (!parts.mcpServers) throw new Refusal(503, "This engine reaches no MCP server.", { code: "mcp unreachable" });
  try {
    const answer = await parts.mcpServers.call(who, target, input, () => {
      if (findAnyTarget(parts.db, parts.packages, target.account.id, target.operation.id, undefined, parts.mcpServers).operation.manifest.effect !== "read") {
        throw new Refusal(400, "This tool asks the person first now: use ask_action.");
      }
    }, undefined, signal);
    if (Buffer.byteLength(JSON.stringify(answer.output)) > MAX_FREE_ANSWER) {
      addLog(parts.db, who, "mcp tool called", { account: target.account.id, tool: target.operation.id, digest: target.operation.digest, failed: "mcp too large" });
      return { outcome: "failed", reason: "mcp too large", detail: `The tool's answer is larger than ${MAX_FREE_ANSWER / 1024} KiB.` };
    }
    addLog(parts.db, who, "mcp tool called", { account: target.account.id, tool: target.operation.id, digest: target.operation.digest, isError: answer.output.isError === true, ...allowedQuestions(answer.elicitations ?? []) });
    return { outcome: "verified", output: withJson(answer.output) };
  } catch (error) {
    if (!(error instanceof CallFailed)) throw error;
    addLog(parts.db, who, "mcp tool called", { account: target.account.id, tool: target.operation.id, digest: target.operation.digest, failed: error.reason });
    return { outcome: "failed", reason: error.reason, detail: error.message };
  }
}

async function imapRead(parts: RunParts, target: ImapTarget, input: Record<string, unknown>, person: boolean, timeZone?: string, signal?: AbortSignal): Promise<ReadResult<Reason>> {
  const { account, pkg, operation } = target;
  if (!operation.validateInput(input)) throw new Refusal(400, "The input does not fit this operation.");
  if (!parts.mail) throw new Refusal(503, "This engine has no IMAP mail runner.", { code: "mail unreachable" });
  await parts.open.turn(account.id, pacingOf(parts.db, account.id, pkg).minIntervalMs, person, signal);
  const result = await parts.mail.runRead(account, pkg, operation, input, { timeZone, signal });
  if (signal?.aborted) throw new Stopped();
  return result;
}

export async function readFor(parts: RunParts, who: string, target: AnyTarget, input: unknown, kind: "read" | "try-out" = "read", originOnly = false, { timeZone, cursor, ...waiting }: { person?: boolean; signal?: AbortSignal; timeZone?: string; cursor?: string } = {}): Promise<ReadResult<Reason>> {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Refusal(400, "The input must be an object.");
  const given = input as Record<string, unknown>;
  refuseHeld(parts.db, target);
  const generation = generationOf(target.account.id);
  const viaMcp = isViaMcp(parts.db, target);
  const result = isMcp(target) ? await toolRead(parts, who, target, given, timeZone, waiting.signal)
    : isOpen(target) ? await parts.open.read(who, target, given, !!waiting.person, timeZone, waiting.signal)
    : isImap(target) ? await imapRead(parts, target, given, !!waiting.person, timeZone, waiting.signal)
    : viaMcp ? await versionRead(parts, who, target as BrowserTarget, given, !!waiting.person, generation, timeZone, waiting.signal)
    : await runRead(parts, { who, ...(target as BrowserTarget), input: given, originOnly, ...waiting, ...(cursor === undefined ? {} : { cursor }) });
  if (!getAccount(parts.db, target.account.id)) {
    const source = parts.packages.some((p) => p.source.id === target.pkg.source.id);
    throw source ? new Refusal(410, "This account was removed while it ran.", { code: "account removed" }) : new Refusal(410, "This source was removed while it ran.", { code: "source removed" });
  }
  const state = isBrowser(target) && !viaMcp ? stateOfRead(result as ReadResult) : undefined;
  if (state) noteSession(parts.db, parts.events, target.account.id, state, kind);
  parts.events.emit("run finished", { kind, account: target.account.id, operation: target.operation.id, outcome: result.outcome });
  return result;
}

export async function lookUp(parts: RunParts, by: string, target: AnyTarget, input: unknown, { person = false, timeZone }: { person?: boolean; timeZone?: string } = {}): Promise<{ result: ReadResult<Reason> }> {
  if (target.operation.manifest.effect !== "read") throw new Refusal(400, "Only a read looks something up.");
  const result = await readFor(parts, by, target, input, "try-out", false, { person, timeZone });
  addLog(parts.db, by, "read looked up", { account: target.account.id, operation: target.operation.id, outcome: result.outcome });
  return { result };
}

export async function testRead(parts: RunParts, by: string, target: AnyTarget, input: unknown, { chained = false, person = true, signal, timeZone }: { chained?: boolean; person?: boolean; signal?: AbortSignal; timeZone?: string } = {}): Promise<{ result: ReadResult<Reason>; test: TestView }> {
  if (target.operation.manifest.effect !== "read") throw new Refusal(400, "An action is tested by asking for it (POST /actions): it waits for your approval.");
  const generation = generationOf(target.account.id);
  const result = await readFor(parts, by, target, input, "try-out", chained, { person, signal, timeZone });
  const test: TestView = { at: new Date().toISOString(), outcome: result.outcome, ...(result.outcome === "failed" ? { reason: result.reason } : {}) };
  if (generationOf(target.account.id) !== generation) return { result, test };
  parts.db.prepare(`insert into read_switches (account, operation, is_on, tested_digest, tested_by, tested_at, tested_outcome, tested_reason)
                    values (?, ?, 0, ?, ?, ?, ?, ?)
                    on conflict (account, operation) do update set tested_digest = excluded.tested_digest, tested_by = excluded.tested_by,
                    tested_at = excluded.tested_at, tested_outcome = excluded.tested_outcome, tested_reason = excluded.tested_reason`)
    .run(target.account.id, target.operation.id, target.operation.digest, by, test.at, test.outcome, test.reason ?? null);
  addLog(parts.db, by, "read tested", { account: target.account.id, operation: target.operation.id, digest: target.operation.digest, outcome: test.outcome });
  return { result, test };
}
