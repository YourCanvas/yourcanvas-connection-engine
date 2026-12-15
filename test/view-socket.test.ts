import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { Refusal } from "../src/errors.ts";
import { Keys } from "../src/keys.ts";
import { openStore } from "../src/store.ts";
import { Views } from "../src/view/views.ts";
import { TEST_HOST_KEY } from "./support/engine.ts";
import { testHome } from "./support/home.ts";

const KEY = "11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo";

async function standIn(t: TestContext, file: string, name: string) {
  const got: Buffer[] = [];
  const conns = new Set<net.Socket>();
  const server = net.createServer((c) => {
    conns.add(c);
    c.write(`${name}:`);
    c.on("data", (d: Buffer) => (got.push(d), c.write(d)));
    c.on("error", () => {});
  });
  await new Promise<void>((r) => server.listen(file, r));
  t.after(() => new Promise<void>((r) => (conns.forEach((c) => c.destroy()), server.close(() => r()))));
  return { got: () => Buffer.concat(got), conns };
}

async function setup(t: TestContext, options: { now?: () => number } = {}) {
  const { home } = testHome(t);
  const db = openStore(home);
  t.after(() => db.close());
  const keys = new Keys(TEST_HOST_KEY);
  const device = "screen";
  keys.take([{ id: device, publicKey: KEY, role: "person" }]);
  const sockets: Record<string, string> = { a: path.join(home, "a.sock"), b: path.join(home, "b.sock") };
  const displays = { a: await standIn(t, sockets.a!, "a"), b: await standIn(t, sockets.b!, "b") };
  const open = new Set(["a", "b"]);
  const views = new Views({ db, keys, socketOf: (account) => (open.has(account) ? sockets[account] : undefined), ...options });
  const server = http.createServer((_q, s) => s.writeHead(404).end());
  server.on("upgrade", (req, socket, head) => views.upgrade(req, socket, head));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise<void>((r) => (views.close(), server.closeAllConnections(), server.close(() => r()))));
  const base = `ws://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
  return { db, keys, device, views, displays, open, base };
}

function connect(url: string, headers: Record<string, string> = {}) {
  const ws = new WebSocket(url, { protocols: ["binary"], headers } as never);
  ws.binaryType = "arraybuffer";
  const received: Buffer[] = [];
  ws.addEventListener("message", (e) => received.push(Buffer.from(e.data as ArrayBuffer)));
  const opened = new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve());
    ws.addEventListener("error", () => reject(new Error("refused")));
  });
  const closed = new Promise<void>((resolve) => ws.addEventListener("close", () => resolve()));
  const until = async (bytes: number) => {
    for (let i = 0; i < 200 && Buffer.concat(received).length < bytes; i++) await new Promise((r) => setTimeout(r, 10));
    return Buffer.concat(received);
  };
  return { ws, opened, closed, until, received };
}

test("a view link carries bytes both ways to its own profile's display only", async (t) => {
  const { device, views, displays, base } = await setup(t);
  const a = connect(base + views.link(device, "a").socket);
  await a.opened;
  assert.equal(a.ws.protocol, "binary");
  const big = Buffer.alloc(200_000, 7);
  a.ws.send(Buffer.from("hello"));
  a.ws.send(big);
  const back = await a.until(2 + 5 + big.length);
  assert.equal(back.subarray(0, 7).toString(), "a:hello");
  assert.ok(back.subarray(7).equals(big), "a large frame passes whole");
  assert.equal(displays.a.got().length, 5 + big.length);
  assert.equal(displays.b.got().length, 0, "nothing reaches the other display");
  a.ws.close();
  await a.closed;
});

test("a link opens one view, once, and only before it expires", async (t) => {
  let clock = Date.now();
  const { device, views, base } = await setup(t, { now: () => clock });
  const link = views.link(device, "a").socket;
  const first = connect(base + link);
  await first.opened;
  await assert.rejects(connect(base + link).opened, /refused/, "a second use");
  await assert.rejects(connect(`${base}/view-socket/not-a-link`).opened, /refused/);
  const late = views.link(device, "a").socket;
  clock += 61_000;
  await assert.rejects(connect(base + late).opened, /refused/, "an expired link");
});

test("a link is given only for a profile that is open", async (t) => {
  const { device, views, open } = await setup(t);
  open.delete("a");
  assert.throws(() => views.link(device, "a"), (e: unknown) => e instanceof Refusal && e.status === 409);
});

test("a view opened from another site's page is refused", async (t) => {
  const { device, views, base } = await setup(t);
  await assert.rejects(connect(base + views.link(device, "a").socket, { origin: "https://elsewhere.test" }).opened, /refused/);
  const own = connect(base + views.link(device, "a").socket, { origin: base.replace("ws:", "http:") });
  await own.opened;
});

test("a device that left the key list: its open views end, and its unused links are forgotten, also once it is back", async (t) => {
  const { keys, device, views, base } = await setup(t);
  const open = connect(base + views.link(device, "a").socket);
  await open.opened;
  const unused = views.link(device, "b").socket;
  const kept = views.link(device, "b").socket;
  keys.take([]);
  await assert.rejects(connect(base + kept).opened, /refused/, "a device off the list opens nothing");
  views.closeDevice(device);
  await open.closed;
  keys.take([{ id: device, publicKey: KEY, role: "person" }]);
  await assert.rejects(connect(base + unused).opened, /refused/);
});

test("a sign-in that ends: its open views end and its unused links stop at once; another view of the profile stays", async (t) => {
  const { device, views, base } = await setup(t);
  const open = connect(base + views.link(device, "a", { account: "a" }, "sign-in 1").socket);
  await open.opened;
  const unused = views.link(device, "a", { account: "a" }, "sign-in 1").socket;
  const other = connect(base + views.link(device, "a", { account: "a" }, "sign-in 2").socket);
  await other.opened;
  views.closeSignIn("sign-in 1");
  await open.closed;
  await assert.rejects(connect(base + unused).opened, /refused/, "an old link of the sign-in opens nothing");
  other.ws.send(Buffer.from("still"));
  assert.equal((await other.until(7)).toString(), "a:still", "the other sign-in's view goes on");
});

test("when the display goes, the view ends", async (t) => {
  const { device, views, displays, base } = await setup(t);
  const a = connect(base + views.link(device, "a").socket);
  await a.opened;
  await a.until(2);
  for (const c of displays.a.conns) c.destroy();
  await a.closed;
});
