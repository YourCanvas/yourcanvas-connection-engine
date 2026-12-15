import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, open, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ONE_USER, type AccountUser } from "./users.ts";

export interface Display {
  name: string;
  socket: string;
  env: { DISPLAY: string; XAUTHORITY: string };
  accountEnv: { DISPLAY: string; XAUTHORITY: string };
  width: number;
  height: number;
  /** The text goes to xdotool on its stdin, never on a command line (which every process can list). */
  type(text: string): Promise<void>;
  close(): Promise<void>;
}

/** An X authority file with one cookie for every display (family "wild"), as xauth writes it. */
function authority(cookie: Buffer): Buffer {
  const field = (b: Buffer) => Buffer.concat([Buffer.from([b.length >> 8, b.length & 255]), b]);
  return Buffer.concat([Buffer.from([0xff, 0xff]), field(Buffer.alloc(0)), field(Buffer.alloc(0)), field(Buffer.from("MIT-MAGIC-COOKIE-1")), field(cookie)]);
}

export async function startDisplay(dir: string, user?: AccountUser, size = { width: 1280, height: 900 }): Promise<Display> {
  const socket = path.join(dir, "vnc.sock");
  const cookie = authority(randomBytes(16));
  const auth = path.join(dir, "Xauthority");
  await rm(auth, { force: true });
  const file = await open(auth, "wx");
  try {
    await file.writeFile(cookie);
    await file.chmod(0o644);
  } finally {
    await file.close();
  }
  const own = await mkdtemp(path.join(os.tmpdir(), "yce-display-"));
  const ownAuth = path.join(own, "Xauthority");
  await writeFile(ownAuth, cookie, { mode: 0o600, flag: "wx" });
  const forget = () => rm(own, { recursive: true, force: true });
  const run = (user ?? ONE_USER).command("/usr/bin/Xvnc",
    ["-displayfd", "3", "-nolisten", "tcp", "-auth", auth, "-rfbport", "-1", "-rfbunixpath", socket, "-rfbunixmode", "0660",
      "-SecurityTypes", "None", "-SendCutText=0", "-SendPrimary=0", "-AcceptCutText=0",
      "-desktop", path.basename(dir), "-geometry", `${size.width}x${size.height}`, "-depth", "24"]);
  const xvnc = spawn(run.file, run.args, { stdio: ["ignore", "ignore", "pipe", "pipe"] });
  void new Promise((resolve) => (xvnc.once("exit", resolve), xvnc.once("error", resolve))).then(forget);
  let log = "";
  xvnc.stderr!.on("data", (b) => (log = (log + b).slice(-4000)));
  const exited = new Promise<void>((resolve) => xvnc.once("exit", () => resolve()));
  const number = await new Promise<string>((resolve, reject) => {
    let out = "";
    (xvnc.stdio[3] as NodeJS.ReadableStream).on("data", (b) => {
      out += b;
      if (out.includes("\n")) resolve(out.trim());
    });
    xvnc.once("exit", (code) => reject(new Error(`Xvnc exited (${code}) before it chose a display:\n${log}`)));
    xvnc.once("error", reject);
  });
  const env = { DISPLAY: `:${number}`, XAUTHORITY: ownAuth };
  return {
    name: `:${number}`,
    socket,
    env,
    accountEnv: { DISPLAY: env.DISPLAY, XAUTHORITY: auth },
    ...size,
    type: (text) => typeOn(env, text),
    close: async () => {
      if (xvnc.exitCode === null && xvnc.signalCode === null) xvnc.kill();
      await exited;
    },
  };
}

function typeOn(display: Display["env"], text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const xdotool = spawn("xdotool", ["type", "--clearmodifiers", "--file", "-"], {
      env: { ...process.env, ...display },
      stdio: ["pipe", "ignore", "ignore"],
    });
    xdotool.once("error", reject);
    xdotool.once("exit", (code) => (code === 0 ? resolve() : reject(new Error(`xdotool type exited with ${code}.`))));
    const bytes = Buffer.from(text, "utf8");
    xdotool.stdin!.on("error", () => {});
    xdotool.stdin!.end(bytes, () => bytes.fill(0));
  });
}
