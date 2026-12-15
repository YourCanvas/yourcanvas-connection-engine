import { randomBytes, randomUUID } from "node:crypto";
import { getAccount, isUnnamed, pacingOf, type Account } from "./accounts.ts";
import type { Coded } from "@yourcanvas/protocol/codes";
import { canonical } from "@yourcanvas/protocol/canonical";
import type { Reason } from "@yourcanvas/protocol/codes";
import type { Keys } from "./keys.ts";
import { Refusal } from "./errors.ts";
import type { LoadedOperation, SignedInPackage } from "@yourcanvas/protocol/format";
import { packageCall, sendsOf, toolOf, versionsOf } from "@yourcanvas/protocol/format";
import { compileSchema } from "@yourcanvas/protocol/format/rules";
import { LIST_CEILING } from "@yourcanvas/protocol/format/pick";
import { CallFailed, ELICIT_WAIT_MS, hasPendingInputRequest, MAX_RECEIPT, receiptOf, type Answered, type Asked, type ElicitAnswer, type McpTarget, type Ran, type ToolAnswer } from "./mcp-servers.ts";
import { engineIdentity } from "./grants.ts";
import { findAnyTarget, isBrowser, isImap, isMcp, isOn, isOpen, isViaMcp, runsFree, type AnyTarget, type BrowserTarget, type ImapTarget, type RunParts } from "./operations.ts";
import { mailSettingsOf } from "./mail/runner.ts";
import { heldReason, mcpHostOf, refuseHeld } from "./versions.ts";
import { sha256hex } from "./sha256.ts";
import type { HeldProfile } from "./runner/profiles.ts";
import { addLog, engineSetting, type Store } from "./store.ts";

export interface ActionRun {
  action: string;
  account: Account;
  pkg: SignedInPackage;
  operation: LoadedOperation;
  input: Record<string, unknown>;
  aboutToClick(): void;
}

export type ActionResult =
  | { outcome: "done"; receipt: Record<string, unknown>; receiptRef: string }
  | { outcome: "failed"; reason: Reason; detail: string; notDone?: true; input?: string }
  | { outcome: "uncertain"; reason: Reason; detail: string; after?: string; input?: string };

export type RunAction = (held: HeldProfile, run: ActionRun) => Promise<ActionResult>;

export type ActionStatus = "pending" | "denied" | "expired" | "running" | "asking" | "done" | "failed" | "uncertain";

interface Action {
  id: string;
  status: ActionStatus;
  account: string;
  source: string;
  operation: string;
  digest: string;
  askedBy: string;
  askedAt: string;
  expiresAt: string;
  fields: string;
  input: string;
  approvedBy: string | null;
  deniedBy: string | null;
  reason: Reason | null;
  reasonInput: string | null;
  detail: string | null;
  receipt: Record<string, unknown> | null;
  after: string | null;
  settledBy: string | null;
  askedAgain: string | null;
  standing?: true;
  elicitation?: Asked & { id: string };
}

interface AskedAction {
  id: string;
  status: ActionStatus;
  account: string;
  operation: string;
  expiresAt: string;
  reason?: string;
  detail?: string;
  receipt?: Record<string, unknown>;
}

interface Row {
  id: string; nonce: string; asked_by: string; asked_at: number; account: string; source: string; operation: string;
  digest: string; input: string; input_sha256: string; fields: string; expires_at: number; status: ActionStatus;
  decided_by: string | null; clicked_at: number | null; reason: Reason | null; reason_input: string | null; detail: string | null; receipt: string | null;
  after: string | null; settled_by: string | null; asked_again: string | null; ask_key: string | null; ask_key_by: string | null;
  scope: string | null; standing: 1 | null;
}

export interface AskKey {
  key: string;
  by: string;
}

const DEFAULT_APPROVAL_EXPIRY_MS = 15 * 60_000;
const DAY_MS = 24 * 3600_000;
const MAX_TOOL_INPUT = 512 * 1024;
const MAX_APPROVAL_EXPIRY_MS = 6 * 3600_000;

const iso = (ms: number) => new Date(ms).toISOString();

export const approvalExpiry = (db: Store) => Number(engineSetting(db, "approval expiry ms", () => String(DEFAULT_APPROVAL_EXPIRY_MS)));

export function setApprovalExpiry(db: Store, by: string, ms: unknown): { approvalExpiryMs: number } {
  if (typeof ms !== "number" || !Number.isInteger(ms) || ms <= 0 || ms > MAX_APPROVAL_EXPIRY_MS) {
    throw new Refusal(400, "The approval expiry must be a whole number of milliseconds, more than 0 and at most 6 hours.");
  }
  approvalExpiry(db);
  db.prepare("update engine set value = ? where key = 'approval expiry ms'").run(String(ms));
  addLog(db, by, "approval expiry set", { ms });
  return { approvalExpiryMs: ms };
}

function toAction(r: Row): Action {
  const decided = r.status === "denied" ? { approvedBy: null, deniedBy: r.decided_by } : { approvedBy: r.decided_by, deniedBy: null };
  return {
    id: r.id, status: r.status, account: r.account, source: r.source, operation: r.operation, digest: r.digest,
    askedBy: r.asked_by, askedAt: iso(r.asked_at), expiresAt: iso(r.expires_at), fields: r.fields, input: r.input, ...decided,
    reason: r.reason, reasonInput: r.reason_input, detail: r.detail, receipt: r.receipt && JSON.parse(r.receipt), after: r.after,
    settledBy: r.settled_by, askedAgain: r.asked_again, ...(r.standing === 1 ? { standing: true as const } : {}),
  };
}

function toAsked(r: Row): AskedAction {
  const seen: AskedAction = { id: r.id, status: r.status, account: r.account, operation: r.operation, expiresAt: iso(r.expires_at) };
  if (r.status === "failed") Object.assign(seen, { reason: r.reason, detail: r.detail });
  if (r.status === "done" && r.receipt) seen.receipt = JSON.parse(r.receipt);
  return seen;
}

export function recoverActions(db: Store): void {
  const running = db.prepare("select * from actions where status = 'running'").all() as unknown as Row[];
  for (const r of running) {
    if (r.receipt !== null) {
      let receiptObj: Record<string, unknown> = {};
      try { receiptObj = JSON.parse(r.receipt) as Record<string, unknown>; } catch {}
      const warnings = Array.isArray(receiptObj.warnings) ? [...receiptObj.warnings] : [];
      warnings.push("Post-delivery cleanup was interrupted by an engine restart.");
      const updated = JSON.stringify({ ...receiptObj, warnings });
      db.prepare("update actions set status = 'done', receipt = ?, finished_at = ? where id = ? and status = 'running'")
        .run(updated, Date.now(), r.id);
      addLog(db, "engine", "action finished", { ...logged(r), outcome: "done", ...(typeof receiptObj.messageId === "string" ? { receipt: receiptObj.messageId } : {}) });
      continue;
    }
    const outcome = r.clicked_at === null ? "failed" : "uncertain";
    db.prepare("update actions set status = ?, reason = 'engine-restarted', detail = ?, finished_at = ? where id = ? and status = 'running'")
      .run(outcome, "The engine stopped during the run. Nothing is retried.", Date.now(), r.id);
    addLog(db, "engine", "action finished", { ...logged(r), outcome, reason: "engine-restarted" });
  }
}

const logged = (r: Row) => ({
  action: r.id, askedBy: r.asked_by, account: r.account, source: r.source, operation: r.operation, digest: r.digest,
  inputSha256: r.input_sha256, approvedBy: r.decided_by ?? "",
});

interface ActionsOptions extends RunParts {
  keys: Keys;
  runAction: RunAction;
  now: () => number;
  log: (line: string) => void;
  elicitWaitMs?: number;
}

const actionOff = () => new Refusal(409, "This action is switched off for this account. The person can switch it on on the account's page under Sources.", { code: "action off" });

const isAssistant = (who: string) => who.startsWith("token:");

const serverWords = (output: { content: unknown[] }) =>
  output.content.flatMap((c) => (c && typeof c === "object" && (c as { type?: unknown }).type === "text" ? [String((c as { text?: unknown }).text)] : [])).join("\n").slice(0, 1000) || "nothing in words.";

function imapApprovalHosts(target: ImapTarget): { host: string; imapHost?: string } {
  const s = mailSettingsOf(target.account);
  const imap = `${s.imapHost}:${s.imapPort}`;
  const smtp = `${s.smtpHost}:${s.smtpPort}`;
  const cmd = target.operation.manifest.command;
  if (cmd === "mail.send" || cmd === "mail.reply" || cmd === "mail.forward") return { host: smtp, imapHost: imap };
  return { host: imap };
}

function viaMcpFields(target: BrowserTarget, input: Record<string, unknown>): { host: string; tool: string; sends: Record<string, unknown> } {
  const call = packageCall(target.operation.manifest)!;
  return { host: mcpHostOf(target.pkg), tool: toolOf(call, input), sends: sendsOf(call, input) };
}

function actionEnd(answer: ToolAnswer["output"], ran: Ran | undefined, elicitations: Answered[]): ActionResult {
  if (hasPendingInputRequest(answer)) {
    return { outcome: "failed", reason: "server-error", detail: "The server asked for input before running the action.", notDone: true };
  }
  if (ran && !ran.ok) {
    if (ran.error) return { outcome: "uncertain", reason: "tool-error", detail: ran.why };
    return { outcome: "uncertain", reason: "missing-value", detail: `${ran.why} The server said: ${serverWords(answer)}` };
  }
  if (!ran && answer.isError) return { outcome: "uncertain", reason: "tool-error", detail: "The tool answered that it failed." };
  const read = ran && Buffer.byteLength(JSON.stringify(ran.output)) <= MAX_RECEIPT ? ran.output : receiptOf(answer);
  const receipt = elicitations.length ? { ...read, elicitations } : read;
  return { outcome: "done", receipt, receiptRef: `tool answer ${sha256hex(canonical(receipt)).slice(0, 16)}` };
}

function formSchema(requested: Record<string, unknown>): Record<string, unknown> {
  const keep = ["type", "enum", "minLength", "maxLength", "minimum", "maximum", "minItems", "maxItems"];
  const field = (f: Record<string, unknown>): Record<string, unknown> => {
    const consts = (list: unknown) => (Array.isArray(list) ? list.map((o) => (o as { const?: unknown })?.const) : undefined);
    const items = f.items as Record<string, unknown> | undefined;
    return {
      ...Object.fromEntries(Object.entries(f).filter(([k]) => keep.includes(k))),
      ...(f.oneOf ? { enum: consts(f.oneOf) } : {}),
      ...(items ? { items: { ...(items.type ? { type: items.type } : {}), ...(items.enum ? { enum: items.enum } : items.anyOf ? { enum: consts(items.anyOf) } : {}) } } : {}),
    };
  };
  const properties = (requested.properties ?? {}) as Record<string, Record<string, unknown>>;
  return {
    type: "object", additionalProperties: false,
    properties: Object.fromEntries(Object.entries(properties).map(([k, f]) => [k, field(f ?? {})])),
    ...(Array.isArray(requested.required) ? { required: requested.required } : {}),
  };
}

export class Actions {
  readonly #o: ActionsOptions;
  readonly #turns = new Map<string, Promise<void>>();
  readonly #asking = new Map<string, { asked: Asked & { id: string }; done: (answer: ElicitAnswer) => void }>();

  constructor(options: ActionsOptions) {
    this.#o = options;
  }

  async askNamed(who: string, target: AnyTarget, input: unknown, key?: AskKey, scope?: string, first?: boolean): Promise<Action> {
    this.#check(who, target, input);
    return this.ask(who, await this.#named(target), input, key, scope, first);
  }

  async #named(target: AnyTarget): Promise<AnyTarget> {
    const { db, packages, mcpServers } = this.#o;
    if (!isBrowser(target) || !isViaMcp(db, target) || !isUnnamed(db, target.account.id)) return target;
    if (!mcpServers) throw new Refusal(503, "This engine reaches no MCP server.", { code: "mcp unreachable" });
    try {
      await mcpServers.nameVersion(target.account, versionsOf(target.pkg)!);
    } catch (error) {
      if (error instanceof CallFailed) throw new Refusal(409, error.message, { code: error.reason } as Coded);
      throw error;
    }
    if (isUnnamed(db, target.account.id)) throw new Refusal(409, "The server's sign-in gave no name for this account: sign in to it again.", { code: "mcp needs sign-in" });
    return findAnyTarget(db, packages, target.account.id, target.operation.id, "action", mcpServers);
  }

  #check(who: string, target: AnyTarget, input: unknown): asserts target is Exclude<AnyTarget, { pkg: { kind: "open" } }> {
    const { db } = this.#o;
    if (isOpen(target) || target.operation.manifest.effect !== "action") throw new Refusal(400, "This operation is a read: run it, there is nothing to approve.");
    refuseHeld(db, target);
    const typed = isMcp(target) ? target.operation.typed : undefined;
    if (!input || typeof input !== "object" || Array.isArray(input) || (!isMcp(target) && !target.operation.validateInput(input)) || (typed && !typed.op.validateInput(input))) {
      throw new Refusal(400, "The input does not fit this operation.");
    }
    if (!isMcp(target) && isAssistant(who) && !isOn(db, target)) throw actionOff();
    if (typed && !this.#o.mcpServers?.typedOn(target.account.id, typed)) throw new Refusal(403, "This tool is switched off for this server. The person switches it on in Settings.");
  }

  ask(who: string, target: AnyTarget, input: unknown, key?: AskKey, scope?: string, first?: boolean): Action {
    const { db, now } = this.#o;
    this.#check(who, target, input);
    if (isOpen(target)) throw new Refusal(400, "This operation is a read: run it, there is nothing to approve.");
    const { account, pkg, operation } = target;
    const text = canonical(input);
    if (isMcp(target) && Buffer.byteLength(text) > MAX_TOOL_INPUT) throw new Refusal(400, "The input is too large to send.");
    const inputSha256 = sha256hex(text);
    if (key) {
      this.#expireDue();
      const had = db.prepare("select * from actions where ask_key_by = ? and ask_key = ?").get(key.by, key.key) as Row | undefined;
      if (had && (had.account !== account.id || had.operation !== operation.id || had.input_sha256 !== inputSha256)) {
        throw new Refusal(409, "This key was given with another action already: give each action a key of its own.");
      }
      if (had && !["denied", "expired", "failed"].includes(had.status)) return toAction(had);
      this.#refuseOverPace(account.id, isMcp(target) ? 0 : pacingOf(db, account.id, target.pkg).actionsPerDay);
      if (had) db.prepare("update actions set ask_key = null, ask_key_by = null where id = ?").run(had.id);
    } else {
      if (isAssistant(who)) {
        this.#expireDue();
        const had = (scope !== undefined
          ? db.prepare("select * from actions where scope = ? and account = ? and operation = ? and input_sha256 = ? and status in ('pending', 'running') order by asked_at, rowid limit 1").get(scope, account.id, operation.id, inputSha256)
          : db.prepare("select * from actions where scope is null and asked_by = ? and account = ? and operation = ? and input_sha256 = ? and status in ('pending', 'running') order by asked_at, rowid limit 1").get(who, account.id, operation.id, inputSha256)) as Row | undefined;
        if (had) return this.#view(had);
      }
      this.#refuseOverPace(account.id, isMcp(target) ? 0 : pacingOf(db, account.id, target.pkg).actionsPerDay);
    }
    const id = randomUUID();
    const nonce = randomBytes(18).toString("base64url");
    const askedAt = now();
    const grant = !first && !isMcp(target) && isAssistant(who) ? runsFree(db, this.#o.keys, target) : undefined;
    const expiresAt = askedAt + approvalExpiry(db);
    const mcpContext = isMcp(target) && target.operation.typed?.context ? this.#o.mcpServers?.activeContext(account.id) : undefined;
    const fields = canonical({
      engine: engineIdentity(db), nonce, account: { id: account.id, source: pkg.source.id, name: account.name },
      operation: operation.id, digest: operation.digest, inputSha256, expiresAt: iso(expiresAt),
      ...(isMcp(target) ? { host: new URL(String(account.settings.url)).host } : {}),
      ...(isImap(target) ? imapApprovalHosts(target) : {}),
      ...(mcpContext !== undefined ? { context: mcpContext } : {}),
      ...(isBrowser(target) && isViaMcp(db, target) ? viaMcpFields(target, input as Record<string, unknown>) : {}),
    });
    this.#together(() => {
      db.prepare(`insert into actions (id, nonce, asked_by, asked_at, account, source, operation, digest, input, input_sha256, fields,
                  expires_at, status, ask_key, ask_key_by, scope, decided_by, decided_at, standing)
                  values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, nonce, who, askedAt, account.id, pkg.source.id, operation.id, operation.digest, text, inputSha256, fields, expiresAt,
          grant ? "running" : "pending", key?.key ?? null, key?.by ?? null, scope ?? null, grant ?? null, grant ? askedAt : null, grant ? 1 : null);
      addLog(db, who, "action asked", { action: id, account: account.id, source: pkg.source.id, operation: operation.id, digest: operation.digest, inputSha256 });
      if (grant) addLog(db, grant, "action auto-approved", { action: id });
    });
    const row = this.#row(id)!;
    if (grant) void this.#run(row).catch(() => {});
    else this.#o.events.emit("action pending", { id, account: account.id, operation: operation.id });
    return toAction(row);
  }

  #refuseOverPace(account: string, perDay: number): void {
    if (!perDay) return;
    const { db, now } = this.#o;
    this.#expireDue();
    const at = now();
    const counted = db.prepare(`select clicked_at, status, expires_at from actions
                                where account = ? and (clicked_at > ? or status in ('pending', 'running'))`)
      .all(account, at - DAY_MS) as Array<Pick<Row, "clicked_at" | "status" | "expires_at">>;
    if (counted.length < perDay) return;
    const frees = counted.map((r) => (r.clicked_at !== null ? r.clicked_at + DAY_MS : r.status === "pending" ? r.expires_at : at + DAY_MS)).sort((a, b) => a - b);
    const nextAt = iso(Math.max(at, frees[counted.length - perDay]!));
    throw new Refusal(429, `This account has had the ${perDay} actions its site allows in a day. Another may be asked for from ${nextAt}.`, { code: "action pace", nextAt });
  }

  list({ status, since }: { status?: string[]; since?: number } = {}): Action[] {
    this.#expireDue();
    const stored = status?.map((s) => (s === "asking" ? "running" : s));
    return (this.#o.db.prepare(`select * from actions where (? is null or status in (select value from json_each(?))) and asked_at >= ?
                                order by asked_at, rowid`).all(stored ? 1 : null, JSON.stringify(stored ?? []), since ?? 0) as unknown as Row[])
      .map((r) => this.#view(r)).filter((a) => !status || status.includes(a.status));
  }

  get(id: string): Action {
    return this.#view(this.#found(id));
  }

  #view(row: Row): Action {
    const asking = row.status === "running" ? this.#asking.get(row.id) : undefined;
    return asking ? { ...toAction(row), status: "asking", elicitation: asking.asked } : toAction(row);
  }

  getFor(who: string, id: string, holder?: { issuedBy: string; accounts: string[] }, scope?: string): AskedAction {
    const row = this.#found(id);
    const keyed = holder !== undefined && row.ask_key_by === holder.issuedBy && holder.accounts.includes(row.account);
    const shared = scope !== undefined && row.scope === scope;
    if (row.asked_by !== who && !keyed && !shared) throw new Refusal(404, "There is no action with this id.", { code: "no such action" });
    return { ...toAsked(row), ...(row.status === "running" && this.#asking.has(row.id) ? { status: "asking" as const } : {}) };
  }

  deny(by: string, id: string): Action {
    const row = this.#found(id);
    const done = this.#o.db.prepare("update actions set status = 'denied', decided_by = ?, decided_at = ? where id = ? and status = 'pending'")
      .run(by, this.#o.now(), id);
    if (done.changes !== 1) throw new Refusal(409, `This action is not waiting for approval: it is ${row.status}.`, { code: "action not waiting", status: row.status });
    addLog(this.#o.db, by, "action denied", { action: id });
    this.#o.events.emit("action denied", { id, account: row.account, operation: row.operation });
    return this.get(id);
  }

  markDone(by: string, id: string): Action {
    this.#unsettled(id);
    this.#together(() => {
      this.#o.db.prepare("update actions set status = 'done', settled_by = ? where id = ? and status = 'uncertain' and settled_by is null").run(by, id);
      addLog(this.#o.db, by, "action marked done", { action: id });
    });
    return this.get(id);
  }

  async askAgain(by: string, id: string): Promise<Action> {
    const first = this.#unsettled(id);
    const found = findAnyTarget(this.#o.db, this.#o.packages, first.account, first.operation, "action", this.#o.mcpServers);
    this.#check(by, found, JSON.parse(first.input));
    const target = await this.#named(found);
    const row = this.#unsettled(id);
    return this.#together(() => {
      const again = this.ask(by, target, JSON.parse(row.input), undefined, row.scope ?? undefined);
      this.#o.db.prepare("update actions set settled_by = ?, asked_again = ? where id = ? and settled_by is null").run(by, again.id, id);
      addLog(this.#o.db, by, "action asked again", { action: id, again: again.id });
      return again;
    });
  }

  #together<T>(write: () => T): T {
    if (this.#o.db.isTransaction) return write();
    this.#o.db.exec("begin immediate");
    try {
      const done = write();
      this.#o.db.exec("commit");
      return done;
    } catch (error) {
      this.#o.db.exec("rollback");
      throw error;
    }
  }

  #unsettled(id: string): Row {
    const row = this.#found(id);
    if (row.status !== "uncertain") throw new Refusal(409, `This action is not uncertain: it is ${row.status}.`);
    if (row.settled_by) throw new Refusal(409, "This action is settled already: it was asked for again.");
    return row;
  }

  approve(by: string, id: string, body: { fields?: unknown; signature?: unknown }): Action {
    const { db, now } = this.#o;
    const row = this.#found(id);
    if (row.status !== "pending") throw new Refusal(409, `This action is not waiting for approval: it is ${row.status}.`, { code: "action not waiting", status: row.status });
    const { fields, signature } = body;
    if (typeof fields !== "string" || typeof signature !== "string") throw new Refusal(400, "Send the fields you signed and the signature.");
    if (!this.#o.keys.signedByPerson(by, Buffer.from(fields, "utf8"), signature)) {
      throw new Refusal(403, "The approval's signature does not match the fields sent with it.", { code: "approval refused" });
    }
    let given: Record<string, unknown>;
    try {
      given = JSON.parse(fields);
      if (!given || typeof given !== "object" || Array.isArray(given) || canonical(given) !== fields) throw new Error();
    } catch {
      throw new Refusal(400, "The approval's fields are not canonical JSON.");
    }
    const expiresAt = typeof given.expiresAt === "string" ? Date.parse(given.expiresAt) : NaN;
    if (Number.isNaN(expiresAt) || canonical({ ...given, expiresAt: iso(row.expires_at) }) !== row.fields) {
      throw new Refusal(403, "The approval does not match this action: it was altered, or it is for another one.", { code: "approval refused" });
    }
    if (expiresAt > row.expires_at) throw new Refusal(403, "The approval's expiry is later than the engine set.", { code: "approval refused" });
    if (now() >= expiresAt) throw new Refusal(410, "The approval has expired. Ask for the action again.", { code: "approval expired" });
    const approvedName = (given.account as { name?: unknown } | undefined)?.name;
    const current = getAccount(db, row.account);
    if (typeof approvedName !== "string" || !current || approvedName !== current.name) {
      throw new Refusal(403, "The approval names another account than this one holds now. Ask for the action again.", { code: "approval refused" });
    }
    const used = db.prepare(`update actions set status = 'running', decided_by = ?, decided_at = ?
                             where id = ? and status = 'pending' and exists (select 1 from accounts where id = ? and name = ?)`)
      .run(by, now(), id, row.account, approvedName);
    if (used.changes !== 1) {
      if (getAccount(db, row.account)?.name !== approvedName) {
        throw new Refusal(403, "The approval names another account than this one holds now. Ask for the action again.", { code: "approval refused" });
      }
      throw new Refusal(409, "This action is not waiting for approval: another approval came first.", { code: "action not waiting" });
    }
    addLog(db, by, "action approved", { action: id });
    void this.#run(this.#row(id)!).catch(() => {});
    return this.get(id);
  }

  async #run(row: Row): Promise<void> {
    const { db, profiles, events, runAction } = this.#o;
    let clicked = false;
    let stopped: ActionResult | undefined;
    let result: ActionResult;
    const target = this.#target(row);
    if ("outcome" in target) {
      result = target;
    } else if (isMcp(target)) {
      try {
        ({ result, clicked } = await this.#mcpRun(row, target));
      } catch (error) {
        this.#o.log(`internal error in the run of action ${row.id}: ${error instanceof Error ? error.name : "a throw"}`);
        clicked = this.#row(row.id)?.clicked_at != null;
        const detail = "Something went wrong inside the engine during the run.";
        result = clicked ? { outcome: "uncertain", reason: "error", detail } : { outcome: "failed", reason: "error", detail };
      }
    } else if (isImap(target)) {
      try {
        if (!this.#o.mail) {
          result = { outcome: "failed", reason: "mail unreachable", detail: "This engine has no IMAP mail runner.", notDone: true };
        } else {
          result = await this.#inTurn(target.account.id, pacingOf(db, target.account.id, target.pkg).minActionIntervalMs, () => {
            const still = this.#target(row);
            if ("outcome" in still) return Promise.resolve(still);
            return this.#o.mail!.runAction(target.account, target.pkg, target.operation, JSON.parse(row.input), {
              aboutToAct: (meta) => {
                const again = this.#target(row);
                if ("outcome" in again) throw ((stopped = again), new Error("stopped before acting"));
                const afterNote = meta?.messageId ? `Message-ID: ${meta.messageId}` : null;
                db.prepare("update actions set clicked_at = ?, after = coalesce(?, after) where id = ? and status = 'running'").run(this.#o.now(), afterNote, row.id);
                clicked = true;
              },
              deliveryConfirmed: (confirmedReceipt) => {
                db.prepare("update actions set receipt = ? where id = ? and status = 'running'").run(JSON.stringify(confirmedReceipt), row.id);
              },
            });
          });
        }
      } catch (error) {
        if (stopped) result = stopped;
        else {
          this.#o.log(`internal error in the run of action ${row.id}: ${error instanceof Error ? error.name : "a throw"}`);
          const detail = "Something went wrong inside the engine during the run.";
          result = clicked ? { outcome: "uncertain", reason: "error", detail } : { outcome: "failed", reason: "error", detail };
        }
      }
    } else if (isViaMcp(db, target)) {
      try {
        ({ result, clicked } = await this.#inTurn(target.account.id, pacingOf(db, target.account.id, target.pkg).minActionIntervalMs, () => this.#mcpRun(row, target)));
      } catch (error) {
        this.#o.log(`internal error in the run of action ${row.id}: ${error instanceof Error ? error.name : "a throw"}`);
        clicked = this.#row(row.id)?.clicked_at != null;
        const detail = "Something went wrong inside the engine during the run.";
        result = clicked ? { outcome: "uncertain", reason: "error", detail } : { outcome: "failed", reason: "error", detail };
      }
    } else {
      const run: ActionRun = {
        action: row.id, ...target, input: JSON.parse(row.input),
        aboutToClick: () => {
          const still = this.#target(row);
          if ("outcome" in still) throw ((stopped = still), new Error("stopped before the click"));
          db.prepare("update actions set clicked_at = ? where id = ? and status = 'running'").run(this.#o.now(), row.id);
          clicked = true;
        },
      };
      try {
        result = await this.#inTurn(target.account.id, pacingOf(this.#o.db, target.account.id, target.pkg).minActionIntervalMs, () => {
          const beforeProfile = this.#target(row);
          if ("outcome" in beforeProfile) return Promise.resolve(beforeProfile);
          return profiles.task(target.account, target.pkg, async (held) => {
            const still = this.#target(row);
            return "outcome" in still ? still : runAction(held, run);
          }, {
            paced: true, who: row.asked_by, operation: target.operation.id, digest: target.operation.digest,
          });
        });
      } catch (error) {
        if (stopped) result = stopped;
        else {
          this.#o.log(`internal error in the run of action ${row.id}: ${error instanceof Error ? error.name : "a throw"}`);
          const detail = "Something went wrong inside the engine during the run.";
          result = clicked ? { outcome: "uncertain", reason: "error", detail } : { outcome: "failed", reason: "error", detail };
        }
      }
    }
    if (clicked && result.outcome === "failed" && !result.notDone) {
      result = { outcome: "uncertain", reason: result.reason, detail: result.detail, ...(result.input !== undefined ? { input: result.input } : {}) };
    }
    const receipt = result.outcome === "done" ? JSON.stringify(result.receipt) : null;
    const after = result.outcome === "uncertain" ? (result.after ?? null) : null;
    const reason = result.outcome === "done" ? null : result.reason;
    const reasonInput = result.outcome === "done" ? null : result.input ?? null;
    const detail = result.outcome === "done" ? null : result.detail;
    db.prepare("update actions set status = ?, reason = ?, reason_input = ?, detail = ?, receipt = ?, after = coalesce(?, after), finished_at = ? where id = ? and status = 'running'")
      .run(result.outcome, reason, reasonInput, detail, receipt, after, Date.now(), row.id);
    const final = this.#row(row.id)!;
    addLog(db, "engine", "action finished", {
      ...logged(final), outcome: result.outcome, ...(reason ? { reason } : {}),
      ...(result.outcome === "done" ? { receipt: result.receiptRef } : {}),
    });
    events.emit("run finished", { kind: "action", action: row.id, account: row.account, operation: row.operation, outcome: result.outcome });
  }

  async #inTurn<T>(account: string, gap: number, run: () => Promise<T>): Promise<T> {
    if (gap <= 0) return run();
    const before = this.#turns.get(account) ?? Promise.resolve();
    let ended!: () => void;
    const done = new Promise<void>((resolve) => (ended = resolve));
    const mine = before.then(() => done);
    this.#turns.set(account, mine);
    try {
      await before;
      const { at } = this.#o.db.prepare("select max(clicked_at) as at from actions where account = ?").get(account) as { at: number | null };
      const wait = at === null ? 0 : at + gap - this.#o.now();
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait).unref());
      return await run();
    } finally {
      ended();
      if (this.#turns.get(account) === mine) this.#turns.delete(account);
    }
  }

  async #mcpRun(row: Row, target: McpTarget | BrowserTarget): Promise<{ result: ActionResult; clicked: boolean }> {
    const { db, mcpServers } = this.#o;
    let clicked = false;
    let stopped: ActionResult | undefined;
    if (!mcpServers) return { result: { outcome: "failed", reason: "unreachable", detail: "This engine reaches no MCP server." }, clicked };
    const beforeSend = this.#target(row);
    if ("outcome" in beforeSend) return { result: beforeSend, clicked };
    const input = JSON.parse(row.input) as Record<string, unknown>;
    const aboutToSend = () => {
      const still = this.#target(row);
      if ("outcome" in still) throw ((stopped = still), new Refusal(409, "The action stopped before it was sent."));
      db.prepare("update actions set clicked_at = ? where id = ? and status = 'running'").run(Date.now(), row.id);
      clicked = true;
    };
    const approvedContext = isMcp(target) && target.operation.typed?.context
      ? ((JSON.parse(row.fields) as { context?: string }).context ?? null)
      : undefined;
    const o = { limit: LIST_CEILING, action: true, aboutToSend, ask: (asked: Asked) => this.#ask(row, asked), ...(approvedContext !== undefined ? { approvedContext } : {}) };
    try {
      if (isMcp(target) && !target.operation.typed) {
        const { output, elicitations } = await mcpServers.call(row.asked_by, target, input, aboutToSend, o.ask);
        return { result: actionEnd(output, undefined, elicitations ?? []), clicked };
      }
      const ran = isMcp(target)
        ? await mcpServers.runTyped(row.asked_by, target, input, o)
        : await mcpServers.runVersion(target.account, versionsOf(target.pkg)!, packageCall(target.operation.manifest)!, input, target.operation.validateOutput, o);
      return { result: actionEnd(ran.answer, ran, ran.elicitations), clicked };
    } catch (error) {
      if (stopped) return { result: stopped, clicked };
      if (!(error instanceof CallFailed)) throw error;
      if (error.notDone || !error.sent) return { result: { outcome: "failed", reason: error.reason, detail: error.message, notDone: true, ...(error.input !== undefined ? { input: error.input } : {}) }, clicked };
      return { result: { outcome: "uncertain", reason: error.reason, detail: error.message }, clicked };
    }
  }

  #ask(row: Row, asked: Asked): Promise<ElicitAnswer> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        addLog(this.#o.db, "engine", "action question unanswered", { action: row.id });
        done({ action: "cancel" });
      }, this.#o.elicitWaitMs ?? ELICIT_WAIT_MS);
      timer.unref();
      const done = (answer: ElicitAnswer) => {
        clearTimeout(timer);
        this.#asking.delete(row.id);
        resolve(answer);
      };
      this.#asking.set(row.id, { asked: { id: randomUUID(), ...asked }, done });
      this.#o.events.emit("action asking", { id: row.id, account: row.account, operation: row.operation });
    });
  }

  answerQuestion(by: string, id: string, body: { question?: unknown; action?: unknown; content?: unknown }): Action {
    const row = this.#found(id);
    const asking = this.#asking.get(id);
    if (!asking || body.question !== asking.asked.id) throw new Refusal(409, `This action is not waiting on an answer to its server's question: it is ${row.status}.`, { code: "action not asking", status: row.status });
    const { action, content } = body;
    if (action !== "accept" && action !== "decline" && action !== "cancel") throw new Refusal(400, "action is accept, decline or cancel.");
    if (action !== "accept" && content !== undefined) throw new Refusal(400, "Only accept gives content.");
    let answer: ElicitAnswer = { action: action as "decline" | "cancel" };
    if (action === "accept") {
      const given = content ?? {};
      const fits = compileSchema(formSchema(asking.asked.requestedSchema));
      if (!given || typeof given !== "object" || Array.isArray(given) || !fits(given)) {
        const e = fits.errors?.[0];
        const detail = e ? `${e.instancePath || "(top)"} ${e.message}` : "the content is not an object";
        throw new Refusal(400, `The answer does not fit the question: ${detail}.`, { code: "elicitation invalid", detail });
      }
      answer = { action, content: given as Record<string, unknown> };
    }
    addLog(this.#o.db, by, "action question answered", { action: id, answer: action });
    asking.done(answer);
    return this.get(id);
  }

  #target(row: Row): BrowserTarget | McpTarget | ImapTarget | ActionResult {
    const changed: ActionResult = { outcome: "failed", reason: "changed", detail: "The operation is not the one that was approved any more." };
    try {
      const target = findAnyTarget(this.#o.db, this.#o.packages, row.account, row.operation, "action", this.#o.mcpServers);
      if (isOpen(target) || target.operation.digest !== row.digest) return changed;
      const approvedName = (JSON.parse(row.fields) as { account?: { name?: string } }).account?.name;
      if (approvedName !== undefined && approvedName !== target.account.name) {
        return { outcome: "failed", reason: "changed", detail: "The account's name changed since this action was approved: it did not run." };
      }
      if (isMcp(target) && target.operation.typed?.context) {
        const approved = (JSON.parse(row.fields) as { context?: string }).context;
        const active = this.#o.mcpServers?.activeContext(target.account.id);
        if (approved !== undefined && active !== undefined && approved !== active) {
          return { outcome: "failed", reason: "changed", detail: "The server switched to another workspace since this action was approved." };
        }
      }
      if (isImap(target)) {
        const parsed = JSON.parse(row.fields) as { host?: string; imapHost?: string };
        const expected = imapApprovalHosts(target);
        if (parsed.host !== expected.host || parsed.imapHost !== expected.imapHost) {
          return { outcome: "failed", reason: "changed", detail: "The approval's mail server hosts no longer match the account's settings: it did not run." };
        }
      } else if (!isMcp(target)) {
        const held = heldReason(this.#o.db, target);
        if (held) {
          const detail = held === "only via browser"
            ? "The account runs Via MCP now, and this action only Via browser: it did not run."
            : "The account runs Via browser now, and this action only Via MCP: it did not run.";
          return { outcome: "failed", reason: held, detail };
        }
        const approved = (JSON.parse(row.fields) as { host?: string }).host;
        if (approved !== (isViaMcp(this.#o.db, target) ? mcpHostOf(target.pkg) : undefined)) {
          return { outcome: "failed", reason: "changed", detail: "The approval is of the account's other version: it did not run." };
        }
      }
      if (!isMcp(target) && isAssistant(row.asked_by)) {
        if (!isOn(this.#o.db, target)) return { outcome: "failed", reason: "action off", detail: actionOff().message };
        if (row.standing === 1 && !runsFree(this.#o.db, this.#o.keys, target)) {
          return { outcome: "failed", reason: "grant ended", detail: "The action is no longer on Without asking: it did not run." };
        }
      }
      return target;
    } catch (error) {
      if (error instanceof Refusal && error.coded?.code === "source withdrawn") return { outcome: "failed", reason: "source withdrawn", detail: error.message };
      return changed;
    }
  }

  #row(id: string): Row | undefined {
    return this.#o.db.prepare("select * from actions where id = ?").get(id) as Row | undefined;
  }

  #found(id: string): Row {
    this.#expireDue();
    const row = this.#row(id);
    if (!row) throw new Refusal(404, "There is no action with this id.", { code: "no such action" });
    return row;
  }

  #expireDue(): void {
    const { db, now } = this.#o;
    const due = db.prepare("update actions set status = 'expired' where status = 'pending' and expires_at <= ? returning id").all(now()) as { id: string }[];
    for (const { id } of due) addLog(db, "engine", "action expired", { action: id });
  }
}
