import { createHash } from "node:crypto";
import type http from "node:http";
import type { Duplex } from "node:stream";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

export function accept(req: http.IncomingMessage, socket: Duplex, onText: (text: string, send: (text: string) => void) => void, onClose: () => void): (text: string) => void {
  const key = req.headers["sec-websocket-key"];
  const hash = createHash("sha1").update(`${key}${GUID}`).digest("base64");
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${hash}\r\n\r\n`);
  const send = (text: string) => {
    const body = Buffer.from(text);
    let head: Buffer;
    if (body.length < 126) head = Buffer.from([0x81, body.length]);
    else if (body.length < 65536) head = Buffer.from([0x81, 126, body.length >> 8, body.length & 255]);
    else (head = Buffer.alloc(10)), head.writeUInt8(0x81, 0), head.writeUInt8(127, 1), head.writeBigUInt64BE(BigInt(body.length), 2);
    if (!socket.destroyed) socket.write(Buffer.concat([head, body]));
  };
  let got = Buffer.alloc(0);
  socket.on("data", (chunk: Buffer) => {
    got = Buffer.concat([got, chunk]);
    while (got.length >= 6) {
      const op = got[0]! & 15;
      let length = got[1]! & 127;
      let at = 2;
      if (length === 126) (length = got.readUInt16BE(2)), (at = 4);
      if (got.length < at + 4 + length) return;
      const mask = got.subarray(at, at + 4);
      const body = Buffer.from(got.subarray(at + 4, at + 4 + length).map((b, i) => b ^ mask[i % 4]!));
      got = got.subarray(at + 4 + length);
      if (op === 8) return void socket.end();
      if (op === 1) onText(body.toString("utf8"), send);
    }
  });
  let closed = false;
  const close = () => void (closed || ((closed = true), onClose()));
  // An upgraded socket of an http server is half-open: the far end's close is an end, which this side answers.
  socket.on("end", () => socket.end());
  socket.on("close", close);
  socket.on("error", close);
  return send;
}
