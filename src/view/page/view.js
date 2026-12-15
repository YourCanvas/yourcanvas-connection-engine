// @ts-expect-error noVNC's files are the distribution's, served from its folder, not in this repo.
import RFB from "./novnc/core/rfb.js";

/**
 * @typedef {{ state: "connected", width: number, height: number } | { state: "closed" }
 *   | { problem: "nothing to paste" } | { problem: "paste failed", error: unknown }} ViewChange
 */

const STYLE = `
  .yce-view { display: flex; flex-direction: column; height: 100%; min-height: 0; }
  .yce-view .screen { flex: 1; min-height: 0; }
  .yce-view .sink { position: fixed; left: -10000px; top: 0; width: 1px; height: 1px; opacity: 0; }
  .yce-view .said { flex: 1; display: flex; align-items: center; justify-content: center; margin: 0; padding: 24px; text-align: center; }
  .yce-view [hidden] { display: none; }
`;

/**
 * @template {keyof HTMLElementTagNameMap} K
 * @param {K} tag
 * @param {Partial<HTMLElementTagNameMap[K]>} [props]
 * @returns {HTMLElementTagNameMap[K]}
 */
function element(tag, props = {}) {
  return Object.assign(document.createElement(tag), props);
}

/**
 * @param {HTMLElement} root
 * @param {{ socket: string, paste?: (text: string) => Promise<unknown>, pasteWithin?: HTMLElement, onChange?: (change: ViewChange) => void }} options
 * @returns {{ rfb: any, focus(): void, say(text: string, problem?: boolean): void, close(): void }}
 */
export function openView(root, { socket, paste, pasteWithin = root, onChange = () => {} }) {
  if (!document.getElementById("yce-view-style")) document.head.append(Object.assign(element("style", { id: "yce-view-style" }), { textContent: STYLE }));
  root.replaceChildren();
  root.classList.add("yce-view");
  const screen = element("div", { className: "screen" });
  const said = element("p", { className: "said", hidden: true });
  root.append(screen, said);

  const url = new URL(socket, location.href);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  const rfb = new RFB(screen, url.href, { wsProtocols: ["binary"] });
  rfb.scaleViewport = true;
  rfb.focusOnClick = true;
  let ended = false;
  /** @type {Array<() => void>} */
  const stops = [];

  const say = (/** @type {string} */ text, problem = false) => {
    ended = true;
    screen.hidden = true;
    said.hidden = false;
    said.textContent = text;
    said.className = problem ? "said problem" : "said";
  };

  rfb.addEventListener("connect", () => {
    // noVNC sizes its canvas to the display before it says it is connected.
    const canvas = screen.querySelector("canvas");
    onChange({ state: "connected", width: canvas?.width ?? 0, height: canvas?.height ?? 0 });
    rfb.focus();
  });
  rfb.addEventListener("disconnect", () => ended || onChange({ state: "closed" }));
  rfb.addEventListener("desktopname", (/** @type {CustomEvent<{ name: string }>} */ e) => (root.dataset.desktop = e.detail.name));

  if (paste) {
    // A paste never goes through a clipboard of the display: Cmd+V or Ctrl+V moves the focus to a hidden field just
    // before the browser pastes, so the person's own clipboard lands there. noVNC never sees that V.
    const sink = element("textarea", { className: "sink", tabIndex: -1, ariaHidden: "true" });
    root.append(sink);
    let waiting = false;
    const nothing = () => {
      onChange({ problem: "nothing to paste" });
      rfb.focus();
    };
    /** @param {KeyboardEvent} e */
    const onKeydown = (e) => {
      if (e.key.toLowerCase() !== "v" || !(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return;
      const target = /** @type {Node} */ (e.target);
      if (!pasteWithin.contains(target) && target !== document.body && target !== document.documentElement) return;
      e.stopPropagation();
      // The Cmd or Ctrl of this V is held on the display, and its key-up will go to the hidden field: noVNC lets go
      // of every key it holds, as when the window loses focus.
      window.dispatchEvent(new Event("blur"));
      waiting = true;
      sink.value = "";
      sink.focus();
    };
    document.addEventListener("keydown", onKeydown, true);
    stops.push(() => document.removeEventListener("keydown", onKeydown, true));
    sink.addEventListener("paste", async (e) => {
      e.preventDefault();
      waiting = false;
      const text = e.clipboardData?.getData("text/plain") ?? "";
      sink.value = "";
      if (!text) return nothing();
      try {
        await paste(text);
      } catch (error) {
        onChange({ problem: "paste failed", error });
      } finally {
        rfb.focus();
      }
    });
    sink.addEventListener("keyup", () => setTimeout(() => {
      if (!waiting) return;
      waiting = false;
      nothing();
    }, 0));
  }

  return {
    rfb,
    focus: () => rfb.focus(),
    say,
    close() {
      ended = true;
      for (const stop of stops) stop();
      rfb.disconnect();
    },
  };
}
