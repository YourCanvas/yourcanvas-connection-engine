import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, readFileSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { test } from "node:test";
import { loadPackage } from "@yourcanvas/protocol/format";
import { seedActionSwitches } from "../src/operations.ts";
import { openStore, pruneStore, SCHEMA_VERSION, STEPS, type Step } from "../src/store.ts";
import { gallerySource } from "./support/gallery.ts";
import { testHome } from "./support/home.ts";

const TABLES = ["nonces", "accounts", "password_fills", "engine", "actions",
  "tokens", "log", "open_cache", "open_cache_users", "sessions", "gallery_bundle", "read_switches"];
const version = (db: DatabaseSync) => (db.prepare("pragma user_version").get() as { user_version: number }).user_version;
const schema = (db: DatabaseSync) => db.prepare("select type, name, sql from sqlite_schema order by name").all();

test("a new store gets every table and the schema's version; opening it again changes nothing", (t) => {
  const { home } = testHome(t);
  const first = openStore(home);
  assert.equal(version(first), SCHEMA_VERSION);
  for (const table of TABLES) first.prepare(`select count(*) from ${table}`).get();
  for (const gone of ["devices", "pairing_codes", "engine_codes", "device_roles"]) {
    assert.throws(() => first.prepare(`select count(*) from ${gone}`).get(), /no such table/, "the host keeps the devices");
  }
  first.exec(`insert into accounts (id, source, name, settings, added_at, added_by) values ('a1', 'webmail', 'anna', '{}', '2026-11-29T10:00:00Z', 'laptop')`);
  const made = schema(first);
  first.close();
  const again = openStore(home);
  t.after(() => again.close());
  assert.equal(version(again), SCHEMA_VERSION);
  assert.deepEqual(schema(again), made);
  assert.equal((again.prepare("select count(*) as n from accounts").get() as { n: number }).n, 1);
});

const ADD_NOTE: Step = "alter table accounts add column note text";
const FILL_NOTE: Step = (db) => void db.prepare("update accounts set note = 'kept'").run();
const FAILS: Step = "alter table no_such_table add column x text";
const rows = (db: DatabaseSync, sql: string) => db.prepare(sql).all().map((r) => ({ ...r }));
const refusal = (file: string) => `The store ${file} was made by another version of the engine and is not read: move it out of the home to start empty.`;

function storeOfToday(home: string) {
  const db = openStore(home);
  db.exec(`insert into accounts (id, source, name, settings, added_at, added_by) values ('a1', 'webmail', 'anna', '{}', '2026-11-29T10:00:00Z', 'laptop')`);
  db.exec(`insert into log (at, who, event) values ('2026-11-29T10:00:00Z', 'host', 'account added')`);
  const before = { version: version(db), schema: schema(db), accounts: rows(db, "select * from accounts"), log: rows(db, "select * from log") };
  db.close();
  return before;
}

test("a store at today's version is brought up step by step, its rows kept, and opened again as it is", (t) => {
  const { home } = testHome(t);
  const before = storeOfToday(home);
  const db = openStore(home, [...STEPS, ADD_NOTE, FILL_NOTE]);
  assert.equal(version(db), SCHEMA_VERSION + 2);
  assert.deepEqual(rows(db, "select id, note from accounts"), [{ id: "a1", note: "kept" }]);
  assert.deepEqual(rows(db, "select * from log"), before.log);
  const upgraded = schema(db);
  db.close();
  const again = openStore(home, [...STEPS, ADD_NOTE, FILL_NOTE]);
  t.after(() => again.close());
  assert.equal(version(again), SCHEMA_VERSION + 2);
  assert.deepEqual(schema(again), upgraded, "no step runs twice");
});

test("a store of version 11 is brought up to 12: its actions kept, each without a key, and a key used once per engine", (t) => {
  const { home } = testHome(t);
  const old = openStore(home, STEPS.slice(0, 1));
  old.exec(`insert into actions (id, nonce, asked_by, asked_at, account, source, operation, digest, input, input_sha256, fields, expires_at, status)
            values ('x1', 'n1', 'token:t1', 1, 'a1', 'webmail', 'mail.send', 'd', '{}', 's', '{}', 2, 'done')`);
  old.close();
  const db = openStore(home, STEPS.slice(0, 2));
  t.after(() => db.close());
  assert.equal(version(db), 12);
  assert.deepEqual(rows(db, "select id, status, ask_key, ask_key_by from actions"), [{ id: "x1", status: "done", ask_key: null, ask_key_by: null }]);
  const keyed = (id: string, by: string) => db.prepare(`insert into actions (id, nonce, asked_by, asked_at, account, source, operation, digest, input, input_sha256, fields, expires_at, status, ask_key, ask_key_by)
            values (?, ?, 'token:t1', 1, 'a1', 'webmail', 'mail.send', 'd', '{}', 's', '{}', 2, 'pending', 'k', ?)`).run(id, `n-${id}`, by);
  keyed("x2", "engine-1");
  keyed("x3", "engine-2");
  assert.throws(() => keyed("x4", "engine-1"), /UNIQUE/);
});

test("a store of version 12 is brought up to 13: its accounts kept, each with its source's pacing, and an own wait kept per account", (t) => {
  const { home } = testHome(t);
  const old = openStore(home, STEPS.slice(0, 2));
  old.exec(`insert into accounts values ('a1', 'webmail', 'anna', '{}', '2026-11-29T10:00:00Z', 'laptop')`);
  old.close();
  const db = openStore(home, STEPS.slice(0, 3));
  t.after(() => db.close());
  assert.equal(version(db), 13);
  assert.deepEqual(rows(db, "select id, name, min_interval_ms from accounts"), [{ id: "a1", name: "anna", min_interval_ms: null }]);
  db.exec("update accounts set min_interval_ms = 2500 where id = 'a1'");
  assert.deepEqual(rows(db, "select min_interval_ms from accounts"), [{ min_interval_ms: 2500 }]);
});

test("a store of version 13 is brought up to 14: its accounts kept, each its source's kind with a profile of its own", (t) => {
  const { home } = testHome(t);
  const old = openStore(home, STEPS.slice(0, 3));
  old.exec(`insert into accounts (id, source, name, settings, added_at, added_by, min_interval_ms) values ('a1', 'gmail', 'anna@example.com', '{}', '2026-11-29T10:00:00Z', 'laptop', 2500)`);
  old.close();
  const db = openStore(home, STEPS.slice(0, 4));
  t.after(() => db.close());
  assert.equal(version(db), 14);
  assert.deepEqual(rows(db, "select id, name, min_interval_ms, kind, profile, secret from accounts"), [{ id: "a1", name: "anna@example.com", min_interval_ms: 2500, kind: null, profile: null, secret: null }]);
  db.exec(`insert into accounts (id, source, name, settings, added_at, added_by, kind) values ('c1', 'youtube', 'YouTube', '{}', '2026-12-06T10:00:00Z', 'laptop', 'open')`);
  db.exec("insert into accounts (id, source, name, settings, added_at, added_by, profile) values ('y1', 'youtube', 'anna@example.com', '{}', '2026-12-06T10:00:00Z', 'laptop', 'a1')");
  assert.throws(() => db.exec("insert into accounts (id, source, name, settings, added_at, added_by, kind) values ('x', 'youtube', 'x', '{}', '', '', 'signed-in')"), /CHECK/);
});

test("a store of version 14 is brought up to 15: its accounts, tokens and actions kept, each with no scope; an MCP server's tools go with its account", (t) => {
  const { home } = testHome(t);
  const old = openStore(home, STEPS.slice(0, 4));
  old.exec(`insert into accounts (id, source, name, settings, added_at, added_by) values ('a1', 'webmail', 'anna', '{}', '2026-11-29T10:00:00Z', 'laptop')`);
  old.exec(`insert into tokens (id, secret_sha256, kind, accounts, issued_by, issued_at, expires_at) values ('t1', 's', 'run', '[]', 'assistant-engine', 1, 2)`);
  old.exec(`insert into actions (id, nonce, asked_by, asked_at, account, source, operation, digest, input, input_sha256, fields, expires_at, status)
            values ('x1', 'n1', 'token:t1', 1, 'a1', 'webmail', 'mail.send', 'd', '{}', 's', '{}', 2, 'done')`);
  old.close();
  const db = openStore(home, STEPS.slice(0, 5));
  t.after(() => db.close());
  assert.equal(version(db), 15);
  assert.deepEqual([rows(db, "select id, source from accounts"), rows(db, "select id, scope from tokens"), rows(db, "select id, scope from actions")],
    [[{ id: "a1", source: "webmail" }], [{ id: "t1", scope: null }], [{ id: "x1", scope: null }]]);
  db.exec(`insert into accounts (id, source, name, settings, added_at, added_by) values ('m1', 'mcp:m1', 'Linear', '{"url":"https://mcp.example/mcp"}', '2026-12-06T10:00:00Z', 'laptop')`);
  db.exec("insert into mcp_servers (account, listed_at, problem, keyed, named) values ('m1', null, null, 0, 0)");
  db.exec(`insert into mcp_tools values ('m1', 'search', '{}', 'd', '{}', 'd', '{}', 1, 'ask')`);
  assert.throws(() => db.exec(`insert into mcp_tools values ('m1', 'other', null, null, null, null, '{}', 1, 'always')`), /CHECK/);
  db.exec("delete from accounts where id = 'm1'");
  assert.deepEqual([rows(db, "select * from mcp_servers"), rows(db, "select * from mcp_tools")], [[], []]);
});

test("a store of version 15 is brought up to 16: every account kept with its actions off, which only a source whose actions start off reads (A2)", (t) => {
  const { home } = testHome(t);
  const old = openStore(home, STEPS.slice(0, 5));
  old.exec(`insert into accounts (id, source, name, settings, added_at, added_by) values ('a1', 'x', 'anna', '{}', '2026-11-29T10:00:00Z', 'laptop')`);
  old.exec(`insert into accounts (id, source, name, settings, added_at, added_by) values ('a2', 'gmail', 'anna@gmail.test', '{}', '2026-11-29T10:00:00Z', 'laptop')`);
  old.close();
  const db = openStore(home, STEPS.slice(0, 6));
  t.after(() => db.close());
  assert.equal(version(db), 16);
  assert.deepEqual(rows(db, "select id, source, actions_on from accounts order by id"), [{ id: "a1", source: "x", actions_on: 0 }, { id: "a2", source: "gmail", actions_on: 0 }]);
  assert.throws(() => db.exec("update accounts set actions_on = 2 where id = 'a1'"), /CHECK/);
});

test("a store of version 16 is brought up to 17: each switch on Ask first without a grant, each action not standing; once the packages are loaded each account's actions get their switch, on (V17)", (t) => {
  const { home } = testHome(t);
  const old = openStore(home, STEPS.slice(0, 6));
  const add = old.prepare(`insert into accounts (id, source, name, settings, added_at, added_by, actions_on) values (?, ?, ?, '{}', '2026-12-01T10:00:00Z', 'laptop', ?)`);
  add.run("x-on", "x", "annadewit", 1);
  add.run("x-off", "x", "bramdewit", 0);
  add.run("gmail", "gmail", "anna@gmail.test", 0);
  old.exec(`insert into read_switches (account, operation, is_on) values ('gmail', 'inbox.list', 1)`);
  old.exec(`insert into actions (id, nonce, asked_by, asked_at, account, source, operation, digest, input, input_sha256, fields, expires_at, status)
            values ('a1', 'n1', 'token:t', 0, 'gmail', 'gmail', 'mail.star', 'd', '{}', 's', '{}', 1, 'done')`);
  old.close();
  const db = openStore(home, STEPS.slice(0, 7));
  t.after(() => db.close());
  assert.equal(version(db), 17);
  assert.deepEqual(rows(db, "select account, operation, is_on, mode, grant_by, grant_fields, grant_sig from read_switches"),
    [{ account: "gmail", operation: "inbox.list", is_on: 1, mode: "ask", grant_by: null, grant_fields: null, grant_sig: null }]);
  assert.deepEqual(rows(db, "select id, status, standing from actions"), [{ id: "a1", status: "done", standing: null }]);
  assert.throws(() => db.exec("update read_switches set mode = 'always'"), /CHECK/);

  const packages = ["x", "gmail"].map((id) => loadPackage(gallerySource(id)));
  const actionsOf = (id: string) => packages.find((p) => p.source.id === id)!.operations.filter((o) => o.manifest.effect === "action").map((o) => o.id).sort();
  seedActionSwitches(db, packages);
  const switches = (account: string) => rows(db, `select operation, is_on from read_switches where account = '${account}' and operation in (select value from json_each('${JSON.stringify([...actionsOf("x"), ...actionsOf("gmail")])}')) order by operation`);
  assert.deepEqual(switches("x-on"), actionsOf("x").map((operation) => ({ operation, is_on: 1 })), "X's actions on");
  assert.deepEqual(switches("x-off"), actionsOf("x").map((operation) => ({ operation, is_on: 1 })), "whatever its old switch was");
  assert.deepEqual(switches("gmail"), actionsOf("gmail").map((operation) => ({ operation, is_on: 1 })), "Gmail's on, as it had no switch");
  db.exec("update read_switches set is_on = 0 where account = 'gmail'");
  seedActionSwitches(db, packages);
  assert.equal(rows(db, "select count(*) as n from read_switches where account = 'gmail' and is_on = 1")[0]!.n, 0);
});

test("a store of version 17 is brought up to 18: the bundle taken kept, with no key and no floor per key until it is taken again (V7)", (t) => {
  const { home } = testHome(t);
  const old = openStore(home, STEPS.slice(0, 7));
  old.exec(`insert into gallery_bundle (one, serial, sha256, made_at, withdrawn, refreshed_at) values (1, 22, 'ab', '2026-12-08T10:00:00Z', '[]', '2026-12-08T10:00:00Z')`);
  old.close();
  const db = openStore(home, STEPS.slice(0, 8));
  t.after(() => db.close());
  assert.equal(version(db), 18);
  assert.deepEqual(rows(db, "select serial, sha256, signer from gallery_bundle"), [{ serial: 22, sha256: "ab", signer: null }]);
  assert.deepEqual(rows(db, "select * from gallery_floors"), []);
  db.exec("insert into gallery_floors (signer, serial) values ('key', 22)");
  assert.throws(() => db.exec("insert into gallery_floors (signer, serial) values ('key', 23)"), /UNIQUE/);
});

test("tokens go a day after they ended; a settled action's input and page text after 30 days, its row and outcome kept", (t) => {
  const db = openStore(testHome(t).home);
  t.after(() => db.close());
  const day = 24 * 60 * 60_000;
  const now = Date.parse("2026-12-03T12:00:00.000Z");
  const token = db.prepare(`insert into tokens (id, secret_sha256, kind, accounts, issued_by, issued_at, expires_at, ended_at, ended_why)
                            values (?, ?, 'run', '["a1"]', 'assistant-engine', 0, ?, ?, ?)`);
  token.run("ended-2-days-ago", "s1", now + day, now - 2 * day, "session closed");
  token.run("expired-2-days-ago", "s2", now - 2 * day, null, null);
  token.run("ended-an-hour-ago", "s3", now + day, now - 3_600_000, "revoked");
  token.run("in-use", "s4", now + day, null, null);
  token.run("revoked-after-it-expired", "s5", now - 2 * day, now - 3_600_000, "revoked");
  const action = db.prepare(`insert into actions (id, nonce, asked_by, asked_at, account, source, operation, digest, input, input_sha256, fields, expires_at, status,
                             decided_at, finished_at, receipt, after, settled_by) values (?, ?, 'token:x', 0, 'a1', 'webmail', 'mail.send', 'd', '{"to":"anna"}', 's', '{}', ?, ?, ?, ?, ?, ?, ?)`);
  const old = now - 31 * day;
  const recent = now - 29 * day;
  action.run("done-old", "n1", old, "done", null, old, '{"id":"sent-1"}', null, null);
  action.run("denied-old", "n2", old + 1, "denied", old, null, null, null, null);
  action.run("expired-old", "n3", old, "expired", null, null, null, null, null);
  action.run("left-pending-old", "n4", old, "pending", null, null, null, null, null);
  action.run("uncertain-settled-old", "n5", old, "uncertain", null, old, null, "the page after", "laptop");
  action.run("uncertain-old", "n6", old, "uncertain", null, old, null, "the page after", null);
  action.run("done-recent", "n7", recent, "done", null, recent, '{"id":"sent-2"}', null, null);
  action.run("pending", "n8", now + 60_000, "pending", null, null, null, null, null);
  action.run("marked-done-yesterday", "n9", old, "done", null, old, null, "the page after", "laptop");
  const tool = db.prepare(`insert into actions (id, nonce, asked_by, asked_at, account, source, operation, digest, input, input_sha256, fields, expires_at, status,
                           decided_at, finished_at, receipt) values (?, ?, 'token:x', 0, 'm1', 'mcp:m1', 'save', 'd', '{}', 's', '{}', ?, 'done', ?, ?, ?)`);
  const answer = JSON.stringify({ content: [{ type: "text", text: "the whole note, salary and all" }] });
  tool.run("tool-old", "n10", old, old, old, answer);
  tool.run("tool-recent", "n11", recent, recent, recent, answer);
  const settled = db.prepare("insert into log (at, who, event, detail) values (?, 'laptop', ?, ?)");
  settled.run(new Date(old).toISOString(), "action asked again", JSON.stringify({ action: "uncertain-settled-old", again: "x" }));
  settled.run(new Date(now - day).toISOString(), "action marked done", JSON.stringify({ action: "marked-done-yesterday" }));

  pruneStore(db, now);

  assert.deepEqual(rows(db, "select id from tokens order by id").map((r) => r.id), ["ended-an-hour-ago", "in-use"]);
  assert.deepEqual(rows(db, "select id, status, input, after, receipt from actions order by rowid"), [
    { id: "done-old", status: "done", input: "", after: null, receipt: '{"id":"sent-1"}' },
    { id: "denied-old", status: "denied", input: "", after: null, receipt: null },
    { id: "expired-old", status: "expired", input: "", after: null, receipt: null },
    { id: "left-pending-old", status: "pending", input: "", after: null, receipt: null },
    { id: "uncertain-settled-old", status: "uncertain", input: "", after: null, receipt: null },
    { id: "uncertain-old", status: "uncertain", input: '{"to":"anna"}', after: "the page after", receipt: null },
    { id: "done-recent", status: "done", input: '{"to":"anna"}', after: null, receipt: '{"id":"sent-2"}' },
    { id: "pending", status: "pending", input: '{"to":"anna"}', after: null, receipt: null },
    { id: "marked-done-yesterday", status: "done", input: '{"to":"anna"}', after: "the page after", receipt: null },
    { id: "tool-old", status: "done", input: "", after: null, receipt: JSON.stringify({ summary: { bytes: Buffer.byteLength(answer), sha256: createHash("sha256").update(answer).digest("hex") } }) },
    { id: "tool-recent", status: "done", input: "{}", after: null, receipt: answer },
  ]);
  pruneStore(db, now + day);
  assert.equal(rows(db, "select receipt from actions where id = 'tool-old'")[0]!.receipt, JSON.stringify({ summary: { bytes: Buffer.byteLength(answer), sha256: createHash("sha256").update(answer).digest("hex") } }), "a summary stays as it is");
});

test("a store one step behind runs only the step after its version", (t) => {
  const { home } = testHome(t);
  storeOfToday(home);
  openStore(home, [...STEPS, ADD_NOTE]).close();
  const db = openStore(home, [...STEPS, ADD_NOTE, FILL_NOTE]);
  t.after(() => db.close());
  assert.equal(version(db), SCHEMA_VERSION + 2);
  assert.deepEqual(rows(db, "select note from accounts"), [{ note: "kept" }]);
});

test("a step that fails leaves the store as it was, the steps before it included, and says which step and why", (t) => {
  const { home } = testHome(t);
  const before = storeOfToday(home);
  const file = path.join(home, "engine.db");
  assert.throws(() => openStore(home, [...STEPS, ADD_NOTE, FAILS]), {
    message: `The store ${file} could not be brought from version ${SCHEMA_VERSION + 1} to ${SCHEMA_VERSION + 2} and is left as it was: no such table: no_such_table`,
  });
  const after = new DatabaseSync(file, { readOnly: true });
  t.after(() => after.close());
  assert.deepEqual({ version: version(after), schema: schema(after), accounts: rows(after, "select * from accounts"), log: rows(after, "select * from log") }, before);
});

test("a store a newer engine brought up is refused by this one in one sentence, and left as it is", (t) => {
  const { home } = testHome(t);
  storeOfToday(home);
  openStore(home, [...STEPS, ADD_NOTE]).close();
  const file = path.join(home, "engine.db");
  assert.throws(() => openStore(home), { message: refusal(file) });
  const after = new DatabaseSync(file, { readOnly: true });
  t.after(() => after.close());
  assert.equal(version(after), SCHEMA_VERSION + 1);
});

test("a new store is made at the newest version at once, with every step, the same as one brought up", (t) => {
  const fresh = openStore(testHome(t).home, [...STEPS, ADD_NOTE]);
  t.after(() => fresh.close());
  assert.equal(version(fresh), SCHEMA_VERSION + 1);
  const { home } = testHome(t);
  openStore(home).close();
  const upgraded = openStore(home, [...STEPS, ADD_NOTE]);
  t.after(() => upgraded.close());
  assert.deepEqual(schema(fresh), schema(upgraded));
});

test("a store made by another version of the engine, older, newer or from before versions, is refused in one sentence and left as it is", (t) => {
  for (const [at, table] of [[9, true], [SCHEMA_VERSION + 1, true], [0, true], [1, false]] as const) {
    const { home } = testHome(t);
    const file = path.join(home, "engine.db");
    const other = new DatabaseSync(file);
    if (table) other.exec("create table devices (id text primary key)");
    other.exec(`pragma user_version = ${at}`);
    const before = schema(other);
    other.close();
    chmodSync(file, 0o640);
    const bytes = readFileSync(file);
    assert.throws(() => openStore(home), { message: `The store ${file} was made by another version of the engine and is not read: move it out of the home to start empty.` }, String(at));
    assert.deepEqual(readFileSync(file), bytes, String(at));
    assert.equal(statSync(file).mode & 0o777, 0o640);
    const after = new DatabaseSync(file);
    assert.equal(version(after), at);
    assert.deepEqual(schema(after), before);
    after.close();
  }
});

test("the log keeps 30 days, and an action's lines for good: pruned at the engine's start and once a day", async (t) => {
  const { testEngine } = await import("./support/engine.ts");
  const dirs = testHome(t);
  const day = 24 * 60 * 60_000;
  const start = Date.parse("2026-11-28T12:00:00.000Z");
  const db = openStore(dirs.home);
  const line = db.prepare("insert into log (at, who, event, detail) values (?, 'seeded', ?, null)");
  const at = (daysAgo: number) => new Date(start - daysAgo * day).toISOString();
  line.run(at(31), "refused");
  line.run(at(31), "read");
  line.run(at(40), "sign-in ended");
  line.run(at(400), "action approved");
  line.run(at(400), "action finished");
  line.run(at(29.9), "refused");
  line.run(at(29), "token issued");
  db.close();
  const kept = () => {
    const read = new DatabaseSync(path.join(dirs.home, "engine.db"), { readOnly: true });
    try {
      return (read.prepare("select at, event from log where who = 'seeded' order by id").all() as Array<{ at: string; event: string }>)
        .map((r) => `${r.event} ${Math.round((start - Date.parse(r.at)) / day)}`);
    } finally {
      read.close();
    }
  };
  t.mock.timers.enable({ apis: ["setInterval"] });
  let now = start;
  await testEngine(t, { dirs, now: () => now });
  assert.deepEqual(kept(), ["action approved 400", "action finished 400", "refused 30", "token issued 29"], "at the start");
  now += day / 2;
  t.mock.timers.tick(day / 2);
  assert.equal(kept().length, 4, "not before a day has passed");
  now += day / 2;
  t.mock.timers.tick(day / 2);
  assert.deepEqual(kept(), ["action approved 400", "action finished 400", "token issued 29"], "a day later");
});

test("a store of version 18 is brought up to 19: every action kept, none about an input of its own; a failed read back names its input (connection-engine-12)", (t) => {
  const { home } = testHome(t);
  const old = openStore(home, STEPS.slice(0, 8));
  old.exec(`insert into actions (id, nonce, asked_by, asked_at, account, source, operation, digest, input, input_sha256, fields, expires_at, status, reason, detail)
            values ('a1', 'n1', 'token:t', 0, 'gmail', 'gmail', 'mail.send', 'd', '{}', 's', '{}', 1, 'failed', 'read-back', 'Step 3: the page has another body in #body than was approved.')`);
  old.close();
  const db = openStore(home, STEPS.slice(0, 9));
  t.after(() => db.close());
  assert.equal(version(db), 19);
  assert.deepEqual(rows(db, "select id, reason, reason_input from actions"), [{ id: "a1", reason: "read-back", reason_input: null }]);
  db.exec("update actions set reason_input = 'body' where id = 'a1'");
  assert.deepEqual(rows(db, "select reason_input from actions"), [{ reason_input: "body" }]);
});

test("a store of version 19 is brought up to 20: every token kept, none a person's", (t) => {
  const { home } = testHome(t);
  const old = openStore(home, STEPS.slice(0, 9));
  old.exec(`insert into tokens (id, secret_sha256, kind, accounts, issued_by, issued_at, expires_at) values ('t1', 's1', 'run', '["gmail"]', 'engine:a', 0, 1)`);
  old.close();
  const db = openStore(home, STEPS.slice(0, 10));
  t.after(() => db.close());
  assert.equal(version(db), 20);
  assert.deepEqual(rows(db, "select id, person from tokens"), [{ id: "t1", person: 0 }]);
});

test("a store of version 20 is brought up to 21: its accounts kept, each with its source's action pace until the person sets one", (t) => {
  const { home } = testHome(t);
  const old = openStore(home, STEPS.slice(0, 10));
  old.exec(`insert into accounts (id, source, name, settings, added_at, added_by, min_interval_ms) values ('a1', 'x', 'anna', '{}', '2026-12-08T10:00:00Z', 'laptop', 2500)`);
  old.close();
  const db = openStore(home, STEPS.slice(0, 11));
  t.after(() => db.close());
  assert.equal(version(db), 21);
  assert.deepEqual(rows(db, "select id, min_interval_ms, actions_per_day, min_action_interval_ms from accounts"), [{ id: "a1", min_interval_ms: 2500, actions_per_day: null, min_action_interval_ms: null }]);
  db.exec("update accounts set actions_per_day = 30, min_action_interval_ms = 20000 where id = 'a1'");
  assert.deepEqual(rows(db, "select actions_per_day, min_action_interval_ms from accounts"), [{ actions_per_day: 30, min_action_interval_ms: 20000 }]);
});

test("a store of version 21 is brought up to 22: every token kept, its reads counting days in the engine's own zone", (t) => {
  const { home } = testHome(t);
  const old = openStore(home, STEPS.slice(0, 11));
  old.exec(`insert into tokens (id, secret_sha256, kind, accounts, issued_by, issued_at, expires_at) values ('t1', 's1', 'run', '["gmail"]', 'engine:a', 0, 1)`);
  old.close();
  const db = openStore(home, STEPS.slice(0, 12));
  t.after(() => db.close());
  assert.equal(version(db), 22);
  assert.deepEqual(rows(db, "select id, time_zone from tokens"), [{ id: "t1", time_zone: null }]);
});

test("a store of version 22 is brought up to 23: its accounts kept and named, but WhatsApp's and X's named from a link are named again by their next check", (t) => {
  const { home } = testHome(t);
  const old = openStore(home, STEPS.slice(0, 12));
  const add = old.prepare("insert into accounts (id, source, name, settings, added_at, added_by) values (?, ?, ?, '{}', '2026-12-08T10:00:00Z', 'laptop')");
  for (const [id, source, name] of [["a1", "gmail", "anna@mail.test"], ["a2", "whatsapp", "+31 6 12345678"], ["a3", "x", "compose/articles"], ["a4", "x", "anna"]]) add.run(id, source, name);
  old.close();
  const db = openStore(home, STEPS.slice(0, 13));
  t.after(() => db.close());
  assert.equal(version(db), 23);
  assert.deepEqual(rows(db, "select id, name, named from accounts order by id"), [
    { id: "a1", name: "anna@mail.test", named: 1 }, { id: "a2", name: "+31 6 12345678", named: 0 },
    { id: "a3", name: "compose/articles", named: 0 }, { id: "a4", name: "anna", named: 1 },
  ]);
});

test("a store of version 23 is brought up to 24: every account there is runs Via browser, and a version is browser or mcp", (t) => {
  const { home } = testHome(t);
  const old = openStore(home, STEPS.slice(0, 13));
  old.prepare("insert into accounts (id, source, name, settings, added_at, added_by) values ('a1', 'webmail', 'anna@mail.test', '{}', '2026-12-08T10:00:00Z', 'laptop')").run();
  old.close();
  const db = openStore(home, STEPS.slice(0, 14));
  t.after(() => db.close());
  assert.equal(version(db), 24);
  assert.deepEqual(rows(db, "select id, version from accounts"), [{ id: "a1", version: "browser" }]);
  db.prepare("update accounts set version = 'mcp' where id = 'a1'").run();
  assert.throws(() => db.prepare("update accounts set version = 'both' where id = 'a1'").run(), /CHECK constraint failed/);
});

test("a store of version 24 is brought up to 25: MCP servers keep their rows and gain workspace choice columns", (t) => {
  const { home } = testHome(t);
  const old = openStore(home, STEPS.slice(0, 14));
  old.prepare("insert into accounts (id, source, name, settings, added_at, added_by) values ('m1', 'mcp:m1', 'Pay', '{\"url\":\"https://mcp.pay.test/\"}', '2026-12-10T10:00:00Z', 'laptop')").run();
  old.prepare("insert into mcp_servers (account, listed_at, problem, keyed, named) values ('m1', 1, null, 0, 1)").run();
  old.close();
  const db = openStore(home, STEPS.slice(0, 15));
  t.after(() => db.close());
  assert.equal(version(db), 25);
  assert.deepEqual(rows(db, "select account, context_choices, context_chosen from mcp_servers"), [{ account: "m1", context_choices: null, context_chosen: null }]);
});

test("a store of version 25 is brought up to 26: MCP servers keep their rows and gain claim_email", (t) => {
  const { home } = testHome(t);
  const old = openStore(home, STEPS.slice(0, 15));
  old.prepare("insert into accounts (id, source, name, settings, added_at, added_by) values ('m1', 'mcp:m1', 'Cal', '{\"url\":\"https://mcp.cal.test/\"}', '2026-12-11T10:00:00Z', 'laptop')").run();
  old.prepare("insert into mcp_servers (account, listed_at, problem, keyed, named) values ('m1', 1, null, 0, 1)").run();
  old.close();
  const db = openStore(home, STEPS.slice(0, 16));
  t.after(() => db.close());
  assert.equal(version(db), 26);
  assert.deepEqual(rows(db, "select account, claim_email from mcp_servers"), [{ account: "m1", claim_email: null }]);
});

test("a store of version 26 is brought up to 27: accounts gain person_named (default 0)", (t) => {
  const { home } = testHome(t);
  const old = openStore(home, STEPS.slice(0, 16));
  old.prepare("insert into accounts (id, source, name, settings, added_at, added_by, named) values ('a1', 'x', 'compose/articles', '{}', '2026-12-10T10:00:00Z', 'laptop', 1)").run();
  old.close();
  const db = openStore(home, STEPS.slice(0, 17));
  t.after(() => db.close());
  assert.equal(version(db), 27);
  assert.deepEqual(rows(db, "select id, name, named, person_named from accounts"), [
    { id: "a1", name: "compose/articles", named: 1, person_named: 0 },
  ]);
  assert.throws(() => db.prepare("update accounts set person_named = 2 where id = 'a1'").run(), /CHECK constraint failed/);
});

test("a store of version 27 is brought up to 28: accounts kept, none asked a read's plain question nor allowed one", (t) => {
  const { home } = testHome(t);
  const old = openStore(home, STEPS.slice(0, 17));
  old.prepare("insert into accounts (id, source, name, settings, added_at, added_by) values ('m1', 'mcp:m1', 'Drive', '{}', '2026-12-11T10:00:00Z', 'laptop')").run();
  old.close();
  const db = openStore(home, STEPS.slice(0, 18));
  t.after(() => db.close());
  assert.equal(version(db), 28);
  assert.deepEqual(rows(db, "select id, read_questions, read_question from accounts"), [{ id: "m1", read_questions: null, read_question: null }]);
  assert.throws(() => db.prepare("update accounts set read_questions = 2 where id = 'm1'").run(), /CHECK constraint failed/);
});

test("a store of version 28 is brought up to 29: accounts kept, each with the language and time zone the engine ran with until now", (t) => {
  const { home } = testHome(t);
  const old = openStore(home, STEPS.slice(0, 18));
  old.prepare("insert into accounts (id, source, name, settings, added_at, added_by) values ('a1', 'webmail', 'anna@webmail.test', '{}', '2026-12-11T10:00:00Z', 'laptop')").run();
  old.close();
  const db = openStore(home, STEPS.slice(0, 19));
  t.after(() => db.close());
  assert.equal(version(db), 29);
  const { locale, timeZone } = Intl.DateTimeFormat().resolvedOptions();
  assert.deepEqual(rows(db, "select id, language, time_zone from accounts"), [{ id: "a1", language: locale, time_zone: timeZone }]);
});
