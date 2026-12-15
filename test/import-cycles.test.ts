import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

const root = path.resolve(import.meta.dirname, "..");

function runtimeImports(text: string): string[] {
  return [...text.matchAll(/^[ \t]*(?:import|export)(?!\s+type\b)\s+(?:[^;"'`]*?\sfrom\s*)?["'](\.{1,2}\/[^"']+)["']/gm)].map((m) => m[1]!);
}

function cycle(graph: Map<string, string[]>): string[] | undefined {
  const done = new Set<string>();
  const trail: string[] = [];
  const visit = (file: string): string[] | undefined => {
    const at = trail.indexOf(file);
    if (at >= 0) return [...trail.slice(at), file];
    if (done.has(file)) return undefined;
    trail.push(file);
    for (const next of graph.get(file) ?? []) {
      const found = visit(next);
      if (found) return found;
    }
    trail.pop();
    done.add(file);
    return undefined;
  };
  for (const file of graph.keys()) {
    const found = visit(file);
    if (found) return found;
  }
  return undefined;
}

function srcGraph(): Map<string, string[]> {
  const files = readdirSync(path.join(root, "src"), { recursive: true }).map(String)
    .filter((f) => /\.(ts|js|mjs)$/.test(f) && !f.endsWith(".d.ts")).map((f) => path.join("src", f));
  const known = new Set(files);
  return new Map(files.map((file) => [file, runtimeImports(readFileSync(path.join(root, file), "utf8"))
    .map((spec) => path.join(path.dirname(file), spec)).filter((dep) => known.has(dep))]));
}

test("no module under src/ imports itself back at run time: a cycle lets a top-level read hit an import not yet set", () => {
  const found = cycle(srcGraph());
  assert.equal(found, undefined, `import cycle ${found?.join(" -> ")}: move what both sides need into a module neither imports back, or make the import "import type"`);
});

test("the cycle check counts value imports and re-exports, not type-only ones", () => {
  const text = [
    `import { a, type B } from "./a.ts";`,
    `import type { C } from "./c.ts";`,
    `import  type { C2 } from "./c2.ts";`,
    `export\ntype { C3 } from "./c3.ts";`,
    `import {\n  d,\n} from "../d.ts";`,
    `export { e } from "./e.ts";`,
    `export type { F } from "./f.ts";`,
    `import "./g.ts";`,
    `const h = await import("./h.ts");`,
    `import x from "node:fs";`,
  ].join("\n");
  assert.deepEqual(runtimeImports(text), ["./a.ts", "../d.ts", "./e.ts", "./g.ts"]);
  assert.deepEqual(cycle(new Map([["a", ["b"]], ["b", ["c"]], ["c", ["a"]]])), ["a", "b", "c", "a"]);
  assert.equal(cycle(new Map([["a", ["b"]], ["b", []], ["c", ["b"]]])), undefined);
});
