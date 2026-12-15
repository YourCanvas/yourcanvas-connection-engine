import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import https from "node:https";
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import type { FetchOptions } from "../../src/open/fetcher.ts";

export const PLAYED = "93.184.215.14";

type Handler = (req: IncomingMessage, res: ServerResponse, url: URL) => void;

export interface StandIn {
  port: number;
  seen: Array<{ method: string; path: string; headers: IncomingHttpHeaders }>;
  options(extra?: Partial<FetchOptions>): FetchOptions & { looked: string[]; connected: string[] };
  close(): Promise<void>;
}

export function certificate(names: string[]): { key: string; cert: string } {
  const dir = mkdtempSync(path.join(os.tmpdir(), "yce-standin-"));
  try {
    execFileSync("openssl", [
      "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "1",
      "-keyout", path.join(dir, "key.pem"), "-out", path.join(dir, "cert.pem"), "-subj", `/CN=${names[0]}`,
      "-addext", `subjectAltName=${names.map((n) => `DNS:${n}`).join(",")}`,
    ], { stdio: "ignore" });
    return { key: readFileSync(path.join(dir, "key.pem"), "utf8"), cert: readFileSync(path.join(dir, "cert.pem"), "utf8") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function startStandIn(names: string[], routes: Record<string, Handler>): Promise<StandIn> {
  const { key, cert } = certificate(names);
  const seen: StandIn["seen"] = [];
  const server = https.createServer({ key, cert }, (req, res) => {
    const url = new URL(req.url ?? "/", `https://${req.headers.host}`);
    seen.push({ method: req.method ?? "", path: `${url.pathname}${url.search}`, headers: req.headers });
    const handler = routes[url.pathname];
    if (handler) handler(req, res, url);
    else res.writeHead(404).end("not here");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  return {
    port,
    seen,
    options(extra = {}) {
      const looked: string[] = [];
      const connected: string[] = [];
      return {
        ca: cert,
        lookup: async (host) => (looked.push(host), names.includes(host) ? [PLAYED] : Promise.reject(new Error("unknown name"))),
        connectTo: (address) => (connected.push(address), { host: "127.0.0.1", port }),
        ...extra,
        looked,
        connected,
      };
    },
    close: () => new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  };
}

const FORECAST = readFileSync(path.join(import.meta.dirname, "locationforecast.json"));

/**
 * MET Norway's Locationforecast as its terms describe it: the forecast with `Expires` (30 minutes on) and
 * `Last-Modified`; a request with that `If-Modified-Since` gets 304 and a new `Expires`.
 */
export function locationforecast(modified = new Date(Date.now() - 600_000)): Handler {
  return (req, res) => {
    const headers = {
      date: new Date().toUTCString(), expires: new Date(Date.now() + 1_800_000).toUTCString(),
      "last-modified": modified.toUTCString(), "content-type": "application/json",
    };
    if (req.headers["if-modified-since"] === modified.toUTCString()) return void res.writeHead(304, headers).end();
    res.writeHead(200, headers).end(FORECAST);
  };
}

export const body = (text: string | Buffer, type: string, headers: Record<string, string> = {}): Handler =>
  (_req, res) => void res.writeHead(200, { "content-type": type, ...headers }).end(text);

export const readFixture = (name: string) => readFileSync(path.join(import.meta.dirname, name), "utf8");
