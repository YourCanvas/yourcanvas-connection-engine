// Holds every new target until its interception is on (the browser waits for the debugger). A dedicated worker's
// requests are intercepted at its page (its own target has no interception), and the browser's own interception holds
// what no target holds any more. The protocol does not show a WebSocket's traffic: the address filter refuses them by
// host and port.
import type { Cdp } from "./cdp.ts";
import type { Refusal } from "./filter.ts";
import type { RequestEntry, SocketEntry } from "@yourcanvas/protocol/format/types";
import { listedRequest } from "./requests.ts";

const READING = new Set(["GET", "HEAD", "OPTIONS"]);
const INTERCEPT_ALL = { patterns: [{ urlPattern: "*", requestStage: "Request" }] };

export interface ActingWindow {
  readonly open: boolean;
  readonly sent: readonly string[];
  close(): Promise<void>;
}

export interface Gate {
  openActingWindow(): Promise<ActingWindow>;
}

interface GateOptions {
  requests: readonly RequestEntry[];
  sockets?: readonly SocketEntry[];
  onRefused(refusal: Refusal): void;
  allowWebSockets(on: boolean): void;
}

export async function startGate(cdp: Cdp, options: GateOptions): Promise<Gate> {
  const sessions = new Map<string, string>();
  const attaching = new Set<Promise<void>>();
  let window: { open: boolean; sent: string[] } | null = null;
  const acting = () => !!window?.open;
  const ownSockets = new Set((options.sockets ?? []).map((s) => `${new URL(s.origin).protocol}//${new URL(s.origin).host}${s.path}`));

  const refuse = (method: string, address: string) => {
    try {
      options.onRefused({ method, address });
    } catch {}
  };
  const quietly = (method: string, params: object, sessionId: string) => cdp.send(method, params, sessionId).catch(() => {});

  /**
   * Interception and auto-attach are answered by the browser itself, also for a target that waits; a domain that
   * lives in the target (Page) answers only once it runs, so it is asked for and not waited on.
   */
  async function attach(sessionId: string, type: string) {
    sessions.set(sessionId, type);
    await Promise.all([
      type === "worker" ? null : quietly("Fetch.enable", INTERCEPT_ALL, sessionId),
      quietly("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, sessionId),
    ]);
    if (type === "page") void quietly("Page.enable", {}, sessionId);
    if (ownSockets.size) void quietly("Network.enable", {}, sessionId);
    await quietly("Runtime.runIfWaitingForDebugger", {}, sessionId);
  }

  function shut(): void {
    if (!window?.open) return;
    window.open = false;
    window = null;
    options.allowWebSockets(false);
  }

  cdp.onEvent((method, params, sessionId) => {
    switch (method) {
      case "Target.attachedToTarget": {
        const done = attach(params.sessionId, params.targetInfo.type);
        attaching.add(done);
        void done.finally(() => attaching.delete(done));
        return;
      }
      case "Target.detachedFromTarget":
        return void sessions.delete(params.sessionId);
      case "Fetch.requestPaused": {
        const { requestId, request } = params;
        const incomplete = Array.isArray(request.postDataEntries) && request.postDataEntries.some((e: { bytes?: unknown }) => typeof e?.bytes !== "string");
        const body = incomplete ? null : typeof request.postData === "string" ? request.postData : null;
        if (!READING.has(request.method) && acting()) window!.sent.push(`${request.method} ${request.url.replace(/[?#][\s\S]*$/, "")}`);
        if (READING.has(request.method) || acting() || listedRequest(options.requests, request.method, request.url, body)) {
          return void quietly("Fetch.continueRequest", { requestId }, sessionId);
        }
        refuse(request.method, request.url);
        return void quietly("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }, sessionId);
      }
      case "Network.webSocketCreated": {
        const url = URL.parse(params.url);
        if (ownSockets.size && !(url && ownSockets.has(`${url.protocol}//${url.host}${url.pathname}`))) refuse("WEBSOCKET", params.url);
        return;
      }
      case "Page.frameNavigated":
        if (!params.frame.parentId && sessions.get(sessionId) === "page") shut();
        return;
    }
  });

  // On the browser too: it holds what no target does any more, such as a beacon of a frame that is gone.
  await cdp.send("Fetch.enable", INTERCEPT_ALL);
  await cdp.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
  // The targets that already ran were announced before the answer; their own frames and workers follow.
  while (attaching.size) await Promise.all([...attaching]);

  return {
    async openActingWindow() {
      if (window?.open) throw new Error("An acting window is already open.");
      const own = { open: true, sent: [] as string[] };
      window = own;
      options.allowWebSockets(true);
      return {
        get open() {
          return own.open;
        },
        get sent() {
          return own.sent;
        },
        close: async () => {
          if (window === own) shut();
        },
      };
    },
  };
}
