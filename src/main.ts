// --host-key and --test-gallery-key: given as one word with "=" (a key may start with "-", which parseArgs would take
// for an option).
import path from "node:path";
import { parseArgs } from "node:util";
import { startEngine } from "./engine.ts";
import { BadHostKey } from "./keys.ts";
import { OtherStore } from "./store.ts";

const [command, ...rest] = process.argv.slice(2);
const { values } = parseArgs({
  args: rest,
  options: {
    home: { type: "string" }, port: { type: "string" }, host: { type: "string" }, "host-key": { type: "string" },
    logins: { type: "string" },
    "allow-host": { type: "string", multiple: true }, "test-gallery-key": { type: "string", multiple: true },
  },
});

function fail(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(2);
}

const home = values.home ? path.resolve(values.home) : fail("Give the engine's home with --home <dir>.");

function refused(error: unknown): never {
  if (error instanceof OtherStore || error instanceof BadHostKey) fail(error.message);
  throw error;
}

if (command === "serve") {
  const port = Number(values.port ?? fail("Give the port to listen on with --port <n>."));
  if (!Number.isInteger(port) || port < 0 || port > 65535) fail("The port must be a number from 0 to 65535.");
  const hostKey = values["host-key"] ?? fail("Give the host key with --host-key=<key>: the public half of the host's Ed25519 key, 43 characters of base64url.");
  const testKeys = values["test-gallery-key"];
  if (testKeys?.some((key) => !/^[A-Za-z0-9_-]{43}$/.test(key))) {
    fail("A test gallery key must be the public half of an Ed25519 key, 43 characters of base64url.");
  }
  const engine = await startEngine({
    home, port, hostKey, host: values.host, logins: values.logins && path.resolve(values.logins), allowedHosts: values["allow-host"],
    ...(testKeys ? { galleryKeys: testKeys } : {}),
  }).catch(refused);
  const stop = () => void engine.close().then(() => process.exit(0));
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
} else {
  fail("The one command is serve. See the top of src/main.ts.");
}
