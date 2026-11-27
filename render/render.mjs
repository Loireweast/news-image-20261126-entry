// Renders render/scene.html to entry.png via headless Chrome DevTools Protocol.
// Usage: node render.mjs <scene.html path> <output png path> <chrome binary>
// Uses only Node 22 stdlib (fetch + global WebSocket).
import { spawn } from "node:child_process";
import { writeFileSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";

const [scenePath, outPath, chromeBin] = process.argv.slice(2);
if (!scenePath || !outPath || !chromeBin) {
  console.error("usage: node render.mjs <scene.html> <out.png> <chrome>");
  process.exit(2);
}

const sceneAbs = path.resolve(scenePath);
const policyFile = path.resolve(path.dirname(sceneAbs), "webgl-policy.txt");
const policyHash = createHash("sha256").update(readFileSync(policyFile)).digest("hex");

const PORT = 9333;
const chrome = spawn(chromeBin, [
  "--headless=new",
  `--remote-debugging-port=${PORT}`,
  "--no-sandbox",
  "--no-first-run",
  "--no-default-browser-check",
  "--disable-gpu-sandbox",
  "--allow-file-access-from-files",
  `--hatch-webgl-allowed-domains-file=${policyFile}`,
  `--hatch-webgl-allowed-domains-sha256=${policyHash}`,
  "--user-data-dir=/tmp/chrome-news-image-20261126",
  "about:blank",
], { stdio: "ignore" });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForBrowserWs() {
  for (let i = 0; i < 50; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json/version`);
      if (res.ok) return (await res.json()).webSocketDebuggerUrl;
    } catch { /* not up yet */ }
    await sleep(200);
  }
  throw new Error("chrome devtools did not come up");
}

function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let id = 0;
    const pending = new Map();
    ws.onopen = () => resolve({
      send: (method, params = {}) =>
        new Promise((res, rej) => {
          const mid = ++id;
          pending.set(mid, { res, rej });
          ws.send(JSON.stringify({ id: mid, method, params }));
        }),
      close: () => ws.close(),
    });
    ws.onerror = reject;
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && pending.has(msg.id)) {
        const { res, rej } = pending.get(msg.id);
        pending.delete(msg.id);
        msg.error ? rej(new Error(JSON.stringify(msg.error))) : res(msg.result);
      }
    };
  });
}

let browser;
let target;
try {
  browser = await connect(await waitForBrowserWs());
  const { targetId } = await browser.send("Target.createTarget", {
    url: "file://" + sceneAbs,
  });
  // Find the target's own debugger URL and connect directly to it.
  let targetWs = null;
  for (let i = 0; i < 50; i++) {
    const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
    const t = list.find((x) => x.id === targetId);
    if (t && t.webSocketDebuggerUrl) { targetWs = t.webSocketDebuggerUrl; break; }
    await sleep(200);
  }
  if (!targetWs) throw new Error("target debugger url not found");
  target = await connect(targetWs);

  await target.send("Page.enable");
  await target.send("Emulation.setDeviceMetricsOverride", {
    width: 1024, height: 1024, deviceScaleFactor: 1, mobile: false,
  });
  await target.send("Page.navigate", { url: "file://" + sceneAbs });
  await sleep(1500);
  const shot = await target.send("Page.captureScreenshot", {
    format: "png",
    clip: { x: 0, y: 0, width: 1024, height: 1024, scale: 1 },
  });
  writeFileSync(outPath, Buffer.from(shot.data, "base64"));
  console.log("wrote", outPath);
} finally {
  if (target) target.close();
  if (browser) browser.close();
  chrome.kill("SIGKILL");
}
