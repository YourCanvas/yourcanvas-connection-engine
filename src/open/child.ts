import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { ACCOUNT_HELPER } from "../browser/users.ts";
import { checkedAnswer, TIMEOUT_MS, type FetchAnswer, type FetchRequest } from "./fetcher.ts";

export const FETCHER_USER_FILE = "/etc/yce-fetcher-user";
const MAIN = path.join(import.meta.dirname, "fetcher-main.ts");
const MAX_ANSWER = 16 * 1024 * 1024;

export type Fetcher = (request: FetchRequest) => Promise<FetchAnswer>;

export function fetcherCommand(file = FETCHER_USER_FILE): { file: string; args: string[] } {
  if (!existsSync(file)) return { file: process.execPath, args: [MAIN] };
  const uid = readFileSync(file, "utf8").trim();
  return { file: ACCOUNT_HELPER, args: ["run", uid, process.execPath, MAIN] };
}

export function childFetcher(command = fetcherCommand()): Fetcher {
  return (request) => new Promise((resolve) => {
    const failed = (detail: string): FetchAnswer => ({ ok: false, reason: "unreachable", detail });
    const child = spawn(command.file, command.args, { cwd: "/", env: { LANG: "C.UTF-8" }, stdio: ["pipe", "pipe", "ignore"] });
    const timer = setTimeout(() => child.kill("SIGKILL"), TIMEOUT_MS + 5000);
    const chunks: Buffer[] = [];
    let size = 0;
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_ANSWER) child.kill("SIGKILL");
      else chunks.push(chunk);
    });
    child.on("error", () => (clearTimeout(timer), resolve(failed("The engine could not start its fetcher."))));
    child.on("close", () => {
      clearTimeout(timer);
      try {
        resolve(checkedAnswer(JSON.parse(Buffer.concat(chunks).toString("utf8"))));
      } catch {
        resolve(failed("The engine's fetcher gave no answer."));
      }
    });
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify(request));
  });
}
