export interface Cdp {
  send(method: string, params?: object, sessionId?: string): Promise<any>;
  onEvent(listener: (method: string, params: any, sessionId: string) => void): void;
  close(): void;
}

export async function connectCdp(url: string): Promise<Cdp> {
  const socket = new WebSocket(url);
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener("open", () => resolve(), { once: true });
    socket.addEventListener("error", () => reject(new Error("Could not reach the browser's DevTools protocol.")), { once: true });
  });
  let last = 0;
  const waiting = new Map<number, { resolve(value: any): void; reject(error: Error): void; method: string }>();
  const listeners: Array<(method: string, params: any, sessionId: string) => void> = [];
  socket.addEventListener("close", () => {
    for (const w of waiting.values()) w.reject(new Error(`${w.method}: the browser is gone`));
    waiting.clear();
  });
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(String(event.data));
    if (message.id !== undefined) {
      const w = waiting.get(message.id);
      waiting.delete(message.id);
      if (message.error) w?.reject(new Error(`${w.method}: ${message.error.message}`));
      else w?.resolve(message.result);
      return;
    }
    for (const listener of listeners) listener(message.method, message.params, message.sessionId ?? "");
  });
  return {
    send(method, params, sessionId) {
      const id = ++last;
      return new Promise((resolve, reject) => {
        if (socket.readyState !== WebSocket.OPEN) return reject(new Error(`${method}: the browser is gone`));
        waiting.set(id, { resolve, reject, method });
        socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      });
    },
    onEvent: (listener) => void listeners.push(listener),
    close: () => socket.close(),
  };
}
