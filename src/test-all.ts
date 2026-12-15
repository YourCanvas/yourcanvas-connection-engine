import { isTestFrom, type TestFrom } from "@yourcanvas/protocol/format/types";
import type { LoadedPackage } from "@yourcanvas/protocol/format";
import { Refusal } from "./errors.ts";
import { findAccountPackage, targetOf, testRead, type RunParts, type Target } from "./operations.ts";
import { getAccount } from "./accounts.ts";
import { Stopped } from "./runner/profiles.ts";
import { heldReason } from "./versions.ts";

type ReadState = "waiting" | "running" | "verified" | "failed" | "skipped" | "nothing-to-test-with" | "needs-a-value" | "not-run";

export interface TestAllRead {
  operation: string;
  state: ReadState;
  reason?: string;
  needs?: string;
  unlisted?: string[];
}

export interface TestAllView {
  account: string;
  state: "none" | "running" | "done" | "stopped";
  stopping?: true;
  startedAt?: string;
  reads: TestAllRead[];
}

const STOPS_ON_READ = new Set(["signed-out", "challenge", "other-account"]);
const STOPS_ON_REFUSAL = new Set(["account removed", "source removed", "source withdrawn", "no such account"]);

export function valueAt(value: unknown, path: string): unknown {
  let at = value;
  for (const key of path.split(".")) {
    if (Array.isArray(at)) {
      if (!/^(0|[1-9]\d{0,8})$/.test(key)) return undefined;
      at = at[Number(key)];
    } else if (at !== null && typeof at === "object" && Object.hasOwn(at, key)) {
      at = (at as Record<string, unknown>)[key];
    } else {
      return undefined;
    }
  }
  return at;
}

const fromsOf = (input: Record<string, unknown> | undefined): TestFrom[] => Object.values(input ?? {}).filter(isTestFrom);

export function planOf(pkg: LoadedPackage): TestAllRead[] {
  const reads = (pkg.operations as LoadedPackage["operations"][number][]).filter((o) => o.manifest.effect === "read");
  const takes = (o: (typeof reads)[number]) => fromsOf(o.manifest.test?.input)[0]?.$from;
  const required = (o: (typeof reads)[number]) => Array.isArray(o.manifest.input.required) && o.manifest.input.required.length > 0;
  return [...reads.filter((o) => !takes(o)), ...reads.filter((o) => takes(o))].map((o): TestAllRead => {
    if (!o.manifest.test && required(o)) return { operation: o.id, state: "needs-a-value" };
    const needs = takes(o);
    return { operation: o.id, state: "waiting", ...(needs ? { needs } : {}) };
  });
}

interface Job {
  view: TestAllView;
  given: Set<string>;
  abort: AbortController;
  stopped?: string;
}

export class TestAll {
  readonly #parts: RunParts;
  readonly #jobs = new Map<string, Job>();
  readonly #log: (line: string) => void;

  constructor(parts: RunParts, log: (line: string) => void) {
    this.#parts = parts;
    this.#log = log;
  }

  start(by: string, accountId: unknown): TestAllView {
    const { account, pkg } = findAccountPackage(this.#parts.db, this.#parts.packages, accountId);
    if (this.#jobs.get(account.id)?.view.state === "running") {
      throw new Refusal(409, "A Test all runs on this account already.", { code: "test all running" });
    }
    const given = new Set(pkg.operations.flatMap((o) => fromsOf(o.manifest.test?.input).map((f) => f.$from)));
    const reads = planOf(pkg).map((read): TestAllRead => {
      const operation = pkg.operations.find((o) => o.id === read.operation)!;
      const held = heldReason(this.#parts.db, { account, pkg, operation });
      return held ? { operation: read.operation, state: "not-run", reason: held } : read;
    });
    const job: Job = { view: { account: account.id, state: "running", startedAt: new Date().toISOString(), reads }, given, abort: new AbortController() };
    this.#jobs.set(account.id, job);
    const plan = viewOf(job);
    void this.#run(by, job).catch((error) => {
      this.#log(`Test all on ${account.id} ended in an error: ${(error as Error).message}`);
      for (const read of job.view.reads) if (read.state === "running") Object.assign(read, { state: "not-run", reason: "error" });
      this.#stopRest(job, "error");
      this.#end(job);
    });
    return plan;
  }

  get(accountId: unknown): TestAllView {
    const account = this.#account(accountId);
    const job = this.#jobs.get(account);
    return job ? viewOf(job) : { account, state: "none", reads: [] };
  }

  stop(accountId: unknown): TestAllView {
    const account = this.#account(accountId);
    const job = this.#jobs.get(account);
    if (!job) return { account, state: "none", reads: [] };
    if (job.view.state === "running" && !job.stopped) {
      job.stopped = "stopped";
      job.view.stopping = true;
      this.#stopRest(job, "stopped");
      job.abort.abort();
      this.#emit(job);
    }
    return viewOf(job);
  }

  #account(accountId: unknown): string {
    const account = typeof accountId === "string" ? getAccount(this.#parts.db, accountId) : undefined;
    if (!account) throw new Refusal(404, "There is no account with this id.", { code: "no such account" });
    return account.id;
  }

  async #run(by: string, job: Job): Promise<void> {
    const outputs = new Map<string, unknown>();
    const release = this.#parts.profiles?.lease?.(job.view.account);
    try {
      for (const read of job.view.reads) {
        if (read.state !== "waiting") continue;
        let target: Target;
        try {
          const { account, pkg } = findAccountPackage(this.#parts.db, this.#parts.packages, job.view.account);
          const operation = pkg.operations.find((o) => o.id === read.operation);
          if (!operation) {
            Object.assign(read, { state: "not-run", reason: "read removed" });
            this.#emit(job);
            continue;
          }
          target = targetOf(account, pkg, operation);
        } catch (error) {
          if (!(error instanceof Refusal)) throw error;
          const code = error.coded?.code;
          this.#stopRest(job, code === "no such account" ? "account removed" : code === "source withdrawn" ? code : "source removed");
          break;
        }
        const input = this.#inputOf(job, target, outputs);
        if ("state" in input) {
          Object.assign(read, input);
          this.#emit(job);
          continue;
        }
        read.state = "running";
        this.#emit(job);
        try {
          const chained = fromsOf(target.operation.manifest.test?.input).length > 0;
          const { result } = await testRead(this.#parts, by, target, input.input, { chained, person: true, signal: job.abort.signal });
          if (result.unlisted) read.unlisted = result.unlisted;
          if (result.outcome === "verified") {
            read.state = "verified";
            if (job.given.has(read.operation)) outputs.set(read.operation, result.output);
          } else {
            Object.assign(read, { state: "failed", reason: result.reason });
            if (STOPS_ON_READ.has(result.reason)) this.#stopRest(job, result.reason);
          }
        } catch (error) {
          if (error instanceof Stopped) {
            Object.assign(read, { state: "not-run", reason: "stopped" });
            this.#stopRest(job, "stopped");
          } else {
            const code = error instanceof Refusal ? error.coded?.code : undefined;
            if (!code || !STOPS_ON_REFUSAL.has(code)) throw error;
            Object.assign(read, { state: "not-run", reason: code === "no such account" ? "account removed" : code });
            this.#stopRest(job, read.reason!);
          }
        }
        this.#emit(job);
      }
      this.#end(job);
    } finally {
      release?.();
    }
  }

  #inputOf(job: Job, target: Target, outputs: Map<string, unknown>): { input: Record<string, unknown> } | Pick<TestAllRead, "state" | "needs"> {
    const input: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(target.operation.manifest.test?.input ?? {})) {
      if (!isTestFrom(value)) {
        input[name] = structuredClone(value);
        continue;
      }
      const from = job.view.reads.find((r) => r.operation === value.$from);
      if (from?.state !== "verified") return { state: "skipped", needs: value.$from };
      const found = valueAt(outputs.get(value.$from), value.path);
      if (found === undefined) return { state: "nothing-to-test-with", needs: value.$from };
      input[name] = found;
    }
    if (!target.operation.validateInput(input)) {
      const needs = fromsOf(target.operation.manifest.test?.input)[0]?.$from;
      return needs ? { state: "nothing-to-test-with", needs } : { state: "needs-a-value" };
    }
    return { input };
  }

  #stopRest(job: Job, reason: string): void {
    job.stopped ??= reason;
    for (const read of job.view.reads) if (read.state === "waiting") Object.assign(read, { state: "not-run", reason });
  }

  #end(job: Job): void {
    delete job.view.stopping;
    job.view.state = job.stopped ? "stopped" : "done";
    this.#emit(job);
  }

  #emit(job: Job): void {
    this.#parts.events.emit("test all", viewOf(job));
  }
}

const viewOf = (job: Job): TestAllView => structuredClone(job.view);
