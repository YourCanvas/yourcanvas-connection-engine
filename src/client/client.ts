import { createPublicKey, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { cryptoKeySigner, signatureHeaders as signedHeaders } from "@yourcanvas/protocol/signing";
import { displayApproval, displayStandingGrant } from "@yourcanvas/protocol/approval";

export interface Key {
  device: string | null;
  privateKey: KeyObject;
  publicKey: string;
  engine?: string;
}

const rawPublic = (privateKey: KeyObject) => createPublicKey(privateKey).export({ format: "jwk" }).x!;

export function createKey(): Key {
  const { privateKey } = generateKeyPairSync("ed25519");
  return { device: null, privateKey, publicKey: rawPublic(privateKey) };
}

export async function signatureHeaders(
  key: Key,
  method: string,
  pathWithQuery: string,
  body: Uint8Array | string,
  when: { time?: number; nonce?: string } = {},
): Promise<Record<string, string>> {
  if (!key.device) throw new Error("This key has no device id yet.");
  const signer = cryptoKeySigner(key.privateKey.toCryptoKey("Ed25519", false, ["sign"]));
  return signedHeaders(signer, key.device, method, pathWithQuery, body, when);
}

export const signApproval = (key: Key, fields: string) => sign(null, Buffer.from(fields, "utf8"), key.privateKey).toString("base64url");

export class EngineClient {
  url: string;
  key: Key;

  constructor(url: string, key: Key) {
    this.url = url.replace(/\/$/, "");
    this.key = key;
  }

  async call(method: string, pathWithQuery: string, body?: unknown, init: RequestInit = {}): Promise<Response> {
    const text = body === undefined ? "" : JSON.stringify(body);
    const headers: Record<string, string> = { ...(await signatureHeaders(this.key, method, pathWithQuery, text)) };
    if (text) headers["content-type"] = "application/json";
    return fetch(`${this.url}${pathWithQuery}`, { ...init, method, headers, body: text || undefined });
  }

  async json(method: string, pathWithQuery: string, body?: unknown): Promise<any> {
    return answer(await this.call(method, pathWithQuery, body));
  }

  async approveAction(id: string): Promise<any> {
    const action = await this.json("GET", `/actions/${encodeURIComponent(id)}`);
    const shown = await displayApproval(Buffer.from(action.fields, "utf8"), Buffer.from(action.input, "utf8"));
    if (!shown.ok) throw new Error(shown.reason);
    return this.json("POST", `/actions/${encodeURIComponent(id)}/approve`, { fields: action.fields, signature: signApproval(this.key, action.fields) });
  }

  async grantWithoutAsking(account: string, operation: string): Promise<any> {
    const at = `/accounts/${encodeURIComponent(account)}/operations/${encodeURIComponent(operation)}`;
    const { fields } = await this.json("GET", `${at}/grant`);
    const shown = displayStandingGrant(Buffer.from(fields, "utf8"));
    if (!shown.ok) throw new Error(shown.reason);
    return this.json("PUT", at, { mode: "free", fields, signature: signApproval(this.key, fields) });
  }

  async events(signal?: AbortSignal): Promise<AsyncGenerator<{ type: string; data: any }>> {
    const res = await this.call("GET", "/events", undefined, { signal });
    if (!res.ok || !res.body) await answer(res);
    // Locked at once: an unread body whose response is collected is cancelled by fetch, which ended the stream.
    return readEvents(res.body!.getReader());
  }
}

async function* readEvents(reader: ReadableStreamDefaultReader<Uint8Array>): AsyncGenerator<{ type: string; data: any }> {
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (let r = await reader.read(); !r.done; r = await reader.read()) {
      buffer += decoder.decode(r.value, { stream: true });
      let end: number;
      while ((end = buffer.indexOf("\n\n")) !== -1) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const type = /^event: (.*)$/m.exec(block)?.[1];
        const data = /^data: (.*)$/m.exec(block)?.[1];
        if (type && data !== undefined) yield { type, data: JSON.parse(data) };
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

async function answer(res: Response): Promise<any> {
  const data = await res.json().catch(() => null);
  const refused = data?.error ?? (typeof data?.code === "string" ? `refused: ${JSON.stringify(data)}` : undefined);
  if (!res.ok) throw Object.assign(new Error(refused ?? `The engine answered ${res.status}.`), { status: res.status });
  return data;
}
