import assert from "node:assert/strict";
import { test } from "node:test";
import { accountState, accountText, plainName, runCheck, type Raw } from "../src/reader/reader.ts";

const clock = { now: Date.parse("2026-11-28T12:00:00Z"), locale: "en-US", timeZone: "UTC" };
const shows = (text: string): Raw => ({ url: "https://mail.example.test/", document: "d", lang: "en", state: "account", account: [text] });
const verdict = (text: string, name: string) => accountState(shows(text), { page: "#account" }, name, clock);

test("an address counts only whole: another address that ends in it is another account", () => {
  const cases: Array<[string, string, ReturnType<typeof verdict>]> = [
    ["Google Account: Dan Taylor (dan@example.com)", "dan@example.com", "account"],
    ["Google Account: Jordan Taylor (jordan@example.com)", "dan@example.com", "otherAccount"],
    ["Google Account: Dan Taylor (DAN@Example.com)", "dan@example.com", "account"],
    ["dan@example.com.au", "dan@example.com", "otherAccount"],
    ["dan@example.community", "dan@example.com", "otherAccount"],
    ["xdan@example.com", "dan@example.com", "otherAccount"],
    ["dan+work@example.com", "dan@example.com", "otherAccount"],
    ["Signed in as dan@example.com.", "dan@example.com", "account"],
  ];
  for (const [text, name, want] of cases) assert.equal(verdict(text, name), want, `${name} in ${text}`);
});

test("a user name counts only whole: a longer name that holds it is another account", () => {
  const cases: Array<[string, string, ReturnType<typeof verdict>]> = [
    ["anna", "anna", "account"],
    ["  Anna ", "anna", "account"],
    ["joanna", "anna", "otherAccount"],
    ["annabel", "anna", "otherAccount"],
    ["anna_b", "anna", "otherAccount"],
    ["anna-lena", "anna", "otherAccount"],
    ["anna.smith", "anna", "otherAccount"],
    ["anna2", "anna", "otherAccount"],
    ["/anna", "anna", "account"],
    ["@anna", "anna", "account"],
    ["Signed in as anna.", "anna", "account"],
    ["joanna, then anna", "anna", "account"],
    ["Anna Jansen (anna@mail.test)", "Anna Jansen", "account"],
    ["Hanna Jansen", "anna jansen", "otherAccount"],
    ["Ännä", "ännä", "account"],
    ["Jännä", "ännä", "otherAccount"],
  ];
  for (const [text, name, want] of cases) assert.equal(verdict(text, name), want, `${name} in ${text}`);
});

test("a page without the account's text, or signed out, is not judged by the name", () => {
  assert.equal(accountState({ ...shows(""), state: "signedOut" }, { page: "#account" }, "anna", clock), "signedOut");
  assert.equal(accountState({ ...shows(""), account: [null] }, { page: "#account" }, "anna", clock), "none");
});

test("the name is the first alternative with a value that is not empty: an empty one does not stop the list", () => {
  const raw = (...values: unknown[]): Raw => ({ ...shows(""), account: values });
  const list = [{ page: "meta[name=user-login]", get: "@content" as const }, { page: "#name" }, { storage: "last-wid-md", after: "\"", before: ":" }];
  assert.equal(accountText(raw("", "  anna ", null), list, clock), "anna");
  assert.equal(accountText(raw(null, null, '"31612345678:12@c.us"'), list, clock), "31612345678");
  assert.equal(accountText(raw(null, null, "no colon"), list, clock), undefined, "a value that after and before cannot cut is no name");
  assert.equal(accountText(raw("anna"), undefined, clock), undefined, "a source without account shows no name");
  assert.equal(accountState({ ...raw(null, null, null), unnamed: true }, list, "anna", clock), "account", "an unnamed check does not look at the name");
});

test("a name an account takes is one short line that does not look like a token", () => {
  assert.equal(plainName("  robin_example "), "robin_example");
  assert.equal(plainName("Anna Jansen (anna@mail.test)"), "Anna Jansen (anna@mail.test)");
  for (const bad of ["", "   ", "a".repeat(121), "two\nlines", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c", "x".repeat(64)]) {
    assert.equal(plainName(bad), undefined, JSON.stringify(bad));
  }
});

test("a run checks the name only of an account with one of its own, on a source that shows it on its pages; a storage value only on the source's own pages", () => {
  const base = { signedOut: "#login", operationOrigins: ["https://mail.example.test"], login: { url: "https://mail.example.test/login" } };
  assert.equal(runCheck({ ...base, account: { page: "#me" } }).unnamed, undefined);
  assert.equal(runCheck({ ...base, account: { page: "#me" } }, true).unnamed, true, "an unnamed account");
  assert.equal(runCheck({ ...base, signedIn: "#inbox", account: { page: "#me" }, accountOpen: ["#menu"] }).unnamed, true, "a name behind a click");
  assert.equal(runCheck({ ...base, signedIn: "#inbox" }).unnamed, true, "no account at all");
  assert.deepEqual(runCheck({ ...base, operationOrigins: ["https://api.example.test"] }).storageOrigins, ["https://api.example.test", "https://mail.example.test"]);
});
