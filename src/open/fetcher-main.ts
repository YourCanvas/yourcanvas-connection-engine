import { fetchOpen, type FetchRequest } from "./fetcher.ts";

const MAX_REQUEST = 64 * 1024;

const chunks: Buffer[] = [];
let size = 0;
for await (const chunk of process.stdin) {
  size += (chunk as Buffer).length;
  if (size > MAX_REQUEST) {
    process.stdout.write(JSON.stringify({ ok: false, reason: "unreachable", detail: "The request to the fetcher was too large." }));
    process.exit(0);
  }
  chunks.push(chunk as Buffer);
}
let request: FetchRequest;
try {
  request = JSON.parse(Buffer.concat(chunks).toString("utf8"));
} catch {
  process.stdout.write(JSON.stringify({ ok: false, reason: "unreachable", detail: "The fetcher got no request it could read." }));
  process.exit(0);
}
process.stdout.write(JSON.stringify(await fetchOpen(request)));
