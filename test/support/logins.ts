import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import net from "node:net";
import type { TestContext } from "node:test";
import type { Field } from "../../src/logins.ts";

export interface StandInHost {
  save(account: string, login: { username?: string; password?: string }): void;
  allow(account: string, field: Field): void;
  asked: string[];
  gallery: { bundle: Buffer; signature: Buffer } | { error: string };
  mcpKeys: Map<string, { url: string; key: string }>;
  mcpRefusal?: { error: string; code: string };
  mcpRefuseCalls?: { error: string; code: string; sent?: true; times?: number };
  mcpRoutes: Map<string, string>;
  mcpEmails: Map<string, string>;
  mcpClaims: Array<{ account: string; claim: string; name?: string }>;
}

const hosts = new Map<string, StandInHost>();

export const hostAt = async (t: TestContext, socket: string): Promise<StandInHost> => hosts.get(socket) ?? standInHost(t, socket);

export async function standInHost(t: TestContext, socket: string): Promise<StandInHost> {
  const logins = new Map<string, { username?: string; password?: string; savedAt: string }>();
  const allowed = new Map<string, number>();
  const asked: string[] = [];
  let saves = 0;
  const host = { gallery: { error: "This test set no bundle." } as StandInHost["gallery"], mcpKeys: new Map<string, { url: string; key: string }>(), mcpRefusal: undefined as StandInHost["mcpRefusal"], mcpRefuseCalls: undefined as StandInHost["mcpRefuseCalls"], mcpRoutes: new Map<string, string>(), mcpEmails: new Map<string, string>(), mcpClaims: [] as StandInHost["mcpClaims"] };
  const paused = new Map<string, { reader: ReadableStreamDefaultReader<Uint8Array>; id: unknown; rest: string }>();
  const relay = async (reader: ReadableStreamDefaultReader<Uint8Array>, id: unknown, carried: string): Promise<{ body: string; paused?: string }> => {
    let body = carried;
    let checked = 0;
    for (;;) {
      for (let end = body.indexOf("\n\n", checked); id !== undefined && end >= 0; end = body.indexOf("\n\n", checked)) {
        const data = body.slice(checked, end).split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("");
        checked = end + 2;
        const message = (() => { try { return JSON.parse(data); } catch { return undefined; } })();
        if (message?.id === id && ("result" in message || "error" in message)) {
          await reader.cancel();
          return { body: body.slice(0, checked) };
        }
        if (typeof message?.method === "string" && message.id !== undefined) {
          const handle = randomUUID();
          paused.set(handle, { reader, id, rest: body.slice(checked) });
          return { body: body.slice(0, checked), paused: handle };
        }
      }
      const chunk = await reader.read();
      if (chunk.done) return { body };
      body += Buffer.from(chunk.value!).toString("utf8");
    }
  };
  rmSync(socket, { force: true });
  const server = net.createServer((c) => {
    let line = "";
    c.setEncoding("utf8");
    c.on("error", () => {});
    c.on("data", (d) => {
      line += d;
      const end = line.indexOf("\n");
      if (end < 0) return;
      const request = JSON.parse(line.slice(0, end));
      const { ask, account, field } = request;
      if (ask === "mcp") {
        asked.push(`mcp ${account} ${request.method}`);
        if (host.mcpRefusal) return void c.end(`${JSON.stringify(host.mcpRefusal)}\n`);
        if (host.mcpRefuseCalls && /"method":"tools\/call"/.test(request.body ?? "")) {
          const { times, ...refusal } = host.mcpRefuseCalls;
          if (times !== undefined) host.mcpRefuseCalls = times > 1 ? { ...host.mcpRefuseCalls, times: times - 1 } : undefined;
          return void c.end(`${JSON.stringify(refusal)}\n`);
        }
        let email: string | undefined;
        if (request.claim !== undefined) {
          host.mcpClaims.push({ account, claim: request.claim, ...(request.name !== undefined ? { name: request.name } : {}) });
          email = host.mcpEmails.get(account);
          if (email === undefined) return void c.end(`${JSON.stringify({ error: "Sign in to the server first.", code: "mcp needs sign-in" })}\n`);
          if (request.name !== undefined && request.name.toLowerCase() !== email.toLowerCase()) {
            return void c.end(`${JSON.stringify({ error: "This sign-in is another account's.", code: "mcp other account" })}\n`);
          }
        }
        const kept = host.mcpKeys.get(account);
        const keyed = kept?.url === request.url;
        const headers: Record<string, string> = {};
        for (const name of ["accept", "content-type", "mcp-session-id", "mcp-protocol-version", "mcp-method", "mcp-name"]) if (typeof request.headers?.[name] === "string") headers[name] = request.headers[name];
        if (keyed) headers.authorization = `Bearer ${kept!.key}`;
        void fetch(host.mcpRoutes.get(request.url) ?? request.url, { method: request.method, headers, body: request.method === "POST" ? request.body : undefined, redirect: "manual" })
          .then(async (res) => {
            const out: Record<string, string> = {};
            const rate = res.status === 429 || res.status === 503;
            const auth = res.status === 401 || res.status === 403;
            for (const name of ["content-type", "mcp-session-id", ...(rate ? ["retry-after", "date"] : []), ...(auth ? ["www-authenticate"] : [])]) if (res.headers.get(name)) out[name] = res.headers.get(name)!;
            const id = (() => { try { return JSON.parse(request.body).id; } catch { return undefined; } })();
            const reader = res.body?.getReader();
            const sse = out["content-type"]?.startsWith("text/event-stream") === true;
            const relayed = reader ? await relay(reader, sse ? id : undefined, "") : { body: "" };
            c.end(`${JSON.stringify({ status: res.status, headers: out, ...relayed, keyed, ...(email !== undefined ? { email } : {}) })}\n`);
          }, () => c.end(`${JSON.stringify({ error: "The server could not be reached.", code: "mcp unreachable" })}\n`));
        return;
      }
      if (ask === "mcp more") {
        asked.push(`mcp more ${account}`);
        const kept = paused.get(request.handle);
        if (!kept) return void c.end(`${JSON.stringify({ error: "No stream is paused by this handle.", code: "mcp unreachable" })}\n`);
        paused.delete(request.handle);
        return void relay(kept.reader, kept.id, kept.rest).then((more) => c.end(`${JSON.stringify(more)}\n`));
      }
      const login = logins.get(account);
      if (ask === "bundle") {
        asked.push("bundle");
        const g = host.gallery;
        return void c.end(`${JSON.stringify("error" in g ? g : { bundle: g.bundle.toString("base64"), signature: g.signature.toString("base64") })}\n`);
      }
      if (ask === "forget") {
        asked.push(`forget ${account}`);
        return void c.end(`${JSON.stringify({ forgotten: logins.delete(account) })}\n`);
      }
      if (ask === "saved") {
        asked.push(`saved ${account}`);
        return void c.end(`${JSON.stringify({ saved: login ? { username: !!login.username, password: !!login.password, savedAt: login.savedAt } : null })}\n`);
      }
      const key = `${account} ${field}`;
      const left = allowed.get(key) ?? 0;
      const value = login?.[field as Field];
      if (left > 0) allowed.set(key, left - 1);
      asked.push(`login ${key} ${left > 0 && value ? "given" : "refused"}`);
      c.end(`${JSON.stringify(left > 0 && value ? { value } : { error: "Your home gave no login: no device asked to fill it in just now." })}\n`);
    });
  });
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  const standIn = Object.assign<typeof host, Omit<StandInHost, "gallery" | "mcpKeys" | "mcpRefusal" | "mcpRefuseCalls" | "mcpRoutes" | "mcpEmails" | "mcpClaims">>(host, {
    save: (account, login) => logins.set(account, { ...login, savedAt: `2026-11-25T10:00:0${saves++}.000Z` }),
    allow: (account, field) => allowed.set(`${account} ${field}`, (allowed.get(`${account} ${field}`) ?? 0) + 1),
    asked,
  });
  hosts.set(socket, standIn);
  t.after(() => new Promise<void>((resolve) => {
    if (hosts.get(socket) === standIn) hosts.delete(socket);
    server.close(() => resolve());
  }));
  return standIn;
}
