import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

const root = path.resolve(import.meta.dirname, "..");
const docs = execFileSync("git", ["ls-files", "-z", "--", "*.md"], { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean);
const INTERNAL = /\b(Gemini \d|GPT[- ]\d|Neon|Fable|Astra|council)\b|\/Users\/|~\/Documents\b/;

test("a doc names no person, no model of the team's own process and no local path: write the owner or the coordinator", () => {
  const found = docs.flatMap((doc) =>
    readFileSync(path.join(root, doc), "utf8").split("\n").flatMap((line, i) => (INTERNAL.test(line) ? [`${doc}:${i + 1}: ${INTERNAL.exec(line)![0]}`] : [])),
  );
  assert.deepEqual(found, []);
});
