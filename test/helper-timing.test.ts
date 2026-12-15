import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { HELPER_ENDS_MS } from "../src/browser/users.ts";

const helper = readFileSync(new URL("../vm/account/yce-account.c", import.meta.url), "utf8");
const defined = (name: string) => Number(new RegExp(`^#define ${name} (\\d+)$`, "m").exec(helper)?.[1]);

test("the engine waits for the account helper as long as the helper may take to end after its browser", () => {
  const termMs = defined("TERM_SECONDS") * 1000;
  const leftMs = defined("LEFT_MS");
  assert.ok(termMs > 0 && leftMs > 0, "yce-account.c names TERM_SECONDS and LEFT_MS");
  assert.ok(HELPER_ENDS_MS >= termMs + leftMs, `HELPER_ENDS_MS ${HELPER_ENDS_MS} covers the helper's ${termMs} + ${leftMs} ms`);
});
