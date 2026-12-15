import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { createKey, EngineClient, signatureHeaders } from "../src/client/client.ts";
import { testEngine } from "./support/engine.ts";

async function pairedDevice(t: TestContext) {
  const engine = await testEngine(t);
  const laptop = new EngineClient(engine.url, createKey());
  await engine.add(laptop);
  const send = (method: string, path: string, body: string, headers: Record<string, string>) =>
    fetch(`${engine.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body || undefined });
  return { engine, laptop, send };
}

const refused = async (res: Response, words: RegExp | { code: string }) => {
  assert.equal(res.status, 401);
  const body = await res.json();
  if (words instanceof RegExp) assert.match(body.error, words);
  else assert.deepEqual(body, words);
};

test("a signed request passes", async (t) => {
  const { laptop, send } = await pairedDevice(t);
  assert.equal((await send("GET", "/packages", "", await signatureHeaders(laptop.key, "GET", "/packages", ""))).status, 200);
});

test("a request without a signature is refused", async (t) => {
  const { send } = await pairedDevice(t);
  await refused(await send("GET", "/packages", "", {}), /not signed/);
});

test("a request whose signature header is left out is refused", async (t) => {
  const { laptop, send } = await pairedDevice(t);
  const { "yce-signature": _, ...rest } = await signatureHeaders(laptop.key, "GET", "/packages", "");
  await refused(await send("GET", "/packages", "", rest), /not signed/);
});

test("a request altered after signing is refused", async (t) => {
  const { laptop, send } = await pairedDevice(t);
  const body = JSON.stringify({ source: "webmail", name: "ann" });
  const signed = await signatureHeaders(laptop.key, "POST", "/accounts", body);
  await refused(await send("POST", "/accounts", body.replace("ann", "bob"), signed), /does not match/);
  const listed = await signatureHeaders(laptop.key, "GET", "/packages?language=nl", "");
  await refused(await send("GET", "/packages?language=de", "", listed), /does not match/);
  const get = await signatureHeaders(laptop.key, "GET", "/accounts", "");
  await refused(await send("POST", "/accounts", "", get), /does not match/);
  const timed = await signatureHeaders(laptop.key, "GET", "/packages", "");
  await refused(await send("GET", "/packages", "", { ...timed, "yce-time": String(Number(timed["yce-time"]) + 1) }), /does not match/);
});

test("a signature by another key is refused", async (t) => {
  const { laptop, send } = await pairedDevice(t);
  const other = { ...createKey(), device: laptop.key.device };
  await refused(await send("GET", "/packages", "", await signatureHeaders(other, "GET", "/packages", "")), /does not match/);
});

test("a request with an old time is refused", async (t) => {
  const { laptop, send } = await pairedDevice(t);
  const old = await signatureHeaders(laptop.key, "GET", "/packages", "", { time: Date.now() - 10 * 60_000 });
  await refused(await send("GET", "/packages", "", old), { code: "clock differs" });
  const future = await signatureHeaders(laptop.key, "GET", "/packages", "", { time: Date.now() + 10 * 60_000 });
  await refused(await send("GET", "/packages", "", future), { code: "clock differs" });
});

test("a request sent again with the same one-time number is refused", async (t) => {
  const { laptop, send } = await pairedDevice(t);
  const headers = await signatureHeaders(laptop.key, "GET", "/packages", "");
  assert.equal((await send("GET", "/packages", "", headers)).status, 200);
  await refused(await send("GET", "/packages", "", headers), /sent before/);
});

test("a device not on the key list is refused, also one taken off it", async (t) => {
  const { engine, laptop } = await pairedDevice(t);
  const phone = new EngineClient(engine.url, createKey());
  phone.key.device = "phone";
  await assert.rejects(phone.json("GET", "/packages"), /^Error: refused: \{"code":"device not on key list"\}$/);
  await engine.add(phone);
  assert.deepEqual(await phone.json("GET", "/packages"), []);
  await engine.remove(phone);
  await assert.rejects(phone.json("GET", "/packages"), /"code":"device not on key list"/);
  assert.deepEqual(await laptop.json("GET", "/packages"), []);
});

test("a device whose id stays on the key list with another key is refused with its old one", async (t) => {
  const { engine, laptop } = await pairedDevice(t);
  const old = laptop.key;
  engine.list[0] = { id: old.device!, publicKey: createKey().publicKey, role: "person" };
  await engine.sendList();
  await assert.rejects(laptop.json("GET", "/packages"), /does not match/);
});
