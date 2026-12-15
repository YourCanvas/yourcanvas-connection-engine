import type { RequestEntry } from "@yourcanvas/protocol/format/types";

const MAX_JSON_BODY = 1024 * 1024;

/**
 * Null when a segment cannot be decoded or decodes to something with a slash, which a server may read as two segments.
 */
function segments(pathname: string): string[] | null {
  const out: string[] = [];
  for (const raw of pathname.split("/")) {
    if (!raw) continue;
    let segment: string;
    try {
      segment = decodeURIComponent(raw);
    } catch {
      return null;
    }
    if (segment.includes("/")) return null;
    out.push(segment);
  }
  return out;
}

function parseJsonObject(body: string | null | undefined): Record<string, unknown> | null {
  if (typeof body !== "string" || !body || body.length > MAX_JSON_BODY) return null;
  try {
    const parsed: unknown = JSON.parse(body);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function matches(entry: RequestEntry, method: string, url: URL, path: string[], parsedBody: () => Record<string, unknown> | null): boolean {
  if (entry.method.toUpperCase() !== method || new URL(entry.origin).origin !== url.origin) return false;
  const pattern = segments(new URL(entry.path, url.origin).pathname);
  if (!pattern || pattern.length !== path.length) return false;
  if (!pattern.every((p, i) => p === "*" || p === path[i])) return false;
  if (!Object.entries(entry.query ?? {}).every(([key, value]) => {
    const given = url.searchParams.getAll(key);
    return given.length > 0 && given.every((v) => v === value);
  })) return false;
  if (!entry.json) return true;
  const fields = Object.entries(entry.json);
  if (!fields.length) return false;
  const obj = parsedBody();
  if (!obj) return false;
  return fields.every(([key, value]) => Object.hasOwn(obj, key) && typeof obj[key] === "string" && obj[key] === value);
}

export function listedRequest(list: readonly RequestEntry[], method: string, address: string, body?: string | null): boolean {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return false;
  }
  const path = segments(url.pathname);
  if (!path) return false;
  const upper = method.toUpperCase();
  let cached: Record<string, unknown> | null | undefined;
  const parsedBody = () => (cached === undefined ? (cached = parseJsonObject(body)) : cached);
  return list.some((entry) => matches(entry, upper, url, path, parsedBody));
}
