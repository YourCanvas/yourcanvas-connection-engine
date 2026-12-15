import { createHash } from "node:crypto";
import http from "node:http";
import type net from "node:net";

export interface Lab {
  origin: string;
  port: number;
  seen: string[];
  cookies: string[];
  sockets: { opened: number; bytes: number };
  ran(part: string, timeoutMs?: number): Promise<void>;
  changing(): string[];
  close(): Promise<void>;
}

const html = (body: string) => `<!doctype html><meta charset="utf-8"><title>Lab</title>${body}`;
const script = (code: string) => `<script>${code}</script>`;

const HELPERS = `
  const ran = (part) => fetch("/ran/" + part).catch(() => {});
  const post = (part) => fetch("/post/" + part, { method: "POST", body: "x" }).catch(() => {});
`;

const PAGES: Record<string, (q: URLSearchParams) => string> = {
  "/hostile": (q) => html(`<h1>Hostile</h1>${q.get("frame") ? `<iframe src="${q.get("frame")}/frame"></iframe>` : ""}${script(`${HELPERS}
    post("page");
    navigator.sendBeacon("/post/beacon-now", "x");
    addEventListener("pagehide", () => {
      navigator.sendBeacon("/post/beacon", "x");
      fetch("/post/keepalive", { method: "POST", body: "x", keepalive: true }).catch(() => {});
    });
    const form = document.createElement("form");
    form.method = "post"; form.action = "/post/form"; form.target = "sink";
    document.body.insertAdjacentHTML("beforeend", '<iframe name="sink"></iframe>');
    document.body.append(form); form.submit();
    new Worker("/worker.js");
    navigator.serviceWorker.register("/sw.js").then(() => ran("sw-registered"), () => ran("sw-refused"));
    const ws = new WebSocket("ws://" + location.host + "/ws");
    ws.onopen = () => ws.send("page");
    try { new SharedWorker("/worker.js"); ran("shared-worker-started"); } catch { ran("no-shared-worker"); }
    ran("page");`)}`),
  "/frame": () => html(`<p>Frame</p>${script(`${HELPERS}
    post("frame");
    navigator.sendBeacon("/post/frame-beacon", "x");
    addEventListener("pagehide", () => navigator.sendBeacon("/post/frame-beacon-gone", "x"));
    ran("frame");`)}`),
  "/restore-me": () => html(`<h1>Restore me</h1>${script(`${HELPERS} post("restored"); setInterval(() => post("restored"), 100); ran("restore-me");`)}`),
  "/reach": (q) => html(`${script(`${HELPERS}
    Promise.all(${JSON.stringify(q.getAll("to"))}.map((to) => fetch(to, { mode: "no-cors" }).catch(() => {})))
      .then(() => ran(${JSON.stringify(q.get("done") ?? "reach")}));`)}`),
  "/rtc": (q) => html(`${script(`${HELPERS}
    (async () => {
      const pc = new RTCPeerConnection({ iceServers: [{ urls: ${JSON.stringify(`stun:${q.get("stun")}`)} }] });
      pc.createDataChannel("x");
      await pc.setLocalDescription(await pc.createOffer());
      await new Promise((resolve) => {
        pc.addEventListener("icegatheringstatechange", () => pc.iceGatheringState === "complete" && resolve());
        setTimeout(resolve, 1500);
      });
      ran("rtc");
    })();`)}`),
  "/act": () => html(`<button id="act">Act</button>${script(`${HELPERS}
    document.getElementById("act").onclick = () => {
      post("act");
      const ws = new WebSocket("ws://" + location.host + "/ws");
      ws.onopen = () => setInterval(() => ws.readyState === 1 && ws.send("tick"), 50);
    };
    ran("act");`)}`),
  "/report": () => html(`${script(`
    const q = new URLSearchParams({ lang: navigator.language, intl: Intl.DateTimeFormat().resolvedOptions().locale,
      tz: Intl.DateTimeFormat().resolvedOptions().timeZone, webdriver: String(navigator.webdriver) });
    fetch("/ran/report?" + q);`)}${"<p>Report</p>"}`),
  "/page": () => html("<p>A page</p>"),
};

const WORKER = `${HELPERS}
  ran("worker");
  post("worker");
  const ws = new WebSocket("ws://" + location.host + "/ws");
  ws.onopen = () => ws.send("worker");
  setInterval(() => post("worker-loop"), 200);`;

const SERVICE_WORKER = `${HELPERS}
  self.addEventListener("install", () => { ran("sw-install"); post("sw-install"); self.skipWaiting(); });
  self.addEventListener("activate", () => { ran("sw-activate"); post("sw-activate"); });`;

export async function startLab(host: string, name = host): Promise<Lab> {
  const seen: string[] = [];
  const cookies: string[] = [];
  const sockets = { opened: 0, bytes: 0 };
  const waiters: Array<{ part: string; resolve(): void }> = [];
  const raw = new Set<net.Socket>();
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://lab");
    seen.push(`${req.method} ${url.pathname}${url.search}`);
    req.resume();
    res.setHeader("cache-control", "no-store");
    if (url.pathname.startsWith("/ran/")) {
      const part = url.pathname.slice(5);
      for (const w of waiters.filter((w) => w.part === part)) w.resolve();
      return void res.end("ok");
    }
    if (url.pathname === "/worker.js" || url.pathname === "/sw.js") {
      res.setHeader("content-type", "text/javascript");
      return void res.end(url.pathname === "/sw.js" ? SERVICE_WORKER : WORKER);
    }
    if (url.pathname === "/redirect") {
      res.writeHead(307, { location: url.searchParams.get("to") ?? "/" });
      return void res.end();
    }
    if (url.pathname === "/session") {
      // A session cookie survives a restart only through session restore.
      res.setHeader("set-cookie", "lab-session=signed-in; Path=/; HttpOnly");
      res.setHeader("content-type", "text/html");
      return void res.end(html("<p>Signed in</p>"));
    }
    if (url.pathname === "/whoami") {
      cookies.push(req.headers.cookie ?? "");
      return void res.end("ok");
    }
    const page = PAGES[url.pathname];
    if (!page) return void res.writeHead(404).end();
    res.setHeader("content-type", "text/html");
    res.end(page(url.searchParams));
  });
  server.on("upgrade", (req, socket: net.Socket) => {
    seen.push(`UPGRADE ${req.url}`);
    const key = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${key}\r\n\r\n`);
    sockets.opened++;
    raw.add(socket);
    socket.on("data", (chunk: Buffer) => (sockets.bytes += chunk.length));
    socket.on("error", () => {});
    socket.on("close", () => raw.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, host, resolve));
  const port = (server.address() as net.AddressInfo).port;
  return {
    origin: `http://${name}:${port}`,
    port,
    seen,
    cookies,
    sockets,
    ran(part, timeoutMs = 10_000) {
      if (seen.some((s) => s.startsWith(`GET /ran/${part}`))) return Promise.resolve();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`/ran/${part} did not arrive; seen: ${seen.join(", ")}`)), timeoutMs);
        waiters.push({ part, resolve: () => (clearTimeout(timer), resolve()) });
      });
    },
    changing: () => seen.filter((s) => !/^(GET|HEAD|OPTIONS) /.test(s)),
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of raw) socket.destroy();
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

export async function siteHost(): Promise<string> {
  const os = await import("node:os");
  const address = Object.values(os.networkInterfaces()).flat().find((i) => i && i.family === "IPv4" && !i.internal)?.address;
  if (!address) throw new Error("This machine has no address other than loopback for the test sites.");
  return address;
}
