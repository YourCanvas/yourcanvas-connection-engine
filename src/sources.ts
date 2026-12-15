import type { Coded } from "@yourcanvas/protocol/codes";
import { BundleNewer, BundleRefused, MAX_SHARED_BYTES, readShared } from "@yourcanvas/protocol/bundle";
import type { SharedSource } from "@yourcanvas/protocol/contracts/connection-engine";
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { getAccount, listAccounts } from "./accounts.ts";
import { Refusal } from "./errors.ts";
import { digestOf, loadPackage, loadPackageFiles, packageFiles, type LoadedMcp, type LoadedPackage, type PackageFiles } from "@yourcanvas/protocol/format";
import type { Category } from "@yourcanvas/protocol/format/types";
import { nameIn, operationIn, sourceTextIn, wordsChain } from "@yourcanvas/protocol/format/words";
import type { CatalogueServer, MailPreset } from "@yourcanvas/protocol/contracts/connection-engine";
import { isMcpAccount, sameServer } from "./mcp-servers.ts";
import type { Logins } from "./logins.ts";
import type { Fetcher } from "./open/child.ts";
import { replaceSwitches } from "./operations.ts";
import { reachesOf, reachOf, summary, type PackageSummary } from "./packages.ts";
import type { EventHub } from "./protocol/events.ts";
import type { Profiles } from "./runner/profiles.ts";
import type { SignIns } from "./sign-in.ts";
import { addLog, type Store } from "./store.ts";
import { versionsIn, versionsListed } from "./versions.ts";
import type { Version } from "@yourcanvas/protocol/format/types";
import type { Versions } from "@yourcanvas/protocol/contracts/connection-engine";

export interface Catalogue {
  packages(): Array<{ name: string; files: PackageFiles; pkg: LoadedPackage }>;
  servers(): LoadedMcp[];
  withdrawn(): ReadonlyMap<string, string>;
  origin(): CatalogueOrigin;
  refresh(): void;
  close(): void;
}

export interface CatalogueOrigin {
  from: "gallery" | "test";
  serial?: number;
  madeAt?: string;
  refreshedAt?: string;
  problem?: Coded;
}

const filesDigest = (files: PackageFiles) => digestOf([...files]);

const sourcesDir = (home: string) => path.join(home, "sources");

export function addToHome(home: string, from: PackageFiles, { ifMissing = false } = {}): string {
  const id = loadPackageFiles(from).source.id;
  const dir = path.join(sourcesDir(home), id);
  if (existsSync(dir)) {
    if (ifMissing) return id;
    throw new Refusal(409, "This source is added already.", { code: "source added already" });
  }
  const fresh = copyIn(home, from, id);
  renameSync(fresh, dir);
  return id;
}

function copyIn(home: string, from: PackageFiles, id: string): string {
  mkdirSync(sourcesDir(home), { recursive: true, mode: 0o700 });
  const fresh = path.join(sourcesDir(home), `.new-${id}`);
  rmSync(fresh, { recursive: true, force: true });
  for (const [name, bytes] of from) {
    mkdirSync(path.dirname(path.join(fresh, name)), { recursive: true, mode: 0o700 });
    writeFileSync(path.join(fresh, name), bytes, { mode: 0o600 });
  }
  try {
    if (loadPackage(fresh).source.id !== id) throw new Error("its id is not the catalogue's");
  } catch (error) {
    rmSync(fresh, { recursive: true, force: true });
    throw error;
  }
  return fresh;
}

interface CatalogueEntry {
  id: string;
  name: string;
  kind: "signed-in" | "open" | "imap";
  category: Category;
  credit?: { text: string; licence: string };
  countries?: string[];
  site?: string;
  operations: Array<{ id: string; title: string; effect: "read" | "action"; sends?: string; sendsOut?: true; language?: string; versions?: Version[] }>;
  versions?: Versions;
  implements?: string[];
  presets?: MailPreset[];
  added: boolean;
}

interface SourcesOptions {
  home: string;
  catalogue: Catalogue;
  fetcher?: Fetcher;
  packages: LoadedPackage[];
  db: Store;
  events: EventHub;
  profiles: Profiles;
  signIns: SignIns;
  logins?: Logins;
  log: (line: string) => void;
}

export class Sources {
  readonly #o: SourcesOptions;
  readonly #off = new Map<string, LoadedPackage | undefined>();

  constructor(options: SourcesOptions) {
    this.#o = options;
  }

  async start(): Promise<void> {
    const { home, packages, db, log } = this.#o;
    const dir = sourcesDir(home);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (const name of readdirSync(dir).filter((n) => n.startsWith(".old-"))) {
      const id = name.slice(".old-".length);
      if (existsSync(path.join(dir, id))) rmSync(path.join(dir, name), { recursive: true, force: true });
      else renameSync(path.join(dir, name), path.join(dir, id));
    }
    for (const name of readdirSync(dir).filter((n) => n.startsWith(".new-"))) rmSync(path.join(dir, name), { recursive: true, force: true });

    const accounts = listAccounts(db);
    const withdrawn = this.#o.catalogue.withdrawn();
    for (const id of this.#addedIds()) {
      if (withdrawn.has(id)) {
        let pkg: LoadedPackage | undefined;
        try {
          pkg = loadPackage(path.join(dir, id));
        } catch {
        }
        this.#off.set(id, pkg);
        log(`The added source ${id} is switched off: it was withdrawn. ${withdrawn.get(id)}`);
        continue;
      }
      try {
        packages.push(this.#load(id));
      } catch (error) {
        log(`The added source ${id} is left out: ${(error as Error).message}`);
      }
    }
    this.#updateAll();
    const ids = new Set(accounts.map((a) => a.id));
    const profiles = path.join(home, "profiles");
    for (const name of existsSync(profiles) ? readdirSync(profiles) : []) {
      if (!ids.has(name)) await this.#o.profiles.remove(name, new Refusal(410, "This account was removed.", { code: "account removed" }));
    }
  }

  list(language?: string): CatalogueOrigin & { sources: CatalogueEntry[]; mcpServers: CatalogueServer[] } {
    this.#o.catalogue.refresh();
    this.#updateAll();
    return this.read(language);
  }

  read(language?: string): CatalogueOrigin & { sources: CatalogueEntry[]; mcpServers: CatalogueServer[] } {
    const added = new Set(this.#o.packages.map((p) => p.source.id));
    const mcpServers = this.#servers().map((server) => serverEntry(server, listAccounts(this.#o.db).filter(isMcpAccount), language));
    return { ...this.#o.catalogue.origin(), sources: [...this.#catalogue().values()].map(({ pkg }) => {
      const chain = wordsChain(pkg.words, language);
      return {
        id: pkg.source.id,
        name: nameIn(chain, pkg.source.name),
        kind: pkg.kind,
        category: pkg.source.category,
        ...("credit" in pkg.source && pkg.source.credit ? { credit: pkg.source.credit } : {}),
        ...(pkg.source.countries ? { countries: pkg.source.countries } : {}),
        ...(pkg.source.site ? { site: pkg.source.site } : {}),
        ...Object.fromEntries((["about", "via"] as const).flatMap((key) => {
          const text = sourceTextIn(chain, key, pkg.source[key]);
          return text === undefined ? [] : [[key, text]];
        })),
        operations: pkg.operations.map((o) => {
          const said = operationIn(chain, o.id);
          return {
            id: o.id, title: said?.title ?? o.manifest.title, effect: o.manifest.effect,
            ...("sends" in o.manifest ? { sends: said?.sends ?? o.manifest.sends } : {}),
            ...(o.manifest.effect === "action" && "sendsOut" in o.manifest && o.manifest.sendsOut ? { sendsOut: true as const } : {}),
            ...(language ? { language: said?.tag ?? "en" } : {}),
            ...versionsListed(pkg, o),
          };
        }),
        ...versionsIn(pkg, language),
        ...(pkg.source.implements?.length ? { implements: pkg.source.implements } : {}),
        ...(pkg.kind === "imap" && pkg.source.presets?.length ? { presets: pkg.source.presets } : {}),
        added: added.has(pkg.source.id),
      };
    }), mcpServers };
  }

  listAdded(language?: string): Array<PackageSummary & { withdrawn?: string }> {
    const { home, packages, log } = this.#o;
    const withdrawn = this.#o.catalogue.withdrawn();
    return [...packages.map((p) => summary(p, language)), ...[...this.#off.keys()].flatMap((id) => {
      try {
        return [{ ...summary(loadPackage(path.join(sourcesDir(home), id)), language), withdrawn: withdrawn.get(id) ?? "" }];
      } catch (error) {
        log(`The withdrawn source ${id} cannot be listed: ${(error as Error).message}`);
        return [];
      }
    })];
  }

  filesOf(id: string): PackageFiles {
    return packageFiles(path.join(sourcesDir(this.#o.home), id));
  }

  packageOf(id: string): LoadedPackage | undefined {
    return this.#o.packages.find((p) => p.source.id === id) ?? this.#off.get(id);
  }

  catalogueChanged(): void {
    const { db, packages, events, profiles, signIns, log } = this.#o;
    const withdrawn = this.#o.catalogue.withdrawn();
    for (const pkg of [...packages]) {
      const id = pkg.source.id;
      const reason = withdrawn.get(id);
      if (reason === undefined) continue;
      packages.splice(packages.indexOf(pkg), 1);
      this.#off.set(id, pkg);
      void signIns.endAdding(id, { code: "source withdrawn", reason });
      for (const account of listAccounts(db).filter((a) => a.source === id)) {
        void signIns.endFor(account.id, { code: "source withdrawn", reason });
        void profiles.closeInTurn(account.id);
      }
      addLog(db, "engine", "source withdrawn", { source: id, reason });
      events.emit("source withdrawn", { source: id, reason });
    }
    for (const id of [...this.#off.keys()].filter((id) => !withdrawn.has(id))) {
      this.#off.delete(id);
      try {
        packages.push(this.#load(id));
      } catch (error) {
        log(`The added source ${id} is left out: ${(error as Error).message}`);
        continue;
      }
      addLog(db, "engine", "source back", { source: id });
      events.emit("source updated", { source: id });
    }
    this.#updateAll();
    events.emit("catalogue changed", {});
  }

  add(by: string, id: unknown, language?: string): PackageSummary {
    const { home, packages, db, events } = this.#o;
    const entry = typeof id === "string" ? this.#catalogue().get(id) : undefined;
    if (!entry && this.#servers().some((s) => s.source.id === id)) {
      throw new Refusal(409, "This is an MCP server: add it as one of your MCP servers, by its address.", { code: "source is an mcp server" });
    }
    if (!entry) throw new Refusal(404, "The catalogue has no source with this id.", { code: "source not in catalogue" });
    if (packages.some((p) => p.source.id === entry.pkg.source.id)) throw new Refusal(409, "This source is added already.", { code: "source added already" });
    addToHome(home, entry.files);
    const pkg = this.#load(entry.pkg.source.id);
    packages.push(pkg);
    addLog(db, by, "source added", { source: pkg.source.id, digest: entry.digest });
    events.emit("source added", { source: pkg.source.id });
    return summary(pkg, language);
  }

  async look(body: { file?: unknown; address?: unknown }, language?: string): Promise<SharedSource> {
    const read = typeof body.address === "string";
    const file = await this.#sharedFile(body);
    const { id, files, pkg } = sharedOf(file);
    const dir = path.join(sourcesDir(this.#o.home), id);
    const have = !existsSync(dir) ? "no" : filesDigest(packageFiles(dir)) === filesDigest(files) ? "same" : "other";
    const before = have === "other" ? this.packageOf(id) : undefined;
    const widens = before && widensOf(before, pkg, language);
    const chain = wordsChain(pkg.words, language);
    const loginOf = (p: LoadedPackage) => (p.source as { login?: { url: string } }).login;
    const login = loginOf(pkg);
    const requests = (pkg.source as { requests?: Array<{ method: string }> }).requests ?? [];
    const signsInAt = login && reachOf(pkg, login.url, language);
    const like = signsInAt?.origin === undefined ? undefined
      : [...this.#catalogue().values()].find(({ pkg: g }) => URL.parse(loginOf(g)?.url ?? "")?.origin === signsInAt.origin)?.pkg;
    if (pkg.kind === "imap") throw new Refusal(400, "IMAP mail sources are not shared as files.");
    return {
      ...(read ? { file } : {}),
      id, name: nameIn(chain, pkg.source.name), kind: pkg.kind,
      ...(signsInAt ? { signsInAt } : {}),
      ...(like ? { signsInLike: nameIn(wordsChain(like.words, language), like.source.name) } : {}),
      addresses: reachesOf(pkg, language),
      ...(requests.some((r) => r.method !== "GET") ? { requestsChange: true as const } : {}),
      operations: pkg.operations.map((o) => {
        const said = operationIn(chain, o.id);
        return { id: o.id, title: said?.title ?? o.manifest.title, effect: o.manifest.effect, ...("sends" in o.manifest ? { sends: said?.sends ?? o.manifest.sends } : {}) };
      }),
      have,
      ...(widens ? { widens } : {}),
    };
  }

  importShared(by: string, file: unknown, language?: string): PackageSummary {
    const { home, packages, db, events } = this.#o;
    if (typeof file !== "string") throw new Refusal(400, "Give the shared file's text as file.");
    const { id, files } = sharedOf(file);
    const digest = filesDigest(files);
    const dir = path.join(sourcesDir(home), id);
    if (existsSync(dir)) {
      if (filesDigest(packageFiles(dir)) !== digest) {
        this.#update(id, { files, digest });
        addLog(db, by, "source imported", { source: id, digest, replaced: true });
      }
      const pkg = this.packageOf(id);
      if (!pkg) throw new Refusal(409, "This imported source could not be loaded again.");
      return summary(pkg, language);
    }
    addToHome(home, files);
    const pkg = this.#load(id);
    packages.push(pkg);
    addLog(db, by, "source imported", { source: id, digest });
    events.emit("source added", { source: id });
    return summary(pkg, language);
  }

  async #sharedFile({ file, address }: { file?: unknown; address?: unknown }): Promise<string> {
    if (typeof file === "string" && address === undefined) return file;
    if (typeof address !== "string" || file !== undefined) throw new Refusal(400, "Give the shared file's text as file, or its address as address.");
    const url = URL.parse(address.trim());
    if (!url || url.protocol !== "https:") throw new Refusal(400, "The address must be an https address.", { code: "shared source unreachable", detail: "The address must be an https address." });
    if (!this.#o.fetcher) throw new Refusal(503, "This engine reads no address.", { code: "shared source unreachable", detail: "This engine reads no address." });
    const got = await this.#o.fetcher({ url: url.href, origins: [url.origin], body: "json", maxBytes: MAX_SHARED_BYTES });
    if (!got.ok) throw new Refusal(422, got.detail, { code: "shared source unreachable", detail: got.detail });
    if (got.status !== 200) throw new Refusal(422, "The address gave no file.", { code: "shared source unreachable", detail: "The address gave no file." });
    return JSON.stringify(got.doc);
  }

  async remove(by: string, id: string): Promise<{ source: string; accounts: string[] }> {
    const { home, packages, db, events } = this.#o;
    const at = packages.findIndex((p) => p.source.id === id);
    if (at < 0 && !this.#off.has(id)) throw new Refusal(404, "This source is not added.", { code: "source not added" });
    const accounts = listAccounts(db).filter((a) => a.source === id).map((a) => a.id);
    this.#refuseWhileActing(accounts);
    if (at >= 0) packages.splice(at, 1);
    this.#off.delete(id);
    this.#forgetRows(accounts);
    rmSync(path.join(sourcesDir(home), id), { recursive: true, force: true });
    await Promise.all([this.#o.signIns.endAdding(id, { code: "source removed" }), ...accounts.map((a) => this.#letGo(a, new Refusal(410, "This source was removed while it ran.", { code: "source removed" })))]);
    addLog(db, by, "source removed", { source: id, accounts: accounts.length });
    events.emit("source removed", { source: id, accounts });
    return { source: id, accounts };
  }

  async removeAccount(by: string, id: string): Promise<{ account: string; source: string }> {
    const { db, events } = this.#o;
    const account = getAccount(db, id);
    if (!account) throw new Refusal(404, "There is no account with this id.", { code: "no such account" });
    this.#refuseWhileActing([id]);
    this.#forgetRows([id]);
    await this.#letGo(id, new Refusal(410, "This account was removed while it ran.", { code: "account removed" }));
    addLog(db, by, "account removed", { account: id, source: account.source });
    events.emit("account removed", { account: id, source: account.source });
    return { account: id, source: account.source };
  }

  #refuseWhileActing(accounts: string[]): void {
    const running = this.#o.db.prepare("select account from actions where status = 'running'").all() as Array<{ account: string }>;
    if (running.some((r) => accounts.includes(r.account))) {
      throw new Refusal(409, "An action is running on this account. Remove it once the action has finished.", { code: "account busy" });
    }
  }

  #forgetRows(accounts: string[]): void {
    const { db } = this.#o;
    db.exec("begin immediate");
    try {
      for (const id of accounts) {
        db.prepare(`update actions set status = 'failed', reason = 'removed', detail = 'The account was removed before the action was approved.',
                    finished_at = ? where account = ? and status = 'pending'`).run(Date.now(), id);
        db.prepare("delete from accounts where id = ?").run(id);
      }
      db.exec("commit");
    } catch (error) {
      db.exec("rollback");
      throw error;
    }
  }

  async #letGo(account: string, why: Refusal): Promise<void> {
    const { signIns, profiles, logins, log } = this.#o;
    await signIns.endFor(account);
    await profiles.remove(account, why);
    await logins?.forget(account).catch((error: Error) => log(`The saved login of the removed account ${account} was not forgotten on the host: ${error.message}`));
  }

  #updateAll(): void {
    const catalogue = this.#catalogue();
    for (const id of this.#addedIds()) {
      const entry = catalogue.get(id);
      if (entry && entry.digest !== filesDigest(packageFiles(path.join(sourcesDir(this.#o.home), id)))) this.#update(id, entry);
    }
  }

  #update(id: string, entry: { files: PackageFiles; digest: string }): void {
    const { home, packages, db, events, profiles, log } = this.#o;
    const dir = path.join(sourcesDir(home), id);
    let fresh: string;
    try {
      fresh = copyIn(home, entry.files, id);
    } catch (error) {
      return log(`The source ${id} is not replaced: the catalogue's copy is refused: ${(error as Error).message}`);
    }
    const before = filesDigest(packageFiles(dir));
    const pkg = this.#load(id, fresh);
    const asking = replaceSwitches(db, pkg, packages.find((p) => p.source.id === id));
    const old = path.join(sourcesDir(home), `.old-${id}`);
    renameSync(dir, old);
    renameSync(fresh, dir);
    rmSync(old, { recursive: true, force: true });
    const at = packages.findIndex((p) => p.source.id === id);
    if (at < 0) packages.push(pkg);
    else packages[at] = pkg;
    for (const account of listAccounts(db).filter((a) => a.source === id)) void profiles.closeInTurn(account.id);
    addLog(db, "engine", "source updated", { source: id, from: before, to: entry.digest });
    events.emit("source updated", { source: id });
    for (const back of asking) events.emit("read switched", { ...back, mode: "ask" });
  }

  #load(id: string, dir = path.join(sourcesDir(this.#o.home), id)): LoadedPackage {
    const pkg = loadPackage(dir);
    if (pkg.source.id !== id) throw new Error(`its folder is ${id} and its id ${pkg.source.id}`);
    return pkg;
  }

  #addedIds(): string[] {
    const dir = sourcesDir(this.#o.home);
    return existsSync(dir) ? readdirSync(dir).filter((n) => !n.startsWith(".")).sort() : [];
  }

  servers(): LoadedMcp[] {
    return this.#servers();
  }

  #servers(): LoadedMcp[] {
    const withdrawn = this.#o.catalogue.withdrawn();
    return this.#o.catalogue.servers().filter((s) => !withdrawn.has(s.source.id));
  }

  #catalogue(): Map<string, { files: PackageFiles; digest: string; pkg: LoadedPackage }> {
    const found = new Map<string, { files: PackageFiles; digest: string; pkg: LoadedPackage }>();
    const withdrawn = this.#o.catalogue.withdrawn();
    for (const { files, pkg } of this.#o.catalogue.packages()) {
      if (!withdrawn.has(pkg.source.id)) found.set(pkg.source.id, { files, digest: filesDigest(files), pkg });
    }
    return found;
  }
}

function serverEntry({ source, words, operations }: LoadedMcp, mcpAccounts: Array<{ id: string; settings: Record<string, unknown> }>, language?: string): CatalogueServer {
  const chain = wordsChain(words, language);
  const said = (key: "about" | "costs" | "note") => chain.find((c) => c.words[key])?.words[key] ?? source[key];
  const there = mcpAccounts.find((a) => sameServer(String(a.settings.url), source.mcp.url));
  const costs = said("costs");
  const note = said("note");
  const { needs, help, scopes, authorize, account } = source.mcp;
  return {
    id: source.id, name: nameIn(chain, source.name), category: source.category, address: source.mcp.url, about: said("about")!,
    ...(authorize ? { authorize } : {}),
    ...(needs ? { needs } : {}), ...(help ? { help } : {}), ...(scopes ? { scopes } : {}),
    ...(account && "claim" in account ? { claim: account.claim } : {}),
    ...(costs ? { costs } : {}), ...(note ? { note } : {}), added: there !== undefined, ...(there ? { account: there.id } : {}),
    ...(operations.length ? {
      operations: operations.map((o) => {
        const said = operationIn(chain, o.id);
        return {
          id: o.id, title: said?.title ?? o.manifest.title, effect: o.manifest.effect,
          ...(o.manifest.sendsOut ? { sendsOut: true as const } : {}), ...(language ? { language: said?.tag ?? "en" } : {}),
        };
      }),
    } : {}),
  };
}

function widensOf(before: LoadedPackage, after: LoadedPackage, language?: string): NonNullable<SharedSource["widens"]> | undefined {
  const had = new Set(reachesOf(before, language).map((r) => JSON.stringify(r)));
  const addresses = reachesOf(after, language).filter((r) => !had.has(JSON.stringify(r)));
  const requestsOf = (pkg: LoadedPackage) => JSON.stringify((pkg.source as { requests?: unknown[] }).requests ?? []);
  const acts = new Map(before.operations.filter((o) => o.manifest.effect === "action").map((o) => [o.id, o.digest]));
  const chain = wordsChain(after.words, language);
  const actions = after.operations.filter((o) => o.manifest.effect === "action" && acts.get(o.id) !== o.digest)
    .map((o) => ({ id: o.id, title: operationIn(chain, o.id)?.title ?? o.manifest.title }));
  const widens = {
    ...(addresses.length ? { addresses } : {}),
    ...(requestsOf(before) !== requestsOf(after) ? { requests: true as const } : {}),
    ...(actions.length ? { actions } : {}),
  };
  return Object.keys(widens).length ? widens : undefined;
}

function sharedOf(file: string): ReturnType<typeof readShared> {
  try {
    return readShared(Buffer.from(file, "utf8"));
  } catch (error) {
    if (error instanceof BundleNewer) throw new Refusal(422, error.message, { code: "shared source newer", format: error.format, reads: error.reads });
    if (error instanceof BundleRefused) throw new Refusal(422, error.message, { code: "shared source refused", detail: error.message });
    throw error;
  }
}
