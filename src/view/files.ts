import { readFile } from "node:fs/promises";
import path from "node:path";
import type { ServerResponse } from "node:http";
import { Refusal } from "../errors.ts";

const staticHeaders = (type: string) => ({
  "content-type": `${type}; charset=utf-8`, "cache-control": "no-cache", "x-content-type-options": "nosniff",
});

export const NOVNC_DIR = "/usr/share/novnc";
const PAGE_DIR = path.join(import.meta.dirname, "page");

export async function sendViewFile(res: ServerResponse, file: string, novncDir: string): Promise<void> {
  let root: string;
  let rel: string;
  if (file === "view.js") [root, rel] = [PAGE_DIR, file];
  else if (/^novnc\/(core|vendor)\//.test(file) && file.endsWith(".js")) [root, rel] = [path.resolve(novncDir), file.slice("novnc/".length)];
  else throw new Refusal(404, "There is no such file of the view.");
  const full = path.resolve(root, rel);
  if (!full.startsWith(root + path.sep)) throw new Refusal(404, "There is no such file of the view.");
  const body = await readFile(full).catch(() => {
    throw new Refusal(404, "There is no such file of the view.");
  });
  res.writeHead(200, staticHeaders("text/javascript"));
  res.end(body);
}
