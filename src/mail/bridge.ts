import net from "node:net";
import type { Reason } from "@yourcanvas/protocol/codes";
import { Stopped } from "../runner/profiles.ts";

export const HOST_BRIDGE_LIMITS = { inBytes: 16 * 1024 * 1024, writeBytes: 16 * 1024 * 1024, writeIdleMs: 75_000, writeMs: 180_000 };

export interface MailBridgeRequest {
  account: string;
  service: "imap" | "smtp";
  expectedHost: string;
  expectedPort: number;
  mode: "read" | "write";
}

export interface MailBridge {
  socket: net.Socket;
  service: "imap" | "smtp";
  capabilities: string[];
  ehlo: string[];
  tail: Buffer;
}

export class MailBridgeError extends Error {
  readonly reason: Reason;
  constructor(reason: Reason, message: string) {
    super(message);
    this.reason = reason;
  }
}

const MAX_HEADER = 32 * 1024;
const DEFAULT_OPEN_MS = 20_000;

const MAIL_REASONS = new Set<Reason>([
  "mail auth failed",
  "mail needs sign-in",
  "mail unreachable",
  "mail tls refused",
  "mail refused address",
]);

function mapReason(code: unknown): Reason {
  if (typeof code === "string" && MAIL_REASONS.has(code as Reason)) return code as Reason;
  return "mail unreachable";
}

export function openMailBridge(socketPath: string | undefined, req: MailBridgeRequest, timeoutMs = DEFAULT_OPEN_MS, signal?: AbortSignal): Promise<MailBridge> {
  if (signal?.aborted) return Promise.reject(new Stopped());
  if (!socketPath) {
    return Promise.reject(new MailBridgeError("mail unreachable", "Your home's mail bridge is not available."));
  }
  return new Promise((resolve, reject) => {
    const socket = net.connect(socketPath);
    let buf: Buffer = Buffer.alloc(0);
    let settled = false;

    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      reject(new Stopped());
    };

    const fail = (reason: Reason, msg: string) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      clearTimeout(timer);
      socket.destroy();
      reject(new MailBridgeError(reason, msg));
    };

    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => fail("mail unreachable", "Your home's mail bridge did not answer in time."), timeoutMs);
    timer.unref();

    const onData = (chunk: Buffer) => {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      const idx = buf.indexOf(0x0a);
      if (idx < 0) {
        if (buf.length > MAX_HEADER) fail("mail unreachable", "The mail bridge sent an oversized header.");
        return;
      }
      socket.off("data", onData);
      socket.off("close", onClose);
      socket.off("error", onError);
      signal?.removeEventListener("abort", onAbort);
      clearTimeout(timer);
      const headerRaw = buf.subarray(0, idx).toString("utf8");
      const tail = buf.subarray(idx + 1);
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(headerRaw) as Record<string, unknown>;
      } catch {
        return fail("mail unreachable", "The mail bridge sent an unreadable reply.");
      }
      if (parsed.ok !== true) {
        const msg = typeof parsed.error === "string" && parsed.error.trim() ? parsed.error.trim() : "The mail server could not be reached.";
        return fail(mapReason(parsed.code), msg);
      }
      settled = true;
      resolve({
        socket,
        service: req.service,
        capabilities: Array.isArray(parsed.capabilities) ? parsed.capabilities.filter((s): s is string => typeof s === "string") : [],
        ehlo: Array.isArray(parsed.ehlo) ? parsed.ehlo.filter((s): s is string => typeof s === "string") : [],
        tail,
      });
    };

    const onError = () => fail("mail unreachable", "Your home's mail bridge could not be reached.");
    const onClose = () => fail("mail unreachable", "Your home's mail bridge closed before authentication completed.");

    socket.on("data", onData);
    socket.on("error", onError);
    socket.on("close", onClose);
    socket.on("connect", () => {
      const payload = JSON.stringify({
        ask: "mail",
        account: req.account,
        service: req.service,
        expectedHost: req.expectedHost,
        expectedPort: req.expectedPort,
        mode: req.mode,
      });
      socket.write(Buffer.from(`${payload}\n`, "utf8"));
    });
  });
}
