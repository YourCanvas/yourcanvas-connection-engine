import { addressesOf, IMPORTED_PREFIX } from "@yourcanvas/protocol/bundle";
import type { MailPreset, Reach, Versions } from "@yourcanvas/protocol/contracts/connection-engine";
import type { LoadedPackage, SignedInPackage } from "@yourcanvas/protocol/format";
import type { Category } from "@yourcanvas/protocol/format/types";
import { nameIn, settingsIn, wordsChain } from "@yourcanvas/protocol/format/words";
import { Refusal } from "./errors.ts";
import { versionsIn } from "./versions.ts";

export function withBrowser(pkg: LoadedPackage): SignedInPackage {
  if (pkg.kind === "open") throw new Refusal(400, `${pkg.source.name} is read here without an account: an open source, or a connection without a sign-in. There is no sign-in, no browser and no action.`);
  if (pkg.kind === "imap") throw new Refusal(400, `${pkg.source.name} connects over IMAP and SMTP, without a browser.`);
  return pkg;
}

export interface PackageSummary {
  id: string;
  name: string;
  kind: "signed-in" | "open" | "imap";
  category: Category;
  credit?: { text: string; licence: string };
  settings: unknown;
  countries?: string[];
  operations: string[];
  imported?: true;
  addresses?: Reach[];
  versions?: Versions;
  implements?: string[];
  presets?: MailPreset[];
}

export const summary = (pkg: LoadedPackage, language?: string): PackageSummary => {
  const chain = wordsChain(pkg.words, language);
  return {
    id: pkg.source.id,
    name: nameIn(chain, pkg.source.name),
    kind: pkg.kind,
    category: pkg.source.category,
    ...("credit" in pkg.source && pkg.source.credit ? { credit: pkg.source.credit } : {}),
    settings: settingsIn(chain, pkg.source.settings ?? { type: "object", additionalProperties: false }),
    ...(pkg.source.countries ? { countries: pkg.source.countries } : {}),
    operations: pkg.operations.map((o) => o.id),
    ...(pkg.source.id.startsWith(IMPORTED_PREFIX) ? { imported: true as const, addresses: reachesOf(pkg, language) } : {}),
    ...versionsIn(pkg, language),
    ...(pkg.source.implements?.length ? { implements: pkg.source.implements } : {}),
    ...(pkg.kind === "imap" && pkg.source.presets?.length ? { presets: pkg.source.presets } : {}),
  };
};

export function accountNameIn(pkg: LoadedPackage | undefined, name: string, language?: string): string {
  return pkg?.kind === "open" && name === pkg.source.name ? nameIn(wordsChain(pkg.words, language), name) : name;
}

export function reachOf(pkg: LoadedPackage, address: string, language?: string): Reach {
  const setting = /^\{settings\.([^}]+)\}/.exec(address)?.[1];
  if (setting === undefined) return { origin: URL.parse(address)?.origin ?? address };
  const settings = settingsIn(wordsChain(pkg.words, language), pkg.source.settings ?? {}) as { properties?: Record<string, { title?: string }> };
  return { setting: settings.properties?.[setting]?.title ?? setting };
}

export function reachesOf(pkg: LoadedPackage, language?: string): Reach[] {
  const sockets = (pkg.source as { sockets?: Array<{ origin: string }> }).sockets ?? [];
  const all = [...addressesOf(pkg.source as Parameters<typeof addressesOf>[0]), ...sockets.map((s) => s.origin)].map((a) => reachOf(pkg, a, language));
  return [...new Map(all.map((r) => [JSON.stringify(r), r])).values()];
}
