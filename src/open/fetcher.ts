import dns from "node:dns/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import tls from "node:tls";
import { asIPv4, notInternet, v6Bytes } from "@yourcanvas/protocol/not-internet";
import { NotAFeed, readFeed } from "./feed.ts";
import { NotACalendar, readCalendar, type Window } from "./ics.ts";
import { VERSION } from "../version.ts";
import { MAX_PICTURE_BYTES } from "../pictures.ts";

export interface FetchRequest {
  url: string;
  origins: string[];
  body: "json" | "feed" | "picture" | "page" | "ics";
  window?: Window;
  contact?: string;
  maxBytes?: number;
  ifNoneMatch?: string;
  ifModifiedSince?: string;
}

const FETCH_REASONS = ["outside-origins", "moved", "refused-address", "too-many-redirects", "too-large", "too-slow", "unreachable", "service-error", "not-data"] as const;
export type FetchReason = (typeof FETCH_REASONS)[number];

export interface KeptHeaders {
  date?: string;
  age?: string;
  expires?: string;
  cacheControl?: string;
  lastModified?: string;
  etag?: string;
}

export type FetchAnswer =
  | { ok: true; status: 200; url: string; headers: KeptHeaders; doc: unknown; bytes: number }
  | { ok: true; status: 304; url: string; headers: KeptHeaders }
  | { ok: false; reason: FetchReason; detail: string; retryAfterMs?: number };

export interface FetchOptions {
  lookup?: (host: string) => Promise<string[]>;
  connectTo?: (address: string, port: number) => { host: string; port: number };
  ca?: string;
  maxBytes?: number;
  timeoutMs?: number;
}

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_ICS_BYTES = 8 * 1024 * 1024;
export const TIMEOUT_MS = 15_000;
export const MAX_REDIRECTS = 3;

export const userAgent = (contact?: string) => `yourcanvas-connection-engine/${VERSION}${contact ? ` (${contact})` : ""}`;

export function onInternet(ip: string, own = ownAddresses()): boolean {
  if (notInternet(ip)) return false;
  const v4 = asIPv4(ip) ?? (net.isIPv4(ip) ? ip : undefined);
  if (v4) return !own.has(v4);
  const bytes = v6Bytes(ip);
  if (!bytes) return false;
  const canonical = Array.from({ length: 8 }, (_, i) => ((bytes[2 * i]! << 8) | bytes[2 * i + 1]!).toString(16)).join(":");
  return !own.has(canonical) && !own.has(ip.toLowerCase());
}

function ownAddresses(): Set<string> {
  const own = new Set<string>();
  for (const i of Object.values(os.networkInterfaces()).flat()) if (i) own.add(i.address.toLowerCase().replace(/%.*$/, ""));
  return own;
}

const systemLookup = async (host: string) => (await dns.lookup(host, { all: true, order: "ipv4first" })).map((a) => a.address);

class Failed extends Error {
  readonly reason: FetchReason;
  constructor(reason: FetchReason, detail: string) {
    super(detail);
    this.reason = reason;
  }
}

export const RATE_LIMITED_MS = 60_000;

export function retryAfterMs(status: number, headers: http.IncomingHttpHeaders, now = Date.now()): number | undefined {
  const value = headers["retry-after"]?.trim();
  if ((status !== 429 && status !== 503) || !value) return undefined;
  if (/^\d+$/.test(value)) return Number(value) * 1000 || undefined;
  const at = /\d{2}:\d{2}:\d{2}/.test(value) ? Date.parse(value) : NaN;
  const date = Date.parse(headers.date ?? "");
  const wait = at - (Number.isFinite(date) ? date : now);
  return wait > 0 ? wait : undefined;
}

async function checkedAddress(host: string, lookup: (host: string) => Promise<string[]>): Promise<string> {
  let addresses: string[];
  try {
    addresses = net.isIP(host) ? [host] : await lookup(host);
  } catch {
    throw new Failed("unreachable", `The name ${host} could not be found.`);
  }
  if (!addresses.length) throw new Failed("unreachable", `The name ${host} could not be found.`);
  const own = ownAddresses();
  if (!addresses.every((a) => onInternet(a, own))) {
    throw new Failed("refused-address", `${host} leads to an address that is not on the internet (a home network, or this machine), which the engine never asks.`);
  }
  return addresses.find((a) => net.isIPv4(a)) ?? addresses[0]!;
}

interface Hop {
  status: number;
  headers: http.IncomingHttpHeaders;
  body?: Buffer;
}

export function feedLinkIn(html: string, base: string): string | undefined {
  for (const [tag] of html.matchAll(/<link\b[^>]*>/gi)) {
    const attrs = new Map([...tag.matchAll(/([^\s=\/<>"']+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g)]
      .map((m) => [m[1]!.toLowerCase(), unescapeAttribute(m[2] ?? m[3] ?? m[4] ?? "")] as const));
    const rel = (attrs.get("rel") ?? "").toLowerCase().split(/\s+/);
    const type = (attrs.get("type") ?? "").trim().toLowerCase();
    if (!rel.includes("alternate") || !["application/rss+xml", "application/atom+xml"].includes(type)) continue;
    const given = attrs.get("href")?.trim();
    if (!given) continue;
    const href = URL.parse(given, base);
    if (href) return href.href;
  }
  return undefined;
}

const unescapeAttribute = (value: string) => value.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|(amp|quot|apos|lt|gt));/gi, (whole, dec, hex, name) => {
  if (name) return ({ amp: "&", quot: '"', apos: "'", lt: "<", gt: ">" } as Record<string, string>)[name.toLowerCase()]!;
  const code = dec ? Number(dec) : parseInt(hex, 16);
  return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
});

function getOnce(url: URL, address: string, headers: Record<string, string>, options: Required<Pick<FetchOptions, "maxBytes">> & FetchOptions & { until?: (text: string) => boolean }, signal: AbortSignal): Promise<Hop> {
  return new Promise((resolve, reject) => {
    const port = Number(url.port || 443);
    const to = options.connectTo?.(address, port) ?? { host: address, port };
    const name = url.hostname.replace(/^\[|\]$/g, "");
    const socket = tls.connect({
      host: to.host, port: to.port, ALPNProtocols: ["http/1.1"], ...(net.isIP(name) ? {} : { servername: name }),
      ...(options.ca ? { ca: options.ca } : {}),
      checkServerIdentity: (_, cert) => tls.checkServerIdentity(name, cert),
    });
    // No agent: with one (also `agent: false`) Node ignores createConnection, resolves the name itself and connects
    // where it likes. The request goes over exactly the socket above, to the checked address, or not at all.
    const req = http.request({
      createConnection: () => socket, method: "GET", host: name, port, path: `${url.pathname}${url.search}`, headers: { host: url.host, ...headers },
    });
    req.on("socket", (used) => {
      if (used !== socket) req.destroy(new Failed("unreachable", "The engine's fetcher would not connect to the checked address."));
    });
    const abort = () => {
      req.destroy();
      socket.destroy();
    };
    signal.addEventListener("abort", abort, { once: true });
    const done = () => signal.removeEventListener("abort", abort);
    req.on("error", (error) => {
      done();
      reject(signal.aborted ? new Failed("too-slow", "The service took too long to answer.") : error instanceof Failed ? error : new Failed("unreachable", `${url.host} could not be reached safely (${(error as NodeJS.ErrnoException).code ?? "no connection"}).`));
    });
    req.on("response", (res) => {
      const status = res.statusCode ?? 0;
      if (status !== 200) {
        done();
        resolve({ status, headers: res.headers });
        res.destroy();
        socket.destroy();
        return;
      }
      const length = Number(res.headers["content-length"]);
      const tooLarge = () => options.until
        ? new Failed("not-data", `The page names no feed in its first ${Math.round(options.maxBytes / 1024)} kB.`)
        : new Failed("too-large", `The answer is larger than ${Math.round(options.maxBytes / 1024)} kB, the most the engine reads.`);
      if (length > options.maxBytes && !options.until) return req.destroy(tooLarge());
      const chunks: Buffer[] = [];
      let size = 0;
      let text = "";
      const decoder = new TextDecoder("utf-8");
      res.on("data", (chunk: Buffer) => {
        if (size > options.maxBytes) return;
        const room = options.maxBytes - size;
        size += chunk.length;
        chunks.push(chunk.subarray(0, Math.max(0, room)));
        if (options.until) {
          text = text.slice(-8192) + decoder.decode(chunk.subarray(0, Math.max(0, room)), { stream: true });
          if (options.until(text)) {
            done();
            resolve({ status, headers: res.headers, body: Buffer.from(text, "utf8") });
            res.destroy();
            socket.destroy();
            return;
          }
        }
        if (size > options.maxBytes) return req.destroy(tooLarge());
      });
      res.on("end", () => (done(), socket.destroy(), resolve({ status, headers: res.headers, body: Buffer.concat(chunks) })));
      res.on("error", (error) => req.destroy(error));
    });
    req.end();
  });
}

const kept = (h: http.IncomingHttpHeaders): KeptHeaders => {
  const one = (name: string) => {
    const v = h[name];
    return typeof v === "string" ? v : Array.isArray(v) ? v.join(", ") : undefined;
  };
  const out: KeptHeaders = { date: one("date"), age: one("age"), expires: one("expires"), cacheControl: one("cache-control"), lastModified: one("last-modified"), etag: one("etag") };
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v !== undefined)) as KeptHeaders;
};

function dataOf(body: Buffer, kind: FetchRequest["body"], url: string, window?: Window): unknown {
  if (kind === "picture") return body.toString("base64");
  if (kind === "ics") {
    try {
      return readCalendar(body, window ?? { today: new Date().toISOString().slice(0, 10), timeZone: "UTC" });
    } catch (error) {
      if (error instanceof NotACalendar) throw new Failed("not-data", error.message);
      throw error;
    }
  }
  if (kind === "page") {
    const feed = feedLinkIn(body.toString("utf8"), url);
    if (!feed) throw new Failed("not-data", "The page names no feed.");
    return { feed };
  }
  if (kind === "feed") {
    try {
      return readFeed(body, url);
    } catch (error) {
      if (error instanceof NotAFeed) throw new Failed("not-data", error.message);
      throw error;
    }
  }
  try {
    return JSON.parse(body.toString("utf8"));
  } catch {
    throw new Failed("not-data", "The service's answer is not JSON.");
  }
}

const ACCEPT = {
  json: "application/json", feed: "application/rss+xml, application/atom+xml, application/xml;q=0.9, text/xml;q=0.8", picture: "image/png, image/jpeg, image/webp, image/gif",
  page: "text/html, application/xhtml+xml;q=0.9", ics: "text/calendar, text/plain;q=0.5",
};

export async function fetchOpen(request: FetchRequest, options: FetchOptions = {}): Promise<FetchAnswer> {
  const most = request.body === "picture" ? MAX_PICTURE_BYTES : request.body === "ics" ? MAX_ICS_BYTES : MAX_BYTES;
  const settings = { ...options, maxBytes: Math.min(options.maxBytes ?? most, request.maxBytes ?? most, most) };
  const lookup = options.lookup ?? systemLookup;
  const signal = AbortSignal.timeout(options.timeoutMs ?? TIMEOUT_MS);
  const allowed = new Set(request.origins);
  const headers: Record<string, string> = {
    "user-agent": userAgent(request.contact), accept: ACCEPT[request.body], "accept-encoding": "identity", connection: "close",
    ...(request.ifNoneMatch ? { "if-none-match": request.ifNoneMatch } : {}),
    ...(request.ifModifiedSince ? { "if-modified-since": request.ifModifiedSince } : {}),
  };
  try {
    let url = URL.parse(request.url);
    for (let hop = 0; ; hop++) {
      if (!url || url.protocol !== "https:") throw new Failed("outside-origins", "The engine fetches only https addresses.");
      if (url.username || url.password) throw new Failed("outside-origins", "The engine never sends a user name or password.");
      if (!allowed.has(url.origin)) {
        throw hop === 0
          ? new Failed("outside-origins", `${url.origin} is not one of this source's addresses.`)
          : new Failed("moved", `The service sends this address on to ${url.href}, which is not one of this source's addresses. Approve that address to read it.`);
      }
      const address = await Promise.race([checkedAddress(url.hostname.replace(/^\[|\]$/g, ""), lookup), aborted(signal)]);
      const base = url.href;
      const answer = await getOnce(url, address, headers, request.body === "page" ? { ...settings, until: (text) => feedLinkIn(text, base) !== undefined } : settings, signal);
      if ([301, 302, 303, 307, 308].includes(answer.status)) {
        const location = answer.headers.location;
        if (typeof location !== "string") throw new Failed("service-error", `The service answered ${answer.status} without saying where to.`);
        if (hop === MAX_REDIRECTS) throw new Failed("too-many-redirects", `The service sent the engine on more than ${MAX_REDIRECTS} times.`);
        url = URL.parse(location, url);
        continue;
      }
      if (answer.status === 304 && (request.ifNoneMatch || request.ifModifiedSince)) {
        return { ok: true, status: 304, url: url.href, headers: kept(answer.headers) };
      }
      if (answer.status !== 200) {
        const wait = retryAfterMs(answer.status, answer.headers);
        return { ok: false, reason: "service-error", detail: `The service answered ${answer.status}.`, ...(wait ? { retryAfterMs: wait } : {}) };
      }
      const keptHeaders = request.body === "page" ? {} : kept(answer.headers);
      return { ok: true, status: 200, url: url.href, headers: keptHeaders, doc: dataOf(answer.body!, request.body, url.href, request.window), bytes: answer.body!.length };
    }
  } catch (error) {
    if (error instanceof Failed) return { ok: false, reason: error.reason, detail: error.message };
    if (signal.aborted) return { ok: false, reason: "too-slow", detail: "The service took too long to answer." };
    return { ok: false, reason: "unreachable", detail: "The service could not be reached." };
  }
}

const aborted = (signal: AbortSignal) => new Promise<never>((_, reject) => {
  const fail = () => reject(new Failed("too-slow", "The service took too long to answer."));
  if (signal.aborted) fail();
  else signal.addEventListener("abort", fail, { once: true });
});

export function checkedAnswer(value: unknown): FetchAnswer {
  const a = value as Record<string, unknown> | null;
  const text = (v: unknown, max: number) => typeof v === "string" && v.length <= max;
  const headers = (h: unknown): h is KeptHeaders =>
    !!h && typeof h === "object" && !Array.isArray(h) &&
    Object.entries(h).every(([k, v]) => ["date", "age", "expires", "cacheControl", "lastModified", "etag"].includes(k) && text(v, 1000));
  if (a && a.ok === true && (a.status === 200 || a.status === 304) && text(a.url, 4000) && headers(a.headers)) {
    if (a.status === 304) return { ok: true, status: 304, url: a.url as string, headers: a.headers as KeptHeaders };
    if (Object.hasOwn(a, "doc") && Number.isSafeInteger(a.bytes) && (a.bytes as number) >= 0) {
      return { ok: true, status: 200, url: a.url as string, headers: a.headers as KeptHeaders, doc: a.doc, bytes: a.bytes as number };
    }
  }
  const wait = a?.retryAfterMs;
  if (a && a.ok === false && FETCH_REASONS.includes(a.reason as FetchReason) && text(a.detail, 1000) && (wait === undefined || (typeof wait === "number" && wait > 0 && Number.isFinite(wait)))) {
    return { ok: false, reason: a.reason as FetchReason, detail: a.detail as string, ...(wait === undefined ? {} : { retryAfterMs: wait }) };
  }
  return { ok: false, reason: "unreachable", detail: "The engine's fetcher gave an answer it does not take." };
}
