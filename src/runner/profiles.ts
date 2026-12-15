import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { getAccount, isUnnamed, localeOf, nameAccount, pacingOf, type Account } from "../accounts.ts";
import { openProfile, type AutomatedBrowser, type Profile, type Refused } from "../browser/profile.ts";
import { accountUsers } from "../browser/users.ts";
import { Refusal } from "../errors.ts";
import { type LoadedPackage, type SignedInPackage } from "@yourcanvas/protocol/format";
import { withBrowser } from "../packages.ts";
import { withSettings } from "@yourcanvas/protocol/format/templates";
import type { Source } from "@yourcanvas/protocol/format/types";
import { addLog, type Store } from "../store.ts";

export const BACK_OFF_MAX_MS = 60_000;

export const SLOW_DOWN_MAX_MS = 3_600_000;

export const pacedInterval = (base: number, robotCheckStreak: number): number =>
  robotCheckStreak ? Math.min(base * 2 ** robotCheckStreak, Math.max(base, BACK_OFF_MAX_MS)) : base;

const metCheck = (done: { value?: unknown } | { error: unknown }) =>
  "value" in done && typeof done.value === "object" && done.value !== null && (done.value as { reason?: unknown }).reason === "challenge";

function unpin(entry: { pinned?: Pinned }): void {
  const was = entry.pinned;
  entry.pinned = undefined;
  was?.drop();
}

export const withoutQuery = (address: string) => address.replace(/[?#][\s\S]*$/, "");

export interface ProfilesOptions {
  home: string;
  db: Store;
  enginePorts: readonly number[];
  language: string;
  timeZone: string;
  executablePath?: string;
  extraArgs?: readonly string[];
  idleMs?: number;
  personIdleMs?: number;
  maxOpen?: number;
  openProfile?: typeof openProfile;
}

export const IDLE_MS = 30_000;
export const PERSON_IDLE_MS = 4 * 60_000;

export class Stopped extends Refusal {
  constructor() {
    super(409, "The read was stopped: nobody waits for it any more.");
  }
}

interface Job {
  first: boolean;
  go(): void;
}

export function maxOpenProfiles(total = os.totalmem()): number {
  const MiB = 1024 ** 2;
  return Math.max(2, Math.floor((total - 1024 * MiB) / (640 * MiB)));
}

export interface HeldProfile {
  account: Account;
  source: Source;
  unnamed(): boolean;
  named(name: string): void;
  language: string;
  timeZone: string;
  profile(): Promise<Profile>;
  automated(): Promise<AutomatedBrowser>;
  closeBrowser(): Promise<void>;
  readonly refused: readonly Refused[];
  readonly robotCheckStreak: number;
  slowDown(ms: number): void;
  readonly slowed: boolean;
  watchRefused(listener: (refused: Refused) => void): () => void;
  pinned: Pinned | undefined;
}

export interface Pinned {
  id: string;
  page: { isClosed(): boolean };
  drop(): void;
}

export interface Phases {
  queued?: number;
  paced?: number;
  launch?: number;
}

interface TaskOptions {
  paced?: boolean;
  person?: boolean;
  signal?: AbortSignal;
  phases?: Phases;
  who?: string;
  operation?: string;
  digest?: string;
  adds?: boolean;
  originOnly?: boolean;
}

interface Entry {
  jobs: Job[];
  busy: boolean;
  drained: Array<() => void>;
  pending: number;
  leases: number;
  personUntil: number;
  usedAt: number;
  idle?: NodeJS.Timeout;
  profile?: Promise<Profile>;
  socket?: string;
  browser?: Promise<AutomatedBrowser>;
  lastRunStart?: number;
  robotCheckStreak: number;
  slowUntil?: number;
  refused?: Refused[];
  watchers?: Set<(refused: Refused) => void>;
  holder?: Record<string, string>;
  originOnly?: boolean;
  adds?: boolean;
  removed?: Refusal;
  pinned?: Pinned;
}

export class Profiles {
  readonly #options: ProfilesOptions;
  readonly #entries = new Map<string, Entry>();
  readonly #closing = new Set<Promise<void>>();
  readonly #live = new Set<Entry>();
  #waiting: Array<() => void> = [];
  #ended = 0;
  #stopped = false;

  constructor(options: ProfilesOptions) {
    this.#options = options;
  }

  lease(accountId: string): () => void {
    let entry = this.#entries.get(accountId);
    if (!entry) this.#entries.set(accountId, (entry = { jobs: [], busy: false, drained: [], pending: 0, leases: 0, personUntil: 0, usedAt: 0, robotCheckStreak: 0 }));
    const own = entry;
    own.leases++;
    clearTimeout(own.idle);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      own.leases--;
      if (own.pending || own.leases || own.removed || this.#stopped || this.#entries.get(accountId) !== own) return;
      if (own.profile) {
        this.#wake();
        own.idle = setTimeout(() => this.#closeProfile(own), Math.max(this.#options.idleMs ?? IDLE_MS, own.personUntil - Date.now())).unref();
      } else if (!own.busy && !own.jobs.length && own.usedAt === 0 && !own.slowUntil && !own.lastRunStart) {
        this.#entries.delete(accountId);
      }
    };
  }

  task<T>(account: Account, any: LoadedPackage, fn: (held: HeldProfile) => Promise<T>, options: TaskOptions = {}): Promise<T> {
    const pkg = withBrowser(any);
    let entry = this.#entries.get(account.id);
    if (!entry) this.#entries.set(account.id, (entry = { jobs: [], busy: false, drained: [], pending: 0, leases: 0, personUntil: 0, usedAt: 0, robotCheckStreak: 0 }));
    const own = entry;
    own.pending++;
    clearTimeout(own.idle);
    const asked = Date.now();
    const { phases = {} } = options;
    const run = this.#enqueue(own, async () => {
      phases.queued = Date.now() - asked;
      const pace = !!options.paced && !(options.person && own.robotCheckStreak === 0);
      let wait = pace && own.lastRunStart !== undefined
        ? own.lastRunStart + pacedInterval(pacingOf(this.#options.db, account.id, pkg).minIntervalMs, own.robotCheckStreak) - Date.now()
        : 0;
      if (options.paced) wait = Math.max(wait, (own.slowUntil ?? 0) - Date.now());
      if (wait > 0) {
        phases.paced = wait;
        await sleep(wait, undefined, { signal: options.signal }).catch(() => {});
        if (options.signal?.aborted) throw new Stopped();
      }
      if (options.paced) own.lastRunStart = Date.now();
      const refused: Refused[] = [];
      own.refused = refused;
      const { who, operation, digest } = options;
      own.holder = { ...(operation ? { operation } : {}), ...(digest ? { digest } : {}), ...(who ? { who } : {}) };
      own.adds = options.adds;
      if (options.originOnly) own.originOnly = true;
      try {
        if (own.removed) throw own.removed;
        const done = await fn(this.#held(own, account, pkg, refused, phases, options.signal)).then((value) => ({ value }), (error) => ({ error }));
        if (own.removed) throw own.removed;
        if (options.paced) own.robotCheckStreak = metCheck(done) ? Math.min(own.robotCheckStreak + 1, 16) : 0;
        if ("error" in done) throw done.error;
        return done.value;
      } finally {
        own.refused = undefined;
        own.holder = undefined;
        if (!options.originOnly) own.originOnly = undefined;
        own.usedAt = ++this.#ended;
        if (options.person) own.personUntil = Date.now() + (this.#options.personIdleMs ?? PERSON_IDLE_MS);
      }
    }, { first: !!options.person, signal: options.signal });
    void run.catch(() => {}).then(() => {
      if (--own.pending || own.leases || !own.profile) return;
      this.#wake();
      own.idle = setTimeout(() => this.#closeProfile(own), Math.max(this.#options.idleMs ?? IDLE_MS, own.personUntil - Date.now())).unref();
    });
    return run;
  }

  #enqueue<T>(entry: Entry, work: () => Promise<T>, o: { first: boolean; signal?: AbortSignal; closing?: boolean }): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (o.signal?.aborted) return reject(new Stopped());
      const abandon = () => {
        const at = entry.jobs.indexOf(job);
        if (at === -1) return;
        entry.jobs.splice(at, 1);
        reject(new Stopped());
        this.#next(entry);
      };
      const job: Job = {
        first: o.first || !!o.closing,
        go: () => {
          o.signal?.removeEventListener("abort", abandon);
          void Promise.resolve().then(work).then(resolve, reject).finally(() => ((entry.busy = false), this.#next(entry)));
        },
      };
      o.signal?.addEventListener("abort", abandon, { once: true });
      let at = entry.jobs.length;
      if (o.first && !o.closing) for (let i = entry.jobs.length - 1; i >= 0 && !entry.jobs[i]!.first; i--) at = i;
      entry.jobs.splice(at, 0, job);
      this.#next(entry);
    });
  }

  #next(entry: Entry): void {
    if (entry.busy) return;
    const job = entry.jobs.shift();
    if (!job) return void entry.drained.splice(0).forEach((done) => done());
    entry.busy = true;
    job.go();
  }

  #drained(entry: Entry): Promise<void> {
    return !entry.busy && !entry.jobs.length ? Promise.resolve() : new Promise((done) => entry.drained.push(done));
  }

  socketOf(accountId: string): string | undefined {
    return this.#entries.get(accountId)?.socket;
  }

  stopOpening(): void {
    this.#stopped = true;
    this.#wake();
  }

  closeInTurn(accountId: string): Promise<void> {
    const entry = this.#entries.get(accountId);
    if (!entry) return Promise.resolve();
    clearTimeout(entry.idle);
    const closing = this.#enqueue(entry, async () => {
      const opened = entry.profile;
      unpin(entry);
      entry.profile = entry.browser = entry.socket = undefined;
      await (await opened?.catch(() => undefined))?.close();
    }, { first: false, closing: true }).catch(() => {});
    this.#closing.add(closing);
    void closing.then(() => (this.#closing.delete(closing), this.#live.delete(entry), this.#wake()));
    return closing;
  }

  async remove(accountId: string, why: Refusal): Promise<void> {
    const entry = this.#entries.get(accountId);
    if (entry) {
      entry.removed = why;
      clearTimeout(entry.idle);
      const opened = entry.profile;
      unpin(entry);
      entry.profile = entry.browser = entry.socket = undefined;
      this.#wake();
      await (await opened?.catch(() => undefined))?.close().catch(() => {});
      await this.#drained(entry);
      if (this.#entries.get(accountId) === entry) this.#entries.delete(accountId);
      this.#live.delete(entry);
      this.#wake();
    }
    await accountUsers().release(path.join(this.#options.home, "profiles", accountId));
  }

  async close(): Promise<void> {
    const entries = [...this.#entries.values()];
    this.#entries.clear();
    this.stopOpening();
    for (const e of entries) clearTimeout(e.idle);
    await Promise.all([...entries.map(async (e) => (await e.profile?.catch(() => undefined))?.close()), ...this.#closing]);
  }

  #closeProfile(entry: Entry): void {
    const opened = entry.profile;
    if (entry.pending || entry.leases || !opened) return;
    clearTimeout(entry.idle);
    unpin(entry);
    entry.profile = entry.browser = entry.socket = undefined;
    const closing = this.#enqueue(entry, async () => (await opened.catch(() => undefined))?.close(), { first: false, closing: true }).catch(() => {});
    this.#closing.add(closing);
    void closing.then(() => (this.#closing.delete(closing), this.#live.delete(entry), this.#wake()));
  }

  #wake(): void {
    for (const wake of this.#waiting.splice(0)) wake();
  }

  async #room(entry: Entry, signal?: AbortSignal): Promise<void> {
    const max = this.#options.maxOpen ?? maxOpenProfiles();
    for (;;) {
      if (this.#stopped) throw new Error("The engine is stopping.");
      if (entry.removed) throw entry.removed;
      if (signal?.aborted) throw new Stopped();
      if (this.#live.size < max) return void this.#live.add(entry);
      const idle = [...this.#live].filter((e) => e.profile && !e.pending && !e.leases).sort((a, b) => a.usedAt - b.usedAt)[0];
      if (idle) this.#closeProfile(idle);
      await new Promise<void>((resolve, reject) => {
        const wake = () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        };
        const onAbort = () => {
          const i = this.#waiting.indexOf(wake);
          if (i !== -1) this.#waiting.splice(i, 1);
          reject(new Stopped());
        };
        this.#waiting.push(wake);
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    }
  }

  #held(entry: Entry, account: Account, pkg: SignedInPackage, refused: Refused[], phases: Phases, signal?: AbortSignal): HeldProfile {
    const source = withSettings(pkg.source, account.settings);
    const { db } = this.#options;
    const { language, timeZone } = localeOf(db, account.id, this.#options);
    const profile = () => {
      if (entry.removed) return Promise.reject(entry.removed);
      if (signal?.aborted) return Promise.reject(new Stopped());
      if (entry.profile) return entry.profile;
      const opening = this.#room(entry, signal).then(() => {
        if (signal?.aborted) {
          this.#live.delete(entry);
          this.#wake();
          throw new Stopped();
        }
        return (this.#options.openProfile ?? openProfile)({
          dir: path.join(this.#options.home, "profiles", account.id),
          source,
          enginePorts: this.#options.enginePorts,
          language,
          timeZone,
          executablePath: this.#options.executablePath,
          extraArgs: this.#options.extraArgs,
          onRefused: (r) => {
            const { who = "engine", ...about } = entry.holder ?? {};
            const of: Record<string, string> = entry.adds ? { source: account.source } : { account: account.id };
            addLog(db, who, "refused", { ...of, ...about, by: r.by, method: r.method, address: entry.originOnly ? URL.parse(r.address)?.origin ?? "" : withoutQuery(r.address), ...(r.unlisted ? { unlisted: r.unlisted } : {}) });
            entry.refused?.push(r);
            for (const watch of entry.watchers ?? []) watch(r);
          },
        });
      }).then((p) => ((entry.socket = p.display.socket), p), (error) => {
        if (entry.profile === opening) entry.profile = undefined;
        this.#live.delete(entry);
        this.#wake();
        throw error;
      });
      entry.profile = opening;
      return opening;
    };
    return {
      account,
      source,
      unnamed: () => {
        const now = getAccount(db, account.id);
        if (now) account.name = now.name;
        return isUnnamed(db, account.id);
      },
      named: (name) => void (nameAccount(db, account.id, name) && (account.name = name.trim())),
      language,
      timeZone,
      profile,
      automated() {
        if (signal?.aborted) return Promise.reject(new Stopped());
        if (!entry.browser) {
          const forget = () => void (entry.browser === opening && (entry.browser = undefined));
          const since = Date.now();
          const opening: Promise<AutomatedBrowser> = profile()
            .then((p) => {
              if (signal?.aborted) throw new Stopped();
              return p.launchAutomated();
            })
            .then((b) => ((phases.launch = Date.now() - since), b))
            .then((b) => (b.context.once("close", () => (unpin(entry), forget())), b), (error) => (forget(), Promise.reject(error)));
          entry.browser = opening;
        }
        return entry.browser;
      },
      async closeBrowser() {
        const open = entry.browser;
        entry.browser = undefined;
        unpin(entry);
        await (await open?.catch(() => undefined))?.close();
      },
      refused,
      get robotCheckStreak() {
        return entry.robotCheckStreak;
      },
      get slowed() {
        return (entry.slowUntil ?? 0) > Date.now();
      },
      slowDown(ms) {
        entry.slowUntil = Math.max(entry.slowUntil ?? 0, Date.now() + Math.min(ms, SLOW_DOWN_MAX_MS));
      },
      watchRefused(listener) {
        (entry.watchers ??= new Set()).add(listener);
        return () => void entry.watchers?.delete(listener);
      },
      get pinned() {
        return entry.pinned;
      },
      set pinned(pinned) {
        if (entry.pinned !== pinned) unpin(entry);
        entry.pinned = pinned;
      },
    };
  }
}
