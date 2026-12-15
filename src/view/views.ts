// Browsers put no signature on a WebSocket, so the link is the proof; it is long, random, and gone once used.
import { randomBytes } from "node:crypto";
import { lstatSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import net from "node:net";
import path from "node:path";
import type { Duplex } from "node:stream";
import { Refusal } from "../errors.ts";
import type { Keys } from "../keys.ts";
import { addLog, type Store } from "../store.ts";
import { bridge, isHandshake, refuseUpgrade } from "./websocket.ts";

const VIEW_PATH = "/view-socket/";

function ownSocket(socket: string): boolean {
  const s = lstatSync(socket, { throwIfNoEntry: false });
  return s !== undefined && s.isSocket() && s.uid === lstatSync(path.dirname(socket), { throwIfNoEntry: false })?.uid;
}
const LINK_MS = 60_000;

interface ViewsOptions {
  db: Store;
  keys: Keys;
  socketOf(account: string): string | undefined;
  now?: () => number;
}

interface ViewLink {
  socket: string;
  expiresAt: string;
}

export class Views {
  #options: ViewsOptions;
  #links = new Map<string, { account: string; about: Record<string, string>; device: string; signIn?: string; expires: number }>();
  #open = new Set<{ device: string; signIn?: string; client: Duplex }>();

  constructor(options: ViewsOptions) {
    this.#options = options;
  }

  #now = () => (this.#options.now ?? Date.now)();

  link(device: string, account: string, about: Record<string, string> = { account }, signIn?: string): ViewLink {
    if (!this.#options.socketOf(account)) throw new Refusal(409, "This account's browser is not open. Start a sign-in first.", { code: "browser not open" });
    for (const [id, l] of this.#links) if (l.expires <= this.#now()) this.#links.delete(id);
    const id = randomBytes(32).toString("base64url");
    const expires = this.#now() + LINK_MS;
    this.#links.set(id, { account, about, device, ...(signIn ? { signIn } : {}), expires });
    return { socket: `${VIEW_PATH}${id}`, expiresAt: new Date(expires).toISOString() };
  }

  upgrade(req: IncomingMessage, client: Duplex, head: Buffer): void {
    const url = new URL(req.url ?? "/", "http://engine");
    if (!url.pathname.startsWith(VIEW_PATH) || !isHandshake(req)) return refuseUpgrade(client, 400, "Bad Request");
    const origin = req.headers.origin;
    if (origin !== undefined && (!URL.canParse(origin) || new URL(origin).host !== req.headers.host)) return refuseUpgrade(client, 403, "Forbidden");
    const id = url.pathname.slice(VIEW_PATH.length);
    const link = this.#links.get(id);
    this.#links.delete(id);
    if (!link || link.expires <= this.#now()) return refuseUpgrade(client, 404, "Not Found");
    if (!this.#options.keys.holds(link.device)) return refuseUpgrade(client, 403, "Forbidden");
    const socket = this.#options.socketOf(link.account);
    if (!socket) return refuseUpgrade(client, 409, "Conflict");
    if (!ownSocket(socket)) return refuseUpgrade(client, 409, "Conflict");
    const display = net.connect({ path: socket });
    const view = { device: link.device, signIn: link.signIn, client };
    this.#open.add(view);
    client.on("close", () => this.#open.delete(view));
    let joined = false;
    display.once("connect", () => {
      if (client.destroyed) return void display.destroy();
      joined = true;
      addLog(this.#options.db, link.device, "view opened", link.about);
      bridge(req, client, head, display);
    });
    display.once("error", () => joined || refuseUpgrade(client, 409, "Conflict"));
  }

  closeDevice(device: string): void {
    for (const [id, l] of this.#links) if (l.device === device) this.#links.delete(id);
    for (const v of this.#open) if (v.device === device) v.client.destroy();
  }

  closeSignIn(signIn: string): void {
    for (const [id, l] of this.#links) if (l.signIn === signIn) this.#links.delete(id);
    for (const v of this.#open) if (v.signIn === signIn) v.client.destroy();
  }

  close(): void {
    this.#links.clear();
    for (const v of this.#open) v.client.destroy();
  }
}
