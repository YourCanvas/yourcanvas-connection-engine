import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { isIPv6, type AddressInfo } from "node:net";
import { networkInterfaces } from "node:os";
import type { Duplex } from "node:stream";
import { Refusal, refusalBody } from "../errors.ts";
import { HOST, refuseOtherProtocol, type Keys } from "../keys.ts";
import type { Store } from "../store.ts";

export const STREAM = Symbol("the handler answered on the response itself");

interface Context {
  device: string | undefined;
  role: "person" | "engine" | typeof HOST | undefined;
  params: Record<string, string>;
  query: URLSearchParams;
  body: Record<string, unknown>;
  res: ServerResponse;
}

export interface Route {
  method: "GET" | "POST" | "PUT" | "DELETE";
  path: string;
  signed: boolean;
  forEngine?: boolean;
  engineOnly?: boolean;
  host?: boolean;
  arrayBody?: boolean;
  status?: number;
  handle(ctx: Context): unknown;
}

const MAX_BODY = 1 << 20;

const ENGINE_REFUSED = "An engine may not do this. It may only issue and revoke tokens, read operations, accounts, actions, events, the catalogue and MCP servers, look at a shared source, try a read by its shape, and draw widgets.";

function refusedFor(route: Route, role: Context["role"]): string | undefined {
  if (route.host) return role === HOST ? undefined : "Only the host may do this.";
  if (role === "engine") return route.forEngine ? undefined : ENGINE_REFUSED;
  if (role === HOST) return route.forEngine && !route.engineOnly ? undefined : "The host may not do this: it reads what an engine reads, and sends the key list.";
  return route.engineOnly ? "Only an engine may do this." : undefined;
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new Refusal(413, "The request body is too large.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function parseBody(bytes: Buffer, array = false): any {
  if (bytes.length === 0) return array ? undefined : {};
  let body: unknown;
  try {
    body = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new Refusal(400, "The request body is not valid JSON.");
  }
  if (array) return body;
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Refusal(400, "The request body must be a JSON object.");
  return body as Record<string, unknown>;
}

function matcher(route: Route) {
  const names: string[] = [];
  const source = route.path.replace(/[.*?^$()|[\]\\]/g, "\\$&").replace(/\{(\w+)(\+?)\}/g, (_m, name, rest) => {
    names.push(name);
    return rest ? "(.+)" : "([^/]+)";
  });
  const re = new RegExp(`^${source}$`);
  return (pathname: string) => {
    const m = re.exec(pathname);
    return m && Object.fromEntries(names.map((n, i) => [n, decodeURIComponent(m[i + 1])]));
  };
}

const WRONG_HOST = "This engine does not answer at this address. Reach it at the address it listens on, or have its operator name this one when it starts (--allow-host).";

const LOOPBACK_NAMES = new Set(["localhost", "127.0.0.1", "::1"]);

export function answersTo(listenHost: string, port: number, named: readonly string[]): (header: string | undefined) => boolean {
  const extra = new Set(named.map((h) => h.toLowerCase()));
  const listening = listenHost.toLowerCase().replace(/^\[|\]$/g, "");
  const everywhere = listening === "0.0.0.0" || listening === "::";
  const loopback = everywhere || LOOPBACK_NAMES.has(listening) || /^127\./.test(listening);
  return (header) => {
    if (!header) return false;
    const value = header.toLowerCase();
    if (extra.has(value)) return true;
    const m = /^(\[[0-9a-f:.]+\]|[^\[\]:]+)(?::(\d{1,5}))?$/.exec(value);
    if (!m || Number(m[2] ?? 80) !== port) return false;
    const name = m[1]!.replace(/^\[|\]$/g, "");
    if (name === listening || (loopback && LOOPBACK_NAMES.has(name))) return true;
    return everywhere && Object.values(networkInterfaces()).flat()
      .some((i) => i && (isIPv6(i.address) ? i.address.toLowerCase() === name : i.address === name));
  };
}

interface Listening {
  server: http.Server;
  port: number;
}

export async function serve(
  routes: Route[],
  options: {
    db: Store; keys: Keys; port: number; host: string; log: (line: string) => void;
    allowedHosts?: readonly string[];
    upgrade?: (req: IncomingMessage, socket: Duplex, head: Buffer) => void;
    mcp?: (req: IncomingMessage, res: ServerResponse, body: Buffer) => Promise<void>;
  },
): Promise<Listening> {
  const table = routes.map((r) => ({ route: r, match: matcher(r) }));
  let named: (header: string | undefined) => boolean = () => false;
  // Without a Host, a request gets the plain-word refusal below rather than Node's own.
  const server = http.createServer({ requireHostHeader: false }, async (req, res) => {
    const send = (status: number, data: unknown) => {
      if (res.headersSent) return void res.end();
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(data));
    };
    req.on("error", () => {});
    res.on("error", () => {});
    try {
      if (!named(req.headers.host)) throw new Refusal(421, WRONG_HOST);
      const target = req.url ?? "/";
      const url = new URL(target, "http://engine");
      if (url.pathname === "/mcp" && options.mcp) return await options.mcp(req, res, await readBody(req));
      let params: Record<string, string> | null = null;
      const found = table.find(({ route, match }) => route.method === req.method && (params = match(url.pathname)));
      if (!found || !params) throw new Refusal(404, `There is no ${req.method} ${url.pathname}.`);
      const { route } = found;
      if (route.signed) refuseOtherProtocol(req.headers);
      if (route.signed && !route.host && options.keys.received === 0) {
        throw new Refusal(503, "The engine has no key list from its host yet. Try again in a moment.", { code: "engine starting" });
      }
      const bytes = await readBody(req);
      const signer = route.signed
        ? await options.keys.check(options.db, { method: req.method!, path: target, body: bytes, headers: req.headers })
        : undefined;
      const refused = signer && refusedFor(route, signer.role);
      if (refused) throw new Refusal(403, refused);
      const device = signer?.device;
      const result = await route.handle({ device, role: signer?.role, params, query: url.searchParams, body: parseBody(bytes, route.arrayBody), res });
      if (result !== STREAM) send(found.route.status ?? 200, result ?? null);
    } catch (error) {
      if (error instanceof Refusal) return send(error.status, refusalBody(error));
      options.log(`internal error: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
      send(500, { code: "internal", where: "connection engine" });
    }
  });
  server.on("clientError", (_error, socket) => socket.destroy());
  server.on("upgrade", (req, socket, head) => {
    socket.on("error", () => {});
    try {
      if (options.upgrade) options.upgrade(req, socket, head);
      else socket.destroy();
    } catch (error) {
      options.log(`internal error in an upgrade: ${error instanceof Error ? error.message : String(error)}`);
      socket.destroy();
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host, resolve);
  });
  const port = (server.address() as AddressInfo).port;
  named = answersTo(options.host, port, options.allowedHosts ?? []);
  return { server, port };
}
