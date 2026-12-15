import { spawn } from "node:child_process";
import { rm } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium, type BrowserContext } from "playwright-core";
import { connectCdp, type Cdp } from "./cdp.ts";
import { startDisplay, type Display } from "./display.ts";
import { startAddressFilter, type Refusal } from "./filter.ts";
import { startGate, type ActingWindow } from "./gate.ts";
import { watchPage, type PageAddress } from "./page-address.ts";
import type { RequestEntry, SocketEntry } from "@yourcanvas/protocol/format/types";
import { accountUsers, HELPER_ENDS_MS, readNoFollow, type AccountUser } from "./users.ts";

interface ProfileSource {
  origins: readonly string[];
  loginOrigins?: readonly string[];
  requests?: readonly RequestEntry[];
  sockets?: readonly SocketEntry[];
}

export interface Refused extends Refusal {
  by: "filter" | "gate";
}

export interface ProfileOptions {
  dir: string;
  source: ProfileSource;
  enginePorts: readonly number[];
  language: string;
  timeZone: string;
  onRefused(refused: Refused): void;
  executablePath?: string;
  extraArgs?: readonly string[];
  lookup?: (host: string) => Promise<string[]>;
}

export interface PlainBrowser {
  exited: Promise<void>;
  /** Closes it from the keyboard, so it writes its cookies; a signal only as a last resort. */
  close(): Promise<void>;
}

export interface AutomatedBrowser {
  context: BrowserContext;
  openActingWindow(): Promise<ActingWindow>;
  close(): Promise<void>;
}

export interface Profile {
  display: Display;
  launchPlain(url: string, onPage?: (page: PageAddress | null) => void): Promise<PlainBrowser>;
  launchAutomated(): Promise<AutomatedBrowser>;
  allowRunSockets(on: boolean): void;
  close(): Promise<void>;
}

const CHROMIUM = "/usr/bin/chromium";
const CLOSE_TRIES = 5;
const STOP_TIMEOUT_MS = HELPER_ENDS_MS + 5_000;
/** Chromium otherwise sizes its disk cache from the disk's free space. */
const DISK_CACHE_BYTES = 50 * 1024 * 1024;

export async function openProfile(options: ProfileOptions): Promise<Profile> {
  const user = await accountUsers().claim(options.dir);
  const display = await startDisplay(options.dir, user);
  const refused = (by: Refused["by"]) => (r: Refusal) => options.onRefused({ by, ...r });
  const filter = await startAddressFilter({
    host: user.filterHost,
    origins: options.source.origins,
    loginOrigins: options.source.loginOrigins ?? [],
    sockets: (options.source.sockets ?? []).map((s) => {
      const url = new URL(s.origin);
      return `${url.hostname}:${url.port || (url.protocol === "ws:" ? 80 : 443)}`;
    }),
    enginePorts: options.enginePorts,
    onRefused: refused("filter"),
    ...(options.lookup ? { lookup: options.lookup } : {}),
  }).catch(async (error) => {
    await display.close();
    throw error;
  });
  const executable = options.executablePath ?? CHROMIUM;
  const env = {
    ...process.env,
    ...user.env,
    ...display.accountEnv,
    TZ: options.timeZone,
    LANG: `${options.language.replace("-", "_")}.UTF-8`,
    LANGUAGE: options.language.replace("-", "_"),
  };
  const args = [
    `--proxy-server=${filter.proxyRules}`,
    // Loopback would otherwise skip the proxy, and with it the filter.
    "--proxy-bypass-list=<-loopback>",
    "--allow-browser-signin=false",
    // A shared worker's requests pass every interception.
    "--disable-shared-workers",
    `--disk-cache-size=${DISK_CACHE_BYTES}`,
    `--lang=${options.language}`,
    "--window-position=0,0",
    `--window-size=${display.width},${display.height}`,
    ...(options.extraArgs ?? []),
  ];
  let open: { close(): Promise<void> } | null = null;
  // A browser that has not exited refuses this launch; the next one waits for it again. The first launch waits too: a
  // browser of the engine before a restart, or of this profile before it closed, may still run.
  const waitEnded = () => {
    const wait = user.ended(options.dir);
    wait.catch(() => {});
    return wait;
  };
  let ending = waitEnded();
  let closed = false;
  const afterEnding = async () => {
    try {
      await ending;
    } catch (error) {
      ending = waitEnded();
      throw error;
    }
    if (closed) throw new Error("This profile was closed.");
  };

  const take = <T extends { close(): Promise<void>; exited: Promise<void> }>(browser: T): T => {
    open = browser;
    void browser.exited.then(() => {
      if (open === browser) open = null;
      ending = waitEnded();
      filter.setMode("closed");
      filter.allowWebSockets(false);
    });
    return browser;
  };

  return {
    display,

    async launchPlain(url, onPage) {
      if (open) throw new Error("This profile's browser is already open.");
      await afterEnding();
      await user.prepare(options.dir, options.language);
      filter.setMode("signIn");
      const since = Date.now();
      const plain = user.command(executable, [
        `--user-data-dir=${options.dir}`,
        "--no-first-run",
        "--no-default-browser-check",
        // The cookie store's key as the automated launch has it, so runs read what this sign-in stored.
        "--password-store=basic",
        // The automated launch has third-party storage unpartitioned; a sign-in through another site's frame
        // must find its storage where the runs look.
        "--disable-features=ThirdPartyStoragePartitioning",
        ...args,
        `--app=${url}`,
      ]);
      const child = spawn(plain.file, plain.args, { env, stdio: "ignore" });
      const exited = new Promise<void>((resolve) => (child.once("exit", () => resolve()), child.once("error", () => resolve())));
      let running = true;
      const stopWatching = onPage ? watchPage(user, options.dir, since, onPage) : () => {};
      void exited.then(() => ((running = false), stopWatching()));
      return take({
        exited,
        async close() {
          for (let i = 0; i < CLOSE_TRIES && running; i++) {
            // Escape first: a bubble would otherwise take the shortcut.
            await xdotool(display, ["key", "--clearmodifiers", "Escape"]);
            await xdotool(display, ["key", "--clearmodifiers", "ctrl+shift+w"]);
            await Promise.race([exited, sleep(1000)]);
          }
          if (running) {
            child.kill("SIGTERM");
            const timer = setTimeout(() => child.kill("SIGKILL"), STOP_TIMEOUT_MS);
            await exited;
            clearTimeout(timer);
          }
        },
      });
    },

    async launchAutomated() {
      if (open) throw new Error("This profile's browser is already open.");
      await afterEnding();
      await user.prepare(options.dir, options.language);
      // The filter stays closed until the gate holds every target: the browser restores tabs before anything
      // can attach to it, and those send nothing past a closed filter.
      filter.setMode("closed");
      await rm(path.join(options.dir, "DevToolsActivePort"), { force: true });
      const launcher = user.launcher(executable);
      const context = await chromium.launchPersistentContext(options.dir, {
        executablePath: launcher.executablePath,
        headless: false,
        chromiumSandbox: true,
        viewport: null,
        // The gate's own connection. On loopback, which no page reaches past the filter; the browser refuses
        // connections that come with a page's Origin.
        args: [...args, "--remote-debugging-port=0"],
        env: { ...env, ...launcher.env },
        handleSIGINT: false,
        handleSIGTERM: false,
        handleSIGHUP: false,
      });
      let cdp: Cdp | undefined;
      try {
        cdp = await connectCdp(await devToolsAddress(options.dir, user));
        const gate = await startGate(cdp, {
          requests: options.source.requests ?? [],
          sockets: options.source.sockets ?? [],
          onRefused: refused("gate"),
          allowWebSockets: (on) => filter.allowWebSockets(on),
        });
        filter.setMode("run");
        const exited = new Promise<void>((resolve) => context.once("close", () => resolve()));
        void exited.then(() => cdp!.close());
        return take({
          context,
          exited,
          openActingWindow: () => gate.openActingWindow(),
          // Closed to the network first: pages send beacons as the browser unloads them, and the gate's own
          // connection goes with the browser.
          close: () => (filter.setMode("closed"), filter.allowWebSockets(false), context.close()),
        });
      } catch (error) {
        cdp?.close();
        await context.close().catch(() => {});
        ending = waitEnded();
        throw error;
      }
    },

    allowRunSockets: (on) => filter.allowRunSockets(on),

    async close() {
      closed = true;
      await open?.close().catch(() => {});
      await ending.catch(() => {});
      await filter.close();
      await display.close();
    },
  };
}

async function devToolsAddress(dir: string, user: AccountUser): Promise<string> {
  const file = path.join(dir, "DevToolsActivePort");
  for (let i = 0; i < 100; i++) {
    const [port, browserPath] = (await readNoFollow(file).catch(() => "")).split("\n");
    if (port && browserPath) {
      if (!/^\d+$/.test(port) || !(await user.listens(Number(port)))) throw new Error("The browser's DevTools port is not its own.");
      return `ws://127.0.0.1:${port}${browserPath}`;
    }
    await sleep(50);
  }
  throw new Error("The browser did not open its DevTools port.");
}

function xdotool(display: Display, args: string[]): Promise<void> {
  return new Promise((resolve) => {
    const child = spawn("xdotool", args, { env: { ...process.env, ...display.env }, stdio: "ignore" });
    child.once("exit", () => resolve());
    child.once("error", () => resolve());
  });
}
