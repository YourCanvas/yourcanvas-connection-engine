import assert from "node:assert/strict";
import { readdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

const root = path.resolve(import.meta.dirname, "..");
const protocol = realpathSync(path.join(root, "node_modules/@yourcanvas/protocol"));

const SHARE = 0.8;
const MIN_LINES = 5;

function files(dir: string, skip: (rel: string) => boolean = () => false): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => path.join(e.parentPath, e.name))
    .filter((f) => !skip(path.relative(dir, f)));
}

function lines(file: string): string[] {
  return readFileSync(file, "utf8").split("\n").map((l) => l.trim()).filter((l) => l && !/^(#|\/\/|\/\*|\*)/.test(l));
}

function share(a: string[], b: string[]): number {
  const left = new Map<string, number>();
  for (const l of b) left.set(l, (left.get(l) ?? 0) + 1);
  let same = 0;
  for (const l of a) if ((left.get(l) ?? 0) > 0) { same++; left.set(l, left.get(l)! - 1); }
  return same / Math.max(a.length, b.length);
}

function copies(): string[] {
  const theirs = files(protocol, (rel) => rel.startsWith("node_modules") || rel.endsWith(".d.ts") || rel.endsWith(".map"))
    .map((f) => ({ f, lines: lines(f) })).filter((p) => p.lines.length >= MIN_LINES);
  const found: string[] = [];
  for (const file of files(path.join(root, "src"))) {
    if (/\.(woff2?|ttf|otf|png|jpe?g|gif|webp|ico)$/.test(file)) continue;
    const mine = lines(file);
    if (mine.length < MIN_LINES) continue;
    const match = theirs.find((p) => share(mine, p.lines) >= SHARE);
    if (match) found.push(`${path.relative(root, file)} copies ${path.relative(protocol, match.f)}`);
  }
  return found;
}

test("no file under src/ is a copy of a file of @yourcanvas/protocol", () => {
  assert.deepEqual(copies(), [], "import it from @yourcanvas/protocol instead; a change to it is made in the package, with a new tag");
});
