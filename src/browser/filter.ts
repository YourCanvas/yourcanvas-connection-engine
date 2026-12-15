// https comes as CONNECT tunnels, carried as bytes and never opened, so the site sees the browser's own network
// fingerprint. Given a `socks=` proxy, Chromium sends ws and wss there and nothing else (RFC 6455 4.1.3); the browser's
// protocol does not see a WebSocket's handshake, so WebSockets are refused here.
// What passes is decided on the address the name resolves to, once, and the connection goes to that address: a name
// that resolves to loopback (or is made to, later) cannot reach the engine.
import dns from "node:dns/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import { notInternet } from "@yourcanvas/protocol/not-internet";
import { onList } from "@yourcanvas/protocol/format/origins";

export interface Refusal {
  method: string;
  address: string;
  unlisted?: string;
}

type FilterMode = "closed" | "run" | "signIn";

interface AddressFilterOptions {
  host?: string;
  origins: readonly string[];
  loginOrigins: readonly string[];
  sockets?: readonly string[];
  enginePorts: readonly number[];
  onRefused(refusal: Refusal): void;
  lookup?: (host: string) => Promise<string[]>;
}

export interface AddressFilter {
  url: string;
  socks: string;
  proxyRules: string;
  setMode(mode: FilterMode): void;
  allowWebSockets(on: boolean): void;
  allowRunSockets(on: boolean): void;
  close(): Promise<void>;
}

function machineAddresses(): net.BlockList {
  const list = new net.BlockList();
  for (const i of Object.values(os.networkInterfaces()).flat()) {
    if (i && (!i.internal || i.family === "IPv4")) list.addAddress(i.address, i.family === "IPv6" ? "ipv6" : "ipv4");
  }
  return list;
}

export function refusedAddress(ip: string): boolean {
  const kind = notInternet(ip);
  if (kind !== "elsewhere") return kind === "this-machine";
  try {
    return !machineAddresses().check(ip, net.isIPv6(ip) ? "ipv6" : "ipv4");
  } catch {
    return true;
  }
}

const systemLookup = async (host: string) => (await dns.lookup(host, { all: true })).map((a) => a.address);

const bare = (host: string) => host.replace(/^\[|\]$/g, "");

export async function startAddressFilter(options: AddressFilterOptions): Promise<AddressFilter> {
  let mode: FilterMode = "closed";
  let websockets = false;
  let runSockets = false;
  const ownSockets = new Set(options.sockets ?? []);
  const enginePorts = new Set(options.enginePorts);
  const lookup = options.lookup ?? systemLookup;

  const listed = (origin: string) =>
    mode !== "closed" && (onList(options.origins, origin) || (mode === "signIn" && onList(options.loginOrigins, origin)));

  async function destination(host: string, port: number): Promise<string | null> {
    if (enginePorts.has(port)) return null;
    let addresses: string[];
    try {
      addresses = net.isIP(host) ? [host] : await lookup(host);
    } catch {
      return null;
    }
    if (!addresses.length || addresses.some(refusedAddress)) return null;
    return addresses[0]!;
  }

  const httpsOrigin = (host: string, port: string) => (port === "443" ? `https://${host}` : `https://${host}:${port}`);
  const socketOrigin = (host: string, port: string) => (port === "80" ? `http://${host}` : httpsOrigin(host, port));

  const refuse = (method: string, address: string, unlisted?: string | false) => {
    try {
      options.onRefused({ method, address, ...(unlisted && mode !== "closed" ? { unlisted } : {}) });
    } catch {
    }
  };

  const server = http.createServer(async (req, res) => {
    const address = req.url ?? "";
    let url: URL | null = null;
    try {
      url = new URL(address);
    } catch {}
    const ip = url?.protocol === "http:" && listed(url.origin) ? await destination(bare(url.hostname), Number(url.port || 80)) : null;
    if (!url || !ip) {
      refuse(req.method ?? "", address, url?.protocol === "http:" && !listed(url.origin) && url.origin);
      res.writeHead(403, { connection: "close" });
      return void res.end();
    }
    const headers = { ...req.headers };
    delete headers["proxy-connection"];
    delete headers["proxy-authorization"];
    const upstream = http.request(
      { host: ip, port: Number(url.port || 80), method: req.method, path: url.pathname + url.search, headers, setHost: false, agent: false },
      (answer) => {
        res.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(res);
      },
    );
    upstream.on("error", () => res.destroy());
    req.pipe(upstream);
  });

  function join(socket: net.Socket, ip: string, port: number, granted: () => void, head: Buffer, into: Set<net.Socket>): net.Socket {
    const upstream = net.connect(port, ip, () => {
      granted();
      upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    into.add(upstream);
    upstream.on("error", () => socket.destroy());
    upstream.on("close", () => (into.delete(upstream), socket.destroy()));
    socket.on("close", () => upstream.destroy());
    return upstream;
  }

  /** Checked as an https and as an http origin: a SOCKS connection does not say which it carries. */
  const socketAllowed = (host: string, port: string) => listed(`https://${host}:${port}`) || listed(`http://${host}:${port}`);

  const tunnels = new Set<net.Socket>();
  server.on("connect", async (req: http.IncomingMessage, socket: net.Socket, head: Buffer) => {
    socket.on("error", () => socket.destroy());
    const target = req.url ?? "";
    const [, host = "", port = ""] = /^(.+):(\d+)$/.exec(target) ?? [];
    // The browser tunnels https alone; plain http comes by absolute address, WebSockets on the SOCKS side.
    const ip = host && listed(httpsOrigin(host, port)) ? await destination(bare(host), Number(port)) : null;
    if (!ip) {
      refuse("CONNECT", target, !!host && !listed(httpsOrigin(host, port)) && httpsOrigin(host, port));
      return void socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    }
    join(socket, ip, Number(port), () => socket.write("HTTP/1.1 200 Connection Established\r\n\r\n"), head, tunnels);
  });

  const sockets = new Set<net.Socket>();
  const own = new WeakSet<net.Socket>();
  const prune = () => {
    for (const s of sockets) if (!(websockets || (runSockets && own.has(s)))) s.destroy();
  };
  const socks = net.createServer((socket) => {
    socket.on("error", () => socket.destroy());
    void socksRequest(socket).then(async (request) => {
      if (!request) return void socket.destroy();
      const { host, port, rest } = request;
      const target = `${host.includes(":") ? `[${host}]` : host}:${port}`;
      const named = target.slice(0, target.lastIndexOf(":"));
      const allowed = () => ((websockets || mode === "signIn") && socketAllowed(named, String(port))) ||
        (runSockets && mode === "run" && ownSockets.has(`${named}:${port}`));
      const ip = allowed() ? await destination(host, port) : null;
      if (ip && !allowed()) return void socket.end(Buffer.from([5, 2, 0, 1, 0, 0, 0, 0, 0, 0]));
      if (!ip) {
        refuse("WEBSOCKET", target, !socketAllowed(named, String(port)) && socketOrigin(named, String(port)));
        return void socket.end(Buffer.from([5, 2, 0, 1, 0, 0, 0, 0, 0, 0]));
      }
      const upstream = join(socket, ip, port, () => socket.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0])), rest, sockets);
      if (ownSockets.has(`${named}:${port}`)) own.add(upstream);
    });
  });

  const host = options.host ?? "127.0.0.1";
  await Promise.all([
    new Promise<void>((resolve) => server.listen(0, host, resolve)),
    new Promise<void>((resolve) => socks.listen(0, host, resolve)),
  ]);
  const url = `${host}:${(server.address() as net.AddressInfo).port}`;
  const socksUrl = `socks5://${host}:${(socks.address() as net.AddressInfo).port}`;
  return {
    url: `http://${url}`,
    socks: socksUrl,
    proxyRules: `http=${url};https=${url};socks=${socksUrl}`,
    setMode: (next) => void (mode = next),
    allowWebSockets(on) {
      websockets = on;
      if (!on) prune();
    },
    allowRunSockets(on) {
      runSockets = on;
      if (!on) prune();
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of [...tunnels, ...sockets]) s.destroy();
        server.closeAllConnections();
        socks.close();
        server.close(() => resolve());
      }),
  };
}

function socksRequest(socket: net.Socket): Promise<{ host: string; port: number; rest: Buffer } | null> {
  return new Promise((resolve) => {
    let got = Buffer.alloc(0);
    let greeted = false;
    const done = (value: { host: string; port: number; rest: Buffer } | null) => {
      socket.off("data", onData);
      resolve(value);
    };
    const onData = (chunk: Buffer) => {
      got = Buffer.concat([got, chunk]);
      if (!greeted) {
        if (got.length < 2) return;
        if (got[0] !== 5) return done(null);
        const length = 2 + got[1]!;
        if (got.length < length) return;
        got = got.subarray(length);
        greeted = true;
        socket.write(Buffer.from([5, 0]));
      }
      if (got.length < 5) return;
      if (got[0] !== 5 || got[1] !== 1) return done(null);
      const type = got[3];
      const start = type === 3 ? 5 : 4;
      const size = type === 1 ? 4 : type === 4 ? 16 : type === 3 ? got[4]! : -1;
      if (size < 0) return done(null);
      if (got.length < start + size + 2) return;
      const raw = got.subarray(start, start + size);
      const host = type === 3 ? raw.toString("latin1")
        : type === 1 ? [...raw].join(".")
        : (raw.toString("hex").match(/.{4}/g) ?? []).join(":");
      const port = got.readUInt16BE(start + size);
      done({ host: type === 4 ? net.isIPv6(host) ? host : "" : host, port, rest: got.subarray(start + size + 2) });
    };
    socket.on("data", onData);
  });
}
