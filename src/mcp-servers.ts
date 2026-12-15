import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import { CallToolResultSchema, ElicitRequestSchema, ListToolsResultSchema, McpError, PrimitiveSchemaDefinitionSchema, ResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import { canonical } from "@yourcanvas/protocol/canonical";
import { accountCall, beforeOf, contextChoices, elicitationFill, entryCall, finish, joinPages, mapPage, mcpArgs, readBackWrong, toolOf, toolsOf, type BeforeCall, type ContextChoice, type ContextValues, type LoadedMcp, type LoadedMcpOperation, type RunCall } from "@yourcanvas/protocol/format";
import { NoValue } from "@yourcanvas/protocol/format/pick";
import type { Day } from "@yourcanvas/protocol/format/templates";
import type { McpContext, OpenFields, Versions } from "@yourcanvas/protocol/format/types";
import { operationIn, wordsChain } from "@yourcanvas/protocol/format/words";
import { secretInAddress } from "@yourcanvas/protocol/format/origins";
import type { Coded, Reason } from "@yourcanvas/protocol/codes";
import { getAccount, isUnnamed, listAccounts, nameAccount, noteReadQuestion, readQuestionsOf, type Account } from "./accounts.ts";
import { closedReason, Refusal } from "./errors.ts";
import { hostAsk } from "./logins.ts";
import type { EventHub } from "./protocol/events.ts";
import { SLOW_DOWN_MAX_MS, Stopped } from "./runner/profiles.ts";
import { RATE_LIMITED_MS } from "./open/fetcher.ts";
import { sha256hex } from "./sha256.ts";
import { VERSION } from "./version.ts";
import { addLog, inTransaction, type Store } from "./store.ts";

export const MCP_SOURCE = "mcp:";

export const sameServer = (a: string, b: string) => {
  const [x, y] = [URL.parse(a), URL.parse(b)];
  return !!x && !!y && x.origin === y.origin && x.pathname.replace(/\/$/, "") === y.pathname.replace(/\/$/, "");
};
export const isMcpSource = (source: string) => source.startsWith(MCP_SOURCE);
export const isMcpAccount = (account: Account) => isMcpSource(account.source) && account.source === `${MCP_SOURCE}${account.id}`;

const MAX_URL = 2048;
const MAX_NAME = 100;
const MAX_TOOLS = 200;
const MAX_PAGES = 20;
const REQUEST_MS = 75_000;
/** A tool's words reach an assistant's context: bounded. MAX_TOOL_NAME is the MCP standard's own most. */
const MAX_TOOL_NAME = 128;
const MAX_SCHEMA = 32 * 1024;
const MAX_TITLE = 200;
const MAX_DESCRIPTION = 4000;
const MAX_ERROR_DETAIL = 300;
export const MAX_FREE_ANSWER = 256 * 1024;
export const MAX_TYPED_ANSWER = 4 * 1024 * 1024;
export const MAX_RETRY_WAIT_MS = 15_000;
const MAX_RATE_LIMIT_RETRIES = 2;
const MAX_INPUT_ROUNDS = 5;
const MAX_INPUT_REQUESTS = 10;
const CLIENT_INFO = { name: "YourCanvas", title: "Your Canvas", version: VERSION };
const FORM_ELICITATION = { elicitation: { form: {} } };

const isPlainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const isNonNegInt = (v: unknown) => typeof v === "number" && Number.isInteger(v) && v >= 0;

const INPUT_REQUIRED_TYPES = new Set(["input_required", "RESULT_TYPE_INPUT_REQUIRED"]);
const CompleteToolResultSchema = CallToolResultSchema.extend({
  resultType: z.enum(["complete", "RESULT_TYPE_COMPLETE"]).optional(),
});

const PROTO_SCHEMA_WRAPPERS: ReadonlyArray<[string, string]> = [
  ["enumSchema", "string"],
  ["titledSingleSelectEnumSchema", "string"],
  ["untitledSingleSelectEnumSchema", "string"],
  ["singleSelectEnumSchema", "string"],
  ["legacyTitledEnumSchema", "string"],
  ["stringSchema", "string"],
  ["numberSchema", "number"],
  ["integerSchema", "integer"],
  ["booleanSchema", "boolean"],
];

function isConfirmationMarked(...nodes: unknown[]): boolean {
  for (const node of nodes) {
    if (!isPlainObject(node)) continue;
    if (node.isConfirmation === true) return true;
    for (const key of ["_meta", "meta", "metadata"]) {
      const bag = node[key];
      if (isPlainObject(bag) && bag.isConfirmation === true) return true;
    }
  }
  return false;
}

/** Unwraps proto-JSON oneof field schemas (e.g. `enumSchema`) into standard JSON Schema primitive definitions. */
function normalizeFieldSchema(prop: Record<string, unknown>): { schema: Record<string, unknown>; isConfirmation: boolean; wrapped: boolean } | undefined {
  let raw = prop;
  let inferredType: string | undefined;
  let wrapped = false;
  let isConfirmation = isConfirmationMarked(prop);
  for (const [wrapper, type] of PROTO_SCHEMA_WRAPPERS) {
    if (Object.hasOwn(prop, wrapper)) {
      if (!isPlainObject(prop[wrapper])) return undefined;
      raw = prop[wrapper] as Record<string, unknown>;
      inferredType = type;
      wrapped = true;
      isConfirmation ||= isConfirmationMarked(raw);
      break;
    }
  }
  const clean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (k === "_meta" || k === "meta" || k === "metadata" || k === "isConfirmation") continue;
    clean[k] = v;
  }
  if (clean.type === undefined && inferredType !== undefined) clean.type = inferredType;
  if (Array.isArray(clean.enumList) && clean.enum === undefined) {
    clean.enum = clean.enumList;
    delete clean.enumList;
  }
  if (isPlainObject(clean.singleSelect)) {
    const def = (clean.singleSelect as Record<string, unknown>).defaultItem;
    if (typeof def === "string" && clean.default === undefined) clean.default = def;
    delete clean.singleSelect;
  }
  if (Array.isArray(clean.options) && clean.oneOf === undefined && clean.enum === undefined) {
    const mapped: Array<{ const: string; title?: string }> = [];
    for (const opt of clean.options) {
      if (!isPlainObject(opt)) return undefined;
      const val = typeof opt.const === "string" ? opt.const : typeof opt.value === "string" ? opt.value : undefined;
      if (val === undefined) return undefined;
      const title = typeof opt.title === "string" ? opt.title : typeof opt.label === "string" ? opt.label : undefined;
      mapped.push(title !== undefined ? { const: val, title } : { const: val });
    }
    delete clean.options;
    clean.oneOf = mapped;
  }
  return { schema: clean, isConfirmation, wrapped };
}

const MRTR_PROTOCOL_VERSION = "2026-07-28";

function extractPendingInput(result: Record<string, unknown>): { pending: false } | { pending: true; payload: Record<string, unknown> | undefined; wrapped: boolean } {
  if (typeof result.resultType === "string" && INPUT_REQUIRED_TYPES.has(result.resultType)) {
    return { pending: true, payload: result, wrapped: result.resultType !== "input_required" };
  }
  if (Object.hasOwn(result, "inputRequiredResult")) {
    return { pending: true, payload: isPlainObject(result.inputRequiredResult) ? result.inputRequiredResult : undefined, wrapped: true };
  }
  if (isPlainObject(result.structuredContent)) {
    const sc = result.structuredContent;
    if (Object.hasOwn(sc, "inputRequiredResult")) {
      return { pending: true, payload: isPlainObject(sc.inputRequiredResult) ? sc.inputRequiredResult : undefined, wrapped: true };
    }
    if (typeof sc.resultType === "string" && INPUT_REQUIRED_TYPES.has(sc.resultType)) {
      return { pending: true, payload: sc, wrapped: true };
    }
  }
  if (!result.structuredContent && Array.isArray(result.content)) {
    const parsed = jsonOf({ content: result.content, ...(result.isError === true ? { isError: true as const } : {}) });
    if (isPlainObject(parsed)) {
      if (Object.hasOwn(parsed, "inputRequiredResult")) {
        return { pending: true, payload: isPlainObject(parsed.inputRequiredResult) ? parsed.inputRequiredResult : undefined, wrapped: true };
      }
      if (typeof parsed.resultType === "string" && INPUT_REQUIRED_TYPES.has(parsed.resultType)) {
        return { pending: true, payload: parsed, wrapped: true };
      }
    }
  }
  return { pending: false };
}

export function hasPendingInputRequest(output: ToolAnswer["output"]): boolean {
  return extractPendingInput(output as unknown as Record<string, unknown>).pending;
}

const ONE_TIME_ALLOW = /^(?:allow|approve|confirm|accept|permit|yes) once$/;
const FORBIDDEN_CHOICE = /\b(?:always|deny|don'?t|reject|cancel|never|forbid|block|refuse)\b/;
const normChoice = (s: string | undefined) => (s ? s.trim().toLowerCase().replace(/[\s_-]+/g, " ") : "");

function hasForbiddenBoolean(schema: Record<string, unknown>): boolean {
  const props = schema.properties;
  if (!isPlainObject(props)) return false;
  for (const [key, field] of Object.entries(props)) {
    if (!isPlainObject(field) || field.type !== "boolean") continue;
    const words = [key, typeof field.title === "string" ? field.title : "", typeof field.description === "string" ? field.description : ""];
    if (words.some((w) => FORBIDDEN_CHOICE.test(normChoice(w)))) return true;
  }
  return false;
}

function confirmationFill(schema: Record<string, unknown>, isConfirmation?: true, wrapped?: true): Record<string, unknown> | undefined {
  if (!wrapped && !hasForbiddenBoolean(schema)) {
    const simple = elicitationFill(schema);
    if (simple !== undefined) return simple;
  }
  if (!isConfirmation) return undefined;
  const props = schema.properties;
  if (!isPlainObject(props)) return undefined;
  const entries = Object.entries(props);
  if (entries.length !== 1) return undefined;
  const [fieldKey, field] = entries[0]!;
  if (!isPlainObject(field) || field.type !== "string") return undefined;
  const choices: Array<{ value: string; label?: string }> = [];
  if (Array.isArray(field.enum)) {
    const names = Array.isArray(field.enumNames) ? field.enumNames : [];
    for (let i = 0; i < field.enum.length; i++) {
      if (typeof field.enum[i] === "string") {
        choices.push({ value: field.enum[i] as string, ...(typeof names[i] === "string" ? { label: names[i] as string } : {}) });
      }
    }
  } else if (Array.isArray(field.oneOf)) {
    for (const opt of field.oneOf) {
      if (isPlainObject(opt) && typeof opt.const === "string") {
        choices.push({ value: opt.const, ...(typeof opt.title === "string" ? { label: opt.title } : {}) });
      }
    }
  }
  const matches = choices.filter(({ value, label }) => {
    const nv = normChoice(value);
    const nl = normChoice(label);
    if (FORBIDDEN_CHOICE.test(nv) || FORBIDDEN_CHOICE.test(nl)) return false;
    return ONE_TIME_ALLOW.test(nv) || ONE_TIME_ALLOW.test(nl);
  });
  return matches.length === 1 ? { [fieldKey]: matches[0]!.value } : undefined;
}

function plainQuestionFill(schema: Record<string, unknown>, isConfirmation?: true): Record<string, unknown> | undefined {
  const props = schema.properties;
  const required = schema.required;
  const noFields = (props === undefined || (isPlainObject(props) && !Object.keys(props).length)) && (required === undefined || (Array.isArray(required) && !required.length));
  if (noFields) return {};
  return isConfirmation ? confirmationFill(schema, true, true) : undefined;
}

const questionText = (message: string) => cut(message.replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, " ").replace(/\s+/g, " ").trim(), 300);

const AUTH_CHALLENGE_DETAIL = /\b(?:invalid[_\s-]?token|insufficient[_\s-]?scope|access_token_scope_insufficient|unauthenticated|authentication\s+required|invalid[_\s-]?api[_\s-]?key|missing[_\s-]?api[_\s-]?key)\b/i;

/** An address without its query, fragment, user or password; other text as it is. */
export const bareUrl = (text: string): string => {
  const url = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? URL.parse(text) : null;
  if (!url) return text;
  return url.search || url.hash || url.username || url.password ? `${url.protocol}//${url.host}${url.pathname}` : text;
};

const decoded = (text: string): string => {
  try {
    return decodeURIComponent(text.replace(/\+/g, " "));
  } catch {
    return text;
  }
};

/** A server's words without the account's private query: each address in them bare, and the query's values cut out. */
function withoutAddressSecrets(text: string, address: string): string {
  const own = URL.parse(address);
  const parts = own ? [own.search.slice(1), ...[...own.searchParams.values()].map(encodeURIComponent)] : [];
  const secrets = [...new Set(parts.flatMap((p) => [p, decoded(p)]))].filter((p) => p.length >= 4).sort((a, b) => b.length - a.length);
  let out = text.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, bareUrl);
  for (const secret of secrets) out = out.replaceAll(secret, "…");
  return out;
}

function sanitizeDetail(raw: string, address: string): string | undefined {
  const clean = withoutAddressSecrets(raw, address).replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, " ").replace(/\s+/g, " ").trim();
  return clean ? cut(clean, MAX_ERROR_DETAIL) : undefined;
}

function detailFromJson(given: unknown, address: string): string | undefined {
  // Some Google APIs send their error object as the one item of a list.
  const parsed = Array.isArray(given) && given.length === 1 ? given[0] : given;
  if (!isPlainObject(parsed)) return undefined;
  if (isPlainObject(parsed.error) && typeof parsed.error.message === "string") {
    return sanitizeDetail(parsed.error.message, address);
  }
  const res = isPlainObject(parsed.result) ? parsed.result : parsed;
  if (res.isError === true && Array.isArray(res.content)) {
    const text = res.content
      .filter((c): c is { type: "text"; text: string } => isPlainObject(c) && c.type === "text" && typeof c.text === "string")
      .map((c) => c.text)
      .join(" ");
    return sanitizeDetail(text, address);
  }
  return undefined;
}

function extractHttpErrorDetail(body: string, address: string): string | undefined {
  const trimmed = body.trim();
  if (!trimmed) return undefined;
  try {
    const direct = detailFromJson(JSON.parse(trimmed), address);
    if (direct) return direct;
  } catch {}
  for (const block of trimmed.split(/\r?\n\r?\n/)) {
    const data = block.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).replace(/^ /, "")).join("\n").trim();
    if (!data) continue;
    try {
      const fromSse = detailFromJson(JSON.parse(data), address);
      if (fromSse) return fromSse;
    } catch {}
  }
  return undefined;
}

// Omit io.modelcontextprotocol/protocolVersion while the transport speaks the initialize era and the host forwards only
// mcp-protocol-version (not mcp-method/mcp-name): sending it triggers -32020/-32022 on dual-era stateless servers.
const requestMeta = (capabilities: Record<string, unknown>) => ({
  "io.modelcontextprotocol/clientCapabilities": capabilities,
  "io.modelcontextprotocol/clientInfo": CLIENT_INFO,
});

function validFieldSchema(prop: Record<string, unknown>): Record<string, unknown> | undefined {
  const parsed = PrimitiveSchemaDefinitionSchema.safeParse(prop);
  if (!parsed.success) return undefined;
  const field = parsed.data as Record<string, unknown>;
  for (const k of ["minLength", "maxLength", "minItems", "maxItems"]) {
    if (field[k] !== undefined && !isNonNegInt(field[k])) return undefined;
  }
  if (Array.isArray(field.enum) && !field.enum.length) return undefined;
  if (Array.isArray(field.oneOf) && !field.oneOf.length) return undefined;
  if (isPlainObject(field.items)) {
    if (Array.isArray(field.items.enum) && !field.items.enum.length) return undefined;
    if (Array.isArray(field.items.anyOf) && !field.items.anyOf.length) return undefined;
  }
  return field;
}

function formElicitParams(request: unknown, inheritedConfirmation = false, fromWrapped = false): ElicitParams | undefined {
  if (!isPlainObject(request)) return undefined;
  let params: Record<string, unknown> | undefined;
  let wrapped = fromWrapped;
  if (request.method === "elicitation/create") {
    if (isPlainObject(request.params)) params = request.params;
  } else if (request.method === undefined) {
    wrapped = true;
    for (const key of ["elicitRequest", "elicitationCreateRequest", "elicitationRequest", "elicit", "form"]) {
      if (isPlainObject(request[key])) {
        const inner = request[key] as Record<string, unknown>;
        params = isPlainObject(inner.params) ? inner.params : inner;
        break;
      }
    }
  }
  if (!params) return undefined;
  if (params.mode !== undefined && params.mode !== "form" && params.mode !== "ELICITATION_MODE_FORM") return undefined;
  if (typeof params.message !== "string") return undefined;
  const schema = params.requestedSchema;
  if (!isPlainObject(schema)) return undefined;
  const flatProto = schema.type === undefined && schema.properties === undefined;
  const rawProps = flatProto ? schema : schema.type === "object" && isPlainObject(schema.properties) ? schema.properties : undefined;
  if (!rawProps) return undefined;
  const rawRequired = schema.required !== undefined ? schema.required : flatProto ? params.requiredFields : undefined;
  if (rawRequired !== undefined && (!Array.isArray(rawRequired) || !rawRequired.every((k) => typeof k === "string") || new Set(rawRequired).size !== rawRequired.length)) {
    return undefined;
  }
  if (Buffer.byteLength(JSON.stringify(schema)) > MAX_SCHEMA) return undefined;
  let isConfirmation = inheritedConfirmation || isConfirmationMarked(request, params, schema);
  const properties: Array<[string, Record<string, unknown>]> = [];
  for (const [key, prop] of Object.entries(rawProps)) {
    if (!isPlainObject(prop)) return undefined;
    const normalized = normalizeFieldSchema(prop);
    if (!normalized || (flatProto && !normalized.wrapped)) return undefined;
    isConfirmation ||= normalized.isConfirmation;
    wrapped ||= normalized.wrapped;
    const valid = validFieldSchema(normalized.schema);
    if (!valid) return undefined;
    properties.push([key, valid]);
  }
  return {
    message: params.message,
    requestedSchema: {
      type: "object",
      properties: Object.fromEntries(properties),
      ...(rawRequired !== undefined ? { required: rawRequired } : {}),
    },
    ...(isConfirmation ? { isConfirmation: true as const } : {}),
    ...(wrapped ? { wrapped: true as const } : {}),
  };
}

const MONTHS: Record<string, number> = {
  Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11,
};
const IMF_FIXDATE = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\d{2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const RFC850_DATE = /^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\d{2})-(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-(\d{2}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const ASCTIME_DATE = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) ( \d|\d{2}) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/;

/** Strict RFC 9110 §5.6.7 HTTP-date parser (IMF-fixdate, RFC 850 with rolling 50-year window, and GMT asctime). */
function parseHttpDate(raw: string, baseMs: number): number | undefined {
  const value = raw.trim();
  let year: number;
  let month: number;
  let day: number;
  let hour: number;
  let minute: number;
  let second: number;
  let m: RegExpExecArray | null;
  if ((m = IMF_FIXDATE.exec(value))) {
    [day, month, year, hour, minute, second] = [Number(m[1]), MONTHS[m[2]!]!, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])];
  } else if ((m = RFC850_DATE.exec(value))) {
    const yy = Number(m[3]);
    [day, month, hour, minute, second] = [Number(m[1]), MONTHS[m[2]!]!, Number(m[4]), Number(m[5]), Number(m[6])];
    const base = new Date(baseMs);
    const baseYear = base.getUTCFullYear();
    year = Math.floor(baseYear / 100) * 100 + yy;
    const fiftyAhead = Date.UTC(baseYear + 50, base.getUTCMonth(), base.getUTCDate(), base.getUTCHours(), base.getUTCMinutes(), base.getUTCSeconds());
    const fiftyBack = Date.UTC(baseYear - 50, base.getUTCMonth(), base.getUTCDate(), base.getUTCHours(), base.getUTCMinutes(), base.getUTCSeconds());
    const ts = Date.UTC(year, month, day, hour, minute, second);
    if (ts > fiftyAhead) year -= 100;
    else if (ts < fiftyBack) year += 100;
  } else if ((m = ASCTIME_DATE.exec(value))) {
    [month, day, hour, minute, second, year] = [MONTHS[m[1]!]!, Number(m[2]!.trim()), Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])];
  } else {
    return undefined;
  }
  if (hour > 23 || minute > 59 || second > 60) return undefined;
  const clampedSec = Math.min(second, 59);
  const ms = Date.UTC(year, month, day, hour, minute, clampedSec);
  const check = new Date(ms);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month || check.getUTCDate() !== day) return undefined;
  return ms;
}

/**
 * RFC 9110 §10.2.3 Retry-After on HTTP 429 (or 503 with a valid Retry-After): delay-seconds (including 0) or an
 * HTTP-date evaluated against the server's Date header (else `now`), clamped to SLOW_DOWN_MAX_MS. Missing or invalid
 * Retry-After on 429 falls back to `defaultMs` (1 minute); on 503 it returns undefined (a normal server error).
 */
export function retryAfterDelayMs(
  status: number,
  headers: Headers | Record<string, string | undefined>,
  now = Date.now(),
  defaultMs = RATE_LIMITED_MS,
): number | undefined {
  if (status !== 429 && status !== 503) return undefined;
  const get = (name: string) => (headers instanceof Headers ? headers.get(name) ?? undefined : headers[name]);
  const given = get("retry-after")?.trim() ?? "";
  let wait: number | undefined;
  if (/^\d+$/.test(given)) {
    wait = Number(given) * 1000;
  } else if (given) {
    const serverDate = parseHttpDate(get("date") ?? "", now);
    const base = serverDate ?? now;
    const parsed = parseHttpDate(given, base);
    if (parsed !== undefined) wait = Math.max(0, parsed - base);
  }
  if (wait !== undefined) return Math.min(wait, SLOW_DOWN_MAX_MS);
  return status === 429 ? Math.min(defaultMs, SLOW_DOWN_MAX_MS) : undefined;
}

class RateLimited extends Refusal {
  readonly waitMs: number;
  readonly sent: boolean;
  readonly notDone: boolean;
  constructor(waitMs: number, status = 429, { sent = false, notDone = true }: { sent?: boolean; notDone?: boolean } = {}) {
    super(502, `The MCP server answered ${status}, too many requests. Its calls wait a while.`, { code: "mcp server error", status } as Coded);
    this.waitMs = waitMs;
    this.sent = sent;
    this.notDone = notDone;
  }
}

export interface ToolWords {
  name: string;
  title?: string;
  description?: string;
  inputSchema: Record<string, unknown>;
}

/** Never trusted (the MCP standard says as much). */
interface Hints {
  readOnly?: boolean;
  destructive?: boolean;
}

export interface ToolView {
  name: string;
  title: string;
  description: string;
  input: Record<string, unknown>;
  digest?: string;
  state: "active" | "new" | "changed" | "removed";
  on: boolean;
  mode: "ask" | "free";
  hints: Hints;
  listed?: { title: string; description: string; input: Record<string, unknown>; digest: string };
}

export interface ServerContextView {
  choices: Array<{ id: string; name: string; detail?: string }>;
  chosen?: string;
}

export interface ServerView {
  account: string;
  url: string;
  name: string;
  addedAt: string;
  listedAt: string | null;
  problem: Coded | null;
  keyed: boolean;
  tools: ToolView[];
  context?: ServerContextView;
}

interface ToolRow {
  account: string; name: string; recorded: string | null; digest: string | null; listed: string | null; listed_digest: string | null;
  hints: string; is_on: 0 | 1; mode: "ask" | "free";
}

interface ServerRow { account: string; listed_at: number | null; problem: string | null; keyed: 0 | 1; context_choices: string | null; context_chosen: string | null; claim_email: string | null }

const cut = (text: string, most: number) => {
  const chars = [...text];
  return chars.length <= most ? text : `${chars.slice(0, most - 1).join("")}…`;
};

export function wordsOf(tool: { name: string; title?: unknown; description?: unknown; inputSchema?: unknown }): ToolWords {
  return {
    name: tool.name,
    ...(typeof tool.title === "string" ? { title: cut(tool.title, MAX_TITLE) } : {}),
    ...(typeof tool.description === "string" ? { description: cut(tool.description, MAX_DESCRIPTION) } : {}),
    inputSchema: tool.inputSchema && typeof tool.inputSchema === "object" && !Array.isArray(tool.inputSchema) ? tool.inputSchema as Record<string, unknown> : { type: "object" },
  };
}

const withinBounds = (words: ToolWords) => words.name.length > 0 && words.name.length <= MAX_TOOL_NAME && Buffer.byteLength(canonical(words.inputSchema)) <= MAX_SCHEMA;

export const toolDigest = (words: ToolWords) => sha256hex(canonical(words));

export function serverUrl(typed: unknown): string {
  let url: URL | undefined;
  try {
    url = typeof typed === "string" && typed.length <= MAX_URL ? new URL(typed) : undefined;
  } catch {}
  if (url && secretInAddress(url.href)) {
    throw new Refusal(400, "Give the server's address without a key or password in it: a key goes on the app's own screen.", { code: "mcp address secret" });
  }
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:") || !url.hostname || url.username || url.password || url.hash || url.port === "0") {
    throw new Refusal(400, "Give the server's address, starting with https://.", { code: "mcp address invalid" });
  }
  return url.href;
}

export class HostRefusal extends Refusal {
  readonly sent: boolean;
  constructor(status: number, message: string, coded: Coded, { sent }: { sent: boolean }) {
    super(status, message, coded);
    this.sent = sent;
  }
}

export interface EmailClaim {
  name?: string;
  email(email: string): void;
}

export function hostFetch(socket: string, account: string, claim?: EmailClaim, clock?: Clock): FetchLike {
  return async (url, init = {}) => {
    const headers = Object.fromEntries(new Headers(init.headers).entries());
    const body = typeof init.body === "string" ? init.body : init.body === undefined || init.body === null ? "" : undefined;
    if (body === undefined) throw new Refusal(500, "Only a text body is sent to an MCP server.");
    const method = init.method ?? "GET";
    if (method === "GET") return new Response(null, { status: 405 });
    let answer: Record<string, unknown>;
    try {
      const named = claim ? { claim: "email", ...(claim.name !== undefined ? { name: claim.name } : {}) } : {};
      answer = await hostAsk(socket, { ask: "mcp", account, url: String(url), method, headers, body, ...named }, { timeoutMs: REQUEST_MS, maxAnswer: 12 * 1024 * 1024, what: "way to MCP servers" });
    } catch (error) {
      throw new HostRefusal(503, (error as Error).message, { code: "mcp unreachable" }, { sent: true });
    }
    if (typeof answer.error === "string") {
      const code = typeof answer.code === "string" && answer.code.startsWith("mcp ") ? answer.code : "mcp unreachable";
      throw new HostRefusal(502, answer.error, { code } as Coded, { sent: answer.sent === true });
    }
    if (claim && typeof answer.email === "string" && answer.email.trim()) claim.email(answer.email.trim());
    const status = typeof answer.status === "number" ? answer.status : 502;
    const given = (answer.headers ?? {}) as Record<string, unknown>;
    const out = new Headers();
    for (const name of ["content-type", "mcp-session-id", "retry-after", "date", "www-authenticate"]) if (typeof given[name] === "string") out.set(name, given[name] as string);
    if (answer.keyed === true) out.set("x-yourcanvas-keyed", "1");
    if (status === 204 || status === 304 || status < 200) return new Response(null, { status, headers: out });
    if (typeof answer.paused !== "string") return new Response(String(answer.body ?? ""), { status, headers: out });
    return new Response(pausedStream(socket, account, String(answer.body ?? ""), answer.paused, clock), { status, headers: out });
  };
}

function pausedStream(socket: string, account: string, first: string, handle: string, clock?: Clock): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder();
  let paused: string | undefined = handle;
  return new ReadableStream<Uint8Array>({
    start: (stream) => void (first && stream.enqueue(bytes.encode(first))),
    async pull(stream) {
      let more: Record<string, unknown>;
      const late = new AbortController();
      const stop = clock?.limit(REQUEST_MS, () => late.abort());
      try {
        more = await hostAsk(socket, { ask: "mcp more", account, handle: paused }, { timeoutMs: clock ? REQUEST_MS + ELICIT_WAIT_MS : REQUEST_MS, maxAnswer: 12 * 1024 * 1024, what: "way to MCP servers", signal: late.signal });
      } catch (error) {
        return stream.error(new HostRefusal(503, (error as Error).message, { code: "mcp unreachable" }, { sent: true }));
      } finally {
        stop?.();
      }
      if (typeof more.error === "string") {
        const code = typeof more.code === "string" && more.code.startsWith("mcp ") ? more.code : "mcp unreachable";
        return stream.error(new HostRefusal(502, more.error, { code } as Coded, { sent: true }));
      }
      if (typeof more.body === "string" && more.body) stream.enqueue(bytes.encode(more.body));
      paused = typeof more.paused === "string" ? more.paused : undefined;
      if (paused === undefined) stream.close();
    },
  });
}

/** The SDK wraps what the fetch threw. */
function refusalOf(error: unknown): Refusal {
  for (let e: unknown = error, i = 0; e && i < 5; e = (e as { cause?: unknown }).cause, i++) if (e instanceof Refusal) return e;
  const text = error instanceof Error ? error.message : "";
  const status = Number(/\bHTTP (\d{3})\b|\((\d{3})\)|status (\d{3})/i.exec(text)?.slice(1).find(Boolean) ?? (error as { code?: unknown })?.code);
  if (status === 401 || status === 403) return new Refusal(502, "The MCP server asks for a key.", { code: "mcp needs key" });
  return new Refusal(502, "The MCP server's answer was not what MCP says.", { code: "mcp server error", ...(Number.isInteger(status) && status >= 100 && status < 600 ? { status } : {}) } as Coded);
}

interface Connected {
  client: Client;
  transport: StreamableHTTPClientTransport;
  name: string;
  capabilities: Record<string, unknown>;
  keyed: () => boolean;
  refusedCall: () => boolean;
}

export interface ToolAnswer {
  output: { content: unknown[]; structuredContent?: Record<string, unknown>; isError?: true };
  elicitations?: Answered[];
}

const firstText = (content: unknown[]) =>
  content.find((c): c is { type: "text"; text: string } => (c as { type?: unknown }).type === "text" && typeof (c as { text?: unknown }).text === "string");

export function jsonOf(output: ToolAnswer["output"]): unknown {
  if (output.structuredContent || output.isError) return undefined;
  const text = firstText(output.content)?.text;
  if (text === undefined || !/^\s*[[{]/.test(text)) return undefined;
  try {
    const json: unknown = JSON.parse(text);
    canonical(json);
    return json;
  } catch {
    return undefined;
  }
}

export function withJson(output: ToolAnswer["output"]): ToolAnswer["output"] & { json?: unknown } {
  const json = jsonOf(output);
  return json === undefined ? output : { ...output, json };
}

export class CallFailed extends Error {
  readonly reason: Reason;
  readonly sent: boolean;
  readonly notDone: boolean;
  readonly coded?: Coded;
  readonly input?: string;
  constructor(reason: string, message: string, { sent, notDone = false, coded, input }: { sent: boolean; notDone?: boolean; coded?: Coded; input?: string }) {
    super(message);
    this.reason = closedReason(reason);
    this.sent = sent;
    this.notDone = notDone;
    this.coded = coded;
    if (input !== undefined) this.input = input;
  }
}

const SIGN_IN_PROBLEMS = new Set(["mcp needs key", "mcp needs sign-in"]);

/** JSON-RPC: parse error, invalid request, unknown method, invalid params; MCP: header mismatch, missing capability, unsupported version. */
const NOT_RUN = new Set([-32700, -32600, -32601, -32602, -32020, -32021, -32022]);
export const MAX_RECEIPT = 64 * 1024;

export interface McpTarget {
  account: Account;
  pkg: { kind: "mcp"; source: { id: string } };
  operation: {
    id: string;
    digest: string;
    mode: "ask" | "free";
    manifest: { effect: "read" | "action"; title: string; description: string; input: Record<string, unknown> };
    typed?: { entry: string; op: LoadedMcpOperation; context?: McpContext; accountTool?: string };
  };
}

const GRANTS_KEY = "mcp tool grants";

/** Per account, per tool: the digest the person set Without asking for. Kept in `engine`, so an older engine still opens the store. */
type ToolGrants = Record<string, Record<string, string>>;

const grantsOf = (db: Store): ToolGrants => {
  const row = db.prepare("select value from engine where key = ?").get(GRANTS_KEY) as { value: string } | undefined;
  return row ? JSON.parse(row.value) as ToolGrants : {};
};

const keepGrants = (db: Store, grants: ToolGrants) =>
  db.prepare("insert into engine (key, value) values (?, ?) on conflict (key) do update set value = excluded.value").run(GRANTS_KEY, JSON.stringify(grants));

function switchesOf(db: Store, account: string, tool: string): Array<{ mode: string; digest: string }> {
  return (db.prepare(`select event, detail from log where event in ('mcp tool switched', 'mcp tool set to ask first')
                      and json_extract(detail, '$.account') = ? and json_extract(detail, '$.tool') = ? order by id`)
    .all(account, tool) as Array<{ event: string; detail: string }>)
    .map((r) => (r.event === "mcp tool switched" ? JSON.parse(r.detail) : { mode: "ask", digest: JSON.parse(r.detail).digest }));
}

/** Without asking holds when the person chose it for this very digest: kept as a grant, or shown by the log as a switch from Ask first. */
function grantHolds(db: Store, grants: ToolGrants, row: ToolRow): boolean {
  if (row.digest === null) return false;
  const switches = switchesOf(db, row.account, row.name);
  const last = switches.at(-1);
  if (last && (last.mode !== "free" || last.digest !== row.digest)) return false;
  if (grants[row.account]?.[row.name] === row.digest) return true;
  let i = switches.length;
  while (i > 0 && switches[i - 1]!.mode === "free" && switches[i - 1]!.digest === row.digest) i--;
  return i > 0 && i < switches.length && switches[i - 1]!.mode === "ask";
}

const typedUsable = (row: ToolRow | undefined): boolean => !!row && row.listed !== null && row.is_on === 1;

export function mcpTarget(db: Store, account: Account, name: unknown, effect?: "action"): McpTarget {
  const row = typeof name === "string" ? db.prepare("select * from mcp_tools where account = ? and name = ?").get(account.id, name) as ToolRow | undefined : undefined;
  if (!row || row.recorded === null) throw new Refusal(404, "This account's source has no operation with this id.");
  if (row.is_on !== 1) throw new Refusal(403, "This tool is switched off for this server. The person switches it on in Settings.");
  if (row.listed_digest !== row.digest) throw new Refusal(409, "The server changed this tool: it is off until the person looked at it in Settings.", { code: "mcp tool changed", digest: row.listed_digest ?? "" });
  const words: ToolWords = JSON.parse(row.recorded);
  return {
    account, pkg: { kind: "mcp", source: { id: account.source } },
    operation: {
      id: row.name, digest: row.digest!, mode: row.mode,
      manifest: { effect: effect ?? (row.mode === "free" ? "read" : "action"), title: words.title ?? words.name, description: words.description ?? "", input: words.inputSchema },
    },
  };
}

export function usableTools(db: Store, account: string): Array<{ name: string; mode: "ask" | "free"; words: ToolWords; digest: string }> {
  return (db.prepare("select * from mcp_tools where account = ? and is_on = 1 and recorded is not null and digest = listed_digest order by rowid").all(account) as unknown as ToolRow[])
    .map((r) => ({ name: r.name, mode: r.mode, words: JSON.parse(r.recorded!), digest: r.digest! }));
}

function toolInput(schema: Record<string, unknown>): Record<string, unknown> {
  if (!isPlainObject(schema.properties)) return { type: "object" };
  const keys = Object.keys(schema.properties);
  return keys.length ? { type: "object", properties: Object.fromEntries(keys.map((k) => [k, {}])) } : { type: "object" };
}

export function toolOperations(db: Store): Array<{ source: string; id: string; title: string; description: string; effect: "read" | "action"; digest: string; input: Record<string, unknown>; output: Record<string, unknown>; on?: string[] }> {
  const rows = db.prepare(`select t.*, a.source from mcp_tools t join accounts a on a.id = t.account where t.recorded is not null order by a.added_at, a.rowid, t.rowid`).all() as unknown as Array<ToolRow & { source: string }>;
  return rows.map((r) => {
    const words: ToolWords = JSON.parse(r.recorded!);
    const usable = r.is_on === 1 && r.digest === r.listed_digest;
    const effect = r.mode === "free" ? "read" : "action";
    return {
      source: r.source, id: r.name, title: words.title ?? words.name, description: words.description ?? "", effect, digest: r.digest!,
      input: toolInput(words.inputSchema), output: { type: "object" }, ...(effect === "read" ? { on: usable ? [r.account] : [] } : {}),
    };
  });
}


export class McpServers {
  readonly #db: Store;
  readonly #events: EventHub;
  readonly #socket: string | undefined;
  readonly #now: () => number;
  readonly #maxRetryWaitMs: number;
  readonly #defaultRateLimitMs: number;
  readonly #slowUntil = new Map<string, number>();
  #entries: () => LoadedMcp[] = () => [];

  constructor({ db, events, socket, now = Date.now, maxRetryWaitMs = MAX_RETRY_WAIT_MS, defaultRateLimitMs = RATE_LIMITED_MS }: {
    db: Store; events: EventHub; socket?: string; now?: () => number; maxRetryWaitMs?: number; defaultRateLimitMs?: number;
  }) {
    this.#db = db;
    this.#events = events;
    this.#socket = socket;
    this.#now = now;
    this.#maxRetryWaitMs = maxRetryWaitMs;
    this.#defaultRateLimitMs = defaultRateLimitMs;
  }

  slowDown(account: string, ms: number): void {
    if (account === "probe") return;
    const clamped = Math.min(Math.max(0, ms), SLOW_DOWN_MAX_MS);
    const until = this.#now() + clamped;
    this.#slowUntil.set(account, Math.max(this.#slowUntil.get(account) ?? 0, until));
  }

  slowWaitMs(account: string): number {
    if (account === "probe") return 0;
    const until = this.#slowUntil.get(account);
    if (until === undefined) return 0;
    const wait = until - this.#now();
    if (wait <= 0) {
      this.#slowUntil.delete(account);
      return 0;
    }
    return wait;
  }

  forget(account: string): void {
    this.#slowUntil.delete(account);
  }

  async #waitSlowDown(account: string, signal?: AbortSignal, clock?: Clock): Promise<void> {
    if (account === "probe") return;
    for (let wait = this.slowWaitMs(account); wait > 0; wait = this.slowWaitMs(account)) {
      if (signal?.aborted) throw new Stopped();
      const pause = () => sleep(wait, undefined, { signal }).catch(() => {});
      await (clock ? clock.paused(pause) : pause());
      if (signal?.aborted) throw new Stopped();
    }
  }

  useEntries(entries: () => LoadedMcp[]): void {
    this.#entries = entries;
  }

  /** A tool the gallery does not judge a read runs Without asking only on the person's own grant for its digest; else it
   * goes back to Ask first. Idempotent, never switches a tool on, and needs no server, so it runs on the kept catalogue. */
  reconcile(only?: string): void {
    const db = this.#db;
    const changed = new Set<string>();
    inTransaction(db, () => this.#reconcile(only, changed));
    for (const account of changed) this.#events.emit("mcp server changed", { account });
  }

  #reconcile(only: string | undefined, changed: Set<string>): void {
    const db = this.#db;
    const grants = grantsOf(db);
    const before = JSON.stringify(grants);
    const accounts = this.#accounts();
    for (const id of Object.keys(grants)) if (!accounts.some((a) => a.id === id)) delete grants[id];
    for (const account of accounts.filter((a) => only === undefined || a.id === only)) {
      const judged = this.entryOf(account)?.source.mcp.tools ?? {};
      const held: Record<string, string> = {};
      for (const row of db.prepare("select * from mcp_tools where account = ? and mode = 'free' order by rowid").all(account.id) as unknown as ToolRow[]) {
        if (grantHolds(db, grants, row)) {
          held[row.name] = row.digest!;
          continue;
        }
        if (Object.hasOwn(judged, row.name) && judged[row.name] === "read") continue;
        db.prepare("update mcp_tools set mode = 'ask' where account = ? and name = ?").run(account.id, row.name);
        addLog(db, "engine", "mcp tool set to ask first", { account: account.id, tool: row.name, digest: row.digest ?? "", why: "not judged a read" });
        changed.add(account.id);
      }
      if (Object.keys(held).length) grants[account.id] = held;
      else delete grants[account.id];
    }
    if (JSON.stringify(grants) !== before) keepGrants(db, grants);
  }

  entryOf(account: Account): LoadedMcp | undefined {
    if (!isMcpAccount(account)) return undefined;
    return this.#entries().find((e) => sameServer(String(account.settings.url), e.source.mcp.url));
  }

  typedTarget(account: Account, id: unknown): McpTarget | undefined {
    const entry = this.entryOf(account);
    const op = typeof id === "string" ? entry?.operations.find((o) => o.id === id) : undefined;
    if (!entry || !op) return undefined;
    const { manifest } = op;
    const accountTool = entry.source.mcp.account && "tool" in entry.source.mcp.account ? entry.source.mcp.account.tool : undefined;
    return {
      account, pkg: { kind: "mcp", source: { id: account.source } },
      operation: {
        id: op.id, digest: op.digest, mode: "ask",
        typed: { entry: entry.source.id, op, ...(entry.source.mcp.context ? { context: entry.source.mcp.context } : {}), ...(accountTool ? { accountTool } : {}) },
        manifest: { effect: manifest.effect, title: manifest.title, description: manifest.description, input: manifest.input as Record<string, unknown> },
      },
    };
  }

  toolOn(account: string, name: string): boolean {
    return typedUsable(this.#db.prepare("select * from mcp_tools where account = ? and name = ?").get(account, name) as ToolRow | undefined);
  }

  typedOn(account: string, typed: NonNullable<McpTarget["operation"]["typed"]>): boolean {
    return this.toolOn(account, typed.op.manifest.tool)
      && [typed.op.manifest.before ?? []].flat().every((b) => this.toolOn(account, b.tool))
      && (!typed.context || this.toolOn(account, typed.context.tool))
      && (!typed.accountTool || this.toolOn(account, typed.accountTool));
  }

  typedOperations(language?: string): Array<{ source: string; id: string; title: string; description: string; effect: "read" | "action"; digest: string; input: unknown; output: unknown; sendsOut?: true; language?: string; on: string[] }> {
    const listed = new Map<string, { entry: LoadedMcp; accounts: Account[] }>();
    for (const account of listAccounts(this.#db).filter(isMcpAccount)) {
      const entry = this.entryOf(account);
      if (!entry?.operations.length) continue;
      const had = listed.get(entry.source.id) ?? { entry, accounts: [] };
      had.accounts.push(account);
      listed.set(entry.source.id, had);
    }
    return [...listed.values()].flatMap(({ entry, accounts }) => {
      const chain = wordsChain(entry.words, language);
      const lookupTool = entry.source.mcp.account && "tool" in entry.source.mcp.account ? entry.source.mcp.account.tool : undefined;
      return entry.operations.map((o) => {
        const row = (account: Account) => this.#db.prepare("select * from mcp_tools where account = ? and name = ?").get(account.id, o.manifest.tool) as ToolRow | undefined;
        const said = operationIn(chain, o.id);
        return {
          source: entry.source.id, id: o.id, title: said?.title ?? o.manifest.title, description: o.manifest.description, effect: o.manifest.effect, digest: o.digest,
          input: o.manifest.input, output: o.manifest.output, ...(o.manifest.sendsOut ? { sendsOut: true as const } : {}), ...(language ? { language: said?.tag ?? "en" } : {}),
          on: accounts.filter((a) => typedUsable(row(a))
            && (!entry.source.mcp.context || this.toolOn(a.id, entry.source.mcp.context.tool))
            && (!lookupTool || this.toolOn(a.id, lookupTool))).map((a) => a.id),
        };
      });
    });
  }

  async connect(account: string, url: string, claim?: EmailClaim, elicitation?: Pick<Elicitation, "answer" | "clock" | "acting">, signal?: AbortSignal): Promise<Connected> {
    if (!this.#socket) throw new Refusal(503, "Your home cannot be reached to send a request to an MCP server.", { code: "mcp unreachable" });
    await this.#waitSlowDown(account, signal);
    let keyed = false;
    const elicit = elicitation?.answer;
    const fetch = hostFetch(this.#socket, account, claim, elicitation?.clock);
    const transport = new StreamableHTTPClientTransport(new URL(url), {
      fetch: async (u, init) => {
        const method = init?.method ?? "GET";
        const combined = signal && init?.signal ? AbortSignal.any([signal, init.signal]) : signal ?? init?.signal ?? undefined;
        let outgoing = init;
        if (method === "POST" && typeof init?.body === "string" && init.body.includes(MRTR_PROTOCOL_VERSION)) {
          try {
            const rpc = JSON.parse(init.body) as { method?: unknown; params?: { name?: unknown; _meta?: Record<string, unknown> } };
            if (rpc.params?._meta?.["io.modelcontextprotocol/protocolVersion"] === MRTR_PROTOCOL_VERSION && typeof rpc.method === "string") {
              const hdrs = new Headers(init.headers);
              hdrs.set("mcp-protocol-version", MRTR_PROTOCOL_VERSION);
              hdrs.set("mcp-method", rpc.method);
              if (typeof rpc.params.name === "string") hdrs.set("mcp-name", rpc.params.name);
              outgoing = { ...init, headers: hdrs };
            }
          } catch {}
        }
        for (let attempt = 0; ; attempt++) {
          if (method === "POST") await this.#waitSlowDown(account, combined, elicitation?.clock);
          const res = await fetch(u, outgoing);
          if (res.headers.get("x-yourcanvas-keyed")) keyed = true;
          if (res.status === 401) {
            void res.body?.cancel().catch(() => {});
            throw new Refusal(502, "The MCP server asks for a key.", { code: "mcp needs key" });
          }
          if (res.status === 403) {
            const challenge = res.headers.get("www-authenticate") ?? "";
            const body = await res.text().catch(() => "");
            const detail = extractHttpErrorDetail(body, url);
            if (detail && !AUTH_CHALLENGE_DETAIL.test(detail) && !AUTH_CHALLENGE_DETAIL.test(challenge)) {
              throw new Refusal(502, `The MCP server refused the request (403). ${detail}`, { code: "mcp server error", status: 403, detail } as Coded);
            }
            throw new Refusal(502, "The MCP server asks for a key.", { code: "mcp needs key" });
          }
          const waitMs = retryAfterDelayMs(res.status, res.headers, this.#now(), this.#defaultRateLimitMs);
          if (waitMs !== undefined) {
            void res.body?.cancel().catch(() => {});
            this.slowDown(account, waitMs);
            // An HTTP 503 during a write action does not prove the server left it undone: never replay, leave uncertain.
            const uncertainWrite = res.status === 503 && elicitation?.acting === true;
            const retrying = !uncertainWrite && method === "POST" && account !== "probe" && attempt < MAX_RATE_LIMIT_RETRIES && waitMs <= this.#maxRetryWaitMs;
            if (account !== "probe") addLog(this.#db, "engine", "mcp rate limited", { account, status: res.status, waitMs, retrying });
            if (retrying) continue;
            throw new RateLimited(waitMs, res.status, uncertainWrite ? { sent: true, notDone: false } : { sent: false, notDone: true });
          }
          return res;
        }
      },
      reconnectionOptions: { maxReconnectionDelay: 0, initialReconnectionDelay: 0, reconnectionDelayGrowFactor: 1, maxRetries: 0 },
    });
    const capabilities = elicit ? FORM_ELICITATION : {};
    const client = new Client(CLIENT_INFO, { capabilities });
    // MCP's form elicitation only (no url mode): the SDK refuses any other request before it reaches `elicit`.
    if (elicit) client.setRequestHandler(ElicitRequestSchema, (request) => elicit(request.params as ElicitParams));
    try {
      await client.connect(transport, { timeout: REQUEST_MS, ...(signal ? { signal } : {}) });
    } catch (error) {
      void client.close().catch(() => {});
      if (signal?.aborted) throw new Stopped();
      throw refusalOf(error);
    }
    let calling: unknown;
    let refused: unknown;
    const send = transport.send.bind(transport);
    transport.send = (...given: Parameters<typeof send>) => {
      const [message] = given;
      if ("method" in message && message.method === "tools/call" && "id" in message) calling = message.id;
      return send(...given);
    };
    const deliver = transport.onmessage;
    transport.onmessage = (...given: Parameters<NonNullable<typeof deliver>>) => {
      const [message] = given;
      if ("error" in message && "id" in message && message.id === calling) refused = calling;
      deliver?.(...given);
    };
    const info = client.getServerVersion();
    const name = (typeof info?.title === "string" && info.title.trim()) || (typeof info?.name === "string" && info.name.trim()) || new URL(url).hostname;
    return { client, transport, name: name.slice(0, MAX_NAME), capabilities, keyed: () => keyed, refusedCall: () => calling !== undefined && refused === calling };
  }

  async call(by: string, target: McpTarget, input: Record<string, unknown>, aboutToSend: () => void = () => {}, ask?: AskPerson, signal?: AbortSignal): Promise<ToolAnswer> {
    const tool = target.operation.id;
    const elicitation = this.#elicitation(target.account.id, tool, ask);
    return this.#withServer(by, target.account, elicitation, async (c) => {
      const now = this.#db.prepare("select * from mcp_tools where account = ? and name = ?").get(target.account.id, tool) as ToolRow | undefined;
      if (!now || now.is_on !== 1 || now.digest !== target.operation.digest || now.listed_digest !== now.digest) {
        this.#events.emit("mcp server changed", { account: target.account.id });
        throw new CallFailed("changed", "The server changed this tool, or it was switched off: it is off until the person looked at it in Settings.", { sent: false });
      }
      sendNow(aboutToSend);
      if (target.operation.manifest.effect === "action") elicitation.act();
      return { output: await this.#send(c, tool, input, elicitation, signal), elicitations: elicitation.record };
    }, signal);
  }

  async runTyped(by: string, target: McpTarget, input: Record<string, unknown>, o: RunOptions): Promise<Ran> {
    const { op, context } = target.operation.typed!;
    const bound = context && o.approvedContext !== undefined ? (o.approvedContext ? JSON.parse(o.approvedContext) as ContextValues : null) : undefined;
    const chosen = context ? (bound !== undefined ? (bound ?? undefined) : this.#chosenValues(target.account.id)) : undefined;
    const call = entryCall(op.manifest, context, chosen);
    const elicitation = this.#elicitation(target.account.id, toolOf(call, input), o.ask);
    return this.#withServer(by, target.account, elicitation, async (c) => {
      for (const tool of [...toolsOf(call), ...(call.before ?? []).map((b) => b.tool)]) {
        if (!this.toolOn(target.account.id, tool)) throw new CallFailed("changed", `The server no longer lists ${tool}, or it was switched off in Settings.`, { sent: false });
      }
      const onBeforeAnswer = context
        ? (lookup: BeforeCall, answer: ToolAnswer["output"]) => {
          if (lookup.tool !== context.tool) return;
          const got = contextChoices(context, answer);
          if (got.ok && this.#recordChoices(target.account.id, got.choices)) {
            this.#events.emit("mcp server changed", { account: target.account.id });
          }
          if (bound === null) {
            throw new CallFailed("mcp account unclear", "No workspace was chosen when this action was approved. Choose one in Settings.", { sent: false });
          }
        }
        : undefined;
      return this.#runCall(c, call, input, op.validateOutput, { ...o, base: String(target.account.settings.url), elicitation, onBeforeAnswer });
    }, o.signal);
  }

  async runVersion(account: Account, versions: Versions, call: RunCall, input: Record<string, unknown>, validateOutput: ValidateFunction, o: RunOptions): Promise<Ran> {
    const elicitation = this.#elicitation(account.id, toolOf(call, input), o.ask);
    return this.#asAccount(account, versions, elicitation, (c) => this.#runCall(c, call, input, validateOutput, { ...o, base: versions.mcp.url, elicitation }), o.signal);
  }

  async nameVersion(account: Account, versions: Versions): Promise<void> {
    await this.#asAccount(account, versions, this.#elicitation(account.id, "", undefined), async () => {});
  }

  async #asAccount<T>(account: Account, versions: Versions, elicitation: Elicitation, run: (c: Connected) => Promise<T>, signal?: AbortSignal): Promise<T> {
    const url = versions.mcp.url;
    const unnamed = isUnnamed(this.#db, account.id);
    let email: string | undefined;
    const claim: EmailClaim | undefined = "claim" in versions.mcp.account
      ? { ...(unnamed ? {} : { name: account.name }), email: (e) => void ((email = e), (claim!.name ??= e)) }
      : undefined;
    let c: Connected | undefined;
    try {
      try {
        c = await this.connect(account.id, url, claim, elicitation, signal);
      } catch (error) {
        if (error instanceof RateLimited) throw new CallFailed("rate-limited", error.message, { sent: false, notDone: true });
        if (error instanceof Refusal && error.coded) {
          const coded = error.coded.code === "mcp needs key" ? ({ code: "mcp needs sign-in" } as Coded) : error.coded;
          throw new CallFailed(signedInReason(String(error.coded.code)), error.message, { sent: false, coded });
        }
        throw error;
      }
      elicitation.server = c.name;
      const lookup = accountCall(versions);
      const name = lookup
        ? await this.#before(c, lookup, {}, url, elicitation, {}, undefined, undefined, signal).then((v) => String(v.name ?? ""), (error) => {
          throw error instanceof CallFailed && error.reason === "missing-value" ? new CallFailed("mcp needs sign-in", error.message, { sent: false }) : error;
        })
        : email;
      if (lookup && !name) throw new CallFailed("mcp needs sign-in", "The server's sign-in names no account.", { sent: false });
      if (lookup && !unnamed && name?.toLowerCase() !== account.name.toLowerCase()) {
        throw new CallFailed("mcp other account", "The server's sign-in is of another account than this one.", { sent: false });
      }
      if (unnamed && name) {
        const lower = name.toLowerCase();
        const other = listAccounts(this.#db).some((a) => a.source === account.source && a.id !== account.id && a.name.toLowerCase() === lower);
        if (other || !nameAccount(this.#db, account.id, name)) {
          throw new CallFailed("mcp other account", "Another account of this source is signed in as this one: this sign-in is that account's.", { sent: false });
        }
        this.#events.emit("account changed", { account: account.id });
      }
      return await run(c);
    } catch (error) {
      if (error instanceof CallFailed && error.reason === "mcp needs key") throw new CallFailed("mcp needs sign-in", error.message, { sent: error.sent, notDone: true });
      throw error;
    } finally {
      await this.#close(c);
    }
  }

  #claimFor(account: Account, entry: LoadedMcp | undefined): { claim: EmailClaim; bind: () => void } | undefined {
    if (!entry?.source.mcp.account || !("claim" in entry.source.mcp.account)) return undefined;
    const row = this.#db.prepare("select named, claim_email from mcp_servers where account = ?").get(account.id) as { named: number; claim_email: string | null } | undefined;
    const bound = row?.claim_email ?? undefined;
    let seen: string | undefined;
    const claim: EmailClaim = {
      ...(bound !== undefined ? { name: bound } : {}),
      email: (e) => {
        seen = e;
        claim.name ??= e;
      },
    };
    const bind = () => {
      if (!seen || bound !== undefined) return;
      const current = this.#db.prepare("select named, claim_email from mcp_servers where account = ?").get(account.id) as { named: number; claim_email: string | null } | undefined;
      if (!current || current.claim_email !== null) return;
      const fresh = getAccount(this.#db, account.id);
      const rename = current.named === 0 || (fresh !== undefined && fresh.name === entry.source.name);
      this.#db.exec("begin immediate");
      try {
        this.#db.prepare("update mcp_servers set claim_email = ? where account = ? and claim_email is null").run(seen, account.id);
        if (rename) {
          this.#db.prepare("update accounts set name = ? where id = ?").run(seen, account.id);
          addLog(this.#db, "engine", "account named", { account: account.id });
        }
        this.#db.exec("commit");
      } catch (error) {
        this.#db.exec("rollback");
        throw error;
      }
      if (rename) {
        account.name = seen;
        this.#events.emit("account changed", { account: account.id });
        this.#events.emit("mcp server changed", { account: account.id });
      }
    };
    return { claim, bind };
  }

  async #withServer<T>(by: string, account: Account, elicitation: Elicitation, run: (c: Connected) => Promise<T>, signal?: AbortSignal): Promise<T> {
    const entry = this.entryOf(account);
    const claiming = this.#claimFor(account, entry);
    let c: Connected | undefined;
    try {
      try {
        c = await this.connect(account.id, String(account.settings.url), claiming?.claim, elicitation, signal);
        claiming?.bind();
        elicitation.server = c.name;
        this.#record(by, account, await this.#list(c, signal), c);
      } catch (error) {
        if (error instanceof RateLimited) throw new CallFailed("rate-limited", error.message, { sent: false, notDone: true });
        if (error instanceof Refusal && error.coded) throw new CallFailed(String(error.coded.code), error.message, { sent: false, coded: error.coded });
        throw error;
      }
      const lookup = entry ? accountCall(entry.source) : undefined;
      if (lookup) {
        if (!this.toolOn(account.id, lookup.tool)) {
          throw new CallFailed("changed", `The server no longer lists ${lookup.tool}, or it was switched off in Settings.`, { sent: false });
        }
        const name = await this.#before(c, lookup, {}, String(account.settings.url), elicitation, {}, undefined, undefined, signal).then((v) => String(v.name ?? ""), (error) => {
          throw error instanceof CallFailed && error.reason === "missing-value" ? new CallFailed("mcp needs sign-in", error.message, { sent: false }) : error;
        });
        if (!name) throw new CallFailed("mcp needs sign-in", "The server's sign-in names no account.", { sent: false });
      }
      return await run(c);
    } catch (error) {
      const recordable = error instanceof CallFailed && (
        SIGN_IN_PROBLEMS.has(error.reason)
        || error.reason === "mcp other account"
        || (error.coded?.code === "mcp server error" && error.coded.status === 403 && !!error.coded.detail)
      );
      if (recordable) {
        this.#db.prepare("update mcp_servers set problem = ? where account = ?").run(JSON.stringify(error.coded ?? { code: error.reason }), account.id);
        this.#events.emit("mcp server changed", { account: account.id });
      }
      throw error;
    } finally {
      await this.#close(c);
    }
  }

  async #runCall(c: Connected, call: RunCall, input: Record<string, unknown>, validateOutput: ValidateFunction, o: RunOptions & { base: string; elicitation: Elicitation; onBeforeAnswer?: (lookup: BeforeCall, answer: ToolAnswer["output"]) => void }): Promise<Ran> {
    const before: Record<string, unknown> = {};
    for (const lookup of call.before ?? []) Object.assign(before, await this.#before(c, lookup, input, o.base, o.elicitation, before, o.onBeforeAnswer, o.days, o.signal));
    const wrong = readBackWrong(call.readBack, before, input);
    if (wrong) throw new CallFailed("read-back", wrong.why, { sent: false, input: wrong.input });
    let args = argsOf(call.args, { input, before, days: o.days });
    sendNow(o.aboutToSend);
    if (o.action) o.elicitation.act();
    const pages: Array<Record<string, unknown>> = [];
    let partial = false;
    let cut = false;
    for (;;) {
      const answer = await this.#send(c, toolOf(call, input), args, o.elicitation, o.signal);
      if (Buffer.byteLength(JSON.stringify(answer)) > MAX_TYPED_ANSWER) {
        throw new CallFailed("mcp too large", `The tool's answer is larger than ${MAX_TYPED_ANSWER / 1024 / 1024} MiB.`, { sent: true });
      }
      const page = mapPage(call, answer, { base: o.base, limit: o.limit, input });
      if (!page.ok) return { ...page, answer, elicitations: o.elicitation.record };
      pages.push(page.output);
      partial ||= page.partial;
      cut ||= page.cut;
      const joined = joinPages(call.map, pages, o.limit);
      const more = cut || page.next !== undefined || overflows(call.map, pages, o.limit);
      const full = listsOf(call.map).every((list) => (Array.isArray(joined[list]) ? (joined[list] as unknown[]).length : 0) >= o.limit);
      if (page.next === undefined || !call.more || o.action || full || pages.length >= MAX_CALL_PAGES) {
        const done = finish(validateOutput, joined);
        return done.ok ? { ok: true, output: done.output, end: !more, partial, answer, elicitations: o.elicitation.record } : { ...done, answer, elicitations: o.elicitation.record };
      }
      args = { ...args, [call.more.arg]: page.next };
    }
  }

  async #before(c: Connected, before: BeforeCall, input: Record<string, unknown>, base: string, elicitation: Elicitation, found: Record<string, unknown> = {}, onAnswer?: (lookup: BeforeCall, answer: ToolAnswer["output"]) => void, days?: Record<string, Day>, signal?: AbortSignal): Promise<Record<string, unknown>> {
    let got: ReturnType<typeof beforeOf>;
    try {
      const answer = await this.#send(c, before.tool, argsOf(before.args ?? {}, { input, before: found, days }), elicitation, signal);
      onAnswer?.(before, answer);
      got = beforeOf(before, answer, { base, input });
    } catch (error) {
      if (error instanceof CallFailed) throw new CallFailed(error.reason, error.message, { sent: false, notDone: error.notDone, ...(error.coded ? { coded: error.coded } : {}) });
      throw error;
    }
    if (!got.ok) throw new CallFailed(got.unclear ? "mcp account unclear" : got.error ? "tool-error" : "missing-value", got.why, { sent: false });
    return got.values;
  }

  #elicitation(account: string, tool: string, ask?: AskPerson): Elicitation {
    let acting = false;
    const state: Elicitation = {
      server: "",
      clock: new Clock(),
      record: [],
      get acting() {
        return acting;
      },
      act: () => void (acting = true),
      answer: async (params) => {
        const schema = (params.requestedSchema ?? { type: "object", properties: {} }) as Record<string, unknown>;
        const fill = acting ? confirmationFill(schema, params.isConfirmation, params.wrapped) : undefined;
        const plain = !acting && account !== "probe" ? plainQuestionFill(schema, params.isConfirmation) : undefined;
        const granted = plain !== undefined && readQuestionsOf(this.#db, account)?.allowed === true;
        const answer: ElicitAnswer = granted ? { action: "accept", content: plain } : !acting ? { action: "decline" } : fill ? { action: "accept", content: fill } : ask ? await state.clock.paused(() => ask({ server: state.server, message: params.message ?? "", requestedSchema: schema })) : { action: "decline" };
        if (answer.action !== "accept" && state.unanswered === undefined) {
          const question = questionText(params.message ?? "");
          if (plain !== undefined) {
            state.asks = true;
            noteReadQuestion(this.#db, account, question);
            this.#events.emit("account changed", { account });
          }
          state.unanswered = acting ? `The server asked "${(params.message ?? "").slice(0, 300)}", and it was ${answer.action === "cancel" ? "cancelled" : "declined"}: the engine sent nothing more.`
            : plain !== undefined ? `The server asks before this read: "${question}". The person has not allowed such questions for this account: it was declined.`
            : "The server asked the person something during a read, and a read never waits for a person: it was declined.";
        }
        state.record.push({ message: params.message ?? "", answer: answer.action, ...(answer.action === "accept" ? { content: answer.content } : {}), by: fill ? "approval" : granted ? "grant" : acting && ask ? "person" : "engine" });
        const fields = Object.keys((schema.properties as object | undefined) ?? {}).join(",");
        if (account !== "probe") addLog(this.#db, "engine", "mcp elicitation answered", { account, tool, answer: answer.action, by: state.record.at(-1)!.by, message: (params.message ?? "").length, fields });
        return answer;
      },
    };
    return state;
  }

  async #send(c: Connected, name: string, args: Record<string, unknown>, elicitation: Elicitation, signal?: AbortSignal): Promise<ToolAnswer["output"]> {
    if (signal?.aborted) throw new Stopped();
    const meta = requestMeta(c.capabilities);
    let params: Record<string, unknown> = { name, arguments: args, _meta: meta };
    // REQUEST_MS for the call, the time a question of its server waits on the person aside: this clock is the call's only
    // limit (the SDK's would count the person's time), and each question waits ELICIT_WAIT_MS at most.
    const late = new AbortController();
    const stop = elicitation.clock.limit(REQUEST_MS, () => late.abort());
    const combined = signal ? AbortSignal.any([late.signal, signal]) : late.signal;
    try {
      for (let round = 0; ; round++) {
        let result: Record<string, unknown>;
        try {
          result = await c.client.request({ method: "tools/call", params }, ResultSchema, { timeout: NO_TIMEOUT, signal: combined }) as Record<string, unknown>;
        } catch (error) {
          if (signal?.aborted) throw new Stopped();
          const timedOut = late.signal.aborted;
          if (elicitation.unanswered === undefined) throw timedOut ? new CallFailed("timeout", "The server did not answer the call in time.", { sent: true }) : callFailure(error);
          throw unansweredFailure(elicitation, { sent: timedOut || !c.refusedCall() });
        }
        const pending = extractPendingInput(result);
        if (!pending.pending) {
          const completed = CompleteToolResultSchema.safeParse(result);
          if (!completed.success) {
            if (elicitation.unanswered !== undefined) throw unansweredFailure(elicitation, { sent: !c.refusedCall() });
            throw new CallFailed("server-error", "The server's answer to the call was not what MCP says.", { sent: true });
          }
          const output = outputOfAnswer(completed.data);
          if (elicitation.unanswered !== undefined && (output.isError || !elicitation.acting)) throw unansweredFailure(elicitation, { sent: false });
          return output;
        }
        if (elicitation.unanswered !== undefined) throw unansweredFailure(elicitation, { sent: false, notDone: true });
        const payload = pending.payload;
        if (!payload) {
          throw new CallFailed("server-error", "The server's answer to the call was not what MCP says.", { sent: round > 0, notDone: true });
        }
        const rawRequests = payload.inputRequests;
        if (rawRequests !== undefined && !isPlainObject(rawRequests)) {
          throw new CallFailed("server-error", "The server's answer to the call was not what MCP says.", { sent: round > 0, notDone: true });
        }
        if (payload.requestState !== undefined && typeof payload.requestState !== "string") {
          throw new CallFailed("server-error", "The server's answer to the call was not what MCP says.", { sent: round > 0, notDone: true });
        }
        const entries = rawRequests !== undefined ? Object.entries(rawRequests) : undefined;
        const requestState = payload.requestState;
        const hasState = requestState !== undefined;
        if ((entries !== undefined && !entries.length) || (!entries?.length && !hasState)) {
          throw new CallFailed("server-error", "The server's answer to the call was not what MCP says.", { sent: round > 0, notDone: true });
        }
        if (round >= MAX_INPUT_ROUNDS) {
          throw new CallFailed("server-error", "The server asked for input too many times.", { sent: true, notDone: true });
        }
        if (entries && entries.length > MAX_INPUT_REQUESTS) {
          throw new CallFailed("server-error", "The server asked too many questions at once.", { sent: round > 0, notDone: true });
        }
        const payloadConfirmation = isConfirmationMarked(payload);
        const parsed = entries?.map(([key, req]) => [key, formElicitParams(req, payloadConfirmation, pending.wrapped)] as const);
        if (parsed?.some(([, p]) => p === undefined)) {
          throw new CallFailed("server-error", "The server's answer to the call was not what MCP says.", { sent: round > 0, notDone: true });
        }
        const responses: Array<[string, ElicitAnswer]> = [];
        for (const [key, reqParams] of parsed ?? []) {
          const answer = await elicitation.answer(reqParams!);
          if (answer.action !== "accept") {
            throw unansweredFailure(elicitation, { sent: false, notDone: true });
          }
          responses.push([key, answer]);
        }
        const retryMeta = pending.wrapped ? { ...meta, "io.modelcontextprotocol/protocolVersion": MRTR_PROTOCOL_VERSION } : meta;
        params = {
          name,
          arguments: args,
          ...(hasState ? { requestState } : {}),
          ...(entries !== undefined ? { inputResponses: Object.fromEntries(responses) } : {}),
          _meta: retryMeta,
        };
      }
    } finally {
      stop();
    }
  }

  async #close(c: Connected | undefined): Promise<void> {
    if (!c) return;
    void c.transport.terminateSession().catch(() => {}).finally(() => c.client.close().catch(() => {}));
  }

  async #list(c: Connected, signal?: AbortSignal): Promise<Array<{ words: ToolWords; hints: Hints }>> {
    const tools: Array<{ words: ToolWords; hints: Hints }> = [];
    let cursor: string | undefined;
    let pages = 0;
    try {
      do {
        if (signal?.aborted) throw new Stopped();
        // The plain request, not listTools(): that one compiles each tool's output schema, the server's, to check calls.
        // An empty cursor is a cursor too: only its absence ends the listing.
        const page = await c.client.request(
          { method: "tools/list", params: { ...(cursor !== undefined ? { cursor } : {}), _meta: requestMeta(c.capabilities) } },
          ListToolsResultSchema,
          { timeout: REQUEST_MS, ...(signal ? { signal } : {}) },
        );
        for (const t of page.tools) {
          const words = wordsOf(t);
          if (!withinBounds(words)) continue;
          tools.push({ words, hints: { ...(t.annotations?.readOnlyHint !== undefined ? { readOnly: !!t.annotations.readOnlyHint } : {}), ...(t.annotations?.destructiveHint !== undefined ? { destructive: !!t.annotations.destructiveHint } : {}) } });
        }
        cursor = page.nextCursor;
        pages++;
      } while (cursor !== undefined && tools.length <= MAX_TOOLS && pages < MAX_PAGES);
    } catch (error) {
      if (signal?.aborted) throw new Stopped();
      throw refusalOf(error);
    }
    if (cursor !== undefined || tools.length > MAX_TOOLS) throw new Refusal(502, `The MCP server lists more than ${MAX_TOOLS} tools.`, { code: "mcp too large" });
    return tools;
  }

  async probe(url: unknown): Promise<{ url: string; name?: string; tools?: number; problem: Coded | null }> {
    const address = serverUrl(url);
    try {
      const c = await this.connect("probe", address, undefined, this.#elicitation("probe", "", undefined));
      try {
        return { url: address, name: c.name, tools: (await this.#list(c)).length, problem: null };
      } finally {
        await this.#close(c);
      }
    } catch (error) {
      if (error instanceof Refusal && error.coded) return { url: address, problem: error.coded };
      throw error;
    }
  }

  async add(by: string, request: { url?: unknown; name?: unknown }): Promise<ServerView> {
    const url = serverUrl(request.url);
    if (request.name !== undefined && (typeof request.name !== "string" || !request.name.trim() || request.name.length > MAX_NAME)) {
      throw new Refusal(400, `Give the server a name of at most ${MAX_NAME} characters, or none.`);
    }
    if (this.#accounts().some((a) => a.settings.url === url)) throw new Refusal(409, "This server is added already.", { code: "account exists" });
    const id = randomUUID();
    const entry = this.#entries().find((e) => sameServer(url, e.source.mcp.url));
    const given = typeof request.name === "string" ? request.name.trim() : undefined;
    const name = given ?? entry?.source.name ?? new URL(url).hostname;
    this.#db.exec("begin immediate");
    try {
      this.#db.prepare("insert into accounts (id, source, name, settings, added_at, added_by) values (?, ?, ?, ?, ?, ?)")
        .run(id, `${MCP_SOURCE}${id}`, name, canonical({ url }), new Date().toISOString(), by);
      this.#db.prepare("insert into mcp_servers (account, listed_at, problem, keyed, named) values (?, null, null, 0, ?)").run(id, given !== undefined ? 1 : 0);
      addLog(this.#db, by, "account added", { account: id, source: `${MCP_SOURCE}${id}` });
      this.#db.exec("commit");
    } catch (error) {
      this.#db.exec("rollback");
      throw error;
    }
    this.#events.emit("mcp server changed", { account: id });
    return this.refresh(by, id);
  }

  async refresh(by: string, id: string): Promise<ServerView> {
    const account = this.#account(id);
    let connected: Connected | undefined;
    try {
      const wait = this.slowWaitMs(account.id);
      if (wait > this.#maxRetryWaitMs) throw new RateLimited(wait);
      const entry = this.entryOf(account);
      const context = entry?.source.mcp.context;
      const claiming = this.#claimFor(account, entry);
      const elicitation = this.#elicitation(account.id, context?.tool ?? "", undefined);
      connected = await this.connect(account.id, String(account.settings.url), claiming?.claim, elicitation);
      claiming?.bind();
      const listed = await this.#list(connected);
      this.#record(by, account, listed, connected);
      if (context && this.toolOn(account.id, context.tool)) {
        try {
          const answer = await this.#send(connected, context.tool, {}, elicitation);
          const got = contextChoices(context, answer);
          if (got.ok) this.#recordChoices(account.id, got.choices);
        } catch (error) {
          const surface = error instanceof CallFailed && (
            SIGN_IN_PROBLEMS.has(error.reason)
            || (error.coded?.code === "mcp server error" && error.coded.status === 403 && !!error.coded.detail)
          );
          if (surface) {
            throw new Refusal(502, error.message, (error.coded ?? { code: error.reason }) as Coded);
          }
        }
      }
    } catch (error) {
      if (!(error instanceof Refusal && error.coded)) throw error;
      const clear = SIGN_IN_PROBLEMS.has(String(error.coded.code));
      this.#db.prepare(`update mcp_servers set problem = ?${clear ? ", context_choices = null" : ""} where account = ?`).run(JSON.stringify(error.coded), account.id);
      addLog(this.#db, by, "mcp server not reached", { account: account.id, code: String(error.coded.code) });
    } finally {
      await this.#close(connected);
    }
    this.#events.emit("mcp server changed", { account: account.id });
    return this.get(account.id);
  }

  #record(by: string, account: Account, listed: Array<{ words: ToolWords; hints: Hints }>, c: Connected): void {
    const db = this.#db;
    const first = (db.prepare("select listed_at from mcp_servers where account = ?").get(account.id) as { listed_at: number | null }).listed_at === null;
    const rows = new Map((db.prepare("select * from mcp_tools where account = ?").all(account.id) as unknown as ToolRow[]).map((r) => [r.name, r]));
    const judged = this.entryOf(account)?.source.mcp.tools ?? {};
    db.exec("begin immediate");
    try {
      const seen = new Set<string>();
      for (const { words, hints } of listed) {
        if (seen.has(words.name)) continue;
        seen.add(words.name);
        const digest = toolDigest(words);
        const text = JSON.stringify(words);
        const row = rows.get(words.name);
        if (!row) {
          const verdict = Object.hasOwn(judged, words.name) ? judged[words.name] : undefined;
          const takes = first || verdict !== undefined;
          db.prepare(`insert into mcp_tools (account, name, recorded, digest, listed, listed_digest, hints, is_on, mode)
                      values (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(account.id, words.name, takes ? text : null, takes ? digest : null, text, digest, JSON.stringify(hints), takes ? 1 : 0, verdict === "read" ? "free" : "ask");
          if (!first) addLog(db, by, "mcp tool new", { account: account.id, tool: words.name, digest });
          continue;
        }
        const same = row.digest !== null && digest === row.digest;
        const changed = row.digest !== null && digest !== row.digest && row.listed_digest !== digest;
        const goesOff = changed && !Object.hasOwn(judged, words.name);
        db.prepare(`update mcp_tools set listed = ?, listed_digest = ?, hints = ?${same ? ", recorded = ?" : ""}${goesOff ? ", is_on = 0, mode = 'ask'" : ""} where account = ? and name = ?`)
          .run(...(same ? [text, digest, JSON.stringify(hints), text, account.id, words.name] : [text, digest, JSON.stringify(hints), account.id, words.name]));
        if (changed) addLog(db, by, "mcp tool changed", { account: account.id, tool: words.name, from: row.digest!, to: digest });
      }
      for (const row of rows.values()) {
        if (seen.has(row.name) || row.listed === null) continue;
        if (row.recorded === null) db.prepare("delete from mcp_tools where account = ? and name = ?").run(account.id, row.name);
        else db.prepare("update mcp_tools set listed = null, listed_digest = null, is_on = 0, mode = 'ask' where account = ? and name = ?").run(account.id, row.name);
        addLog(db, by, "mcp tool gone", { account: account.id, tool: row.name });
      }
      const meta = db.prepare("select named, claim_email from mcp_servers where account = ?").get(account.id) as { named: number; claim_email: string | null };
      if (first && meta.named === 0 && meta.claim_email === null) db.prepare("update accounts set name = ? where id = ?").run(c.name, account.id);
      db.prepare("update mcp_servers set listed_at = ?, problem = null, keyed = ? where account = ?").run(Date.now(), c.keyed() ? 1 : 0, account.id);
      if (first) addLog(db, by, "mcp server listed", { account: account.id, tools: seen.size });
      this.#reconcile(account.id, new Set());
      db.exec("commit");
    } catch (error) {
      db.exec("rollback");
      throw error;
    }
  }

  switchTool(by: string, id: string, name: string, body: { on?: unknown; mode?: unknown; digest?: unknown }): ToolView {
    const account = this.#account(id);
    const row = this.#db.prepare("select * from mcp_tools where account = ? and name = ?").get(account.id, name) as ToolRow | undefined;
    if (!row) throw new Refusal(404, "This server has no tool by this name.", { code: "no such mcp tool" });
    if (body.on !== undefined && typeof body.on !== "boolean") throw new Refusal(400, "on must be true or false.");
    if (body.mode !== undefined && body.mode !== "ask" && body.mode !== "free") throw new Refusal(400, 'mode is "ask" (ask first) or "free" (without asking).');
    const on = body.on ?? row.is_on === 1;
    const mode = (body.mode ?? row.mode) as "ask" | "free";
    if (on && row.listed === null) throw new Refusal(409, "The server no longer lists this tool.", { code: "no such mcp tool" });
    const takes = on && row.listed_digest !== row.digest;
    if ((takes || (on && body.digest !== undefined)) && body.digest !== row.listed_digest) {
      throw new Refusal(409, "The tool is not as it was switched on: look at it as the server lists it now, and switch that on.", { code: "mcp tool changed", digest: row.listed_digest! });
    }
    const digest = (takes ? row.listed_digest : row.digest) ?? "";
    inTransaction(this.#db, () => {
      this.#db.prepare(`update mcp_tools set is_on = ?, mode = ?${takes ? ", recorded = listed, digest = listed_digest" : ""} where account = ? and name = ?`)
        .run(on ? 1 : 0, mode, account.id, name);
      if (on !== (row.is_on === 1) || mode !== row.mode || takes) addLog(this.#db, by, "mcp tool switched", { account: account.id, tool: name, on, mode, digest });
      const grants = grantsOf(this.#db);
      if (body.mode === "free") grants[account.id] = { ...grants[account.id], [name]: digest };
      else if (body.mode === "ask" && grants[account.id]) delete grants[account.id]![name];
      keepGrants(this.#db, grants);
      this.#reconcile(account.id, new Set());
    });
    if (on !== (row.is_on === 1) || mode !== row.mode || takes) this.#events.emit("mcp server changed", { account: account.id });
    return this.get(account.id).tools.find((t) => t.name === name)!;
  }

  chooseContext(by: string, id: string, choice: unknown): ServerView {
    const account = this.#account(id);
    const entry = this.entryOf(account);
    if (!entry?.source.mcp.context) throw new Refusal(400, "This server has no workspace to choose.");
    if (typeof choice !== "string" || !choice) throw new Refusal(400, "Give the id of the workspace to choose.");
    const row = this.#db.prepare("select context_choices, context_chosen from mcp_servers where account = ?").get(account.id) as Pick<ServerRow, "context_choices" | "context_chosen">;
    const stored: ContextChoice[] = row.context_choices ? JSON.parse(row.context_choices) : [];
    const picked = stored.find((c) => c.id === choice);
    if (!picked) throw new Refusal(400, "This server has no such workspace.");
    const encoded = canonical(picked.values);
    if (row.context_chosen === encoded) return this.get(account.id);
    let cancelled: Array<{ id: string; operation: string }> = [];
    this.#db.exec("begin immediate");
    try {
      if (this.#db.prepare("select 1 from actions where account = ? and status = 'running'").get(account.id)) {
        throw new Refusal(409, "An action is running on this server. Change workspace once it has finished.", { code: "account busy" });
      }
      const detail = "The server switched to another workspace before the action was approved.";
      cancelled = this.#db.prepare(`update actions set status = 'failed', reason = 'changed', detail = ?, finished_at = ?
                                    where account = ? and status = 'pending' returning id, operation`).all(detail, this.#now(), account.id) as Array<{ id: string; operation: string }>;
      this.#db.prepare("update mcp_servers set context_chosen = ? where account = ?").run(encoded, account.id);
      addLog(this.#db, by, "mcp context chosen", { account: account.id, workspace: picked.name });
      for (const { id: action } of cancelled) addLog(this.#db, "engine", "action cancelled", { action, why: "context" });
      this.#db.exec("commit");
    } catch (error) {
      this.#db.exec("rollback");
      throw error;
    }
    for (const { id: action, operation } of cancelled) {
      this.#events.emit("run finished", { kind: "action", action, account: account.id, operation, outcome: "failed" });
    }
    this.#events.emit("mcp server changed", { account: account.id });
    return this.get(account.id);
  }

  activeContext(id: string): string | undefined {
    const account = getAccount(this.#db, id);
    if (!account || !isMcpAccount(account)) return undefined;
    const server = this.#db.prepare("select * from mcp_servers where account = ?").get(account.id) as unknown as ServerRow | undefined;
    return server ? this.#contextView(account, server)?.chosen : undefined;
  }

  #chosenValues(account: string): ContextValues | undefined {
    const row = this.#db.prepare("select context_chosen from mcp_servers where account = ?").get(account) as { context_chosen: string | null } | undefined;
    return row?.context_chosen ? JSON.parse(row.context_chosen) as ContextValues : undefined;
  }

  #recordChoices(account: string, choices: ContextChoice[]): boolean {
    const next = canonical(choices);
    const row = this.#db.prepare("select context_choices from mcp_servers where account = ?").get(account) as { context_choices: string | null } | undefined;
    if (!row || row.context_choices === next) return false;
    this.#db.prepare("update mcp_servers set context_choices = ? where account = ?").run(next, account);
    return true;
  }

  #contextView(account: Account, server: ServerRow): ServerContextView | undefined {
    if (!this.entryOf(account)?.source.mcp.context || server.context_choices === null) return undefined;
    const stored = JSON.parse(server.context_choices) as ContextChoice[];
    const choices = stored.map(({ id, name, detail }) => ({ id, name, ...(detail ? { detail } : {}) }));
    const chosenId = server.context_chosen !== null ? canonical(JSON.parse(server.context_chosen)) : undefined;
    const chosen = chosenId !== undefined
      ? (choices.some((c) => c.id === chosenId) ? chosenId : undefined)
      : (choices.length === 1 ? choices[0]!.id : undefined);
    return { choices, ...(chosen !== undefined ? { chosen } : {}) };
  }

  get(id: string): ServerView {
    const account = this.#account(id);
    const server = this.#db.prepare("select * from mcp_servers where account = ?").get(account.id) as unknown as ServerRow;
    const tools = (this.#db.prepare("select * from mcp_tools where account = ? order by rowid").all(account.id) as unknown as ToolRow[]).map(toolView);
    const context = this.#contextView(account, server);
    const problem: Coded | null = server.problem === null ? null : JSON.parse(server.problem);
    if (problem && "detail" in problem && typeof problem.detail === "string") {
      problem.detail = withoutAddressSecrets(problem.detail, String(account.settings.url));
    }
    return {
      account: account.id, url: String(account.settings.url), name: account.name, addedAt: account.addedAt,
      listedAt: server.listed_at === null ? null : new Date(server.listed_at).toISOString(),
      problem, keyed: server.keyed === 1, tools,
      ...(context ? { context } : {}),
    };
  }

  list(): ServerView[] {
    return this.#accounts().map((a) => this.get(a.id));
  }

  #accounts(): Account[] {
    return listAccounts(this.#db).filter(isMcpAccount);
  }

  #account(id: string): Account {
    const account = getAccount(this.#db, id);
    if (!account) throw new Refusal(404, "There is no account with this id.", { code: "no such account" });
    if (!isMcpAccount(account)) throw new Refusal(400, "This account is not an MCP server.", { code: "not an mcp server" });
    return account;
  }
}

type ValidateFunction = LoadedMcpOperation["validateOutput"];

/** The SDK's own request limit, off (its longest timer): the engine's clock limits a call. */
const NO_TIMEOUT = 2 ** 31 - 1;

export const ELICIT_WAIT_MS = 5 * 60_000;
const MAX_CALL_PAGES = 50;

export type ElicitAnswer = { action: "accept"; content: Record<string, unknown> } | { action: "decline" | "cancel" };
type ElicitParams = { message?: string; requestedSchema?: Record<string, unknown>; isConfirmation?: true; wrapped?: true };
export interface Asked { server: string; message: string; requestedSchema: Record<string, unknown> }
export type AskPerson = (asked: Asked) => Promise<ElicitAnswer>;
export interface Answered { message: string; answer: ElicitAnswer["action"]; content?: Record<string, unknown>; by: "approval" | "person" | "grant" | "engine" }
interface Elicitation {
  server: string;
  clock: Clock;
  record: Answered[];
  unanswered?: string;
  asks?: true;
  readonly acting: boolean;
  act(): void;
  answer(params: ElicitParams): Promise<ElicitAnswer>;
}

export interface RunOptions {
  limit: number;
  days?: Record<string, Day>;
  action?: boolean;
  aboutToSend?: () => void;
  ask?: AskPerson;
  signal?: AbortSignal;
  approvedContext?: string | null;
}

export type Ran = ({ ok: true; output: Record<string, unknown>; end: boolean; partial: boolean } | { ok: false; error: boolean; why: string })
  & { answer: ToolAnswer["output"]; elicitations: Answered[] };

const listsOf = (map: OpenFields | undefined) => Object.entries(map ?? {}).filter(([, f]) => [f].flat().some((one) => one.each)).map(([name]) => name);

const overflows = (map: OpenFields | undefined, pages: Array<Record<string, unknown>>, limit: number) =>
  listsOf(map).some((list) => pages.reduce((n, p) => n + (Array.isArray(p[list]) ? (p[list] as unknown[]).length : 0), 0) > limit);

export class Clock {
  #paused = 0;
  readonly #running = new Set<{ left: number; since: number; timer?: ReturnType<typeof setTimeout>; fire: () => void }>();

  limit(ms: number, fire: () => void): () => void {
    const t: { left: number; since: number; timer?: ReturnType<typeof setTimeout>; fire: () => void } = { left: ms, since: Date.now(), fire };
    this.#running.add(t);
    if (!this.#paused) this.#start(t);
    return () => {
      clearTimeout(t.timer);
      this.#running.delete(t);
    };
  }

  async paused<T>(wait: () => Promise<T>): Promise<T> {
    if (this.#paused++ === 0) for (const t of this.#running) (clearTimeout(t.timer), (t.left -= Date.now() - t.since));
    try {
      return await wait();
    } finally {
      if (--this.#paused === 0) for (const t of this.#running) this.#start(t);
    }
  }

  #start(t: { left: number; since: number; timer?: ReturnType<typeof setTimeout>; fire: () => void }): void {
    t.since = Date.now();
    t.timer = setTimeout(() => (this.#running.delete(t), t.fire()), Math.max(0, t.left));
    t.timer.unref();
  }
}

function argsOf(template: unknown, scope: { input: Record<string, unknown>; before?: Record<string, unknown>; days?: Record<string, Day> }): Record<string, unknown> {
  try {
    return mcpArgs(template, scope);
  } catch (error) {
    if (error instanceof NoValue) throw new CallFailed("missing-value", `The lookup found nothing: ${error.message}.`, { sent: false });
    throw error;
  }
}

function sendNow(aboutToSend: (() => void) | undefined): void {
  try {
    aboutToSend?.();
  } catch (error) {
    if (error instanceof Refusal) throw new CallFailed("refused", error.message, { sent: false });
    throw error;
  }
}

const signedInReason = (code: string) => (code === "mcp needs key" ? "mcp needs sign-in" : code);

function outputOfAnswer(answer: { content?: unknown; structuredContent?: unknown; isError?: unknown }): ToolAnswer["output"] {
  return {
    content: Array.isArray(answer.content) ? answer.content as unknown[] : [],
    ...(answer.structuredContent && typeof answer.structuredContent === "object" ? { structuredContent: answer.structuredContent as Record<string, unknown> } : {}),
    ...(answer.isError === true ? { isError: true as const } : {}),
  };
}

const unansweredFailure = (elicitation: Elicitation, o: { sent: boolean; notDone?: boolean }) =>
  new CallFailed(elicitation.asks ? "mcp asks" : "mcp elicitation", elicitation.unanswered!, o);

function callFailure(error: unknown): CallFailed {
  for (let e: unknown = error, i = 0; e && i < 5; e = (e as { cause?: unknown }).cause, i++) {
    if (e instanceof Stopped) throw e;
    if (e instanceof RateLimited) return new CallFailed("rate-limited", e.message, { sent: e.sent, notDone: e.notDone });
  }
  if (error instanceof McpError) {
    if (NOT_RUN.has(error.code)) return new CallFailed("refused-call", `The server did not run the call (JSON-RPC error ${error.code}).`, { sent: true, notDone: true });
    return new CallFailed(error.code === -32001 ? "timeout" : "server-error", error.code === -32001 ? "The server did not answer the call in time." : `The server answered the call with an error (JSON-RPC error ${error.code}).`, { sent: true });
  }
  if (error instanceof StreamableHTTPError && typeof error.code === "number" && error.code >= 400 && error.code < 500 && error.code !== 408) {
    return new CallFailed("refused-call", `The server refused the call (HTTP ${error.code}).`, { sent: true, notDone: true });
  }
  for (let e: unknown = error, i = 0; e && i < 5; e = (e as { cause?: unknown }).cause, i++) {
    if (e instanceof Refusal && e.coded) {
      const code = String(e.coded.code);
      const is403 = e.coded.code === "mcp server error" && e.coded.status === 403;
      const sent = e instanceof HostRefusal ? e.sent : !SIGN_IN_PROBLEMS.has(code);
      return new CallFailed(code, e.message, { sent, notDone: SIGN_IN_PROBLEMS.has(code) || is403, coded: e.coded });
    }
  }
  return new CallFailed("server-error", "The server's answer to the call was not what MCP says.", { sent: true });
}

export function receiptOf(output: ToolAnswer["output"]): Record<string, unknown> {
  const json = jsonOf(output);
  const fits = (receipt: Record<string, unknown>) => Buffer.byteLength(JSON.stringify(receipt)) <= MAX_RECEIPT;
  const whole = { content: output.content, ...(output.structuredContent ? { structuredContent: output.structuredContent } : {}), ...(json !== undefined ? { json } : {}) };
  if (fits(whole)) return whole;
  const lean = json !== undefined ? { content: output.content.filter((c) => c !== firstText(output.content)), json } : undefined;
  if (lean && fits(lean)) return lean;
  const text = output.content.filter((c): c is { type: "text"; text: string } => (c as { type?: unknown }).type === "text" && typeof (c as { text?: unknown }).text === "string").map((c) => c.text).join("\n");
  let cut = text.slice(0, MAX_RECEIPT / 4);
  while (Buffer.byteLength(JSON.stringify(cut)) > MAX_RECEIPT - 100) cut = cut.slice(0, Math.floor(cut.length * 0.9));
  return { content: [{ type: "text", text: cut }], cut: true };
}

function toolView(r: ToolRow): ToolView {
  const recorded: ToolWords | null = r.recorded === null ? null : JSON.parse(r.recorded);
  const listed: ToolWords | null = r.listed === null ? null : JSON.parse(r.listed);
  const shown = (recorded ?? listed)!;
  const state = r.listed_digest === null ? "removed" : r.digest === null ? "new" : r.listed_digest === r.digest ? "active" : "changed";
  return {
    name: r.name, title: shown.title ?? shown.name, description: shown.description ?? "", input: shown.inputSchema,
    ...(r.digest !== null ? { digest: r.digest } : {}), state, on: r.is_on === 1, mode: r.mode, hints: JSON.parse(r.hints),
    ...((state === "new" || state === "changed") && listed
      ? { listed: { title: listed.title ?? listed.name, description: listed.description ?? "", input: listed.inputSchema, digest: r.listed_digest! } }
      : {}),
  };
}
