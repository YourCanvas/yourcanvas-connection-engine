import type { TestContext } from "node:test";
import { startDisplay as start, type Display } from "../../src/browser/display.ts";

export async function startDisplay(t: TestContext, dir: string): Promise<Display> {
  const display = await start(dir);
  t.after(() => display.close());
  return display;
}
