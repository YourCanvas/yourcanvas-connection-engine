// The server side of RFC 6455, only as far as a view needs it. Node has a WebSocket client but no server.
import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_FRAME = 1 << 20;

export function refuseUpgrade(socket: Duplex, status: number, words: string): void {
  socket.on("error", () => {});
  socket.end(`HTTP/1.1 ${status} ${words}\r\ncontent-type: text/plain\r\nconnection: close\r\n\r\n${words}\n`);
}

export function isHandshake(req: IncomingMessage): boolean {
  const key = req.headers["sec-websocket-key"];
  return req.method === "GET" && req.headers.upgrade?.toLowerCase() === "websocket" && req.headers["sec-websocket-version"] === "13"
    && typeof key === "string" && Buffer.from(key, "base64").length === 16;
}

function frame(opcode: number, payload: Buffer): Buffer {
  const n = payload.length;
  const head = n < 126 ? Buffer.from([0x80 | opcode, n]) : n < 65536 ? Buffer.alloc(4) : Buffer.alloc(10);
  if (n >= 126) {
    head[0] = 0x80 | opcode;
    if (n < 65536) (head[1] = 126), head.writeUInt16BE(n, 2);
    else (head[1] = 127), head.writeBigUInt64BE(BigInt(n), 2);
  }
  return Buffer.concat([head, payload]);
}

/** Text, binary and continuation frames all go to `target` as bytes: a VNC stream does not care where frames split. */
export function bridge(req: IncomingMessage, client: Duplex, head: Buffer, target: Duplex): void {
  const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}${GUID}`).digest("base64");
  const offered = String(req.headers["sec-websocket-protocol"] ?? "").split(",").map((p) => p.trim());
  client.write([
    "HTTP/1.1 101 Switching Protocols", "Upgrade: websocket", "Connection: Upgrade", `Sec-WebSocket-Accept: ${accept}`,
    ...(offered.includes("binary") ? ["Sec-WebSocket-Protocol: binary"] : []), "", "",
  ].join("\r\n"));

  let ended = false;
  const end = (code = 1000) => {
    if (ended) return;
    ended = true;
    const body = Buffer.alloc(2);
    body.writeUInt16BE(code);
    client.end(frame(8, body));
    target.destroy();
  };
  client.on("error", () => end());
  target.on("error", () => end(1011));
  client.on("close", () => end());
  target.on("close", () => end());

  target.on("data", (data: Buffer) => {
    if (!client.write(frame(2, data))) target.pause();
  });
  client.on("drain", () => target.resume());
  target.on("drain", () => client.resume());

  let buffer: Buffer = head.length ? Buffer.from(head) : Buffer.alloc(0);
  const parse = () => {
    while (!ended && buffer.length >= 2) {
      const [b0, b1] = [buffer[0]!, buffer[1]!];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      let length = b1 & 0x7f;
      let offset = 2;
      // Every frame from a client is masked, and no extension was agreed.
      if ((b0 & 0x70) !== 0 || (b1 & 0x80) === 0) return end(1002);
      if (length === 126) {
        if (buffer.length < 4) return;
        length = buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (buffer.length < 10) return;
        const big = buffer.readBigUInt64BE(2);
        if (big > BigInt(MAX_FRAME)) return end(1009);
        length = Number(big);
        offset = 10;
      }
      if (length > MAX_FRAME) return end(1009);
      if (opcode >= 8 && (!fin || length > 125)) return end(1002);
      if (buffer.length < offset + 4 + length) return;
      const mask = buffer.subarray(offset, offset + 4);
      const payload = Buffer.from(buffer.subarray(offset + 4, offset + 4 + length));
      for (let i = 0; i < payload.length; i++) payload[i]! ^= mask[i & 3]!;
      buffer = buffer.subarray(offset + 4 + length);
      if (opcode <= 2) {
        if (!target.write(payload)) client.pause();
      } else if (opcode === 8) return end(1000);
      else if (opcode === 9) client.write(frame(10, payload));
      else if (opcode !== 10) return end(1002);
    }
  };
  client.on("data", (chunk: Buffer) => {
    buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
    parse();
  });
  parse();
}
