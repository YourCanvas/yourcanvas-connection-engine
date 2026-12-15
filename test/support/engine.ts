import { generateKeyPairSync, randomUUID } from "node:crypto";
import { cpSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";
import { packageFiles } from "@yourcanvas/protocol/format";
import { createKey, EngineClient, type Key } from "../../src/client/client.ts";
import { startEngine, type Engine, type EngineOptions } from "../../src/engine.ts";
import { HOST, type Role } from "../../src/keys.ts";
import { addToHome } from "../../src/sources.ts";
import { foldersIn, signedBundle, TEST_GALLERY_KEYS } from "./gallery.ts";
import { testHome, type TestHome } from "./home.ts";
import { hostAt } from "./logins.ts";

export interface TestEngine extends Engine {
  dirs: TestHome;
  lines: string[];
  catalogue: string;
  publish(): Promise<number>;
  host: EngineClient;
  list: Array<{ id: string; publicKey: string; role: Role }>;
  add(client: EngineClient, role?: Role): Promise<void>;
  remove(client: EngineClient): Promise<void>;
  assistant(): Promise<EngineClient>;
  sendList(): Promise<{ received: number }>;
}

export interface TestEngineOptions extends Partial<EngineOptions> {
  dirs?: TestHome;
  packages?: string[];
  catalogue?: string[];
}

const hostPair = generateKeyPairSync("ed25519");
export const TEST_HOST_KEY = hostPair.publicKey.export({ format: "jwk" }).x!;
export const hostKey = (): Key => ({ device: HOST, privateKey: hostPair.privateKey, publicKey: TEST_HOST_KEY });

const kept = new Map<string, { list: TestEngine["list"]; assistant?: Key }>();

let serial = 0;
const newest = new Map<string, number>();

async function taken(home: string, wanted: number): Promise<void> {
  const db = new DatabaseSync(path.join(home, "engine.db"), { readOnly: true });
  try {
    for (let i = 0; i < 400; i++) {
      const row = db.prepare("select serial from gallery_bundle where one = 1").get() as { serial: number } | undefined;
      if (row?.serial === wanted) return;
      await new Promise((r) => setTimeout(r, 10));
    }
  } finally {
    db.close();
  }
  throw new Error(`The engine never took the test gallery's bundle ${wanted}.`);
}

export async function testEngine(t: TestContext, options: TestEngineOptions = {}): Promise<TestEngine> {
  const { dirs = testHome(t), packages = [], catalogue: listed = [], ...rest } = options;
  const catalogue = path.join(path.dirname(dirs.home), "catalogue");
  mkdirSync(catalogue, { recursive: true });
  const idOf = (dir: string): string => JSON.parse(readFileSync(path.join(dir, "source.json"), "utf8")).id;
  for (const dir of listed) cpSync(dir, path.join(catalogue, idOf(dir)), { recursive: true });
  for (const dir of packages) addToHome(dirs.home, packageFiles(dir), { ifMissing: true });
  const publish = async () => {
    (await hostAt(t, dirs.logins)).gallery = signedBundle(++serial, foldersIn(catalogue));
    newest.set(catalogue, serial);
    return serial;
  };
  if (listed.length > 0) await publish();
  const lines: string[] = [];
  const engine = await startEngine({
    home: dirs.home, port: 0, hostKey: TEST_HOST_KEY, logins: dirs.logins, log: (l) => lines.push(l), galleryKeys: TEST_GALLERY_KEYS,
    fetcher: async () => ({ ok: false, reason: "unreachable", detail: "This test gave the engine no stand-in to fetch from." }),
    ...rest,
  });
  t.after(() => engine.close());
  const published = newest.get(catalogue);
  if (published !== undefined) await taken(dirs.home, published);
  const host = new EngineClient(engine.url, hostKey());
  const home = kept.get(dirs.home) ?? { list: [] };
  kept.set(dirs.home, home);
  const { list } = home;
  const sendList = () => host.json("PUT", "/host/devices", list);
  if (list.length > 0) await sendList();
  const add = async (client: EngineClient, role: Role = "person") => {
    client.key.device = role === "engine" ? "assistant-engine" : randomUUID();
    list.push({ id: client.key.device, publicKey: client.key.publicKey, role });
    await sendList();
  };
  const remove = async (client: EngineClient) => {
    list.splice(list.findIndex((e) => e.id === client.key.device), 1);
    await sendList();
  };
  const assistantOf = async () => {
    if (home.assistant) return new EngineClient(engine.url, home.assistant);
    const assistant = new EngineClient(engine.url, createKey());
    await add(assistant, "engine");
    home.assistant = assistant.key;
    return assistant;
  };
  return Object.assign(engine, { dirs, lines, catalogue, publish, host, list, add, remove, sendList, assistant: assistantOf });
}
