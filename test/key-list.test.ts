import assert from "node:assert/strict";
import { test } from "node:test";
import { OLDEST_PROTOCOL, PROTOCOL, PROTOCOL_HEADER } from "@yourcanvas/protocol/signing";
import { createKey, EngineClient, signatureHeaders } from "../src/client/client.ts";
import { startEngine } from "../src/engine.ts";
import { Keys } from "../src/keys.ts";
import { openStore } from "../src/store.ts";
import { TEST_HOST_KEY, testEngine } from "./support/engine.ts";

const differs = (sent: number | null) => ({ code: "protocol differs", sent, reads: PROTOCOL, oldest: OLDEST_PROTOCOL });

const entry = (client: EngineClient, id: string, role = "person") => ({ id, publicKey: client.key.publicKey, role });

test("until the first key list every signed route is refused with 503; the unsigned ones answer", async (t) => {
  const engine = await testEngine(t);
  const laptop = new EngineClient(engine.url, createKey());
  laptop.key.device = "laptop";
  for (const by of [laptop, engine.host]) {
    const res = await by.call("GET", "/accounts");
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), { code: "engine starting" });
  }
  assert.equal((await fetch(`${engine.url}/accounts`)).status, 503, "unsigned too: nothing is checked before the list");
  assert.equal((await fetch(`${engine.url}/health`)).status, 200);

  assert.deepEqual(await engine.host.json("PUT", "/host/devices", [entry(laptop, "laptop")]), { received: 1 });
  assert.deepEqual(await laptop.json("GET", "/accounts"), []);
});

test("a request of a number outside the range the engine reads, or none, is refused with the range, the key list too; the list before holds", async (t) => {
  const engine = await testEngine(t);
  const early = new EngineClient(engine.url, createKey());
  early.key.device = "early";
  const before = await fetch(`${engine.url}/accounts`, { headers: { ...(await signatureHeaders(early.key, "GET", "/accounts", "")), [PROTOCOL_HEADER]: String(PROTOCOL + 1) } });
  assert.deepEqual([before.status, await before.json()], [409, differs(PROTOCOL + 1)], "also before the first key list");
  const laptop = new EngineClient(engine.url, createKey());
  await engine.add(laptop);
  const send = async (by: EngineClient, method: string, route: string, body: string, protocol: string | undefined) => {
    const headers: Record<string, string> = { ...(await signatureHeaders(by.key, method, route, body)), "content-type": "application/json" };
    if (protocol === undefined) delete headers[PROTOCOL_HEADER];
    else headers[PROTOCOL_HEADER] = protocol;
    return fetch(`${engine.url}${route}`, { method, headers, body: body || undefined });
  };
  for (const [protocol, sent] of [[String(PROTOCOL + 1), PROTOCOL + 1], [String(OLDEST_PROTOCOL - 1), OLDEST_PROTOCOL - 1], [undefined, null]] as const) {
    const list = await send(engine.host, "PUT", "/host/devices", "[]", protocol);
    assert.equal(list.status, 409);
    assert.deepEqual(await list.json(), differs(sent));
    const read = await send(laptop, "GET", "/accounts", "", protocol);
    assert.equal(read.status, 409);
    assert.deepEqual(await read.json(), differs(sent));
  }
  assert.deepEqual(await laptop.json("GET", "/accounts"), [], "the list before holds, and the same number passes");
  for (let n = OLDEST_PROTOCOL; n <= PROTOCOL; n++) assert.equal((await send(laptop, "GET", "/accounts", "", String(n))).status, 200, `${n} is in the range`);
});

test("the key list comes from the host alone; the answer counts the lists since the start", async (t) => {
  const engine = await testEngine(t);
  const laptop = new EngineClient(engine.url, createKey());
  await engine.add(laptop);
  const assistant = await engine.assistant();
  assert.deepEqual(await engine.sendList(), { received: 3 });
  for (const by of [laptop, assistant]) {
    await assert.rejects(by.json("PUT", "/host/devices", []), /^Error: Only the host may do this\.$/);
  }
  const unsigned = await fetch(`${engine.url}/host/devices`, { method: "PUT", headers: { "content-type": "application/json" }, body: "[]" });
  assert.equal(unsigned.status, 401);
  const impostor = new EngineClient(engine.url, { ...createKey(), device: "host" });
  await assert.rejects(impostor.json("PUT", "/host/devices", []), /does not match/);
  assert.deepEqual(await engine.sendList(), { received: 4 }, "none of those was taken");
  assert.deepEqual(await laptop.json("GET", "/accounts"), []);
});

test("a key list that breaks the rules is refused, and the one before it holds", async (t) => {
  const engine = await testEngine(t);
  const laptop = new EngineClient(engine.url, createKey());
  await engine.add(laptop);
  const other = createKey().publicKey;
  const id = laptop.key.device!;
  for (const [bad, why] of [
    [{}, /must be an array/],
    [[null], /each entry/],
    [[{ id, publicKey: other }], /a role is person or engine/],
    [[{ id, publicKey: other, role: "admin" }], /a role is person or engine/],
    [[{ id, publicKey: other, role: "person", name: "laptop" }], /only id, publicKey and role/],
    [[{ id: "", publicKey: other, role: "person" }], /each id/],
    [[{ id: "host", publicKey: other, role: "person" }], /the id host is the host's own/],
    [[{ id, publicKey: "nope", role: "person" }], /raw Ed25519 key/],
    [[{ id, publicKey: other, role: "person" }, { id, publicKey: createKey().publicKey, role: "person" }], /is on it twice/],
    [[{ id: "a", publicKey: other, role: "person" }, { id: "b", publicKey: other, role: "engine" }], /each key may be on it once/],
    [[{ id: "a", publicKey: TEST_HOST_KEY, role: "person" }], /the host key not at all/],
  ] as const) {
    const res = await engine.host.call("PUT", "/host/devices", bad);
    assert.equal(res.status, 400, JSON.stringify(bad));
    const { error } = await res.json();
    assert.match(error, why);
    assert.match(error, /^The key list is refused: .* The list before it holds\.$/);
  }
  assert.deepEqual(await laptop.json("GET", "/accounts"), []);
  assert.deepEqual(await engine.sendList(), { received: 2 }, "only the good ones count");
});

test("the key list is kept in memory only: after a restart the engine waits for the next one", async (t) => {
  const engine = await testEngine(t);
  const laptop = new EngineClient(engine.url, createKey());
  await engine.add(laptop);
  await engine.close();
  const again = await startEngine({ home: engine.dirs.home, port: 0, hostKey: TEST_HOST_KEY, galleryKeys: [], log: () => {} });
  t.after(() => again.close());
  const there = new EngineClient(again.url, laptop.key);
  assert.equal((await there.call("GET", "/accounts")).status, 503);
  const host = new EngineClient(again.url, engine.host.key);
  assert.deepEqual(await host.json("PUT", "/host/devices", engine.list), { received: 1 });
  assert.deepEqual(await there.json("GET", "/accounts"), []);
});

test("an engine starts only with a host key that is one", async (t) => {
  const engine = await testEngine(t);
  for (const hostKey of ["", "nope", "A".repeat(44), `${"A".repeat(42)}+`]) {
    await assert.rejects(startEngine({ home: engine.dirs.home, port: 0, hostKey, galleryKeys: [], log: () => {} }), /^Error: The host key must be the public half of an Ed25519 key, 43 characters of base64url\.$/);
  }
});

test("a new key list ends the event stream of a device no longer on it, or there with another key; its next request is refused, the others keep theirs", async (t) => {
  const engine = await testEngine(t);
  const laptop = new EngineClient(engine.url, createKey());
  const phone = new EngineClient(engine.url, createKey());
  await engine.add(laptop);
  await engine.add(phone);
  const stop = new AbortController();
  t.after(() => stop.abort());
  const ends = async (client: EngineClient) => {
    const stream = await client.events(stop.signal);
    return stream.next().then((r) => r.done);
  };
  const phoneEnded = ends(phone);
  const laptopStream = await laptop.events(stop.signal);
  await engine.remove(phone);
  assert.equal(await phoneEnded, true);
  await assert.rejects(phone.events(), /"code":"device not on key list"/);
  await assert.rejects(phone.json("GET", "/accounts"), /"code":"device not on key list"/);

  const laptopEnded = laptopStream.next().then((r) => r.done);
  engine.list[0] = { ...engine.list[0]!, publicKey: createKey().publicKey };
  await engine.sendList();
  assert.equal(await laptopEnded, true);

  const tablet = new EngineClient(engine.url, createKey());
  await engine.add(tablet);
  const tabletStream = await tablet.events(stop.signal);
  let tabletDone = false;
  void tabletStream.next().then((r) => (tabletDone = r.done ?? false), () => {});
  await engine.sendList();
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(tabletDone, false);
});

test("a key list that changes a device's key or role while its request's signature is checked refuses that request", async (t) => {
  const engine = await testEngine(t);
  const db = openStore(engine.dirs.home);
  t.after(() => db.close());
  const key = { ...createKey(), device: "laptop" };
  const keys = new Keys(TEST_HOST_KEY);
  for (const role of ["engine", "person"] as const) {
    keys.take([{ id: "laptop", publicKey: key.publicKey, role: role === "engine" ? "person" : "engine" }]);
    const checking = keys.check(db, { method: "GET", path: "/accounts", body: new Uint8Array(), headers: await signatureHeaders(key, "GET", "/accounts", "") });
    keys.take([{ id: "laptop", publicKey: key.publicKey, role }]);
    await assert.rejects(checking, (error: any) => (assert.deepEqual(error.coded, { code: "device not on key list" }), true), role);
  }
});
