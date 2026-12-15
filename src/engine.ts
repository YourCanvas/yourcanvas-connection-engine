import { mkdirSync } from "node:fs";
import { Actions, recoverActions, type RunAction } from "./actions.ts";
import { MailRunner } from "./mail/runner.ts";
import { Mcp } from "./mcp.ts";
import { McpServers } from "./mcp-servers.ts";
import { childFetcher, type Fetcher } from "./open/child.ts";
import { OpenReads } from "./open/reads.ts";
import { hostBundle, hostLogins } from "./logins.ts";
import { GALLERY_KEYS, GalleryCatalogue } from "./bundle.ts";
import { Keys } from "./keys.ts";
import type { LoadedPackage } from "@yourcanvas/protocol/format";
import { EventHub } from "./protocol/events.ts";
import { serve } from "./protocol/http.ts";
import { routes } from "./protocol/routes.ts";
import { actionRunner } from "./runner/action.ts";
import { Profiles } from "./runner/profiles.ts";
import { TestAll } from "./test-all.ts";
import { SignIns } from "./sign-in.ts";
import { Sources } from "./sources.ts";
import { openStore, pruneStore } from "./store.ts";
import { NOVNC_DIR } from "./view/files.ts";
import { seedActionSwitches } from "./operations.ts";
import { Views } from "./view/views.ts";

export interface EngineOptions {
  home: string;
  hostKey: string;
  port: number;
  host?: string;
  allowedHosts?: string[];
  galleryKeys?: readonly string[];
  log?: (line: string) => void;
  logins?: string;
  novncDir?: string;
  language?: string;
  timeZone?: string;
  fetcher?: Fetcher;
  runAction?: RunAction;
  now?: () => number;
  elicitWaitMs?: number;
}

export interface Engine {
  url: string;
  port: number;
  close(): Promise<void>;
}

export async function startEngine(options: EngineOptions): Promise<Engine> {
  const startedAt = new Date().toISOString();
  const keys = new Keys(options.hostKey);
  const log = options.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  mkdirSync(options.home, { recursive: true });
  const db = openStore(options.home);
  const packages: LoadedPackage[] = [];
  recoverActions(db);
  const events = new EventHub();
  const host = options.host ?? "127.0.0.1";
  const intl = Intl.DateTimeFormat().resolvedOptions();
  const enginePorts: number[] = [];
  const timeZone = options.timeZone ?? intl.timeZone;
  const profiles = new Profiles({
    home: options.home, db, enginePorts, language: options.language ?? intl.locale, timeZone,
  });
  const now = options.now ?? Date.now;
  pruneStore(db, now());
  const pruning = setInterval(() => pruneStore(db, now()), 24 * 60 * 60_000);
  pruning.unref();
  const fetcher = options.fetcher ?? childFetcher();
  const open = new OpenReads({ db, fetcher, now, timeZone });
  const mcpServers = new McpServers({ db, events, socket: options.logins, now });
  const mail = new MailRunner({ db, events, socket: options.logins, now, timeZone });
  const actions = new Actions({ db, keys, packages, profiles, events, open, mcpServers, mail, runAction: options.runAction ?? actionRunner(), now, log, elicitWaitMs: options.elicitWaitMs });
  const mcp = new Mcp({ db, profiles, events, open, packages, actions, mcpServers, mail, now, log });
  const logins = options.logins ? hostLogins(options.logins) : undefined;
  const views = new Views({ db, keys, socketOf: (account) => profiles.socketOf(account) });
  const signIns = new SignIns({ db, events, profiles, packages, logins, log, now, ended: (id) => views.closeSignIn(id) });
  const galleryKeys = options.galleryKeys ?? GALLERY_KEYS;
  const socket = options.logins;
  if (options.galleryKeys?.length) log("This engine trusts the gallery keys given on its command line (--test-gallery-key), for a test, and not the gallery's own: its catalogue is a test's.");
  const catalogue = new GalleryCatalogue({
    home: options.home, db, keys: galleryKeys, testKeys: options.galleryKeys !== undefined, log, ask: socket ? () => hostBundle(socket) : undefined, changed: () => {
      sources.catalogueChanged();
      mcpServers.reconcile();
    },
  });
  const sources: Sources = new Sources({ home: options.home, catalogue, fetcher, packages, db, events, profiles, signIns, logins, log });
  mcpServers.useEntries(() => sources.servers());
  await sources.start();
  mcpServers.reconcile();
  seedActionSwitches(db, packages);
  catalogue.watch();
  const testAll = new TestAll({ db, packages, profiles, events, open, mcpServers, mail }, log);
  const parts = { db, keys, events, packages, sources, profiles, open, mail, actions, mcp, mcpServers, testAll, now, startedAt, signIns, views, novncDir: options.novncDir ?? NOVNC_DIR };
  const { server, port } = await serve(routes(parts), {
    db, keys, port: options.port, host, log, allowedHosts: options.allowedHosts,
    mcp: (req, res, body) => mcp.handle(req, res, body),
    upgrade: (req, socket, head) => views.upgrade(req, socket, head),
  });
  enginePorts.push(port);
  log(`listening on ${host} port ${port}`);
  let closing: Promise<void> | undefined;
  return {
    url: `http://${host.includes(":") ? `[${host}]` : host}:${port}`,
    port,
    close() {
      profiles.stopOpening();
      catalogue.close();
      clearInterval(pruning);
      closing ??= signIns.close()
        .then(() => new Promise<void>((resolve) => {
          views.close();
          events.close();
          void mcp.close();
          server.close(() => resolve());
          server.closeAllConnections();
        }))
        .then(() => profiles.close())
        .then(() => db.close());
      return closing;
    },
  };
}
