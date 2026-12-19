// NFR-01 measurement: map render time after query results are received.
// Drives the real web app (Vite dev server :5173 + API :5000) in headless
// Chrome with hardware WebGL through the DevTools protocol, asks each question
// through the chat input and measures, from the moment the API reply reaches
// the browser (performance mark "atlas-result-received", App.jsx):
//   map ready  - "atlas-map-ready" mark: camera has settled on the result and
//                the "Dynamic map ready" notification is shown (FR12-02);
//                result markers, highlights and search circle are drawn.
//   all drawn  - the ArcGIS view has stopped updating for 0.5 s, i.e. every
//                layer including the AFED server-rendered thematic images has
//                finished drawing (polled from outside the app).
// Also saves one screenshot per query for the report.
//   node render-timing.mjs   -> ../docs/testing/render-timing.{json,md}, screenshots/
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const APP = process.env.APP_URL || "http://127.0.0.1:5173";
const API = process.env.API_URL || "http://127.0.0.1:5000";
const CHROME = process.env.CHROME_PATH || "C:/Program Files/Google/Chrome/Application/chrome.exe";
const OUT = new URL("../docs/testing/", import.meta.url);
const SHOTS = new URL("screenshots/", OUT);
const QUERIES = [
  "Show hospitals in Kuantan",
  "List rivers in Pahang",
  "show hotels near KLCC",
  "restaurants within 500 m of KL Sentral",
  "hospitals near LRT stations in Kuala Lumpur",
  "Which districts in Selangor have the fewest hospitals?",
  "Show highways connecting Selangor and Kuala Lumpur",
  "Which state has the highest poverty rate?",
  "heritage sites in George Town",
  "Where is Kuala Terengganu?",
];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const seconds = (ms) => (ms === null ? "-" : (ms / 1000).toFixed(2));

const port = 9333;
const profile = mkdtempSync(path.join(tmpdir(), "atlas-chrome-"));
// Hardware WebGL (ANGLE/D3D11) so ArcGIS draws on the GPU as in a normal browser.
const chrome = spawn(CHROME, [`--remote-debugging-port=${port}`, "--headless=new", "--use-angle=d3d11", "--enable-gpu", "--ignore-gpu-blocklist", `--user-data-dir=${profile}`, "--window-size=1440,900", "--no-first-run", "about:blank"], { stdio: "ignore" });

let target;
for (let i = 0; i < 50 && !target; i += 1) {
  await sleep(200);
  target = await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json()).then((list) => list.find((t) => t.type === "page")).catch(() => null);
}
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
const waitFor = async (expression, timeoutMs) => {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await evaluate(expression)) return true;
    await sleep(50);
  }
  return false;
};
// Time (page clock) at which the view stopped updating and stayed idle for 0.5 s.
async function waitForIdle(timeoutMs) {
  const start = Date.now();
  let idleSince = null;
  while (Date.now() - start < timeoutMs) {
    const state = await evaluate("({ updating: window.__atlasView.updating || Boolean(window.__atlasView.animation), now: performance.now() })");
    if (state.updating) idleSince = null;
    else if (idleSince === null) idleSince = state.now;
    else if (state.now - idleSince >= 500) return idleSince;
    await sleep(50);
  }
  lastBusy = await evaluate("window.__atlasView.allLayerViews.filter((view) => view.updating).map((view) => view.layer.title || view.layer.type).toArray().join(', ') || (window.__atlasView.animation ? 'camera animation' : 'view')");
  return null;
}
let lastBusy = "";

mkdirSync(SHOTS, { recursive: true });
const shot = async (name) => {
  const { result } = await send("Page.captureScreenshot", { format: "png" });
  writeFileSync(new URL(name, SHOTS), Buffer.from(result.data, "base64"));
};

await send("Page.enable");
await send("Runtime.enable");
// Initial load: navigation start to the ArcGIS view being created and idle.
// Use a throwaway chat session (deleted at the end) so the questions are not
// added to the user's own chat history.
// Throwaway browser ID, so the test chat is private and never appears in the user's history.
const BROWSER_ID = `test-browser-${Date.now()}`;
const BROWSER = { "X-Atlas-Client": BROWSER_ID };
const testSession = (await (await fetch(`${API}/api/sessions`, { method: "POST", headers: BROWSER })).json()).session;
await send("Page.navigate", { url: APP });
await waitFor("document.readyState === 'complete'", 30000);
await evaluate(`localStorage.setItem("atlasClientId", ${JSON.stringify(BROWSER_ID)}); localStorage.setItem("atlasChatSessionId", ${JSON.stringify(testSession.id)}); true`);
await send("Page.reload");
await waitFor("Boolean(window.__atlasView)", 60000);
const initialIdle = await waitForIdle(60000);
const initialLoadMs = initialIdle === null ? null : Math.round(initialIdle);
const gpu = await evaluate("(() => { const gl = document.createElement('canvas').getContext('webgl2'); const info = gl && gl.getExtension('WEBGL_debug_renderer_info'); return info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : 'unknown'; })()");
console.log(`WebGL renderer: ${gpu}; initial map load ${seconds(initialLoadMs)} s`);
await shot("00-initial-load.png");

const rows = [];
for (const [index, query] of QUERIES.entries()) {
  const previousRevision = await evaluate("Math.max(0, ...performance.getEntriesByName('atlas-map-ready').map((m) => m.detail || 0))");
  await evaluate(`(() => { document.querySelector('input[aria-label="Geographical question"]').focus(); return true; })()`);
  await send("Input.insertText", { text: query });
  const submitted = await evaluate("performance.now()");
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  const receivedExpr = `(performance.getEntriesByName('atlas-result-received').map((m) => m.startTime).filter((t) => t > ${submitted}).at(-1) ?? -1)`;
  const readyExpr = `(performance.getEntriesByName('atlas-map-ready').filter((m) => m.detail > ${previousRevision}).map((m) => m.startTime)[0] ?? -1)`;
  const gotResult = await waitFor(`${receivedExpr} > 0`, 60000);
  const gotReady = gotResult && await waitFor(`${readyExpr} > 0`, 30000);
  const idleAt = gotReady ? await waitForIdle(30000) : null;
  const received = await evaluate(receivedExpr);
  const ready = await evaluate(readyExpr);
  const row = {
    id: `R${String(index + 1).padStart(2, "0")}`,
    query,
    responseMs: gotResult ? Math.round(received - submitted) : null,
    readyMs: gotReady ? Math.round(ready - received) : null,
    allDrawnMs: idleAt === null ? null : Math.round(Math.max(idleAt, ready) - received),
    stillUpdating: idleAt === null && gotReady ? lastBusy : "",
  };
  row.pass = row.readyMs !== null && row.readyMs <= 3000;
  rows.push(row);
  console.log(`${row.id} ${row.pass ? "PASS" : "FAIL"} response ${seconds(row.responseMs)} s, map ready ${seconds(row.readyMs)} s, all layers drawn ${seconds(row.allDrawnMs)} s${row.stillUpdating ? ` (still updating after 30 s: ${row.stillUpdating})` : ""}  ${query}`);
  await shot(`${row.id}-${query.replace(/[^a-z0-9]+/gi, "_").slice(0, 50)}.png`);
}

ws.close();
await fetch(`${API}/api/sessions/${testSession.id}`, { method: "DELETE", headers: BROWSER });
chrome.kill();

const stats = (values) => {
  const list = values.filter((value) => value !== null);
  return list.length ? { mean: Math.round(list.reduce((a, b) => a + b, 0) / list.length), min: Math.min(...list), max: Math.max(...list) } : null;
};
const summary = {
  runAt: new Date().toISOString(),
  gpu,
  initialLoadMs,
  queries: rows.length,
  readyWithin3s: rows.filter((row) => row.pass).length,
  allDrawnWithin3s: rows.filter((row) => row.allDrawnMs !== null && row.allDrawnMs <= 3000).length,
  ready: stats(rows.map((row) => row.readyMs)),
  allDrawn: stats(rows.map((row) => row.allDrawnMs)),
  response: stats(rows.map((row) => row.responseMs)),
};
writeFileSync(new URL("render-timing.json", OUT), JSON.stringify({ summary, rows }, null, 2));
writeFileSync(new URL("render-timing.md", OUT), `# Map render timing (NFR-01) ${summary.runAt}

Browser: headless Chrome 1440 × 900, WebGL renderer ${gpu}.
Initial map load (navigation until the map is drawn and idle): ${seconds(initialLoadMs)} s.

- Map ready (camera settled on the result, markers/highlights drawn, "Dynamic map ready" notification): mean ${seconds(summary.ready?.mean)} s, min ${seconds(summary.ready?.min)} s, max ${seconds(summary.ready?.max)} s; ${summary.readyWithin3s}/${summary.queries} within 3 s.
- All layers drawn (including AFED server-rendered thematic images): mean ${seconds(summary.allDrawn?.mean)} s, min ${seconds(summary.allDrawn?.min)} s, max ${seconds(summary.allDrawn?.max)} s; ${summary.allDrawnWithin3s}/${summary.queries} within 3 s.

| ID | Query | API response (s) | Map ready after result (s) | All layers drawn after result (s) | Map ready ≤ 3 s |
|---|---|---|---|---|---|
${rows.map((r) => `| ${r.id} | ${r.query} | ${seconds(r.responseMs)} | ${seconds(r.readyMs)} | ${r.stillUpdating ? `not idle within 30 s (${r.stillUpdating})` : seconds(r.allDrawnMs)} | ${r.pass ? "Pass" : "Fail"} |`).join("\n")}
`);
console.log(summary);
