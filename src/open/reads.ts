import { setTimeout as sleep } from "node:timers/promises";
import { READ_INTERVAL_MS, secretNames } from "../accounts.ts";
import { Refusal } from "../errors.ts";
import { address, days, fillAddress, MCP_DAYS_AHEAD, type Day } from "@yourcanvas/protocol/format/templates";
import type { OpenTarget } from "../operations.ts";
import { Stopped } from "../runner/profiles.ts";
import type { ReadReason, ReadResult } from "../runner/read.ts";
import { addLog, type Store } from "../store.ts";
import { OpenCache } from "./cache.ts";
import type { Fetcher } from "./child.ts";
import { NoValue, pick } from "@yourcanvas/protocol/format/pick";
import type { OpenFields } from "@yourcanvas/protocol/format/types";
import { listLimit } from "./values.ts";
import { hasPictures, Pictures, withPictures } from "../pictures.ts";

export const MIN_REFETCH_MS = 15 * 60_000;

interface OpenReadsOptions {
  db: Store;
  fetcher: Fetcher;
  now?: () => number;
  timeZone: string;
}

function connectionOrigins(origins: string[], settings: Record<string, unknown>): string[] {
  return origins.map((o) => new URL(fillAddress(o, { settings })).origin);
}

export const originsOnly = (detail: string): string =>
  detail.replace(/\bhttps?:\/\/\S*[^\s.,;:!?)]/g, (address) => URL.parse(address)?.origin ?? "an address");

export class OpenReads {
  readonly #o: OpenReadsOptions;
  readonly #cache: OpenCache;
  readonly #pictures: Pictures;
  readonly #paced = new Map<string, { last?: number; queue: Promise<unknown> }>();

  constructor(options: OpenReadsOptions) {
    this.#o = options;
    this.#cache = new OpenCache(options.db, options.now);
    this.#pictures = new Pictures(options.db, options.now);
  }

  today(timeZone = this.#o.timeZone): Record<string, Day> {
    return days((this.#o.now ?? Date.now)(), timeZone, MCP_DAYS_AHEAD);
  }

  async read(who: string, { account, pkg, operation }: OpenTarget, input: Record<string, unknown>, person = false, timeZone = this.#o.timeZone, signal?: AbortSignal): Promise<ReadResult> {
    if (!operation.validateInput(input)) throw new Refusal(400, "The input does not fit this operation.");
    const log = (detail: Record<string, string>) =>
      addLog(this.#o.db, who, "read", { account: account.id, source: pkg.source.id, operation: operation.id, digest: operation.digest, ...detail });
    if (signal?.aborted) {
      log({ outcome: "stopped" });
      throw new Stopped();
    }
    const [fetch, extract] = operation.manifest.steps;
    const scope = { input, settings: account.settings };
    const origins = connectionOrigins(pkg.source.operationOrigins, account.settings);
    const zone = fetch.timeZone ?? timeZone;
    let url: string;
    let today: ReturnType<typeof days>;
    try {
      today = days((this.#o.now ?? Date.now)(), zone);
      url = address({ goto: fetch.fetch, query: fetch.query }, { ...scope, days: today }, origins);
    } catch (error) {
      throw new Refusal(400, `The address cannot be made from this input: ${(error as Error).message}.`);
    }
    const secret = secretNames(account, pkg.source).length > 0;
    const failed = (reason: ReadReason, detail: string): ReadResult => {
      log({ outcome: "failed", reason });
      return { outcome: "failed", reason, detail: secret ? originsOnly(detail) : detail };
    };
    const contact = pkg.source.contact ? { contact: pkg.source.contact } : {};
    const window = { today: today["0"]!.date, timeZone: zone };
    const ask = (body: "json" | "feed" | "page" | "ics", at: string) => {
      const work = this.#cache.get(
        `${pkg.source.id}\n${body}\n${body === "ics" ? `${window.today}\n${window.timeZone}\n` : ""}${at}`,
        { url: at, origins, body, ...(body === "ics" ? { window } : {}), ...contact }, this.#o.fetcher, {
        connection: account.id,
        before: () => this.#turn(account.id, pkg.source.pacing?.minIntervalMs ?? READ_INTERVAL_MS, person, signal),
        unstatedMs: pkg.source.pacing?.minRefetchMs ?? MIN_REFETCH_MS,
      });
      return abortable(work, signal);
    };
    let got;
    try {
      got = await ask(fetch.body, url);
      if (got.ok && fetch.body === "page") {
        const feed = (got.doc as { feed?: unknown } | null)?.feed;
        got = typeof feed === "string" ? await ask("feed", feed) : { ok: false as const, reason: "not-data" as const, detail: "The page names no feed." };
      }
    } catch (error) {
      log({ outcome: signal?.aborted ? "stopped" : "error" });
      throw error;
    }
    if (signal?.aborted) {
      log({ outcome: "stopped" });
      throw new Stopped();
    }
    if (!got.ok) return failed(got.reason, got.detail);
    let output: Record<string, unknown>;
    try {
      output = pick(extract.extract, got.doc, secret ? new URL(got.url).origin : got.url, listLimit(operation.manifest, scope));
    } catch (error) {
      if (error instanceof NoValue) return failed("missing-value", `extract ${extract.as}: ${error.message}.`);
      throw error;
    }
    if (!operation.validateOutput(output)) {
      const e = operation.validateOutput.errors?.[0];
      return failed("missing-value", `The result does not fit the operation's output: ${e ? `${e.instancePath || "(top)"} ${e.message}` : "it is missing"}.`);
    }
    if (hasPictures(extract.extract)) {
      const from = [...origins, ...(pkg.source.pictureOrigins ?? [])];
      try {
        output = await abortable(this.#withPictures(account.id, output, extract.extract, from, listLimit(operation.manifest, scope), pkg.source.contact), signal);
      } catch (error) {
        log({ outcome: signal?.aborted ? "stopped" : "error" });
        throw error;
      }
    }
    if (signal?.aborted) {
      log({ outcome: "stopped" });
      throw new Stopped();
    }
    log({ outcome: "verified" });
    return { outcome: "verified", output };
  }

  pictures(account: string, output: Record<string, unknown>, fields: OpenFields, origins: string[], rows: number): Promise<Record<string, unknown>> {
    return this.#withPictures(account, output, fields, origins, rows);
  }

  #withPictures(connection: string, output: Record<string, unknown>, fields: OpenFields, origins: string[], rows: number, contact?: string): Promise<Record<string, unknown>> {
    const known = (address: string) => this.#pictures.remembered(connection, address);
    const at = (this.#o.now ?? Date.now)();
    return withPictures(output, fields, (address, order) => this.#picture(connection, address, at - order, origins, contact), { rows, known });
  }

  async #picture(connection: string, address: string, usedAt: number, origins: string[], contact?: string): Promise<string | null> {
    const got = await this.#o.fetcher({ url: address, origins, body: "picture", ...(contact ? { contact } : {}) });
    if (!got.ok || got.status !== 200 || typeof got.doc !== "string") return null;
    const id = this.#pictures.keep(connection, Buffer.from(got.doc, "base64"), usedAt);
    if (id) this.#pictures.remember(connection, address, id);
    return id;
  }

  turn(connection: string, minIntervalMs: number, person: boolean, signal?: AbortSignal): Promise<void> {
    return this.#turn(connection, minIntervalMs, person, signal);
  }

  #turn(connection: string, minIntervalMs: number, person: boolean, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(new Stopped());
    let paced = this.#paced.get(connection);
    if (!paced) this.#paced.set(connection, (paced = { queue: Promise.resolve() }));
    const own = paced;
    if (person) {
      own.last = Date.now();
      return Promise.resolve();
    }
    const turn = own.queue.then(async () => {
      if (signal?.aborted) throw new Stopped();
      for (let wait = 0; own.last !== undefined && (wait = own.last + minIntervalMs - Date.now()) > 0;) {
        await sleep(wait, undefined, { signal }).catch(() => {});
        if (signal?.aborted) throw new Stopped();
      }
      own.last = Date.now();
    });
    own.queue = turn.catch(() => {});
    return abortable(turn, signal);
  }
}

function abortable<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) {
    work.catch(() => {});
    return Promise.reject(new Stopped());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Stopped());
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => (signal.removeEventListener("abort", onAbort), resolve(value)),
      (error) => (signal.removeEventListener("abort", onAbort), reject(error)),
    );
  });
}
