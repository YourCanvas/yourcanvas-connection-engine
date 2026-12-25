import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

let cache: string | undefined;

export function globalSetup(): void {
  cache = mkdtempSync(path.join(tmpdir(), "yce-compile-cache-"));
  process.env.NODE_COMPILE_CACHE = cache;
}

export function globalTeardown(): void {
  if (cache) rmSync(cache, { recursive: true, force: true });
}
