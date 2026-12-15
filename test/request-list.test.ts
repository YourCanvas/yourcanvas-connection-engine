import assert from "node:assert/strict";
import { test } from "node:test";
import { listedRequest } from "../src/browser/requests.ts";
import type { RequestEntry } from "@yourcanvas/protocol/format/types";

const site = "https://mail.example.test";
const list: RequestEntry[] = [
  { method: "POST", origin: site, path: "/api/rows/*" },
  { method: "POST", origin: site, path: "/sync", query: { op: "counts", v: "2" } },
];
const listed = (method: string, url: string) => listedRequest(list, method, url);

test("a request matches on method, exact origin and path", () => {
  assert.equal(listed("POST", `${site}/api/rows/starred`), true);
  assert.equal(listed("post", `${site}/api/rows/starred`), true, "methods compare in capitals");
  assert.equal(listed("PUT", `${site}/api/rows/starred`), false);
  assert.equal(listed("POST", "https://other.example.test/api/rows/starred"), false, "a subdomain is another origin");
  assert.equal(listed("POST", "http://mail.example.test/api/rows/starred"), false, "another scheme is another origin");
  assert.equal(listed("POST", `${site}:443/api/rows/starred`), true, "the default port is the same origin");
  assert.equal(listed("POST", `${site}/api/sync`), false);
});

test("a * is exactly one non-empty segment", () => {
  assert.equal(listed("POST", `${site}/api/rows/a/b`), false);
  assert.equal(listed("POST", `${site}/api/rows`), false);
  assert.equal(listed("POST", `${site}/api/rows/`), false);
  assert.equal(listed("POST", `${site}/api/rows/a%2Fb`), false, "an encoded slash does not make one segment of two");
  assert.equal(listed("POST", `${site}/api/rows/in%62ox`), true, "percent-encoding is decoded before matching");
});

test("the path is normalised before matching", () => {
  assert.equal(listed("POST", `${site}/api//rows/starred`), true, "a doubled slash");
  assert.equal(listed("POST", `${site}/api/rows/starred/`), true, "a trailing slash");
  assert.equal(listed("POST", `${site}/api/other/../rows/starred`), true, "a dot-dot segment");
  assert.equal(listed("POST", `${site}/api/rows/../../sync`), false, "a dot-dot that leaves the listed path");
  assert.equal(listed("POST", `${site}/%61pi/rows/starred`), true, "an encoded letter in a literal segment");
  assert.equal(listed("POST", `${site}/API/rows/starred`), false, "paths are case-sensitive");
});

test("listed query keys must have their values, other keys are free", () => {
  assert.equal(listed("POST", `${site}/sync?op=counts&v=2`), true);
  assert.equal(listed("POST", `${site}/sync?v=2&op=counts&extra=1`), true);
  assert.equal(listed("POST", `${site}/sync?op=markRead&v=2`), false);
  assert.equal(listed("POST", `${site}/sync?op=counts`), false, "a listed key that is missing");
  assert.equal(listed("POST", `${site}/sync?op=counts&op=markRead&v=2`), false, "a repeated key with another value");
  assert.equal(listed("POST", `${site}/sync?op=counts&op=counts&v=2`), true, "a repeated key with the same value");
  assert.equal(listed("POST", `${site}/sync?op=c%6Funts&v=2`), true, "query values are decoded");
  assert.equal(listed("POST", `${site}/api/rows/starred?anything=at-all`), true);
});

test("an empty list names nothing, and what is not an address matches nothing", () => {
  assert.equal(listedRequest([], "POST", `${site}/api/rows/starred`), false);
  assert.equal(listed("POST", "not an address"), false);
  assert.equal(listed("POST", `${site}/api/rows/%E0%A4%A`), false, "broken percent-encoding");
});

test("json body matching checks exact top-level string fields and fails closed on arrays, batches, non-JSON and missing bodies", () => {
  const gql: RequestEntry[] = [
    { method: "POST", origin: site, path: "/graphql", json: { operationName: "fetchLibrary" } },
    { method: "POST", origin: site, path: "/rpc", json: { jsonrpc: "2.0", method: "items.list" } },
  ];
  assert.equal(listedRequest(gql, "POST", `${site}/graphql`, JSON.stringify({ operationName: "fetchLibrary", variables: { limit: 20 } })), true);
  assert.equal(listedRequest(gql, "POST", `${site}/rpc`, JSON.stringify({ jsonrpc: "2.0", method: "items.list", id: 1 })), true);
  assert.equal(listedRequest(gql, "POST", `${site}/graphql`, JSON.stringify({ operationName: "deleteLibrary" })), false, "wrong operation");
  assert.equal(listedRequest(gql, "POST", `${site}/rpc`, JSON.stringify({ jsonrpc: "2.0" })), false, "missing required field");
  assert.equal(listedRequest(gql, "POST", `${site}/graphql`, JSON.stringify([{ operationName: "fetchLibrary" }])), false, "JSON array batch fails closed");
  assert.equal(listedRequest(gql, "POST", `${site}/graphql`, JSON.stringify({ operationName: ["fetchLibrary"] })), false, "non-string field fails closed");
  assert.equal(listedRequest(gql, "POST", `${site}/graphql`, JSON.stringify({ operationName: 1 })), false, "number field fails closed");
  assert.equal(listedRequest(gql, "POST", `${site}/graphql`, JSON.stringify("fetchLibrary")), false, "JSON primitive fails closed");
  assert.equal(listedRequest(gql, "POST", `${site}/graphql`, "null"), false, "JSON null fails closed");
  assert.equal(listedRequest(gql, "POST", `${site}/graphql`, "operationName=fetchLibrary"), false, "non-JSON form body fails closed");
  assert.equal(listedRequest(gql, "POST", `${site}/graphql`, "{broken"), false, "invalid JSON fails closed");
  assert.equal(listedRequest(gql, "POST", `${site}/graphql`, ""), false, "empty body fails closed");
  assert.equal(listedRequest(gql, "POST", `${site}/graphql`, null), false, "null body fails closed");
  assert.equal(listedRequest(gql, "POST", `${site}/graphql`), false, "missing body fails closed");
  assert.equal(listedRequest([{ method: "POST", origin: site, path: "/graphql", json: { toString: "x" } }], "POST", `${site}/graphql`, "{}"), false, "prototype property never matches");
  assert.equal(listedRequest([{ method: "POST", origin: site, path: "/graphql", json: {} }], "POST", `${site}/graphql`, "{}"), false, "empty json matcher fails closed");
});
