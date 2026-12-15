import type { Coded } from "@yourcanvas/protocol/codes";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setImmediate as turn } from "node:timers/promises";
import { BUNDLE_FILE, BUNDLE_FORMAT, BundleNewer, BundleRefused, checkPackages, GALLERY_KEYS, MAX_BUNDLE_BYTES, parseBundle, SIGNATURE_FILE, signerOf, SOURCE_FORMAT, trustedKeys, withdrawalsIn, type Bundle, type CheckedBundle, type Restored, type Withdrawn } from "@yourcanvas/protocol/bundle";
import { loadPackageFiles } from "@yourcanvas/protocol/format";
import type { Catalogue, CatalogueOrigin } from "./sources.ts";
import { Refusal } from "./errors.ts";
import { atLeastMinimum } from "./gallery-minimum.ts";
import { addLog, type Store } from "./store.ts";

export { GALLERY_KEYS };

export const MAX_AGE_MS = 30 * 24 * 60 * 60_000;

const DAILY_MS = 24 * 60 * 60_000;
const CARRIED_FILE = "carried.json";
const NOT_YET: Coded = { code: "catalogue unreachable", first: true };

interface Accepted {
  serial: number;
  sha256: string;
  signer: string | null;
  made_at: string;
  withdrawn: string;
  refreshed_at: string;
}

interface Opened { bundle: Bundle; sha256: string; signer: string; last: Accepted | undefined; withdrew: boolean }

const acceptedRow = (db: Store) => db.prepare("select * from gallery_bundle where one = 1").get() as Accepted | undefined;

const floorOf = (db: Store, signer: string) => (db.prepare("select serial from gallery_floors where signer = ?").get(signer) as { serial: number } | undefined)?.serial;

const signersOf = (db: Store) => (db.prepare("select signer from gallery_floors").all() as Array<{ signer: string }>).map((row) => row.signer);

const WORDS_KEY = "gallery words";

type Word = { reason: string; serial: number } | { restored: string; serial: number };

function wordsAll(db: Store): Map<string, Record<string, Word>> {
  const row = db.prepare("select value from engine where key = ?").get(WORDS_KEY) as { value: string } | undefined;
  return new Map(Object.entries(row ? (JSON.parse(row.value) as Record<string, Record<string, Word>>) : {}));
}

const keepAll = (db: Store, all: Map<string, Record<string, Word>>) =>
  db.prepare("insert into engine (key, value) values (?, ?) on conflict (key) do update set value = excluded.value").run(WORDS_KEY, JSON.stringify(Object.fromEntries(all)));

function withdrawnAll(db: Store): Map<string, string> {
  const active = acceptedRow(db)?.signer ?? undefined;
  const out = new Map<string, string>();
  for (const [source, byKey] of wordsAll(db)) {
    const word = (active !== undefined ? byKey[active] : undefined) ?? Object.values(byKey).find((w) => "reason" in w);
    if (word && "reason" in word) out.set(source, word.reason);
  }
  return out;
}

function withdrawnSince(db: Store, before: ReadonlyMap<string, string>): { withdrawn: Withdrawn[]; restored: Restored[] } {
  const now = withdrawnAll(db);
  const words = wordsAll(db);
  const active = acceptedRow(db)?.signer ?? "";
  return {
    withdrawn: [...now].filter(([source, reason]) => before.get(source) !== reason).map(([source, reason]) => ({ source, reason })),
    restored: [...before.keys()].filter((source) => !now.has(source)).map((source) => {
      const word = words.get(source)?.[active];
      return { source, reason: word && "restored" in word ? word.restored : "" };
    }),
  };
}

function keepWithdrawn(db: Store, bytes: Buffer, key: string): void {
  const { serial = 0, withdrawn, restored } = withdrawalsIn(bytes);
  const all = wordsAll(db);
  const say = (source: string, word: Word) => {
    const byKey = all.get(source) ?? {};
    if ((byKey[key]?.serial ?? -1) < serial) all.set(source, { ...byKey, [key]: word });
  };
  for (const { source, reason } of withdrawn) say(source, { reason, serial });
  for (const { source, reason } of restored) say(source, { restored: reason, serial });
  keepAll(db, all);
}

function lapseWithdrawn(db: Store, keys: readonly string[], log: (line: string) => void): void {
  const before = withdrawnAll(db);
  const all = wordsAll(db);
  let lapsed = false;
  for (const [source, byKey] of all) {
    const still = Object.fromEntries(Object.entries(byKey).filter(([key]) => keys.includes(key)));
    if (Object.keys(still).length === Object.keys(byKey).length) continue;
    lapsed = true;
    if (Object.keys(still).length) all.set(source, still);
    else all.delete(source);
  }
  if (!lapsed) return;
  keepAll(db, all);
  for (const { source } of withdrawnSince(db, before).restored) log(`The withdrawal of the source ${source} lapses: no key this engine trusts signed it.`);
}

export const withdrawnReason = (db: Store, source: string): string | undefined => withdrawnAll(db).get(source);

export function refuseWithdrawn(db: Store, source: string): void {
  const reason = withdrawnReason(db, source);
  if (reason !== undefined) throw new Refusal(409, `This account's source was withdrawn: ${reason}`, { code: "source withdrawn", reason });
}

interface GalleryOptions {
  home: string;
  db: Store;
  keys: readonly string[];
  testKeys: boolean;
  ask?: () => Promise<{ bundle: Buffer; signature: Buffer }>;
  changed: () => void;
  log: (line: string) => void;
}

export class GalleryCatalogue implements Catalogue {
  readonly #o: GalleryOptions;
  readonly #dir: string;
  #bundle: CheckedBundle | undefined;
  #refreshedAt: string | undefined;
  #problem: Coded | undefined;
  #asking: Promise<void> | undefined;
  #timer: NodeJS.Timeout | undefined;
  #closed = false;
  #oldNamed: string | undefined;

  constructor(options: GalleryOptions) {
    this.#o = options;
    this.#dir = path.join(options.home, "catalogue");
    this.#refreshedAt = acceptedRow(options.db)?.refreshed_at;
    lapseWithdrawn(options.db, options.keys, options.log);
    const kept = acceptedRow(options.db)?.sha256;
    if (kept) {
      let files: [Buffer, Buffer] | undefined;
      try {
        files = [readFileSync(path.join(this.#dir, kept, BUNDLE_FILE)), readFileSync(path.join(this.#dir, kept, SIGNATURE_FILE))];
      } catch {
        this.#refused(new BundleRefused("its files are missing"), "kept in this engine's home");
      }
      try {
        if (files) this.#take(...files);
      } catch (error) {
        if (!(error instanceof BundleRefused)) throw error;
        this.#refused(error, "kept in this engine's home");
      }
    }
    this.#tidy(kept);
  }

  #tidy(kept: string | undefined): void {
    for (const name of existsSync(this.#dir) ? readdirSync(this.#dir) : []) {
      if (name !== kept) rmSync(path.join(this.#dir, name), { recursive: true, force: true });
    }
  }

  packages() {
    return (this.#bundle?.sources ?? []).map(({ id, files, pkg }) => ({ name: id, files, pkg })).sort((a, b) => (a.name < b.name ? -1 : 1));
  }

  servers() {
    return (this.#bundle?.servers ?? []).map(({ server }) => server).sort((a, b) => (a.source.id < b.source.id ? -1 : 1));
  }

  withdrawn(): ReadonlyMap<string, string> {
    return withdrawnAll(this.#o.db);
  }

  origin(): CatalogueOrigin {
    return {
      from: this.#o.testKeys ? "test" : "gallery",
      ...(this.#bundle ? { serial: this.#bundle.serial, madeAt: this.#bundle.madeAt } : {}),
      ...(this.#refreshedAt ? { refreshedAt: this.#refreshedAt } : {}),
      ...(this.#problem || !this.#bundle ? { problem: this.#problem ?? NOT_YET } : {}),
    };
  }

  watch(): void {
    this.refresh();
    this.#timer = setInterval(() => this.refresh(), DAILY_MS);
    this.#timer.unref();
  }

  refresh(): void {
    if (this.#closed || this.#asking) return;
    this.#asking = this.#ask()
      .catch((error: Error) => this.#o.log(`The catalogue could not be refreshed: ${error.message}`))
      .finally(() => (this.#asking = undefined));
  }

  close(): void {
    this.#closed = true;
    clearInterval(this.#timer);
  }

  async #ask(): Promise<void> {
    const state = () => JSON.stringify([this.#bundle?.serial, this.#problem, [...withdrawnAll(this.#o.db)]]);
    const before = state();
    let answer: { bundle: Buffer; signature: Buffer } | undefined;
    try {
      if (!this.#o.ask) throw new Error("This engine has no home server to fetch it through.");
      answer = await this.#o.ask();
    } catch (error) {
      this.#o.log(`The catalogue could not be fetched: ${(error as Error).message}`);
      this.#problem = { code: "catalogue unreachable", first: !this.#bundle };
    }
    if (this.#closed) return;
    if (answer) {
      try {
        const at = new Date().toISOString();
        await this.#takeInTurns(answer.bundle, answer.signature, at);
        if (this.#closed) return;
        this.#problem = undefined;
        this.#refreshedAt = at;
      } catch (error) {
        if (!(error instanceof BundleRefused)) this.#o.log(`The catalogue from the gallery could not be kept: ${(error as Error).message}`);
        const detail = error instanceof BundleRefused ? this.#refused(error, "from the gallery") : undefined;
        this.#problem = error instanceof BundleNewer ? { code: "catalogue newer", first: !this.#bundle, format: error.format, reads: BUNDLE_FORMAT }
          : detail ? { code: "catalogue refused", first: !this.#bundle, detail }
          : { code: "catalogue not kept", first: !this.#bundle };
      }
    }
    if (state() !== before) this.#o.changed();
  }

  #refused(error: BundleRefused, where: string): string {
    const sentence = `The catalogue ${where} was refused: ${error.message}.`;
    this.#o.log(sentence);
    addLog(this.#o.db, "engine", "catalogue refused", { why: error.message });
    return sentence;
  }

  #take(bytes: Buffer, signature: Buffer, refreshedAt?: string): void {
    const opened = this.#open(bytes, signature, refreshedAt);
    if (opened) this.#keep(opened, checkPackages(opened.bundle), bytes, signature, refreshedAt);
  }

  async #takeInTurns(bytes: Buffer, signature: Buffer, refreshedAt: string): Promise<void> {
    const opened = this.#open(bytes, signature, refreshedAt);
    if (!opened) return;
    if (opened.withdrew) this.#o.changed();
    const { sources, skipped } = opened.bundle;
    const checked: CheckedBundle = { ...opened.bundle, sources: [], servers: [], skipped: [...skipped] };
    for (const source of sources) {
      await turn();
      if (this.#closed) return;
      const one = checkPackages({ ...opened.bundle, sources: [source], skipped: [] });
      checked.sources.push(...one.sources);
      checked.servers.push(...one.servers);
      checked.skipped.push(...one.skipped);
    }
    this.#keep(opened, checked, bytes, signature, refreshedAt);
  }

  #open(bytes: Buffer, signature: Buffer, refreshedAt?: string): Opened | undefined {
    const { db, keys } = this.#o;
    if (bytes.length > MAX_BUNDLE_BYTES) throw new BundleRefused(`it is larger than ${MAX_BUNDLE_BYTES / 1024 / 1024} MB`);
    const signer = signerOf(bytes, signature, trustedKeys(keys, signersOf(db)));
    if (!signer) throw new BundleRefused("its signature is not one this engine trusts");
    const floor = floorOf(db, signer);
    const before = withdrawnAll(db);
    keepWithdrawn(db, bytes, signer);
    const kept = this.#logWithdrawn(before);
    const bundle = parseBundle(bytes);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const last = acceptedRow(db);
    if (floor !== undefined && bundle.serial < floor) throw new BundleRefused(`its serial ${bundle.serial} is lower than the one accepted, ${floor}`);
    if (floor !== undefined && bundle.serial === floor && sha256 !== last?.sha256) throw new BundleRefused(`it has the serial of the one accepted, ${floor}, with other contents`);
    if (Date.now() - Date.parse(bundle.madeAt) > MAX_AGE_MS && this.#oldNamed !== sha256) {
      this.#oldNamed = sha256;
      this.#o.log(`The catalogue from the gallery is old: it was made at ${bundle.madeAt}, more than ${MAX_AGE_MS / (24 * 60 * 60_000)} days ago. It is still used.`);
    }
    if (last?.sha256 === sha256 && last.signer === signer && this.#bundle) {
      if (refreshedAt) db.prepare("update gallery_bundle set refreshed_at = ? where one = 1").run(refreshedAt);
      return undefined;
    }
    return { bundle, sha256, signer, last, withdrew: kept.withdrawn.length > 0 };
  }

  #keep({ bundle, sha256, signer, last }: Opened, checked: CheckedBundle, bytes: Buffer, signature: Buffer, refreshedAt?: string): void {
    const { db } = this.#o;
    for (const { source, why } of checked.skipped) this.#o.log(`The catalogue's source ${source} is skipped: ${why}.`);
    const carried = this.#carried(bytes, checked, refreshedAt ? (this.#bundle?.sources ?? []) : this.#carriedIn(sha256));
    for (const { id } of carried) this.#o.log(`The catalogue keeps the copy of the source ${id} it read before.`);
    checked = { ...checked, sources: [...checked.sources, ...carried] };
    if (refreshedAt) {
      const fresh = path.join(this.#dir, `.new-${sha256}`);
      rmSync(fresh, { recursive: true, force: true });
      mkdirSync(fresh, { recursive: true, mode: 0o700 });
      writeFileSync(path.join(fresh, BUNDLE_FILE), bytes, { mode: 0o600 });
      writeFileSync(path.join(fresh, SIGNATURE_FILE), signature, { mode: 0o600 });
      const files = carried.map(({ id, files }) => ({ id, files: Object.fromEntries([...files].map(([name, b]) => [name, b.toString("base64")])) }));
      if (files.length) writeFileSync(path.join(fresh, CARRIED_FILE), JSON.stringify(files), { mode: 0o600 });
      rmSync(path.join(this.#dir, sha256), { recursive: true, force: true });
      renameSync(fresh, path.join(this.#dir, sha256));
    }
    if (last?.sha256 !== sha256) {
      db.prepare(`insert into gallery_bundle (one, serial, sha256, made_at, withdrawn, refreshed_at) values (1, ?, ?, ?, ?, ?)
                  on conflict (one) do update set serial = excluded.serial, sha256 = excluded.sha256, made_at = excluded.made_at,
                  withdrawn = excluded.withdrawn, refreshed_at = excluded.refreshed_at`)
        .run(bundle.serial, sha256, bundle.madeAt, JSON.stringify(bundle.withdrawn), refreshedAt ?? new Date().toISOString());
      addLog(db, "engine", "catalogue taken", { serial: bundle.serial, sha256 });
      this.#o.log(`The catalogue from the gallery is taken: serial ${bundle.serial}, made at ${bundle.madeAt}, ${checked.sources.length} source(s).`);
    } else if (refreshedAt) {
      db.prepare("update gallery_bundle set refreshed_at = ? where one = 1").run(refreshedAt);
    }
    db.prepare("insert into gallery_floors (signer, serial) values (?, ?) on conflict (signer) do update set serial = max(serial, excluded.serial)").run(signer, bundle.serial);
    const before = withdrawnAll(db);
    db.prepare("update gallery_bundle set signer = ? where one = 1").run(signer);
    this.#logWithdrawn(before);
    if (refreshedAt) this.#tidy(sha256);
    this.#bundle = { ...checked, servers: checked.servers.map((s) => ({ ...s, server: atLeastMinimum(s.server) })) };
  }

  #logWithdrawn(before: ReadonlyMap<string, string>): ReturnType<typeof withdrawnSince> {
    const since = withdrawnSince(this.#o.db, before);
    for (const w of since.withdrawn) this.#o.log(`The gallery withdrew the source ${w.source}: ${w.reason}`);
    for (const r of since.restored) this.#o.log(`The gallery lifted the withdrawal of the source ${r.source}: ${r.reason}`);
    return since;
  }

  #carried(bytes: Buffer, checked: CheckedBundle, before: CheckedBundle["sources"]): CheckedBundle["sources"] {
    if (!before.length || !checked.skipped.length) return [];
    const newer = new Set((JSON.parse(bytes.toString("utf8")) as { sources: Array<{ id: string; format: number }> }).sources
      .filter((s) => s.format > SOURCE_FORMAT).map((s) => s.id));
    return before.filter(({ id }) => newer.has(id));
  }

  #carriedIn(sha256: string): CheckedBundle["sources"] {
    const file = path.join(this.#dir, sha256, CARRIED_FILE);
    if (!existsSync(file)) return [];
    try {
      return (JSON.parse(readFileSync(file, "utf8")) as Array<{ id: string; files: Record<string, string> }>).map(({ id, files }) => {
        const decoded = new Map(Object.entries(files).map(([name, text]) => [name, Buffer.from(text, "base64")]));
        const pkg = loadPackageFiles(decoded);
        if (pkg.source.id !== id) throw new Error(`its package says its id is ${pkg.source.id}`);
        return { id, files: decoded, pkg };
      });
    } catch (error) {
      this.#o.log(`The copies the catalogue kept of sources a newer bundle skips are not read: ${(error as Error).message}`);
      return [];
    }
  }
}
