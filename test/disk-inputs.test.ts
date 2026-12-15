import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

const root = path.resolve(import.meta.dirname, "..");
const read = (p: string) => readFileSync(path.join(root, p), "utf8");
const inputs = read("vm/disk-inputs").split("\n").filter(Boolean);
const covered = (file: string) => inputs.some((i) => file === i || file.startsWith(`${i}/`));

function copied(dockerfile: string, firstStageOnly: boolean): string[] {
  const text = read(dockerfile);
  const stage = firstStageOnly ? text.split(/^FROM /m).slice(0, 2).join("FROM ") : text;
  return [...stage.matchAll(/^COPY (.+)$/gm)]
    .map((m) => m[1]!.split(/\s+/))
    .filter((words) => !words.some((w) => w.startsWith("--from=")))
    .flatMap((words) => words.filter((w) => !w.startsWith("--")).slice(0, -1));
}

test("vm/disk-inputs names every file the root disk is built from, so a change to one ships a new disk", () => {
  for (const input of inputs) assert.ok(existsSync(path.join(root, input)), `vm/disk-inputs names ${input}, which does not exist`);
  const files = [
    "vm/build.sh",
    ...[...read("vm/build.sh").matchAll(/docker build .*-f (\S+)/g)].map((m) => m[1]!),
    ...copied("image/Dockerfile", true),
    ...copied("vm/Dockerfile", false),
  ];
  for (const file of files) assert.ok(covered(file), `the root disk is built from ${file}: add it to vm/disk-inputs`);
});
