import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const home = mkdtempSync(path.join(os.tmpdir(), "yce-test-home-"));
process.env.HOME = home;
process.env.XDG_CONFIG_HOME = path.join(home, ".config");
process.env.XDG_DATA_HOME = path.join(home, ".local", "share");
process.env.XDG_CACHE_HOME = path.join(home, ".cache");
process.env.APPDATA = path.join(home, "AppData", "Roaming");
process.env.LOCALAPPDATA = path.join(home, "AppData", "Local");
process.on("exit", () => rmSync(home, { recursive: true, force: true }));

export const REFUSED_COMMANDS = ["launchctl", "systemctl", "security", "docker"];
const bin = path.join(home, "refused-bin");
mkdirSync(bin);
for (const name of REFUSED_COMMANDS) {
  writeFileSync(path.join(bin, name), `#!/bin/sh\necho "${name} is refused in a test (test/support/isolate.ts)" >&2\nexit 1\n`, { mode: 0o755 });
}
process.env.PATH = `${bin}${path.delimiter}${process.env.PATH ?? ""}`;

const here = (ip: string) => {
  const bare = ip.replace(/^::ffff:/, "").replace(/%.*$/, "");
  return /^127\./.test(bare) || bare === "::1" || Object.values(os.networkInterfaces()).flat().some((face) => face?.address === bare);
};
const outside = (to: string) => new Error(`a test reaches only this computer; ${to} is outside it (use a stand-in)`);
const hostOf = (args: unknown[]): string | undefined => {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (typeof first === "object" && first !== null) {
    const options = first as { path?: string; host?: string };
    return options.path ? undefined : (options.host ?? "localhost");
  }
  if (typeof first === "string" && Number.isNaN(Number(first))) return undefined;
  return typeof args[1] === "string" ? args[1] : "localhost";
};
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]) {
  const host = hostOf(args);
  if (host !== undefined && net.isIP(host) && !here(host)) throw outside(host);
  if (host !== undefined && !net.isIP(host)) {
    // Node emits `lookup` once per address before it dials any; destroying the socket stops the dial.
    this.on("lookup", (error: Error | null, address?: string) => {
      if (!error && address && !here(address)) this.destroy(outside(`${host} (${address})`));
    });
  }
  return connect.apply(this, args as never);
} as typeof connect;

const FILE_LIMIT_MS = Number(process.env.YCE_TEST_FILE_LIMIT_MS ?? 180_000);
if (process.env.NODE_TEST_CONTEXT) {
  setTimeout(() => {
    process.stderr.write(`\nThis test file ran for more than ${FILE_LIMIT_MS / 1000} s and is stopped: ${process.argv[1]}\n`);
    process.exit(1);
  }, FILE_LIMIT_MS).unref();
}
