import { createHash } from "node:crypto";
import { chmodSync, existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";

const BASELINE = 10;

const SCHEMA = [
  `create table nonces (device text not null, nonce text not null, time integer not null, primary key (device, nonce))`,
  `create table accounts (
     id text primary key, source text not null, name text not null, settings text not null, added_at text not null,
     added_by text not null, unique (source, name, settings))`,
  `create table password_fills (account text primary key, at text not null, saved text)`,
  `create table engine (key text primary key, value text not null)`,
  `create table actions (
     id text primary key, nonce text not null unique, asked_by text not null, asked_at integer not null,
     account text not null, source text not null, operation text not null, digest text not null,
     input text not null, input_sha256 text not null, fields text not null, expires_at integer not null,
     status text not null check (status in ('pending', 'denied', 'expired', 'running', 'done', 'failed', 'uncertain')),
     decided_by text, decided_at integer, clicked_at integer, finished_at integer,
     reason text, detail text, receipt text, after text, settled_by text, asked_again text)`,
  `create table tokens (
     id text primary key, secret_sha256 text not null unique, kind text not null check (kind in ('run', 'builder')),
     accounts text not null, issued_by text not null, issued_at integer not null, expires_at integer not null,
     session text unique, ended_at integer, ended_why text)`,
  `create table log (
     id integer primary key autoincrement, at text not null, who text not null, event text not null, detail text)`,
  `create table open_cache (
     key text primary key, doc text not null, url text not null, headers text not null, bytes integer not null,
     fresh_until integer not null, stored_at integer not null)`,
  `create table open_cache_users (key text not null, account text not null, primary key (key, account))`,
  `create trigger open_cache_with_connection after delete on accounts begin
     delete from open_cache_users where account = old.id;
     delete from open_cache where key not in (select key from open_cache_users);
   end`,
  `create table sessions (
     account text primary key,
     state text not null check (state in ('signed-in', 'signed-out', 'other-account', 'challenge', 'never-signed-in')),
     since text not null, evidence text check (evidence in ('sign-in', 'read', 'try-out')), evidence_at text)`,
  `create table gallery_bundle (
     one integer primary key check (one = 1), serial integer not null, sha256 text not null, made_at text not null,
     withdrawn text not null, refreshed_at text not null)`,
  `create table read_switches (
     account text not null, operation text not null, is_on integer not null check (is_on in (0, 1)),
     tested_digest text, tested_by text, tested_at text, tested_outcome text check (tested_outcome in ('verified', 'failed')),
     tested_reason text, primary key (account, operation))`,
  `create trigger account_removed after delete on accounts begin
     delete from sessions where account = old.id;
     delete from read_switches where account = old.id;
     delete from password_fills where account = old.id;
   end`,
];

export type Store = DatabaseSync;

export function inTransaction(db: Store, fn: () => void): void {
  db.exec("begin immediate");
  try {
    fn();
    db.exec("commit");
  } catch (error) {
    db.exec("rollback");
    throw error;
  }
}

/** Forward only: a step that shipped is never edited or removed. SQLite cannot change the journal mode or
 * `foreign_keys` inside a transaction, so a step does neither. */
export type Step = string | ((db: Store) => void);

export const STEPS: readonly Step[] = [
  `create table pictures (
     account text not null, id text not null, type text not null, bytes blob not null, size integer not null,
     used_at integer not null, primary key (account, id));
   create index pictures_by_id on pictures (id);
   create table picture_addresses (
     account text not null, address text not null, id text not null, taken_at integer not null, primary key (account, address));
   create trigger pictures_with_account after delete on accounts begin
     delete from pictures where account = old.id;
     delete from picture_addresses where account = old.id;
   end`,
  `alter table actions add column ask_key text;
   alter table actions add column ask_key_by text;
   create unique index actions_by_key on actions (ask_key_by, ask_key) where ask_key is not null`,
  `alter table accounts add column min_interval_ms integer`,
  `alter table accounts add column kind text check (kind is null or kind = 'open');
   alter table accounts add column profile text;
   alter table accounts add column secret text`,
  `create table mcp_servers (
     account text primary key, listed_at integer, problem text, keyed integer not null check (keyed in (0, 1)),
     named integer not null check (named in (0, 1)));
   create table mcp_tools (
     account text not null, name text not null, recorded text, digest text, listed text, listed_digest text,
     hints text not null, is_on integer not null check (is_on in (0, 1)), mode text not null check (mode in ('ask', 'free')),
     primary key (account, name));
   create trigger mcp_with_account after delete on accounts begin
     delete from mcp_servers where account = old.id;
     delete from mcp_tools where account = old.id;
   end;
   alter table tokens add column scope text;
   alter table actions add column scope text`,
  `alter table accounts add column actions_on integer not null default 0 check (actions_on in (0, 1))`,
  `alter table read_switches add column mode text not null default 'ask' check (mode in ('ask', 'free'));
   alter table read_switches add column grant_by text;
   alter table read_switches add column grant_fields text;
   alter table read_switches add column grant_sig text;
   alter table actions add column standing integer check (standing is null or standing = 1)`,
  `create table gallery_floors (signer text primary key, serial integer not null);
   alter table gallery_bundle add column signer text`,
  `alter table actions add column reason_input text`,
  `alter table tokens add column person integer not null default 0 check (person in (0, 1))`,
  `alter table accounts add column actions_per_day integer;
   alter table accounts add column min_action_interval_ms integer`,
  `alter table tokens add column time_zone text`,
  `alter table accounts add column named integer not null default 1 check (named in (0, 1));
   update accounts set named = 0 where source = 'whatsapp' or (source = 'x' and name like '%/%')`,
  `alter table accounts add column version text not null default 'browser' check (version in ('browser', 'mcp'))`,
  `alter table mcp_servers add column context_choices text;
   alter table mcp_servers add column context_chosen text`,
  `alter table mcp_servers add column claim_email text`,
  `alter table accounts add column person_named integer not null default 0 check (person_named in (0, 1))`,
  `alter table accounts add column read_questions integer check (read_questions is null or read_questions in (0, 1));
   alter table accounts add column read_question text`,
  (db) => {
    const { locale, timeZone } = Intl.DateTimeFormat().resolvedOptions();
    db.exec("alter table accounts add column language text; alter table accounts add column time_zone text");
    db.prepare("update accounts set language = ?, time_zone = ?").run(locale, timeZone);
  },
];

export const SCHEMA_VERSION = BASELINE + STEPS.length;

export class OtherStore extends Error {}

export function openStore(home: string, steps: readonly Step[] = STEPS): Store {
  const file = path.join(home, "engine.db");
  const newest = BASELINE + steps.length;
  const db = new DatabaseSync(file, { timeout: 5000 });
  const at = () => (db.prepare("pragma user_version").get() as { user_version: number }).user_version;
  const empty = () => at() === 0 && (db.prepare("select count(*) as n from sqlite_schema").get() as { n: number }).n === 0;
  const other = () => (at() < BASELINE || at() > newest) && !empty();
  const refusal = () => new OtherStore(`The store ${file} was made by another version of the engine and is not read: move it out of the home to start empty.`);
  if (other()) {
    db.close();
    throw refusal();
  }
  // The engine's user's alone: in the engine machine the account users may pass through the home to their profiles.
  // SQLite gives its journal files the store's own mode.
  for (const f of [file, `${file}-wal`, `${file}-shm`]) if (existsSync(f)) chmodSync(f, 0o600);
  try {
    db.exec("pragma journal_mode = wal");
    db.exec("begin immediate");
    try {
      if (other()) throw refusal();
      const fresh = empty();
      if (fresh) for (const sql of SCHEMA) db.exec(sql);
      const from = fresh ? BASELINE : at();
      for (let version = from; version < newest; version++) {
        const step = steps[version - BASELINE];
        try {
          if (typeof step === "string") db.exec(step);
          else step(db);
        } catch (error) {
          throw new OtherStore(`The store ${file} could not be brought from version ${version} to ${version + 1} and is left as it was: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (fresh || from < newest) db.exec(`pragma user_version = ${newest}`);
      db.exec("commit");
    } catch (error) {
      if (db.isTransaction) db.exec("rollback");
      throw error;
    }
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}

export function engineSetting(db: Store, key: string, initial: () => string): string {
  db.prepare("insert into engine (key, value) values (?, ?) on conflict do nothing").run(key, initial());
  return (db.prepare("select value from engine where key = ?").get(key) as { value: string }).value;
}

export function addLog(db: Store, who: string, event: string, detail?: Record<string, string | number | boolean>): void {
  db.prepare("insert into log (at, who, event, detail) values (?, ?, ?, ?)")
    .run(new Date().toISOString(), who, event, detail ? JSON.stringify(detail) : null);
}

const LOG_DAYS = 30;
const TOKEN_DAYS = 1;
const ACTION_INPUT_DAYS = 30;
const DAY_MS = 24 * 60 * 60_000;

export function pruneStore(db: Store, now: number): void {
  db.prepare("delete from log where at < ? and event not like 'action %'").run(new Date(now - LOG_DAYS * DAY_MS).toISOString());
  db.prepare("delete from tokens where min(coalesce(ended_at, expires_at), expires_at) < ?").run(now - TOKEN_DAYS * DAY_MS);
  const before = now - ACTION_INPUT_DAYS * DAY_MS;
  db.prepare(`update actions set input = '', after = null
              where (input != '' or after is not null)
                and (status in ('denied', 'expired', 'done', 'failed') or (status = 'uncertain' and settled_by is not null) or status = 'pending')
                and case when settled_by is null then coalesce(finished_at, decided_at, expires_at) < ?
                         else exists (select 1 from log l where l.event in ('action marked done', 'action asked again')
                                        and json_extract(l.detail, '$.action') = actions.id and l.at < ?) end`)
    .run(before, new Date(before).toISOString());
  const answers = db.prepare(`select id, receipt from actions where source like 'mcp:%' and status = 'done' and receipt is not null
                              and json_extract(receipt, '$.summary') is null and coalesce(finished_at, decided_at) < ?`).all(before) as Array<{ id: string; receipt: string }>;
  for (const a of answers) {
    const summary = { summary: { bytes: Buffer.byteLength(a.receipt), sha256: createHash("sha256").update(a.receipt).digest("hex") } };
    db.prepare("update actions set receipt = ? where id = ?").run(JSON.stringify(summary), a.id);
  }
}

interface LogLine {
  id: number;
  at: string;
  who: string;
  event: string;
  detail: Record<string, string | number | boolean> | null;
}

export function readLog(db: Store, { after, limit = 500 }: { after?: number; limit?: number } = {}): LogLine[] {
  const rows = (after === undefined
    ? db.prepare("select * from (select * from log order by id desc limit ?) order by id").all(limit)
    : db.prepare("select * from log where id > ? order by id limit ?").all(after, limit)) as unknown as Array<Omit<LogLine, "detail"> & { detail: string | null }>;
  return rows.map((r) => ({ ...r, detail: r.detail === null ? null : JSON.parse(r.detail) }));
}
