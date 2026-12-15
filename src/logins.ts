import net from "node:net";
import { Refusal } from "./errors.ts";
import { MAX_BUNDLE_BYTES } from "@yourcanvas/protocol/bundle";

export type Field = "username" | "password";

export interface Saved {
  username: boolean;
  password: boolean;
  savedAt: string;
}

export interface Logins {
  saved(account: string): Promise<Saved | undefined>;
  take(account: string, field: Field): Promise<string>;
  forget(account: string): Promise<void>;
}

const TIMEOUT_MS = 5_000;
const MAX_ANSWER = 16_384;
const BUNDLE_TIMEOUT_MS = 45_000;
const MAX_BUNDLE_ANSWER = Math.ceil(MAX_BUNDLE_BYTES / 3) * 4 + 64 * 1024;

export function hostAsk(socket: string, request: Record<string, unknown>, { timeoutMs = TIMEOUT_MS, maxAnswer = MAX_ANSWER, what = "saved logins", signal }: { timeoutMs?: number; maxAnswer?: number; what?: string; signal?: AbortSignal } = {}): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const unreachable = () => reject(new Refusal(503, `Your home's ${what} cannot be reached right now.`));
    const c = net.connect(socket);
    c.setEncoding("utf8");
    c.setTimeout(timeoutMs, () => (c.destroy(), unreachable()));
    signal?.addEventListener("abort", () => (c.destroy(), unreachable()), { once: true });
    let text = "";
    c.on("connect", () => c.write(`${JSON.stringify(request)}\n`));
    c.on("data", (d) => {
      text += d;
      if (text.length > maxAnswer) c.destroy();
    });
    c.on("error", unreachable);
    c.on("close", () => {
      try {
        const answer = JSON.parse(text);
        if (answer && typeof answer === "object" && !Array.isArray(answer)) return resolve(answer);
      } catch {}
      unreachable();
    });
  });
}

export function hostLogins(socket: string): Logins {
  return {
    async saved(account) {
      const answer = await hostAsk(socket, { ask: "saved", account });
      if (typeof answer.error === "string") throw new Refusal(503, answer.error);
      const s = answer.saved as Partial<Saved> | null | undefined;
      if (!s) return undefined;
      return { username: s.username === true, password: s.password === true, savedAt: String(s.savedAt ?? "") };
    },
    async take(account, field) {
      const answer = await hostAsk(socket, { ask: "login", account, field });
      if (typeof answer.value === "string" && answer.value) return answer.value;
      throw new Refusal(409, typeof answer.error === "string" ? answer.error : "Your home gave no saved login.");
    },
    async forget(account) {
      const answer = await hostAsk(socket, { ask: "forget", account });
      if (typeof answer.forgotten !== "boolean") throw new Refusal(503, typeof answer.error === "string" ? answer.error : "Your home did not say it forgot the saved login.");
    },
  };
}

const hostSentence = (said: unknown, otherwise: string) =>
  typeof said === "string" && said.trim() && said.length <= 300 && !/[\p{Cc}\u2028\u2029]/u.test(said) ? said.trim() : otherwise;

export async function hostBundle(socket: string): Promise<{ bundle: Buffer; signature: Buffer }> {
  const answer = await hostAsk(socket, { ask: "bundle" }, { timeoutMs: BUNDLE_TIMEOUT_MS, maxAnswer: MAX_BUNDLE_ANSWER, what: "catalogue" });
  if (typeof answer.bundle === "string" && typeof answer.signature === "string") {
    return { bundle: Buffer.from(answer.bundle, "base64"), signature: Buffer.from(answer.signature, "base64") };
  }
  throw new Refusal(503, hostSentence(answer.error, "Your home gave no catalogue."));
}
