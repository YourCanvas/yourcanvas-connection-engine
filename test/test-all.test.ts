import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { loadPackage, type LoadedPackage } from "@yourcanvas/protocol/format";
import { createKey, EngineClient } from "../src/client/client.ts";
import { Refusal } from "../src/errors.ts";
import { listOperations, targetOf, testRead } from "../src/operations.ts";
import type { Events } from "../src/protocol/events.ts";
import { Stopped, type Profiles } from "../src/runner/profiles.ts";
import type { ReadResult } from "../src/runner/read.ts";
import { readLog, openStore } from "../src/store.ts";
import { TestAll, valueAt, type TestAllView } from "../src/test-all.ts";
import { accountIn } from "./support/accounts.ts";
import { nextEvent } from "./support/actions.ts";
import { TEST_HOST_KEY, testEngine } from "./support/engine.ts";
import { Keys } from "../src/keys.ts";
import { gallerySource } from "./support/gallery.ts";
import { testHome } from "./support/home.ts";

const ID = "18c2f0a1b2c3d4e5";
const MAIL = { id: ID, from: "Anna", fromAddress: "anna@mail.test", subject: "Vrijdag", snippet: "Zullen we", receivedAt: "2026-12-04T09:00:00.000Z", unread: true };
const verified = (output: Record<string, unknown>): ReadResult => ({ outcome: "verified", output });
const failed = (reason: string): ReadResult => ({ outcome: "failed", reason, detail: "" } as ReadResult);

type Answer = ReadResult | Promise<ReadResult> | (() => ReadResult | Promise<ReadResult>);

function bench(t: TestContext, source: string, edit: Record<string, (o: any) => void> = {}) {
  const only = ({ gmail: ["inbox.list", "mail.open"], reddit: ["feed.list", "search.list", "post.comments"] } as Record<string, string[]>)[source];
  const { home } = testHome(t);
  const db = openStore(home);
  t.after(() => db.close());
  const dir = mkdtempSync(path.join(os.tmpdir(), "yce-test-all-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(gallerySource(source), dir, { recursive: true });
  if (only) {
    for (const file of readdirSync(path.join(dir, "operations"))) if (!only.includes(file.replace(/\.json$/, ""))) rmSync(path.join(dir, "operations", file));
    const srcPath = path.join(dir, "source.json");
    const srcJson = JSON.parse(readFileSync(srcPath, "utf8"));
    delete srcJson.implements;
    writeFileSync(srcPath, JSON.stringify(srcJson));
    for (const file of readdirSync(dir).filter((f) => f.startsWith("words."))) {
      const words = JSON.parse(readFileSync(path.join(dir, file), "utf8"));
      words.operations = Object.fromEntries(Object.entries(words.operations ?? {}).filter(([id]) => only.includes(id)));
      writeFileSync(path.join(dir, file), JSON.stringify(words));
    }
  }
  for (const [file, change] of Object.entries(edit)) {
    const value = JSON.parse(readFileSync(path.join(dir, file), "utf8"));
    change(value);
    writeFileSync(path.join(dir, file), JSON.stringify(value));
  }
  const pkg = loadPackage(dir);
  const packages: LoadedPackage[] = [pkg];
  const account = accountIn(db, packages, { source, name: "anna@mail.test" });
  const inputs: Array<[string, unknown]> = [];
  for (const o of pkg.operations) {
    const check = o.validateInput;
    o.validateInput = Object.assign((input: unknown) => (inputs.push([o.id, input]), check(input)), check) as typeof check;
  }
  const answers: Record<string, Answer> = {};
  const ran: string[] = [];
  const originOnly: string[] = [];
  const paced: Array<[string, boolean]> = [];
  const leases: Array<string> = [];
  const profiles = {
    lease: (accountId: string) => {
      leases.push(`hold:${accountId}`);
      return () => leases.push(`release:${accountId}`);
    },
    task: async (_account: unknown, _pkg: unknown, _fn: unknown, { operation, originOnly: only, paced: waits, person, signal }: { operation: string; originOnly?: boolean; paced?: boolean; person?: boolean; signal?: AbortSignal }) => {
      if (signal?.aborted) throw new Stopped();
      ran.push(operation);
      paced.push([operation, !!waits && !person]);
      if (only) originOnly.push(operation);
      const answer = answers[operation];
      if (!answer) throw new Error(`no answer for ${operation}`);
      const work = Promise.resolve(typeof answer === "function" ? answer() : answer);
      if (!signal) return work;
      return new Promise<ReadResult>((resolve, reject) => {
        const onAbort = () => reject(new Stopped());
        signal.addEventListener("abort", onAbort, { once: true });
        work.then(
          (v) => (signal.removeEventListener("abort", onAbort), resolve(v)),
          (e) => (signal.removeEventListener("abort", onAbort), reject(e)),
        );
      });
    },
  } as unknown as Profiles;
  const events: Array<{ type: string; data: any }> = [];
  const hub = { emit: (type: string, data: unknown) => events.push({ type, data: structuredClone(data) }) } as unknown as import("../src/protocol/events.ts").EventHub;
  const lines: string[] = [];
  const testAll = new TestAll({ db, packages, profiles, events: hub, open: undefined! }, (line) => lines.push(line));
  const ended = async (): Promise<TestAllView> => {
    for (let i = 0; i < 500; i++) {
      const view = testAll.get(account.id);
      if (view.state !== "running") return view;
      await new Promise((r) => setTimeout(r, 2));
    }
    throw new Error("Test all never ended");
  };
  const tests = () => Object.fromEntries(listOperations(db, packages, new Keys(TEST_HOST_KEY)).map((o) => [o.id, o.test?.[account.id]?.outcome]));
  return { db, pkg, packages, account, testAll, answers, ran, originOnly, paced, leases, inputs, events, lines, ended, tests, profiles, hub };
}

function held(result: ReadResult) {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let started!: () => void;
  const begun = new Promise<void>((r) => (started = r));
  return { answer: async () => (started(), await gate, result), release, begun };
}

const states = (view: TestAllView) => view.reads.map((r) => [r.operation, r.state, ...(r.reason ? [r.reason] : []), ...(r.needs ? [`needs ${r.needs}`] : [])]);

test("a value from a list goes to the next read and stays in the engine: never in an answer, an event or the log", async (t) => {
  const b = bench(t, "gmail");
  b.answers["inbox.list"] = verified({ items: [MAIL] });
  b.answers["mail.open"] = verified({ id: ID, from: "Anna", fromAddress: "anna@mail.test", subject: "Vrijdag", sentAt: "2026-12-04T09:00:00.000Z", text: "" });
  const plan = b.testAll.start("laptop", b.account.id);
  assert.deepEqual(states(plan), [["inbox.list", "waiting"], ["mail.open", "waiting", "needs inbox.list"]], "the read that gives a value runs first");
  const view = await b.ended();
  assert.equal(view.state, "done");
  assert.deepEqual(states(view), [["inbox.list", "verified"], ["mail.open", "verified", "needs inbox.list"]]);
  assert.deepEqual(b.inputs.filter(([id]) => id === "mail.open").map(([, input]) => input).at(-1), { id: ID }, "the first mail's id");
  assert.deepEqual(b.tests(), { "inbox.list": "verified", "mail.open": "verified" }, "both kept as the single Test keeps them");
  const said = JSON.stringify([view, b.events, readLog(b.db, {})]);
  assert.ok(!said.includes(ID), "the id is in no answer, event or log line");
  assert.deepEqual(b.originOnly, ["mail.open"], "a refused request of the read that takes it is logged with its origin only");
  assert.ok(b.events.some((e) => e.type === "run finished" && e.data.operation === "mail.open"), "each read's own run finished");
  assert.deepEqual(b.events.filter((e) => e.type === "test all").at(-1)!.data, view);
});

test("Test all and a single Test both skip minIntervalMs pacing (owner, 11 December 2026), and Test all holds a profile lease across the job", async (t) => {
  const b = bench(t, "gmail");
  b.answers["inbox.list"] = verified({ items: [MAIL] });
  b.answers["mail.open"] = verified({ id: ID, from: "Anna", fromAddress: "anna@mail.test", subject: "Vrijdag", sentAt: "2026-12-04T09:00:00.000Z", text: "" });
  b.testAll.start("laptop", b.account.id);
  await b.ended();
  assert.deepEqual(b.paced, [["inbox.list", false], ["mail.open", false]], "Test all skips minIntervalMs pacing");
  assert.deepEqual(b.leases, [`hold:${b.account.id}`, `release:${b.account.id}`], "one profile lease held across the whole job");
  const parts = { db: b.db, packages: b.packages, profiles: b.profiles, events: b.hub, open: undefined! };
  const target = targetOf(b.account, b.pkg, b.pkg.operations.find((o) => o.id === "inbox.list")!);
  await testRead(parts, "laptop", target, {});
  assert.deepEqual(b.paced.at(-1), ["inbox.list", false], "a single Test runs at once too");
});

test("a read whose page asked for addresses off the source's lists names them in its row, verified or failed", async (t) => {
  const b = bench(t, "reddit");
  b.answers["feed.list"] = { ...verified({ items: [] }), unlisted: ["https://b.thumbs.redditmedia.com"] } as ReadResult;
  b.answers["search.list"] = { ...failed("incomplete"), unlisted: ["https://gql.reddit.com"] } as ReadResult;
  const view = (b.testAll.start("laptop", b.account.id), await b.ended());
  assert.deepEqual(view.reads.map((r) => [r.operation, r.state, r.unlisted]), [
    ["feed.list", "verified", ["https://b.thumbs.redditmedia.com"]],
    ["search.list", "failed", ["https://gql.reddit.com"]],
    ["post.comments", "nothing-to-test-with", undefined],
  ]);
});

test("soft fail: a failed read stops only the reads that take a value from it", async (t) => {
  const b = bench(t, "reddit");
  b.answers["feed.list"] = failed("incomplete");
  b.answers["search.list"] = verified({ items: [] });
  const view = (b.testAll.start("laptop", b.account.id), await b.ended());
  assert.equal(view.state, "done");
  assert.deepEqual(states(view), [
    ["feed.list", "failed", "incomplete"],
    ["search.list", "verified"],
    ["post.comments", "skipped", "needs feed.list"],
  ]);
  assert.deepEqual(b.ran, ["feed.list", "search.list"]);
  assert.deepEqual(b.tests(), { "feed.list": "failed", "search.list": "verified", "post.comments": undefined }, "a skipped read keeps nothing");
  assert.deepEqual(b.inputs.find(([id]) => id === "feed.list")![1], { limit: 5 }, "the package's own value");
});

test("an empty inbox leaves nothing to test the next read with; it keeps nothing", async (t) => {
  const b = bench(t, "gmail");
  b.answers["inbox.list"] = verified({ items: [] });
  const view = (b.testAll.start("laptop", b.account.id), await b.ended());
  assert.deepEqual(states(view), [["inbox.list", "verified"], ["mail.open", "nothing-to-test-with", "needs inbox.list"]]);
  assert.deepEqual(b.ran, ["inbox.list"]);
  assert.deepEqual(b.tests(), { "inbox.list": "verified", "mail.open": undefined });
});

test("a value that does not fit the read's input is not used: nothing to test with", async (t) => {
  const b = bench(t, "gmail");
  b.answers["inbox.list"] = verified({ items: [{ ...MAIL, id: "../../settings" }] });
  const view = (b.testAll.start("laptop", b.account.id), await b.ended());
  assert.deepEqual(states(view), [["inbox.list", "verified"], ["mail.open", "nothing-to-test-with", "needs inbox.list"]]);
  assert.deepEqual(b.ran, ["inbox.list"]);
});

test("a read with a required input and no test block needs a value, and does not run", async (t) => {
  const b = bench(t, "gmail", { "operations/mail.open.json": (o) => delete o.test });
  b.answers["inbox.list"] = verified({ items: [MAIL] });
  const plan = b.testAll.start("laptop", b.account.id);
  assert.deepEqual(states(plan), [["inbox.list", "waiting"], ["mail.open", "needs-a-value"]]);
  assert.deepEqual(states(await b.ended()), [["inbox.list", "verified"], ["mail.open", "needs-a-value"]]);
  assert.deepEqual(b.ran, ["inbox.list"]);
});

test("a robot check stops the rest at once: not run, with why", async (t) => {
  const b = bench(t, "reddit");
  b.answers["feed.list"] = failed("challenge");
  const view = (b.testAll.start("laptop", b.account.id), await b.ended());
  assert.equal(view.state, "stopped");
  assert.deepEqual(states(view), [
    ["feed.list", "failed", "challenge"],
    ["search.list", "not-run", "challenge"],
    ["post.comments", "not-run", "challenge", "needs feed.list"],
  ]);
  assert.deepEqual(b.ran, ["feed.list"]);
});

test("the account removed while a read runs stops the rest; nothing is kept for that read", async (t) => {
  const b = bench(t, "reddit");
  b.answers["feed.list"] = () => {
    throw new Refusal(410, "This account was removed while it ran.", { code: "account removed" });
  };
  const view = (b.testAll.start("laptop", b.account.id), await b.ended());
  assert.deepEqual(states(view), [
    ["feed.list", "not-run", "account removed"],
    ["search.list", "not-run", "account removed"],
    ["post.comments", "not-run", "account removed", "needs feed.list"],
  ]);
  assert.deepEqual(b.tests(), { "feed.list": undefined, "search.list": undefined, "post.comments": undefined });
});

test("one Test all per account at a time; a stop sets stopping, aborts the in-flight read as not-run, and runs no other", async (t) => {
  const b = bench(t, "reddit");
  const first = held(verified({ items: [{ post: "abc123" }] }));
  b.answers["feed.list"] = first.answer;
  b.testAll.start("laptop", b.account.id);
  await first.begun;
  assert.throws(() => b.testAll.start("laptop", b.account.id), (e: Refusal) => e.status === 409 && e.coded?.code === "test all running");
  const stopping = b.testAll.stop(b.account.id);
  assert.equal(stopping.state, "running");
  assert.equal(stopping.stopping, true, "marked stopping while the abort winds down");
  assert.deepEqual(states(stopping), [
    ["feed.list", "running"],
    ["search.list", "not-run", "stopped"],
    ["post.comments", "not-run", "stopped", "needs feed.list"],
  ]);
  const view = await b.ended();
  first.release();
  assert.equal(view.state, "stopped");
  assert.equal(view.stopping, undefined, "stopping cleared once ended");
  assert.deepEqual(states(view), [
    ["feed.list", "not-run", "stopped"],
    ["search.list", "not-run", "stopped"],
    ["post.comments", "not-run", "stopped", "needs feed.list"],
  ]);
  assert.deepEqual(b.ran, ["feed.list"]);
  assert.deepEqual(b.tests()["feed.list"], undefined, "an aborted read is not kept as a test");
  assert.deepEqual(b.leases, [`hold:${b.account.id}`, `release:${b.account.id}`]);
  b.answers["feed.list"] = failed("incomplete");
  b.answers["search.list"] = verified({ items: [] });
  b.testAll.start("laptop", b.account.id);
  assert.equal((await b.ended()).state, "done");
});

test("before any Test all, there is none; it runs the source's reads", (t) => {
  const b = bench(t, "gmail");
  assert.deepEqual(b.testAll.get(b.account.id), { account: b.account.id, state: "none", reads: [] });
  b.answers["inbox.list"] = verified({ items: [] });
  assert.deepEqual(b.testAll.start("laptop", b.account.id).reads.map((r) => r.operation), ["inbox.list", "mail.open"]);
  assert.throws(() => b.testAll.get("nobody"), (e: Refusal) => e.coded?.code === "no such account");
});

test("a path reads an object's own fields and a list's positions only", () => {
  const output = { items: [{ id: "a" }, { id: "b" }] };
  assert.equal(valueAt(output, "items.1.id"), "b");
  for (const path of ["items.length", "items.01", "items.-1", "items.9", "items.0.constructor", "__proto__", "toString", "items.0.id.length"]) {
    assert.equal(valueAt(output, path), undefined, path);
  }
});

test("over HTTP: 202 with the plan, 409 while it runs, its state by GET and as events, a stop by DELETE; a person's only", async (t) => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let asked = 0;
  const engine = await testEngine(t, {
    packages: [gallerySource("weather")],
    fetcher: (async (request: { url: string }) => {
      asked++;
      await gate;
      return { url: request.url, ok: false, reason: "unreachable", detail: "The service did not answer." };
    }) as never,
  });
  const device = new EngineClient(engine.url, createKey());
  await engine.add(device);
  const here = await device.json("POST", "/accounts", { source: "weather", name: "Amsterdam" });
  const told = await nextEvent(t, device, "test all");
  const plan = await device.json("POST", `/accounts/${here.id}/test-all`);
  assert.deepEqual(plan, { account: here.id, state: "running", startedAt: plan.startedAt, reads: ["forecast.hours", "forecast.now", "sun.today"].map((operation) => ({ operation, state: "waiting" })) });
  assert.ok(Date.parse(plan.startedAt) > 0);
  assert.deepEqual((await told()).reads[0], { operation: "forecast.hours", state: "running" });
  await assert.rejects(device.json("POST", `/accounts/${here.id}/test-all`), /"code":"test all running"/);
  const stopped = await device.json("DELETE", `/accounts/${here.id}/test-all`);
  assert.equal(stopped.stopping, true);
  assert.deepEqual(stopped.reads.map((r: { state: string }) => r.state), ["running", "not-run", "not-run"]);
  let view: Events["test all"];
  do view = await told(); while (view.state === "running");
  release();
  assert.equal(view.stopping, undefined);
  assert.deepEqual(view, await device.json("GET", `/accounts/${here.id}/test-all`));
  assert.deepEqual(view.reads.map((r) => [r.state, r.reason]), [["not-run", "stopped"], ["not-run", "stopped"], ["not-run", "stopped"]]);
  assert.equal(asked, 1);
  await assert.rejects(device.json("GET", "/accounts/nobody/test-all"), /"code":"no such account"/);
  const assistant = await engine.assistant();
  await assert.rejects(assistant.json("POST", `/accounts/${here.id}/test-all`), /An engine may not do this/);
});
