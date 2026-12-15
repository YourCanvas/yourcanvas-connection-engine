import { PIXEL } from "./pictures.ts";

export const HELD_MEDIA = `<ul>
  <li><a>Blob</a><img src=""></li>
  <li><a>Data</a><img src="data:image/png;base64,${Buffer.from(PIXEL).toString("base64")}"></li>
  <li><a>Canvas</a><canvas width="40" height="30"></canvas></li>
  <li><a>Clip</a><video muted playsinline></video></li>
  <li><a>Background</a><div style="width: 20px; height: 20px; background-image: url('data:image/png;base64,${Buffer.from(PIXEL).toString("base64")}')"></div></li>
</ul>
<script>
  const png = Uint8Array.from(atob("${Buffer.from(PIXEL).toString("base64")}"), (c) => c.charCodeAt(0));
  document.querySelector("img").src = URL.createObjectURL(new Blob([png], { type: "image/png" }));
  const drawn = document.querySelector("canvas").getContext("2d");
  drawn.fillStyle = "#3a7"; drawn.fillRect(0, 0, 40, 30);
  const source = document.createElement("canvas"); source.width = 32; source.height = 24;
  const g = source.getContext("2d");
  const recorder = new MediaRecorder(source.captureStream(10), { mimeType: "video/webm" });
  const parts = [];
  recorder.ondataavailable = (e) => parts.push(e.data);
  recorder.onstop = () => {
    const video = document.querySelector("video");
    video.onloadeddata = () => (document.body.dataset.ready = "");
    video.src = URL.createObjectURL(new Blob(parts, { type: "video/webm" }));
  };
  let i = 0;
  const tick = setInterval(() => { g.fillStyle = i++ % 2 ? "#e33" : "#33e"; g.fillRect(0, 0, 32, 24); }, 50);
  recorder.start();
  setTimeout(() => { recorder.stop(); clearInterval(tick); }, 500);
</script>`;

export const HELD_EACH = {
  title: { css: "a" },
  picture: { css: "img, canvas, video, div", type: "picture", default: null },
  clip: { css: "video", get: "@src", type: "picture", default: null },
};
