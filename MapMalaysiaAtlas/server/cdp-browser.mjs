// Minimal headless-Chrome driver over the DevTools protocol for the FYP2
// browser tests (render-timing.mjs, ui-check.mjs). No extra dependencies:
// uses Node's built-in fetch and WebSocket.
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function launchBrowser({ port = 9333, chromePath = process.env.CHROME_PATH || "C:/Program Files/Google/Chrome/Application/chrome.exe" } = {}) {
  const profile = mkdtempSync(path.join(tmpdir(), "atlas-chrome-"));
  // Hardware WebGL (ANGLE/D3D11) so ArcGIS draws on the GPU as in a normal browser.
  const chrome = spawn(chromePath, [`--remote-debugging-port=${port}`, "--headless=new", "--use-angle=d3d11", "--enable-gpu", "--ignore-gpu-blocklist", `--user-data-dir=${profile}`, "--window-size=1440,900", "--no-first-run", "about:blank"], { stdio: "ignore" });

  let target;
  for (let i = 0; i < 50 && !target; i += 1) {
    await sleep(200);
    target = await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json()).then((list) => list.find((t) => t.type === "page")).catch(() => null);
  }
  if (!target) throw new Error("Chrome did not start");
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve) => ws.addEventListener("open", resolve, { once: true }));
  let nextId = 0;
  const pending = new Map();
  ws.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      pending.get(message.id)(message);
      pending.delete(message.id);
    }
  });

  const send = (method, params = {}) => new Promise((resolve) => {
    const id = ++nextId;
    pending.set(id, resolve);
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression) => (await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })).result?.result?.value;
  const waitFor = async (expression, timeoutMs = 30000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (await evaluate(expression)) return true;
      await sleep(50);
    }
    return false;
  };
  const screenshot = async (fileUrl) => {
    const { result } = await send("Page.captureScreenshot", { format: "png" });
    writeFileSync(fileUrl, Buffer.from(result.data, "base64"));
  };
  const click = async (x, y) => {
    for (const type of ["mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
  };
  const type = async (selector, text) => {
    await evaluate(`(() => { document.querySelector(${JSON.stringify(selector)}).focus(); return true; })()`);
    await send("Input.insertText", { text });
    await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  };

  await send("Page.enable");
  await send("Runtime.enable");
  return {
    send, evaluate, waitFor, screenshot, click, type,
    close: () => { ws.close(); chrome.kill(); },
  };
}
