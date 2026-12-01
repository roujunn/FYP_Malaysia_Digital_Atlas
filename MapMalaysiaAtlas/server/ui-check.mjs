// FYP2 system testing of the user interface (Modules 5, 6, 9, 10, 11, 12).
// Drives the running web app (Vite :5173 + API :5000) in headless Chrome,
// performs each user action and checks the visible result. Uses a throwaway
// chat session that is deleted at the end. Saves a screenshot per step.
//   node ui-check.mjs   -> ../docs/testing/ui-results.{json,md}, screenshots/UI-*.png
import { mkdirSync, writeFileSync } from "node:fs";
import { launchBrowser, sleep } from "./cdp-browser.mjs";

const APP = process.env.APP_URL || "http://127.0.0.1:5173";
const API = process.env.API_URL || "http://127.0.0.1:5000";
const OUT = new URL("../docs/testing/", import.meta.url);
const SHOTS = new URL("screenshots/", OUT);
mkdirSync(SHOTS, { recursive: true });

const browser = await launchBrowser({ port: 9335 });
const { evaluate, waitFor, screenshot, click, type } = browser;
const clickText = (selector, text) => evaluate(`(() => {
  const element = [...document.querySelectorAll(${JSON.stringify(selector)})].find((item) => item.textContent.includes(${JSON.stringify(text)}) && !item.disabled);
  if (!element) return false;
  element.click();
  return true;
})()`);
const text = (selector) => evaluate(`document.querySelector(${JSON.stringify(selector)})?.textContent?.trim() || ""`);

const rows = [];
async function step(id, fr, scenario, steps, expected, run) {
  let actual;
  let pass;
  try {
    ({ actual, pass } = await run());
  } catch (error) {
    actual = `Error: ${error.message}`;
    pass = false;
  }
  const shot = `${id}.png`;
  await screenshot(new URL(shot, SHOTS));
  rows.push({ id, fr, scenario, steps, expected, actual, pass, screenshot: `screenshots/${shot}` });
  console.log(`${pass ? "PASS" : "FAIL"} ${id} ${fr} ${actual}`);
}

// Throwaway session so the user's chat history is untouched.
// Throwaway browser ID, so the test chat is private and never appears in the user's history.
const BROWSER_ID = `test-browser-${Date.now()}`;
const BROWSER = { "X-Atlas-Client": BROWSER_ID };
const testSession = (await (await fetch(`${API}/api/sessions`, { method: "POST", headers: BROWSER })).json()).session;
await browser.send("Page.navigate", { url: APP });
await waitFor("document.readyState === 'complete'");
await evaluate(`localStorage.setItem("atlasClientId", ${JSON.stringify(BROWSER_ID)}); localStorage.setItem("atlasChatSessionId", ${JSON.stringify(testSession.id)}); localStorage.setItem("atlasTheme", "light"); true`);
await browser.send("Page.reload");
await waitFor("Boolean(window.__atlasView)", 60000);
await sleep(3000);

await step("UI-01", "FR9-01", "Display the interactive map on start-up", "Open the application", "ArcGIS map of Malaysia is displayed with zoom controls",
  async () => {
    const ok = await evaluate("Boolean(document.querySelector('.esri-view-surface canvas')) && Boolean(document.querySelector('.esri-zoom'))");
    return { pass: ok, actual: ok ? `Map canvas and zoom controls shown (basemap: ${await evaluate("window.__atlasView.map.basemap?.title || 'basemap'")})` : "Map not displayed" };
  });

await step("UI-02", "FR5-02, FR5-07, FR12-01", "Send a natural-language question", 'Type "show hotels near KLCC" and press Enter', "Question appears in the chat, a processing notification is shown, then a conversational answer",
  async () => {
    await type('input[aria-label="Geographical question"]', "show hotels near KLCC");
    const sawProcessing = await waitFor("document.body.innerText.includes('AI is thinking')", 5000);
    const answered = await waitFor("document.body.innerText.includes('Within 2.0 km of KLCC')", 60000);
    return { pass: sawProcessing && answered, actual: `${sawProcessing ? '"AI is thinking..." notification shown' : "no processing notification"}; ${answered ? 'answer "Within 2.0 km of KLCC I found … hotels" shown in chat' : "no answer"}` };
  });

await step("UI-03", "FR6-05, FR7-05, FR9-03, FR12-02", "Map updates automatically from the answer", "Wait after the answer arrives", "Tourism map selected automatically, map zooms to KLCC with search circle and markers, 'Dynamic map ready' notification",
  async () => {
    const ready = await waitFor("document.body.innerText.includes('Dynamic map ready')", 20000);
    await sleep(1500);
    const activeTab = await text(".atlas-map-tab.active b");
    const zoom = await evaluate("Math.round(window.__atlasView.zoom)");
    const results = await evaluate("window.__atlasView.map.allLayers.find((layer) => layer.title === 'Query results')?.queryFeatureCount().catch(() => 0)");
    return { pass: ready && activeTab === "Tourism Map" && zoom >= 13 && results > 0, actual: `Active map type: ${activeTab}; zoom level ${zoom}; ${results} result markers; ${ready ? '"Dynamic map ready" notification shown' : "no ready notification"}` };
  });

await step("UI-04", "FR9-02, FR9-04", "Click a result marker", "Turn clustering off, click the first hotel marker", "Marker detail card opens with the place name and details",
  async () => {
    await clickText(".cluster-toggle", "Cluster");
    await sleep(1500);
    const point = await evaluate(`(async () => {
      const view = window.__atlasView;
      const layer = view.map.allLayers.find((item) => item.title === 'Query results');
      const markers = view.graphics.length ? view.graphics.toArray() : [];
      const candidates = [...markers, ...view.allLayerViews.toArray().flatMap((lv) => lv.layer.type === 'graphics' && lv.layer.title === 'Query results' ? lv.layer.graphics.toArray() : [])];
      let geometry = candidates.find((g) => g.geometry?.type === 'point')?.geometry;
      if (!geometry && layer?.queryFeatures) geometry = (await layer.queryFeatures({ where: '1=1', returnGeometry: true, num: 1 })).features[0]?.geometry;
      if (!geometry) return null;
      const screen = view.toScreen(geometry);
      return { x: screen.x, y: screen.y, left: view.container.getBoundingClientRect().left, top: view.container.getBoundingClientRect().top };
    })()`);
    if (!point) return { pass: false, actual: "No marker geometry found" };
    await click(point.left + point.x, point.top + point.y);
    const opened = await waitFor("Boolean(document.querySelector('.marker-detail-card'))", 5000);
    const title = await text(".marker-detail-card strong");
    return { pass: opened, actual: opened ? `Detail card opened for "${title}"` : "No detail card after clicking the marker" };
  });

await step("UI-05", "FR9-05", "Open the knowledge-graph view", 'Click "View full graph"', "Interactive graph of the result entities and relationships opens",
  async () => {
    await evaluate("document.querySelector('.marker-detail-card button')?.click(); true");
    await clickText("button", "View full graph");
    const opened = await waitFor("Boolean(document.querySelector('[aria-label=\"Knowledge graph visualization\"] canvas'))", 10000);
    await sleep(2000);
    const counts = await evaluate("[...document.querySelectorAll('.graph-stat strong, .knowledge-stats strong')].map((item) => item.textContent).join(' / ')");
    return { pass: opened, actual: opened ? `Graph view opened (Cytoscape canvas)${counts ? `; nodes / relationships: ${counts}` : ""}` : "Graph view not shown" };
  });

await step("UI-06", "FR6-01, FR6-02", "Switch the thematic map type", 'Close the graph, click "Physical Map"', "Physical map type becomes active and its description is shown",
  async () => {
    await evaluate("[...document.querySelectorAll('button')].filter((b) => b.textContent.trim() === 'Close' || b.textContent.trim() === '×').forEach((b) => b.click()); true");
    await sleep(500);
    await clickText(".atlas-map-tab", "Physical Map");
    await sleep(2000);
    const banner = await text(".map-definition-banner b");
    const tabs = await evaluate("document.querySelectorAll('.atlas-map-tab').length");
    return { pass: banner.startsWith("Physical Map"), actual: `${tabs} map types available; active banner: "${banner}"` };
  });

await step("UI-07", "FR6-03, FR6-04", "Filter and combine thematic layers", 'Untick one physical layer, then choose a layer from another theme in "Combine a layer from another theme"', "The unticked layer disappears; the layer from the other theme is added to the current map",
  async () => {
    const visibleTitles = "window.__atlasView.map.allLayers.filter((layer) => layer.visible && layer.type === 'map-image').map((layer) => layer.title).toArray()";
    // Reopen the analysis-controls panel if an earlier step closed it.
    await evaluate("document.querySelector('.open-tools-fab')?.click(); true");
    await sleep(800);
    const before = await evaluate(visibleTitles);
    const removed = await evaluate(`(() => {
      const box = document.querySelector('.thematic-layer-list input[type=checkbox]:checked');
      if (!box) return '';
      const title = box.closest('label').querySelector('span').textContent;
      box.click();
      return title;
    })()`);
    await sleep(1500);
    const added = await evaluate(`(() => {
      const select = document.querySelector('select[aria-label="Combine a layer from another theme"]');
      const option = [...select.options].find((item) => item.value);
      if (!option) return '';
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(select, option.value);
      select.dispatchEvent(new Event('change', { bubbles: true }));
      return option.textContent;
    })()`);
    await sleep(2500);
    const after = await evaluate(visibleTitles);
    const pass = Boolean(removed) && Boolean(added) && !after.includes(removed) && after.includes(added);
    return { pass, actual: `Unticked "${removed}" (${before.length} → ${after.length - 1} own layers); combined "${added}" from another theme; visible: ${after.join(", ")}` };
  });

await step("UI-08", "FR10-01, FR10-02, FR10-04", "Start the guided cinematic tour", 'Ask "museums in Melaka", then click Start in Cinematic AI', "Tour plays scene by scene with narration text while the camera moves",
  async () => {
    await type('input[aria-label="Geographical question"]', "museums in Melaka");
    await waitFor("document.body.innerText.includes('museums in Melaka') && document.body.innerText.includes('Dynamic map ready')", 60000);
    await sleep(2500);
    await clickText(".compact-cinematic-actions button", "Start");
    const playing = await waitFor("[...document.querySelectorAll('[role=status]')].some((item) => /Playing · Scene \\d+ of \\d+/.test(item.textContent))", 8000);
    await sleep(6000);
    const status = await evaluate("[...document.querySelectorAll('[role=status]')].map((item) => item.textContent).find((value) => /Scene|Ready/.test(value)) || ''");
    const zoom = await evaluate("Math.round(window.__atlasView.zoom)");
    return { pass: playing, actual: `Status: "${status}"; camera zoom ${zoom}` };
  });

await step("UI-09", "FR10-02", "Stop the guided tour", "Click Stop", "Tour stops and the status shows Stopped",
  async () => {
    await clickText(".compact-cinematic-actions button", "Stop");
    const stopped = await waitFor("[...document.querySelectorAll('[role=status]')].some((item) => item.textContent.startsWith('Stopped'))", 5000);
    return { pass: stopped, actual: stopped ? 'Status shows "Stopped"' : "Tour still playing" };
  });

await step("UI-10", "FR11-01", "Switch to dark mode", 'Click "Dark" in the top bar', "Interface and basemap switch to the dark theme; choice is remembered",
  async () => {
    await clickText(".top-theme-button", "Dark");
    await sleep(2000);
    const dark = await evaluate("document.querySelector('.app').classList.contains('dark')");
    const saved = await evaluate("localStorage.getItem('atlasTheme')");
    return { pass: dark && saved === "dark", actual: `App theme class dark: ${dark}; saved preference: ${saved}` };
  });

await step("UI-11", "FR11-01", "Switch back to light mode", 'Click "Light"', "Interface returns to the light theme",
  async () => {
    await clickText(".top-theme-button", "Light");
    await sleep(1500);
    const light = await evaluate("document.querySelector('.app').classList.contains('light')");
    return { pass: light, actual: `App theme class light: ${light}` };
  });

await step("UI-12", "FR12-01, FR12-03", "View and dismiss notifications", "Open the notification bell, dismiss one notification", "Notification list is shown; the dismissed notification is removed",
  async () => {
    await evaluate("document.querySelector('[aria-label=\"Show notifications\"]').click(); true");
    await sleep(800);
    const before = await evaluate("document.querySelectorAll('.notification-panel [aria-label=\"Dismiss notification\"]').length");
    await evaluate("document.querySelector('.notification-panel [aria-label=\"Dismiss notification\"]')?.click(); true");
    await sleep(800);
    const after = await evaluate("document.querySelectorAll('.notification-panel [aria-label=\"Dismiss notification\"]').length");
    return { pass: before > 0 && after === before - 1, actual: `Notifications with a dismiss button: ${before} → ${after}` };
  });

browser.close();
await fetch(`${API}/api/sessions/${testSession.id}`, { method: "DELETE", headers: BROWSER });

writeFileSync(new URL("ui-results.json", OUT), JSON.stringify({ runAt: new Date().toISOString(), rows }, null, 2));
writeFileSync(new URL("ui-results.md", OUT), `# UI system test run ${new Date().toISOString()}

${rows.filter((row) => row.pass).length}/${rows.length} passed. Headless Chrome 1440 × 900.

| ID | Requirement | Scenario | Steps | Expected | Actual | Result | Screenshot |
|---|---|---|---|---|---|---|---|
${rows.map((r) => `| ${r.id} | ${r.fr} | ${r.scenario} | ${r.steps} | ${r.expected} | ${String(r.actual).replace(/\|/g, "/")} | ${r.pass ? "Pass" : "Fail"} | ${r.screenshot} |`).join("\n")}
`);
