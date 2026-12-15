import { createPublicKey, verify, type KeyObject } from "node:crypto";
import { CLOCK_WINDOW_MS, isPublicKey, protocolDiffers, readSignatureHeaders, verifyRequest, withinClockWindow } from "@yourcanvas/protocol/signing";
import { Refusal } from "./errors.ts";
import type { Store } from "./store.ts";

export type Role = "person" | "engine";

export const HOST = "host";

interface Held {
  publicKey: string;
  key: KeyObject;
  role: Role;
}

const keyObject = (publicKey: string): KeyObject => createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: publicKey }, format: "jwk" });

function parseKey(publicKey: unknown): KeyObject | undefined {
  if (!isPublicKey(publicKey)) return undefined;
  try {
    return keyObject(publicKey);
  } catch {
    return undefined;
  }
}

export function refuseOtherProtocol(headers: Record<string, string | string[] | undefined>): void {
  if (readSignatureHeaders(headers) === "unsigned") return;
  const differs = protocolDiffers(headers);
  if (differs) throw new Refusal(409, `This request speaks protocol ${differs.sent ?? "none"}, and this engine reads ${differs.oldest} to ${differs.reads}: one of the two needs updating.`, differs);
}

export class BadHostKey extends Error {}

export class Keys {
  readonly #host: { publicKey: string; key: KeyObject };
  #list = new Map<string, Held>();
  #received = 0;

  constructor(hostKey: string) {
    const key = parseKey(hostKey);
    if (!key) throw new BadHostKey("The host key must be the public half of an Ed25519 key, 43 characters of base64url.");
    this.#host = { publicKey: hostKey, key };
  }

  get received(): number {
    return this.#received;
  }

  take(list: unknown): { received: number; gone: string[] } {
    const refuse = (why: string) => new Refusal(400, `The key list is refused: ${why} The list before it holds.`);
    if (!Array.isArray(list)) throw refuse("it must be an array of {id, publicKey, role}.");
    const next = new Map<string, Held>();
    const keys = new Set<string>([this.#host.publicKey]);
    for (const entry of list) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw refuse("each entry must be {id, publicKey, role}.");
      const { id, publicKey, role, ...rest } = entry as Record<string, unknown>;
      if (Object.keys(rest).length > 0) throw refuse("an entry has only id, publicKey and role.");
      if (typeof id !== "string" || !id || id.length > 100) throw refuse("each id must be text of 1 to 100 characters.");
      if (id === HOST) throw refuse("the id host is the host's own.");
      if (next.has(id)) throw refuse(`the id ${id} is on it twice.`);
      if (role !== "person" && role !== "engine") throw refuse("a role is person or engine.");
      const key = parseKey(publicKey);
      if (!key) throw refuse("each public key must be a raw Ed25519 key in base64url.");
      if (keys.has(publicKey as string)) throw refuse("each key may be on it once, and the host key not at all.");
      keys.add(publicKey as string);
      next.set(id, { publicKey: publicKey as string, key, role });
    }
    const gone = [...this.#list].filter(([id, held]) => next.get(id)?.publicKey !== held.publicKey || next.get(id)?.role !== held.role).map(([id]) => id);
    this.#list = next;
    return { received: ++this.#received, gone };
  }

  holds(device: string): boolean {
    return this.#list.has(device);
  }

  #signer(device: string): { publicKey: string; role: Role | typeof HOST } | undefined {
    return device === HOST ? { ...this.#host, role: HOST } : this.#list.get(device);
  }

  signedByPerson(device: string, bytes: Uint8Array, signature: string): boolean {
    const held = this.#list.get(device);
    if (!held || held.role !== "person" || !/^[A-Za-z0-9_-]{86}$/.test(signature)) return false;
    return verify(null, bytes, held.key, Buffer.from(signature, "base64url"));
  }

  async check(
    db: Store,
    request: { method: string; path: string; body: Uint8Array; headers: Record<string, string | string[] | undefined> },
    clock: number = Date.now(),
  ): Promise<{ device: string; role: Role | typeof HOST }> {
    const signed = readSignatureHeaders(request.headers);
    if (signed === "unsigned") throw new Refusal(401, "This request is not signed by a device on the engine's key list.");
    if (signed === "malformed") throw new Refusal(401, "The request's signature headers are malformed.");
    const { device, time, nonce } = signed;
    const held = this.#signer(device);
    if (!held) throw new Refusal(401, "This device is not on the engine's key list. It may have been revoked; pair it again.", { code: "device not on key list" });
    if (!(await verifyRequest(held.publicKey, request, signed))) throw new Refusal(401, "The signature does not match this request.");
    const now = this.#signer(device);
    if (now?.publicKey !== held.publicKey || now.role !== held.role) throw new Refusal(401, "This device is not on the engine's key list. It may have been revoked; pair it again.", { code: "device not on key list" });
    if (!withinClockWindow(time, clock)) {
      throw new Refusal(401, "The request's time is too far from the engine's clock. Check the device's clock.", { code: "clock differs" });
    }
    db.prepare("delete from nonces where time < ?").run(clock - 2 * CLOCK_WINDOW_MS);
    const fresh = db.prepare("insert into nonces (device, nonce, time) values (?, ?, ?) on conflict do nothing").run(device, nonce, time);
    if (fresh.changes !== 1) throw new Refusal(401, "This request was sent before. Each request needs a new one-time number.");
    return { device, role: held.role };
  }
}
