// FYP2 integration checks. Starts the API with one dependency changed at a time
// (LLM, Neo4j, AFED ArcGIS services) and checks that the modules still work
// together and fall back as designed. Uses temporary session/correction
// stores, so real chat history is not touched.
//   node integration-check.mjs   -> ../docs/testing/integration-results.{json,md}
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const OUT = new URL("../docs/testing/", import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));

async function startServer(overrides) {
  const directory = mkdtempSync(path.join(tmpdir(), "atlas-int-"));
  const child = spawn(process.execPath, ["index.js"], {
    cwd: here,
    windowsHide: true,
    env: {
      ...process.env,
      PORT: "0",
      SESSION_STORE_PATH: path.join(directory, "sessions.json"),
      CORRECTION_STORE_PATH: path.join(directory, "corrections.json"),
      RATING_STORE_PATH: path.join(directory, "ratings.json"),
      ...overrides,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  const base = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`startup timed out: ${output}`)), 90000);
    child.stdout.on("data", (chunk) => {
      output += chunk;
      const match = output.match(/Server running on port (\d+)/);
      if (match) {
        clearTimeout(timer);
        resolve(`http://127.0.0.1:${match[1]}`);
      }
    });
    child.stderr.on("data", (chunk) => { output += chunk; });
  });
  return { base, stop: () => child.kill(), log: () => output };
}

// Anonymous browser ID: sessions are private to the browser that created them.
const BROWSER = { "X-Atlas-Client": "integration-check-browser-01" };
const ask = async (base, message, sessionId) => {
  const started = performance.now();
  const response = await fetch(`${base}/api/chat`, { method: "POST", headers: { "content-type": "application/json", ...BROWSER }, body: JSON.stringify({ message, sessionId }) });
  const body = await response.json();
  return { status: response.status, body, ms: Math.round(performance.now() - started) };
};
const firstStep = (reply) => reply?.workflow?.operations?.[0]?.detail || reply?.steps?.[0] || "";
const trace = (reply) => (reply?.mcpReadyToolTrace || []).map((t) => `${t.tool}:${t.status}`).join(", ");

const SCENARIOS = [
  {
    id: "INT-01",
    name: "Chat → LLM interpreter → planner → AFED services → knowledge graph → map configuration → cinematic guide",
    env: {},
    query: "show hotels near KLCC",
    expected: "Claude interprets the goal; AFED returns hotels; graph relationships attached; map configuration and tour scenes generated",
    check: (reply) => /^LLM interpreter/.test(firstStep(reply)) && reply.mapMarkers?.length > 0 && reply.graph?.length > 0 && reply.mapConfiguration?.searchRadius && reply.cinematic?.scenes?.length > 0,
    actual: (reply) => `${firstStep(reply).split(":")[0]}; ${reply.mapMarkers?.length} markers; ${reply.graph?.length} graph edges (${reply.dataSources?.join(" + ")}); ${reply.cinematic?.scenes?.length} tour scenes; map type ${reply.recommendedMapType}`,
  },
  {
    id: "INT-02",
    name: "LLM interpreter switched off → rule-based interpreter",
    env: { USE_LLM_INTERPRETER: "false" },
    query: "show hotels near KLCC",
    expected: "Rule-based interpreter used; same intent and results returned",
    check: (reply) => /^Rule-based interpreter/.test(firstStep(reply)) && /near_place/.test(firstStep(reply)) && reply.mapMarkers?.length > 0,
    actual: (reply) => `${firstStep(reply).slice(0, 90)}; ${reply.mapMarkers?.length} markers`,
  },
  {
    id: "INT-03",
    name: "LLM API key invalid (provider error) → automatic fallback to rules",
    env: { ANTHROPIC_API_KEY: "invalid-key-for-testing" },
    query: "List rivers in Pahang",
    expected: "LLM call fails; question still answered by the rule-based interpreter; failure recorded in the tool trace",
    check: (reply) => /^Rule-based interpreter/.test(firstStep(reply)) && reply.mapMarkers?.length > 0 && /llm_interpreter:failed/.test(trace(reply)),
    actual: (reply) => `${firstStep(reply).slice(0, 80)}; trace: ${trace(reply).split(", ")[0]}; ${reply.mapMarkers?.length} markers`,
  },
  {
    id: "INT-04",
    name: "Neo4j unreachable → knowledge graph from CSV export",
    env: { NEO4J_URI: "bolt://127.0.0.1:7999" },
    query: "show hotels near KLCC",
    expected: "Graph relationships still attached, source reported as the CSV export",
    check: (reply) => reply.graph?.length > 0 && (reply.dataSources || []).some((s) => /CSV/.test(s)),
    actual: (reply) => `${reply.graph?.length} graph edges; sources: ${(reply.dataSources || []).join(" + ")}`,
  },
  {
    id: "INT-05",
    name: "AFED ArcGIS services switched off → local Malaysia Digital Atlas exports",
    env: { AFED_ENABLED: "false" },
    query: "hotels in Kuala Lumpur",
    expected: "Answer built from the local CSV/Neo4j exports instead of the AFED services",
    check: (reply) => reply.mapMarkers?.length > 0 && !/AFED/.test(reply.summary || ""),
    actual: (reply) => `${reply.mapMarkers?.length} markers; ${String(reply.summary).split("Source: ")[1] || reply.summary}`,
  },
];

const rows = [];
for (const scenario of SCENARIOS) {
  const server = await startServer(scenario.env);
  try {
    const result = await ask(server.base, scenario.query);
    const reply = result.body.reply;
    const pass = result.status === 200 && Boolean(reply) && scenario.check(reply);
    const row = { id: scenario.id, name: scenario.name, change: Object.keys(scenario.env).length ? Object.entries(scenario.env).map(([k, v]) => `${k}=${k.includes("KEY") ? "(invalid)" : v}`).join(", ") : "none (all services up)", query: scenario.query, expected: scenario.expected, actual: reply ? scenario.actual(reply) : `HTTP ${result.status}: ${JSON.stringify(result.body).slice(0, 120)}`, ms: result.ms, pass };
    rows.push(row);
    console.log(`${pass ? "PASS" : "FAIL"} ${row.id} ${row.ms} ms  ${row.actual}`);
  } finally {
    server.stop();
  }
}

// INT-06: session store ↔ chat ↔ map result (reopen restores the answer and map).
{
  const server = await startServer({});
  try {
    const session = (await (await fetch(`${server.base}/api/sessions`, { method: "POST", headers: BROWSER })).json()).session;
    const result = await ask(server.base, "museums in Melaka", session.id);
    const reopened = (await (await fetch(`${server.base}/api/sessions/${session.id}`, { headers: BROWSER })).json()).session;
    const saved = reopened.messages.find((message) => message.role === "ai");
    const pass = result.status === 200 && reopened.messages.length === 2 && saved?.result?.mapMarkers?.length > 0;
    rows.push({ id: "INT-06", name: "Chat ↔ session store ↔ map: reopening a chat restores the answer and its map result", change: "none", query: "museums in Melaka", expected: "Session holds the question and the answer with its map markers", actual: `${reopened.messages.length} messages saved; restored answer has ${saved?.result?.mapMarkers?.length || 0} markers`, ms: result.ms, pass });
    console.log(`${pass ? "PASS" : "FAIL"} INT-06`);
  } finally {
    server.stop();
  }
}

mkdirSync(OUT, { recursive: true });
writeFileSync(new URL("integration-results.json", OUT), JSON.stringify({ runAt: new Date().toISOString(), rows }, null, 2));
writeFileSync(new URL("integration-results.md", OUT), `# Integration run ${new Date().toISOString()}

${rows.filter((row) => row.pass).length}/${rows.length} passed.

| ID | Integration | Configuration change | Query | Expected | Actual | Time (s) | Result |
|---|---|---|---|---|---|---|---|
${rows.map((r) => `| ${r.id} | ${r.name} | ${r.change} | ${r.query} | ${r.expected} | ${r.actual.replace(/\|/g, "/")} | ${(r.ms / 1000).toFixed(2)} | ${r.pass ? "Pass" : "Fail"} |`).join("\n")}
`);
