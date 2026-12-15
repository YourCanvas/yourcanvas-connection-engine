import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import { after, before, test } from "node:test";
import { refusedAddress, startAddressFilter, type AddressFilter, type Refusal } from "../src/browser/filter.ts";

const lan = Object.values(os.networkInterfaces()).flat().find((i) => i && i.family === "IPv4" && !i.internal)?.address;
const skip = lan ? false : "this machine has no address other than loopback";

interface Site {
  origin: string;
  port: number;
  seen: string[];
  close(): Promise<void>;
}

async function site(host: string): Promise<Site> {
  const seen: string[] = [];
  const server = http.createServer((req, res) => (seen.push(`${req.method} ${req.url}`), res.end("hello")));
  await new Promise<void>((resolve) => server.listen(0, host, resolve));
  const port = (server.address() as net.AddressInfo).port;
  return {
    origin: `http://${host}:${port}`,
    port,
    seen,
    close: () => new Promise<void>((resolve) => (server.closeAllConnections(), server.close(() => resolve()))),
  };
}

async function echo(host: string): Promise<Site> {
  const seen: string[] = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => (seen.push("connected"), sockets.add(socket), socket.pipe(socket)));
  await new Promise<void>((resolve) => server.listen(0, host, resolve));
  const port = (server.address() as net.AddressInfo).port;
  return {
    origin: `https://${host}:${port}`,
    port,
    seen,
    close: () => new Promise<void>((resolve) => (sockets.forEach((s) => s.destroy()), server.close(() => resolve()))),
  };
}

function get(filter: AddressFilter, address: string): Promise<{ status: number; body: string }> {
  const proxy = new URL(filter.url);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: proxy.hostname, port: proxy.port, path: address, headers: { host: new URL(address).host } }, (res) => {
      let body = "";
      res.on("data", (b) => (body += b));
      res.on("end", () => resolve({ status: res.statusCode!, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

function tunnel(filter: AddressFilter, hostPort: string): Promise<{ status: number; echoed?: Buffer }> {
  const proxy = new URL(filter.url);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: proxy.hostname, port: proxy.port, method: "CONNECT", path: hostPort });
    req.on("connect", (res, socket) => {
      if (res.statusCode !== 200) return (socket.destroy(), resolve({ status: res.statusCode! }));
      const hello = Buffer.from([0x16, 0x03, 0x01, 0x00, 0x05, 1, 2, 3, 4, 5]);
      socket.write(hello);
      socket.once("data", (echoed: Buffer) => (socket.destroy(), resolve({ status: 200, echoed })));
    });
    req.on("error", reject);
    req.end();
  });
}

let allowed: Site;
let foreign: Site;
let local: Site;
let tls: Site;
before(async () => {
  if (!lan) return;
  [allowed, foreign, local, tls] = await Promise.all([site(lan), site(lan), site("127.0.0.1"), echo(lan)]);
});
after(async () => {
  if (!lan) return;
  await Promise.all([allowed, foreign, local, tls].map((s) => s.close()));
});

async function filterFor(t: import("node:test").TestContext, options: { origins?: string[]; loginOrigins?: string[]; sockets?: string[]; enginePorts?: number[]; names?: Record<string, string[]> } = {}) {
  const refused: Refusal[] = [];
  const { names } = options;
  const filter = await startAddressFilter({
    origins: options.origins ?? [allowed.origin],
    loginOrigins: options.loginOrigins ?? [],
    ...(options.sockets && { sockets: options.sockets }),
    enginePorts: options.enginePorts ?? [],
    onRefused: (r) => refused.push(r),
    ...(names && { lookup: async (host: string) => names[host] ?? [] }),
  });
  t.after(() => filter.close());
  return { filter, refused };
}

test("it starts closed, and once open lets the source's origins through and nothing else", { skip }, async (t) => {
  const { filter, refused } = await filterFor(t);
  assert.equal((await get(filter, `${allowed.origin}/before`)).status, 403, "closed until the gate is on");
  filter.setMode("run");
  assert.deepEqual(await get(filter, `${allowed.origin}/page?x=1`), { status: 200, body: "hello" });
  assert.equal((await get(filter, `${foreign.origin}/page`)).status, 403);
  assert.equal((await tunnel(filter, `${lan}:${foreign.port}`)).status, 403);
  assert.deepEqual(allowed.seen, ["GET /page?x=1"]);
  assert.deepEqual(foreign.seen, []);
  assert.deepEqual(refused, [
    { method: "GET", address: `${allowed.origin}/before` },
    { method: "GET", address: `${foreign.origin}/page`, unlisted: foreign.origin },
    { method: "CONNECT", address: `${lan}:${foreign.port}`, unlisted: `https://${lan}:${foreign.port}` },
  ]);
  filter.setMode("closed");
  assert.equal((await get(filter, `${allowed.origin}/after`)).status, 403);
});

test("a tunnel carries the bytes as they are: the filter never opens encrypted traffic", { skip }, async (t) => {
  const { filter } = await filterFor(t, { origins: [tls.origin] });
  filter.setMode("run");
  const { status, echoed } = await tunnel(filter, `${lan}:${tls.port}`);
  assert.equal(status, 200);
  assert.deepEqual([...echoed!], [0x16, 0x03, 0x01, 0x00, 0x05, 1, 2, 3, 4, 5]);
});

test("sign-in origins pass only while a person signs in", { skip }, async (t) => {
  const { filter } = await filterFor(t, { loginOrigins: [foreign.origin] });
  filter.setMode("run");
  assert.equal((await get(filter, `${foreign.origin}/check`)).status, 403);
  filter.setMode("signIn");
  assert.equal((await get(filter, `${foreign.origin}/check`)).status, 200);
  assert.equal((await get(filter, `${allowed.origin}/page`)).status, 200);
  filter.setMode("run");
  assert.equal((await get(filter, `${foreign.origin}/again`)).status, 403);
  assert.deepEqual(foreign.seen.filter((s) => s.includes("/again")), []);
});

test("the engine's loopback is refused, also when listed and also by a name that resolves to it", { skip }, async (t) => {
  const listed = [local.origin, `http://localhost:${local.port}`, `http://[::1]:${local.port}`, `http://127.1.2.3:${local.port}`];
  const { filter, refused } = await filterFor(t, { origins: listed });
  filter.setMode("signIn");
  for (const origin of listed) assert.equal((await get(filter, `${origin}/x`)).status, 403, origin);
  assert.equal((await tunnel(filter, `127.0.0.1:${local.port}`)).status, 403);
  assert.equal((await tunnel(filter, `localhost:${local.port}`)).status, 403);
  assert.deepEqual(local.seen, []);
  assert.equal(refused.length, listed.length + 2);
});

test("the engine's own ports are refused on any address, also when listed", { skip }, async (t) => {
  const { filter } = await filterFor(t, { origins: [allowed.origin, tls.origin], enginePorts: [allowed.port, tls.port] });
  filter.setMode("signIn");
  const tunnels = tls.seen.length;
  assert.equal((await get(filter, `${allowed.origin}/openapi.json`)).status, 403);
  assert.equal((await tunnel(filter, `${lan}:${tls.port}`)).status, 403);
  assert.deepEqual(allowed.seen.filter((s) => s.includes("openapi")), []);
  assert.equal(tls.seen.length, tunnels);
});

function socket(filter: AddressFilter, host: string, port: number): Promise<{ granted: boolean; echoed?: Buffer; conn?: net.Socket }> {
  const socks = new URL(filter.socks);
  return new Promise((resolve, reject) => {
    const conn = net.connect(Number(socks.port), socks.hostname);
    conn.on("error", reject);
    let stage = 0;
    let got = Buffer.alloc(0);
    conn.on("data", (chunk: Buffer) => {
      got = Buffer.concat([got, chunk]);
      if (stage === 0 && got.length >= 2) {
        assert.deepEqual([...got.subarray(0, 2)], [5, 0]);
        got = got.subarray(2);
        stage = 1;
        const name = Buffer.from(host);
        conn.write(Buffer.concat([Buffer.from([5, 1, 0, 3, name.length]), name, Buffer.from([port >> 8, port & 255])]));
      } else if (stage === 1 && got.length >= 10) {
        if (got[1] !== 0) return (conn.destroy(), resolve({ granted: false }));
        got = got.subarray(10);
        stage = 2;
        conn.write("ping");
      } else if (stage === 2 && got.length >= 4) {
        resolve({ granted: true, echoed: got, conn });
      }
    });
    conn.on("close", () => resolve({ granted: false }));
    conn.write(Buffer.from([5, 1, 0]));
  });
}

test("WebSockets come on their own side and pass only while allowed, or while a person signs in", { skip }, async (t) => {
  const { filter, refused } = await filterFor(t, { origins: [tls.origin] });
  filter.setMode("run");
  assert.equal((await socket(filter, lan!, tls.port)).granted, false);
  assert.deepEqual(refused, [{ method: "WEBSOCKET", address: `${lan}:${tls.port}` }], "listed: refused for the window, not as unlisted");
  filter.allowWebSockets(true);
  const open = await socket(filter, lan!, tls.port);
  assert.equal(open.granted, true);
  assert.equal(open.echoed!.toString(), "ping");
  const cut = new Promise((resolve) => open.conn!.on("close", resolve));
  filter.allowWebSockets(false);
  await cut;
  assert.equal((await socket(filter, lan!, tls.port)).granted, false);
  filter.setMode("signIn");
  const signingIn = await socket(filter, lan!, tls.port);
  assert.equal(signingIn.granted, true);
  signingIn.conn!.destroy();
});

test("a source's own WebSockets pass during a run on their host and port alone, and close when the run ends", { skip }, async (t) => {
  const other = await echo(lan!);
  t.after(() => other.close());
  const { filter } = await filterFor(t, { origins: [tls.origin, other.origin], sockets: [`${lan}:${tls.port}`] });
  filter.setMode("run");
  assert.equal((await socket(filter, lan!, tls.port)).granted, false, "not before the run's start");
  filter.allowRunSockets(true);
  const open = await socket(filter, lan!, tls.port);
  assert.equal(open.granted, true);
  assert.equal((await socket(filter, lan!, other.port)).granted, false, "another listed origin's socket is not the source's own");
  filter.allowWebSockets(true);
  const acting = await socket(filter, lan!, other.port);
  assert.equal(acting.granted, true, "an acting window lets the origins' sockets through as before");
  const actingCut = new Promise((resolve) => acting.conn!.on("close", resolve));
  filter.allowWebSockets(false);
  await actingCut;
  assert.equal(open.conn!.destroyed, false, "the window's end leaves the run's own socket open");
  const cut = new Promise((resolve) => open.conn!.on("close", resolve));
  filter.allowRunSockets(false);
  await cut;
  assert.equal((await socket(filter, lan!, tls.port)).granted, false);
});

test("a run that ends while its socket's name is looked up lets that socket through no more", { skip }, async (t) => {
  let answer!: () => void;
  const looked = new Promise<void>((r) => (answer = r));
  const filter = await startAddressFilter({
    origins: [`https://tls.test:${tls.port}`], loginOrigins: [], sockets: [`tls.test:${tls.port}`], enginePorts: [], onRefused: () => {},
    lookup: async () => (await looked, [lan!]),
  });
  t.after(() => filter.close());
  filter.setMode("run");
  filter.allowRunSockets(true);
  const asked = socket(filter, "tls.test", tls.port);
  await new Promise((r) => setTimeout(r, 100));
  filter.allowRunSockets(false);
  answer();
  assert.equal((await asked).granted, false);
});

test("an address off the source's lists is refused and recorded with its origin, a listed one passes and is not", { skip }, async (t) => {
  const { filter, refused } = await filterFor(t, { origins: [allowed.origin, tls.origin], loginOrigins: [foreign.origin] });
  filter.setMode("run");
  assert.equal((await get(filter, `${allowed.origin}/page`)).status, 200);
  assert.equal((await tunnel(filter, `${lan}:${tls.port}`)).status, 200);
  assert.equal((await get(filter, `${foreign.origin}/check`)).status, 403, "a sign-in origin is off the list of a run");
  assert.equal((await tunnel(filter, `${lan}:${foreign.port}`)).status, 403);
  assert.equal((await tunnel(filter, `${lan}:${allowed.port}`)).status, 403, "a tunnel is https: the host and port listed as plain http is not it");
  assert.equal((await socket(filter, lan!, foreign.port)).granted, false);
  filter.setMode("signIn");
  assert.equal((await get(filter, `${foreign.origin}/check`)).status, 200);
  assert.equal((await get(filter, `http://${lan}:${tls.port}/plain`)).status, 403, "the same host and port on plain http");
  assert.deepEqual(refused.map((r) => r.unlisted), [foreign.origin, `https://${lan}:${foreign.port}`, `https://${lan}:${allowed.port}`, `https://${lan}:${foreign.port}`, `http://${lan}:${tls.port}`]);
});

test("another host of a listed host's site is off the list: refused and recorded", { skip }, async (t) => {
  const { filter, refused } = await filterFor(t, { origins: ["https://mail.site.test"], loginOrigins: ["https://accounts.site.test"], names: { "drive.site.test": [lan!] } });
  filter.setMode("signIn");
  assert.equal((await tunnel(filter, "drive.site.test:443")).status, 403);
  assert.equal((await tunnel(filter, "site.test:443")).status, 403);
  assert.deepEqual(refused.map((r) => r.unlisted), ["https://drive.site.test", "https://site.test"]);
});

test("a WebSocket to the engine's loopback is refused, also while allowed", { skip }, async (t) => {
  const { filter } = await filterFor(t, { origins: [`https://localhost:${local.port}`] });
  filter.setMode("signIn");
  filter.allowWebSockets(true);
  assert.equal((await socket(filter, "localhost", local.port)).granted, false);
  assert.equal((await socket(filter, "127.0.0.1", local.port)).granted, false);
  assert.deepEqual(local.seen, []);
});

const PRIVATE = [
  "10.0.0.1", "10.255.255.254", "172.16.0.1", "172.31.255.254", "192.168.0.1", "192.168.255.254", "169.254.169.254",
  "100.64.0.1", "100.127.255.254", "[fe80::1]", "[fc00::1]", "[fd12:3456::1]",
  "[::ffff:10.0.0.1]", "[::ffff:c0a8:1]", "[::ffff:169.254.169.254]", "[::ffff:100.64.0.1]", "[::ffff:172.16.0.1]",
].filter((host) => host !== lan);

test("private places are refused, also when listed: private ranges, link-local, carrier-grade NAT, unique local IPv6, and IPv4 in IPv6", { skip }, async (t) => {
  const listed = PRIVATE.flatMap((host) => [`http://${host}:8080`, `https://${host}:8443`]);
  const { filter, refused } = await filterFor(t, { origins: listed });
  filter.setMode("signIn");
  filter.allowWebSockets(true);
  for (const host of PRIVATE) {
    assert.equal((await get(filter, `http://${host}:8080/admin`)).status, 403, host);
    assert.equal((await tunnel(filter, `${host}:8443`)).status, 403, host);
    assert.equal((await socket(filter, host.replace(/^\[|\]$/g, ""), 8443)).granted, false, host);
  }
  assert.equal(refused.length, PRIVATE.length * 3);
});

test("a name that resolves to a private place is refused, also when only one of its addresses is", { skip }, async (t) => {
  const names = { "router.home.test": ["192.168.1.1"], "nas.home.test": ["fd00::7"], "mixed.test": ["203.0.113.9", "10.1.2.3"], "mapped.test": ["::ffff:100.100.1.1"] };
  const listed = Object.keys(names).flatMap((name) => [`http://${name}:8080`, `https://${name}:8443`]);
  const { filter, refused } = await filterFor(t, { origins: listed, names });
  filter.setMode("signIn");
  for (const name of Object.keys(names)) {
    assert.equal((await get(filter, `http://${name}:8080/`)).status, 403, name);
    assert.equal((await tunnel(filter, `${name}:8443`)).status, 403, name);
    assert.equal((await socket(filter, name, 8443)).granted, false, name);
  }
  assert.equal(refused.length, Object.keys(names).length * 3);
});

test("the edges of the private ranges: just outside them is not refused, and this machine's own address is not", () => {
  for (const ip of ["172.15.255.255", "172.32.0.0", "100.63.255.255", "100.128.0.0", "169.253.255.255", "169.255.0.0", "192.167.255.255", "192.169.0.0", "11.0.0.0", "9.255.255.255", "2a00:1450:4001:80b::200e", "::ffff:172.32.0.1"]) {
    assert.equal(refusedAddress(ip), false, ip);
  }
  for (const ip of ["127.0.0.1", "0.0.0.0", "::1", "::", "::ffff:127.0.0.1", "10.0.0.0", "172.31.255.255", "100.127.255.255", "febf::1", "fdff::1", "::ffff:a00:1",
    "fec0::1", "fe00::1", "2001:db8::1", "203.0.113.9", "198.51.100.1", "224.0.0.1", "64:ff9b::a00:1"]) {
    assert.equal(refusedAddress(ip), true, ip);
  }
  if (lan) assert.equal(refusedAddress(lan), false, "the test sites listen on this machine's own address");
});
