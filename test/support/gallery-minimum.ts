import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isMcpFiles, loadMcpFiles, packageFiles } from "@yourcanvas/protocol/format";
import type { GalleryMinimum } from "../../src/gallery-minimum.ts";
import { foldersIn, GALLERY_SOURCES } from "./gallery.ts";

export const MINIMUM_FILE = path.join(import.meta.dirname, "..", "..", "src", "gallery-minimum.json");

/** Retired entries can still be active in an older offline catalogue. */
export function galleryMinimum(sources = GALLERY_SOURCES): GalleryMinimum {
  const minimum: GalleryMinimum = JSON.parse(readFileSync(MINIMUM_FILE, "utf8"));
  const merge = (kept: string[] = [], fresh: string[]) => [...new Set([...kept, ...fresh])].sort();
  for (const dir of foldersIn(sources)) {
    const files = packageFiles(dir);
    if (!isMcpFiles(files)) continue;
    const { source, operations } = loadMcpFiles(files);
    const actions = operations.filter((o) => o.manifest.effect === "action").sort((a, b) => (a.id < b.id ? -1 : 1));
    const judged = source.mcp.tools ?? {};
    const kept = minimum[source.id];
    minimum[source.id] = {
      write: merge(kept?.write, Object.keys(judged).filter((tool) => judged[tool] !== "read")),
      actions: merge(kept?.actions, actions.map((o) => o.id)),
      sendsOut: merge(kept?.sendsOut, actions.filter((o) => o.manifest.sendsOut).map((o) => o.id)),
    };
  }
  return minimum;
}

export const minimumText = (minimum: GalleryMinimum): string => `${JSON.stringify(minimum, null, 2)}\n`;

if (import.meta.main) writeFileSync(MINIMUM_FILE, minimumText(galleryMinimum()));
