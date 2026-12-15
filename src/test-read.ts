import { loadPackageFiles, type LoadedPackage, type PackageFiles } from "@yourcanvas/protocol/format";
import type { TestRead } from "@yourcanvas/protocol/contracts/connection-engine";
import { Refusal } from "./errors.ts";
import { isMcpAccount } from "./mcp-servers.ts";
import { findAccountPackage, isBrowser, isViaMcp, readFor, targetOf, type RunParts, type Target } from "./operations.ts";
import { HIDDEN_PICTURE, runRead } from "./runner/read.ts";
import { givenZone } from "./time-zone.ts";

interface TestReadRequest {
  account?: unknown;
  operation?: unknown;
  draft?: unknown;
  input?: unknown;
  timeZone?: unknown;
}

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;
const MOST_ITEMS_LOOKED_AT = 200;

export function shapeOf(value: unknown): unknown {
  if (value === null || value === undefined) return "nothing";
  if (typeof value === "string") {
    if (value === HIDDEN_PICTURE || /^[0-9a-f]{64}$/.test(value)) return "picture";
    if (ISO_TIME.test(value)) return "time";
    return /^https?:\/\//.test(value) ? `address(${value.length})` : `text(${value.length})`;
  }
  if (typeof value === "number") return "number";
  if (typeof value === "boolean") return "yes-no";
  if (Array.isArray(value)) return listShape(value);
  if (typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shapeOf(v)]));
  return typeof value;
}

function listShape(items: unknown[]): unknown {
  const looked = items.slice(0, MOST_ITEMS_LOOKED_AT);
  if (!looked.every((i) => i !== null && typeof i === "object" && !Array.isArray(i))) {
    return { list: items.length, items: [...new Set(looked.map((i) => JSON.stringify(shapeOf(i))))].map((s) => JSON.parse(s)) };
  }
  const fields = new Map<string, { kinds: Set<string>; lengths: number[]; filled: number; nested?: unknown }>();
  for (const item of looked as Array<Record<string, unknown>>) {
    for (const [name, v] of Object.entries(item)) {
      const f = fields.get(name) ?? { kinds: new Set<string>(), lengths: [], filled: 0 };
      fields.set(name, f);
      const shape = shapeOf(v);
      if (typeof shape === "string") {
        const [, kind = shape, length] = /^([a-z-]+)\((\d+)\)$/.exec(shape) ?? [];
        f.kinds.add(kind);
        if (length !== undefined) f.lengths.push(Number(length));
      } else {
        f.kinds.add(Array.isArray(v) ? "list" : "object");
        f.nested ??= shape;
      }
      if (shape !== "nothing") f.filled++;
    }
  }
  const item = Object.fromEntries([...fields].map(([name, f]) => {
    const lengths = f.lengths.length ? `(${Math.min(...f.lengths)}–${Math.max(...f.lengths)})` : "";
    const line = `${[...f.kinds].join(" or ")}${lengths}, in ${f.filled} of ${looked.length}`;
    return [name, f.nested === undefined ? line : { is: line, first: f.nested }];
  }));
  return { list: items.length, item };
}

function draftTarget(target: { account: Target["account"]; pkg: LoadedPackage }, files: PackageFiles, draft: unknown): Target {
  if (draft === null || typeof draft !== "object" || Array.isArray(draft) || typeof (draft as { id?: unknown }).id !== "string") {
    throw new Refusal(400, "A draft is one read as the source's operations/<id>.json would hold it, with its id.");
  }
  const id = (draft as { id: string }).id;
  const given = new Map(files).set(`operations/${id}.json`, Buffer.from(JSON.stringify(draft), "utf8"));
  let pkg: LoadedPackage;
  try {
    pkg = loadPackageFiles(given);
  } catch (error) {
    throw new Refusal(422, `The draft does not fit the source: ${(error as Error).message}`);
  }
  const operation = (pkg.operations as LoadedPackage["operations"][number][]).find((o) => o.id === id)!;
  return targetOf(target.account, pkg, operation);
}

const whereOf = (detail: string) => {
  const where = /^(Step \d+ \([a-z ]+\)|Before the first step|After the last step)/.exec(detail)?.[1];
  return where ? { detail: where } : {};
};

export async function testReadFor(parts: RunParts & { filesOf(source: string): PackageFiles }, who: string, body: TestReadRequest): Promise<TestRead> {
  const { account, pkg } = findAccountPackage(parts.db, parts.packages, body.account);
  if (isMcpAccount(account)) throw new Refusal(400, "This account is an MCP server, not a source.");
  if ((body.operation === undefined) === (body.draft === undefined)) throw new Refusal(400, "Give operation, one of the source's reads, or draft, a read to try.");
  const input = body.input ?? {};
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Refusal(400, "The input must be an object.");
  let target: Target;
  if (body.draft !== undefined) {
    target = draftTarget({ account, pkg }, parts.filesOf(pkg.source.id), body.draft);
  } else {
    const operation = (pkg.operations as LoadedPackage["operations"][number][]).find((o) => o.id === body.operation);
    if (!operation) throw new Refusal(404, "This account's source has no operation with this id.");
    target = targetOf(account, pkg, operation);
  }
  if (target.operation.manifest.effect !== "read") throw new Refusal(400, "Only a read is tried; an action is never.");
  if (body.draft !== undefined && isBrowser(target) && !isViaMcp(parts.db, target) && target.pkg.source.sockets?.length) {
    const { steps = [], more } = target.operation.manifest;
    if (steps.some((s) => "click" in s || "fill" in s || "reveal" in s) || (more && "next" in more)) {
      throw new Refusal(400, "A draft on a source with its own WebSockets may not click, hover or type on the page: only the source's own reads may.");
    }
  }
  if (!target.operation.validateInput(input)) {
    const e = target.operation.validateInput.errors?.[0];
    throw new Refusal(400, `The input does not fit this read: ${e ? `${e.instancePath || "(top)"} ${e.message}` : "it is not valid"}.`);
  }
  const hidden: { page?: string } = {};
  const result = isBrowser(target) && !isViaMcp(parts.db, target)
    ? await runRead(parts, { who, ...target, input: input as Record<string, unknown>, person: true, hidden })
    : await readFor(parts, who, target, input, "try-out", false, { person: true, timeZone: givenZone(body.timeZone) });
  return {
    outcome: result.outcome,
    ...(result.outcome === "failed" ? { reason: result.reason, ...whereOf(result.detail) } : { output: shapeOf(result.output) as Record<string, unknown>, ...(result.end === undefined ? {} : { end: result.end }) }),
    ...(hidden.page === undefined ? {} : { page: hidden.page }),
    ...(result.unlisted ? { unlisted: result.unlisted } : {}),
  };
}
