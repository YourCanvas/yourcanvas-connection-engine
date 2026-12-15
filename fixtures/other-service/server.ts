import { randomBytes } from "node:crypto";
import http from "node:http";
import type net from "node:net";

export const PROVIDER_USERS = ["anna@provider.test", "bram@provider.test"] as const;

export type Variant = "redirect" | "popup" | "tab";

export interface WindowReport {
  side: "site" | "provider";
  page: string;
  screenX: number;
  screenY: number;
  outerWidth: number;
  outerHeight: number;
  innerWidth: number;
  innerHeight: number;
  focused: boolean;
  opener: boolean;
  typed: string;
  at: number;
}

export interface OtherService {
  site: { origin: string };
  provider: { origin: string };
  providerSeen: string[];
  reports: WindowReport[];
  setVariant(variant: Variant): void;
  expireSessions(): void;
  reset(): void;
  close(): Promise<void>;
}

const BOARDS: Record<string, string[]> = {
  "anna@provider.test": ["Verbouwing keuken", "Vakantie Texel", "Moestuin 2027"],
  "bram@provider.test": ["Fietsclub ritten"],
};

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const STYLE = `<style>body{font:16px/1.5 sans-serif;margin:0;padding:32px;background:#f6f4ef;color:#1d1d1b}
button,input{font:inherit;padding:8px 12px}input{width:260px}.card{background:#fff;border-radius:12px;padding:24px;max-width:420px}</style>`;

const reporter = (side: string, page: string) => `<script>(() => {
  const tell = () => fetch("/report?" + new URLSearchParams({ side: ${JSON.stringify(side)}, page: ${JSON.stringify(page)},
    screenX: screenX, screenY: screenY, outerWidth: outerWidth, outerHeight: outerHeight, innerWidth: innerWidth,
    innerHeight: innerHeight, focused: document.hasFocus(), opener: !!window.opener,
    typed: document.getElementById("filter")?.value ?? "" }), { keepalive: true }).catch(() => {});
  tell(); setInterval(tell, 300);
})();</script>`;

const page = (title: string, side: string, name: string, body: string) =>
  `<!doctype html><meta charset="utf-8"><title>${title}</title>${STYLE}${body}${reporter(side, name)}`;

const cookieOf = (req: http.IncomingMessage, name: string) =>
  new RegExp(`(?:^|;\\s*)${name}=([0-9a-f]+)`).exec(req.headers.cookie ?? "")?.[1];

const listen = async (server: http.Server, host: string) => {
  await new Promise<void>((resolve) => server.listen(0, host, resolve));
  return (server.address() as net.AddressInfo).port;
};

export async function startOtherService(options: { host?: string } = {}): Promise<OtherService> {
  const host = options.host ?? "127.0.0.1";
  const siteSessions = new Map<string, string>();
  const addressByCode = new Map<string, string>();
  let variant: Variant = "redirect";
  const providerSeen: string[] = [];
  const reports: WindowReport[] = [];
  const sockets = new Set<net.Socket>();
  let siteOrigin = "";
  let providerOrigin = "";

  const report = (url: URL) => {
    const q = url.searchParams;
    const n = (k: string) => Number(q.get(k));
    reports.push({
      side: q.get("side") === "provider" ? "provider" : "site", page: q.get("page") ?? "",
      screenX: n("screenX"), screenY: n("screenY"), outerWidth: n("outerWidth"), outerHeight: n("outerHeight"),
      innerWidth: n("innerWidth"), innerHeight: n("innerHeight"), focused: q.get("focused") === "true",
      opener: q.get("opener") === "true", typed: q.get("typed") ?? "", at: Date.now(),
    });
  };

  const authorize = (mode: Variant) => `${providerOrigin}/authorize?${new URLSearchParams({ mode, return: `${siteOrigin}/callback` })}`;

  const site = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://site");
    res.setHeader("cache-control", "no-store");
    const user = siteSessions.get(cookieOf(req, "planbord_sid") ?? "");
    const html = (body: string) => (res.setHeader("content-type", "text/html; charset=utf-8"), res.end(body));
    if (url.pathname === "/report") return report(url), void res.end();
    if (url.pathname === "/favicon.ico") return void res.writeHead(404).end();
    const signIn = (address: string | undefined) => {
      if (!address) return false;
      const sid = randomBytes(16).toString("hex");
      siteSessions.set(sid, address);
      res.setHeader("set-cookie", `planbord_sid=${sid}; Path=/; HttpOnly; SameSite=Lax`);
      return true;
    };
    if (url.pathname === "/callback" && req.method === "GET") {
      const code = url.searchParams.get("code") ?? "";
      const address = addressByCode.get(code);
      addressByCode.delete(code);
      if (!signIn(address)) return void res.writeHead(400).end("That code is not valid.");
      return void res.writeHead(302, { location: "/home" }).end();
    }
    if (url.pathname === "/callback" && req.method === "POST") {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        const code = new URLSearchParams(body).get("code") ?? "";
        const address = addressByCode.get(code);
        addressByCode.delete(code);
        if (!signIn(address)) return void res.writeHead(400).end();
        res.writeHead(204).end();
      });
      return;
    }
    if (url.pathname === "/login") {
      if (user) return void res.writeHead(302, { location: "/home" }).end();
      const go = variant === "redirect" ? `location.href = ${JSON.stringify(authorize("redirect"))};`
        : variant === "tab" ? `window.open(${JSON.stringify(authorize("tab"))}, "_blank", "noopener");`
        : `window.open(${JSON.stringify(authorize("popup"))}, "provider", "popup,width=480,height=560");`;
      return html(page("Planbord: sign in", "site", "login", `<div class="card" id="sign-in"><h1>Planbord</h1>
        <p>Sign in to see your boards.</p><button type="button" id="continue">Continue with Provider</button></div>
        <script>
          document.getElementById("continue").onclick = () => { ${go} };
          addEventListener("message", async (e) => {
            if (e.origin !== ${JSON.stringify(providerOrigin)} || !e.data || typeof e.data.code !== "string") return;
            const res = await fetch("/callback", { method: "POST", body: new URLSearchParams({ code: e.data.code }) });
            if (res.ok) location.href = "/home";
          });
        </script>`));
    }
    if (url.pathname === "/home" || url.pathname === "/") {
      if (!user) return void res.writeHead(302, { location: authorize("redirect") }).end();
      const boards = (BOARDS[user] ?? []).map((b, i) => `<li class="board" data-id="b-${i + 1}">${esc(b)}</li>`).join("");
      return html(page("Planbord", "site", "home", `<div class="card"><p>Signed in as <span id="account-email">${esc(user)}</span></p>
        <script async src="${providerOrigin}/client.js"></script><h1>Your boards</h1><input id="filter" placeholder="Filter boards" autocomplete="off"><ul id="boards">${boards}</ul></div>`));
    }
    res.writeHead(404).end();
  });

  const provider = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://provider");
    res.setHeader("cache-control", "no-store");
    if (url.pathname === "/report") return report(url), void res.end();
    providerSeen.push(`${req.method} ${url.pathname}`);
    const html = (body: string) => (res.setHeader("content-type", "text/html; charset=utf-8"), res.end(body));
    if (url.pathname === "/client.js") return void res.writeHead(200, { "content-type": "text/javascript" }).end("window.providerClient = true;");
    if (url.pathname !== "/authorize") return void res.writeHead(404).end();
    const mode = (["redirect", "popup", "tab"] as const).find((m) => m === url.searchParams.get("mode")) ?? "redirect";
    const back = url.searchParams.get("return") ?? "";
    if (back !== `${siteOrigin}/callback`) return void res.writeHead(400).end("Unknown return address.");
    const form = (error = "") => html(page("Provider: sign in", "provider", "sign-in", `<div class="card"><h1>Provider</h1>
      <p>Sign in to continue to Planbord.</p>${error ? `<p id="error">${esc(error)}</p>` : ""}
      <form method="post" action="/authorize?${esc(url.searchParams.toString())}">
        <label>Email <input name="email" id="email" autocomplete="off"></label>
        <button type="submit">Continue</button></form></div>`));
    if (req.method === "GET") return form();
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const email = (new URLSearchParams(body).get("email") ?? "").trim().toLowerCase();
      if (!PROVIDER_USERS.includes(email as (typeof PROVIDER_USERS)[number])) return form("No account with that address.");
      const sid = randomBytes(16).toString("hex");
      res.setHeader("set-cookie", `provider_sid=${sid}; Path=/; HttpOnly; SameSite=Lax`);
      const code = randomBytes(12).toString("hex");
      addressByCode.set(code, email);
      const to = `${back}?code=${code}`;
      if (mode !== "popup") return void res.writeHead(302, { location: to }).end();
      html(page("Provider: done", "provider", "done", `<p>Signed in. This window closes.</p><script>
        if (window.opener) window.opener.postMessage({ code: ${JSON.stringify(code)} }, ${JSON.stringify(siteOrigin)});
        setTimeout(() => window.close(), 300);
      </script>`));
    });
  });

  for (const s of [site, provider]) s.on("connection", (c) => (sockets.add(c), c.on("close", () => sockets.delete(c))));
  siteOrigin = `http://${host}:${await listen(site, host)}`;
  providerOrigin = `http://${host}:${await listen(provider, host)}`;

  const reset = () => {
    siteSessions.clear();
    addressByCode.clear();
    providerSeen.length = 0;
    reports.length = 0;
    variant = "redirect";
  };
  return {
    site: { origin: siteOrigin },
    provider: { origin: providerOrigin },
    providerSeen,
    reports,
    setVariant: (v) => void (variant = v),
    expireSessions: () => siteSessions.clear(),
    reset,
    close: async () => {
      for (const c of sockets) c.destroy();
      await Promise.all([site, provider].map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
    },
  };
}
