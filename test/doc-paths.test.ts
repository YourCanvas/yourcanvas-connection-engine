import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

const root = path.resolve(import.meta.dirname, "..");
const folders = new Set(["src", "test", "docs", "vm", "image", "fixtures", "tools",
  ...readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith(".") && e.name !== "node_modules").map((e) => e.name)]);
const docs = ["AGENTS.md", ...readdirSync(path.join(root, "docs"), { recursive: true }).map(String).filter((f) => f.endsWith(".md")).map((f) => `docs/${f}`)];

function repoPaths(text: string): string[] {
  return [...text.matchAll(/`([^`\s]+)`/g)]
    .map((m) => m[1]!.replace(/:\d+(-\d+)?$/, ""))
    .filter((p) => !/[<>{}*#?$]/.test(p))
    .filter((p) => /^[\w.-]+\.(md|ts|json|sh|c)$/.test(p) || (p.includes("/") && folders.has(p.split("/")[0]!)));
}

test("every repo path a doc names in backticks exists", () => {
  const missing = docs.flatMap((doc) => existsSync(path.join(root, doc))
    ? repoPaths(readFileSync(path.join(root, doc), "utf8")).filter((p) => !existsSync(path.join(root, p))).map((p) => `${doc}: ${p}`)
    : [`${doc}: the doc itself`]);
  assert.deepEqual(missing, [], "a doc names a path that is not in the repo: fix the doc or the path");
});

test("the path check takes repo paths only", () => {
  assert.deepEqual(repoPaths("`src/store.ts:12` `../yourcanvas-supervisor` `/app` `@yourcanvas/protocol` `krun/` `vm/` `tools/x.sh` `STEPS` `src/<id>.ts` `AGENTS.md` `a.json`"),
    ["src/store.ts", "vm/", "tools/x.sh", "AGENTS.md", "a.json"]);
});
