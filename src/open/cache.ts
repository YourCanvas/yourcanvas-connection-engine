import type { Store } from "../store.ts";
import type { FetchAnswer, FetchRequest, KeptHeaders } from "./fetcher.ts";

export const MAX_ENTRIES = 256;
const MAX_CACHED_BYTES = 32 * 1024 * 1024;
export const MAX_STALE_MS = 7 * 24 * 3_600_000;
export const MAX_RETRY_AFTER_MS = 24 * 3_600_000;

interface Row {
  doc: string;
  url: string;
  headers: string;
  fresh_until: number;
}

type Cached = { ok: true; doc: unknown; url: string; fromCache: boolean } | Extract<FetchAnswer, { ok: false }>;

interface CacheAsk {
  connection: string;
  before?: () => Promise<void>;
  unstatedMs?: number;
}

export function freshUntil(headers: KeptHeaders, now: number, unstatedMs = 0): number | undefined {
  const directives = new Map((headers.cacheControl ?? "").split(",").map((d) => {
    const [name = "", value] = d.trim().toLowerCase().split("=");
    return [name, value?.replace(/^"|"$/g, "")] as const;
  }));
  if (directives.has("no-store")) return undefined;
  if (directives.has("no-cache")) return now;
  const age = Math.max(0, Number(headers.age) || 0) * 1000;
  const maxAge = directives.get("max-age");
  if (maxAge !== undefined && /^\d+$/.test(maxAge)) return now + Number(maxAge) * 1000 - age;
  if (headers.expires !== undefined) {
    // An HTTP date has a time of day; anything else ("0", "-1") means already expired.
    const expires = /\d{2}:\d{2}:\d{2}/.test(headers.expires) ? Date.parse(headers.expires) : NaN;
    if (!Number.isFinite(expires)) return now;
    const date = Date.parse(headers.date ?? "");
    return now + expires - (Number.isFinite(date) ? date : now) - age;
  }
  return now + unstatedMs;
}

export class OpenCache {
  readonly #db: Store;
  readonly #asking = new Map<string, Promise<Cached>>();
  readonly #notBefore = new Map<string, number>();
  readonly #now: () => number;

  constructor(db: Store, now: () => number = Date.now) {
    this.#db = db;
    this.#now = now;
  }

  get(key: string, request: FetchRequest, fetch: (request: FetchRequest) => Promise<FetchAnswer>, ask: CacheAsk): Promise<Cached> {
    const row = this.#db.prepare("select doc, url, headers, fresh_until from open_cache where key = ?").get(key) as Row | undefined;
    if (row && this.#now() < row.fresh_until) {
      this.#used(key, ask.connection);
      return Promise.resolve({ ok: true, doc: JSON.parse(row.doc), url: row.url, fromCache: true });
    }
    const asking = this.#asking.get(key);
    if (asking) return asking.then((answer) => (answer.ok && this.#used(key, ask.connection), answer));
    const origin = URL.parse(request.url)?.origin ?? request.url;
    const held = this.#held(origin);
    if (held) return Promise.resolve(held);
    const kept = row && { doc: row.doc, url: row.url, headers: JSON.parse(row.headers) as KeptHeaders };
    const answer = (async (): Promise<Cached> => {
      await ask.before?.();
      const held = this.#held(origin);
      if (held) return held;
      const conditional = { ...request, ...(kept?.headers.etag ? { ifNoneMatch: kept.headers.etag } : {}), ...(kept?.headers.lastModified ? { ifModifiedSince: kept.headers.lastModified } : {}) };
      const got = await fetch(conditional);
      if (!got.ok) {
        const until = got.retryAfterMs && this.#now() + Math.min(got.retryAfterMs, MAX_RETRY_AFTER_MS);
        if (until && until > (this.#notBefore.get(origin) ?? 0)) this.#notBefore.set(origin, until);
        return got;
      }
      if (got.status === 304) {
        if (!kept) return { ok: false, reason: "service-error", detail: "The service said nothing changed, but the engine had nothing kept." };
        // The kept Age goes: a 304 is a new answer, as old as it says.
        const { age: _, ...before } = kept.headers;
        const headers = { ...before, ...got.headers };
        this.#store(key, ask.connection, kept.doc, kept.url, headers, freshUntil(headers, this.#now(), ask.unstatedMs));
        return { ok: true, doc: JSON.parse(kept.doc), url: kept.url, fromCache: true };
      }
      this.#store(key, ask.connection, JSON.stringify(got.doc), got.url, got.headers, freshUntil(got.headers, this.#now(), ask.unstatedMs));
      return { ok: true, doc: got.doc, url: got.url, fromCache: false };
    })().finally(() => this.#asking.delete(key));
    this.#asking.set(key, answer);
    return answer;
  }

  #held(origin: string): Extract<Cached, { ok: false }> | undefined {
    const wait = (this.#notBefore.get(origin) ?? 0) - this.#now();
    if (wait <= 0) {
      this.#notBefore.delete(origin);
      return undefined;
    }
    const minutes = Math.ceil(wait / 60_000);
    return { ok: false, reason: "service-error", detail: `The service asked the engine to wait; it asks again in ${minutes} minute${minutes === 1 ? "" : "s"}.` };
  }

  #used(key: string, connection: string) {
    this.#db.prepare(`insert into open_cache_users (key, account) select ?, ? where exists (select 1 from open_cache where key = ?)
                      and exists (select 1 from accounts where id = ?) on conflict do nothing`)
      .run(key, connection, key, connection);
  }

  #store(key: string, connection: string, doc: string, url: string, headers: KeptHeaders, freshUntil: number | undefined) {
    const now = this.#now();
    const bytes = Buffer.byteLength(doc);
    this.#db.exec("begin immediate");
    try {
      if (this.#db.prepare("select 1 from accounts where id = ?").get(connection)) {
        this.#db.prepare("delete from open_cache where key = ?").run(key);
        if (freshUntil !== undefined && bytes <= MAX_CACHED_BYTES) {
          this.#db.prepare("insert into open_cache (key, doc, url, headers, bytes, fresh_until, stored_at) values (?, ?, ?, ?, ?, ?, ?)")
            .run(key, doc, url, JSON.stringify(headers), bytes, freshUntil, now);
          this.#used(key, connection);
        }
      }
      this.#db.prepare("delete from open_cache where fresh_until < ?").run(now - MAX_STALE_MS);
      this.#db.prepare(`delete from open_cache where key not in (
        select key from (select key, sum(bytes) over (order by stored_at desc, rowid desc) as total,
          row_number() over (order by stored_at desc, rowid desc) as n from open_cache)
        where n <= ? and total <= ?)`).run(MAX_ENTRIES, MAX_CACHED_BYTES);
      this.#db.prepare("delete from open_cache_users where key not in (select key from open_cache)").run();
      this.#db.exec("commit");
    } catch (error) {
      this.#db.exec("rollback");
      throw error;
    }
  }
}
