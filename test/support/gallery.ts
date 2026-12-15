import { generateKeyPairSync } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { makeBundle, publicKeyOf, signBundle, type Withdrawn } from "@yourcanvas/protocol/bundle";
import { isMcpFiles, packageFiles } from "@yourcanvas/protocol/format";

const pair = generateKeyPairSync("ed25519");

export const TEST_GALLERY_KEYS: readonly string[] = [publicKeyOf(pair.privateKey)];

export function signedBundle(serial: number, folders: string[], withdrawn: Withdrawn[] = []): { bundle: Buffer; signature: Buffer } {
  const bundle = makeBundle({ serial, madeAt: "2026-11-27T09:00:00.000Z", packages: folders.map((d) => ({ files: packageFiles(d) })), withdrawn });
  return { bundle, signature: signBundle(bundle, pair.privateKey) };
}

export const isServerFolder = (dir: string): boolean => isMcpFiles(packageFiles(dir));

export const foldersIn = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => path.join(dir, e.name)).sort();

export const GALLERY_SOURCES = path.join(path.resolve(process.env.YC_GALLERY || path.join(import.meta.dirname, "..", "..", "..", "yourcanvas-gallery")), "sources");

export function gallerySource(id: string): string {
  const dir = path.join(GALLERY_SOURCES, id);
  if (!existsSync(path.join(dir, "source.json"))) {
    throw new Error(`The gallery's source ${id} is not in ${GALLERY_SOURCES}: check out yourcanvas-gallery beside this repo, or name its folder in YC_GALLERY.`);
  }
  return dir;
}
