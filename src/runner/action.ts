import type { Reason } from "@yourcanvas/protocol/codes";
import type { ActionResult, RunAction } from "../actions.ts";
import { fill, type Scope } from "@yourcanvas/protocol/format/templates";
import type { LoadedOperation } from "@yourcanvas/protocol/format";
import { listLimit } from "../open/values.ts";
import { readHeld, runSteps } from "./read.ts";

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;

const shownTo = (ms: number) => (ms % 1000 ? 1 : ms % 60_000 ? 1000 : 60_000);

export function sameAsReceipt(row: unknown, receipt: unknown): boolean {
  if (typeof row === "string" && typeof receipt === "string" && ISO_TIME.test(row) && ISO_TIME.test(receipt)) {
    const [a, b] = [Date.parse(row), Date.parse(receipt)];
    const unit = Math.max(shownTo(a), shownTo(b));
    return Math.floor(a / unit) === Math.floor(b / unit);
  }
  return JSON.stringify(row) === JSON.stringify(receipt);
}

function filled(value: unknown, scope: Scope): unknown {
  if (typeof value === "string") return fill(value, scope);
  if (Array.isArray(value)) return value.map((v) => filled(v, scope));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, filled(v, scope)]));
  return value;
}

const CLOCK_SKEW_MS = 5_000;

const folded = (text: string) => text.replace(/\s+/g, " ").trim();
const SHARED_START = 12;

export function sameAsInput(row: unknown, given: unknown): boolean {
  if (typeof row !== "string") return false;
  const wanted = folded(given === undefined || given === null ? "" : String(given));
  const shown = folded(row);
  if (shown === wanted) return true;
  const cut = shown.replace(/\s*(…|\.\.\.)$/, "");
  if (cut.length < wanted.length) return cut.length >= Math.min(SHARED_START, wanted.length) && wanted.startsWith(cut);
  return shown.startsWith(`${wanted} `);
}

export function madeSince(receipt: Record<string, unknown>, clickedAt: number): boolean {
  if (typeof receipt.id === "string" && receipt.id) return true;
  const times = Object.values(receipt).filter((v): v is string => typeof v === "string" && ISO_TIME.test(v)).map(Date.parse);
  return !times.length || times.some((ms) => ms + shownTo(ms) > clickedAt - CLOCK_SKEW_MS);
}

function receiptRef(receipt: Record<string, unknown>): string {
  if (typeof receipt.id === "string" && receipt.id) return receipt.id;
  const time = Object.values(receipt).find((v) => typeof v === "string" && ISO_TIME.test(v));
  return typeof time === "string" ? time : "";
}

interface ActionRunnerOptions {
  budgetMs?: number;
}

export function actionRunner(options: ActionRunnerOptions = {}): RunAction {
  return async (held, run) => {
    const { pkg, operation, input } = run;
    const confirm = operation.manifest.confirm;
    const list = confirm && (pkg.operations.find((o) => o.id === confirm.operation)! as LoadedOperation);
    const matches = (rows: Array<Record<string, unknown>> | undefined, receipt: Record<string, unknown>) =>
      rows?.some((row) => confirm!.pairs.every((p) => (p.input !== undefined ? sameAsInput(row[p.row], input[p.input]) : sameAsReceipt(row[p.row], receipt[p.receipt!])))) ?? false;
    const confirmRead = async (scope: Scope): Promise<{ rows?: Array<Record<string, unknown>>; full?: boolean; failed?: string }> => {
      let listInput: unknown;
      try {
        listInput = filled(confirm!.input ?? {}, scope);
      } catch {
        listInput = undefined;
      }
      if (!list!.validateInput(listInput)) return { failed: `The input of the confirm read ${list!.id} could not be filled in` };
      const read = await readHeld(held, { who: "", account: run.account, pkg, operation: list!, input: listInput as Record<string, unknown> });
      if (read.outcome === "failed") return { failed: `The confirm read ${list!.id} failed (${read.reason})` };
      const rows = Object.values(read.output).find(Array.isArray) as Array<Record<string, unknown>> | undefined;
      return { rows, full: (rows?.length ?? 0) >= listLimit(list!.manifest, { ...scope, input: listInput as Record<string, unknown> }) };
    };
    const before = confirm?.absent ? (await confirmRead({ input, settings: run.account.settings })).rows ?? [] : [];
    const at = before.findIndex((row) => matches([row], {}));
    const key = (row: Record<string, unknown>) => JSON.stringify(confirm!.pairs.map((p) => row[p.row]));
    const farther = confirm?.absent === "last" ? before.slice(0, at) : before.slice(at + 1);
    const reachedPast = (rows: Array<Record<string, unknown>>) => {
      const keys = new Set(rows.map(key));
      return farther.some((row) => keys.has(key(row)));
    };
    const confirms = confirm !== undefined && (!confirm.absent || at !== -1);
    let clickedAt = 0;
    const steps = await runSteps(held, { who: "", account: run.account, pkg, operation, input, budgetMs: options.budgetMs }, {
      aboutToClick: () => ((clickedAt = Date.now()), run.aboutToClick()),
    });
    const uncertain = (reason: Reason, detail: string, input?: string): ActionResult => ({ outcome: "uncertain", reason, detail, ...(steps.after ? { after: steps.after } : {}), ...(input !== undefined ? { input } : {}) });
    if (steps.result.outcome === "failed") {
      const { reason, detail, input } = steps.result;
      return steps.clicked ? uncertain(reason, detail, input) : { outcome: "failed", reason, detail, ...(input !== undefined ? { input } : {}) };
    }
    const receipt = steps.result.output;
    const { closed, late } = await steps.leave(!confirms);
    if (!closed) return uncertain("not-confirmed", "The page did not close after the acting click, so what it sent last could not be checked.");
    const refusedLate = (): ActionResult => {
      const named = late.slice(0, 3).join(", ") + (late.length > 3 ? ` and ${late.length - 3} more` : "");
      return uncertain("refused-request", `After the acting click the page sent ${named} once the acting window had closed; it was refused, so the action may not have happened.`);
    };
    const fail = (detail: string): ActionResult => (late.length ? refusedLate() : uncertain("not-confirmed", detail));
    if (!madeSince(receipt, clickedAt)) {
      return fail("The receipt's time is before the acting click: it is of something the page showed before, so the receipt is not confirmed.");
    }
    if (!confirms) {
      if (late.length && !steps.confirmed) return refusedLate();
      return { outcome: "done", receipt, receiptRef: receiptRef(receipt) };
    }

    const after = await confirmRead(steps.scope);
    if (after.failed !== undefined) return fail(`${after.failed}, so the ${confirm!.absent ? "removal" : "receipt"} is not confirmed.`);
    const match = matches(after.rows, receipt);
    if (confirm!.absent && (match || after.rows === undefined)) {
      return fail(`A row of ${list!.id} still matches on ${confirm.pairs.map((p) => p.row).join(", ")}, so the removal is not confirmed.`);
    }
    if (confirm!.absent && (!reachedPast(after.rows!) || (confirm!.absent === "last" && after.full))) {
      return fail(`The confirm read ${list!.id} did not reach past where the row was, so its absence does not confirm the removal.`);
    }
    if (!confirm!.absent && !match) {
      return fail(`No row of ${list!.id} matches the receipt on ${confirm.pairs.map((p) => p.row).join(", ")}.`);
    }
    return { outcome: "done", receipt, receiptRef: receiptRef(receipt) };
  };
}
