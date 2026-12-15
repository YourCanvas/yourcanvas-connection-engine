import http from "node:http";

export interface Chat {
  origin: string;
  sent: string[];
  deleted: string[];
  hovered: number;
  lateWrites: number;
  control: {
    reset(): void;
    setKeepsText(on: boolean): void;
    setModEnter(on: boolean): void;
    setAddsText(on: boolean): void;
    setHoverWrites(on: boolean): void;
    setLateWrite(on: boolean): void;
    setDropsSend(on: boolean): void;
    setDropsDelete(on: boolean): void;
  };
  close(): Promise<void>;
}

const PAGE = (o: Options, sent: string[], deleted: string[]) => `<!doctype html><html lang="en"><head>
<style>#messages li .delete{display:none;width:32px;height:32px}#messages li:hover .delete{display:inline-block}</style></head><body>
<span id="account">anna</span>
<ol id="messages">${sent.map((t, i) => [`m${i + 1}`, t]).filter(([id]) => !deleted.includes(id!)).map(([id, t]) => `<li data-id="${id}">${t!.replace(/</g, "&lt;")}<button class="delete" type="button" aria-label="Delete"></button></li>`).join("")}</ol>
<div id="box" contenteditable="true" role="textbox"></div>
<script>
${o.lateWrite ? `addEventListener("pagehide", () => navigator.sendBeacon("/late", "{}"));` : ""}
for (const li of document.querySelectorAll("#messages li")) {
  ${o.hoverWrites ? `li.addEventListener("mouseenter", () => fetch("/hovered", { method: "POST" }).catch(() => {}));` : ""}
  li.querySelector(".delete").addEventListener("click", async () => {
    await fetch("/delete", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: li.dataset.id }) });
    li.remove();
  });
}
const box = document.getElementById("box");
${o.adds ? `box.addEventListener("input", () => { if (!box.innerText.endsWith(" -- Anna")) box.innerText += " -- Anna"; });` : ""}
box.addEventListener("keydown", async (e) => {
  if (e.key !== "Enter" || e.shiftKey || (${o.mod} && !(e.ctrlKey || e.metaKey))) return;
  e.preventDefault();
  const text = box.innerText.trim();
  if (!text) return;
  const res = await fetch("/send", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text }) });
  const { id } = await res.json();
  const li = document.createElement("li"); li.dataset.id = id; li.textContent = text;
  document.getElementById("messages").append(li);
  ${o.keeps ? "" : `box.innerText = "";`}
});
</script></body></html>`;

interface Options {
  keeps: boolean;
  mod: boolean;
  adds: boolean;
  hoverWrites: boolean;
  lateWrite: boolean;
  dropsSend: boolean;
  dropsDelete: boolean;
}

const NONE: Options = { keeps: false, mod: false, adds: false, hoverWrites: false, lateWrite: false, dropsSend: false, dropsDelete: false };

export async function startChat(options: { host?: string } = {}): Promise<Chat> {
  const sent: string[] = [];
  const deleted: string[] = [];
  const o = { ...NONE };
  let hovered = 0;
  let lateWrites = 0;
  let nextId = 0;
  const server = http.createServer((req, res) => {
    if (req.method === "POST" && req.url === "/hovered") return void (hovered++, res.writeHead(204).end());
    if (req.method === "POST" && req.url === "/late") return void (lateWrites++, res.writeHead(204).end());
    if (req.method === "POST" && req.url === "/delete") {
      let body = "";
      req.on("data", (c) => (body += c)).on("end", () => {
        if (!o.dropsDelete) deleted.push(JSON.parse(body).id);
        res.writeHead(204).end();
      });
      return;
    }
    if (req.method === "POST" && req.url === "/send") {
      let body = "";
      req.on("data", (c) => (body += c)).on("end", () => {
        const text = JSON.parse(body).text;
        const id = `m${++nextId}`;
        if (!o.dropsSend) sent.push(text);
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id }));
      });
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(PAGE(o, sent, deleted));
  });
  await new Promise<void>((resolve) => server.listen(0, options.host ?? "127.0.0.1", resolve));
  const { address, port } = server.address() as { address: string; port: number };
  return {
    origin: `http://${address}:${port}`,
    sent,
    deleted,
    get hovered() {
      return hovered;
    },
    get lateWrites() {
      return lateWrites;
    },
    control: {
      reset: () => ((sent.length = 0), (deleted.length = 0), (hovered = 0), (lateWrites = 0), (nextId = 0), Object.assign(o, NONE)),
      setKeepsText: (on) => void (o.keeps = on),
      setModEnter: (on) => void (o.mod = on),
      setAddsText: (on) => void (o.adds = on),
      setHoverWrites: (on) => void (o.hoverWrites = on),
      setLateWrite: (on) => void (o.lateWrite = on),
      setDropsSend: (on) => void (o.dropsSend = on),
      setDropsDelete: (on) => void (o.dropsDelete = on),
    },
    close: () => new Promise((resolve) => (server.closeAllConnections(), server.close(() => resolve()))),
  };
}
