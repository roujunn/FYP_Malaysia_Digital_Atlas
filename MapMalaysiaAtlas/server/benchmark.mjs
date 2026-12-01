// FYP2 evaluation benchmark (NFR-02, NFR-03, NFR-04, NFR-08).
//
// Sends labelled natural-language queries to the running chat API
// (POST /api/chat) one at a time and checks, for each one:
//   intent   - the interpreted intent class matches the label (NFR-04)
//   result   - the answer is correct: right feature type, right place,
//              non-empty results and any expected fact (NFR-03)
//   explain  - the response carries a textual explanation (NFR-08)
//   time     - end-to-end response time in ms (NFR-02, target <= 5000 ms)
//
// Usage (server must be running on :5000):
//   node benchmark.mjs            -> writes ../docs/testing/benchmark-*.{json,csv,md}
//   API_URL=http://host:port node benchmark.mjs
//   RUN_LABEL=run3 node benchmark.mjs   -> run3-benchmark-*.{json,csv,md}
import { writeFileSync, mkdirSync } from "node:fs";
import { FEATURE_KINDS } from "./afed.js";

const API = process.env.API_URL || "http://localhost:5000";
const OUT = new URL("../docs/testing/", import.meta.url);
const PREFIX = process.env.RUN_LABEL ? `${process.env.RUN_LABEL}-` : "";
const PLURAL = Object.fromEntries(FEATURE_KINDS.map((kind) => [kind.key, kind.plural]));

// category = query type from constraint C2 of the requirements.
// intent   = accepted intent classes (planner intents, tool intents, or "clarification").
// target   = expected feature kind key; place = regex the resolved place must match;
// answer   = regex the answer text must match; scope "limitation" = known data limit.
const CASES = [
  // Spatial containment
  { id: "Q01", category: "Spatial (containment)", q: "Show hospitals in Kuantan", intent: ["within"], target: "hospital", place: /kuantan/i },
  { id: "Q02", category: "Spatial (containment)", q: "List rivers in Pahang", intent: ["within"], target: "river", place: /pahang/i },
  { id: "Q03", category: "Spatial (containment)", q: "museums in Melaka", intent: ["within"], target: "museum", place: /melaka|malacca/i },
  { id: "Q04", category: "Spatial (containment)", q: "Which beaches are in Langkawi?", intent: ["within"], target: "beach", place: /langkawi/i },
  { id: "Q05", category: "Spatial (containment)", q: "mosques in Shah Alam", intent: ["within"], target: "mosque", place: /shah alam/i },
  { id: "Q06", category: "Spatial (containment)", q: "sekolah di Kajang", intent: ["within"], target: "school", place: /kajang/i },
  { id: "Q07", category: "Spatial (containment)", q: "universities in Penang", intent: ["within"], target: "university", place: /penang|pinang/i },
  { id: "Q08", category: "Spatial (containment)", q: "heritage sites in George Town", intent: ["within"], target: "heritage", place: /george ?town/i },
  // Filtering / superlative / counting
  { id: "Q09", category: "Filtering", q: "What is the longest river in Pahang?", intent: ["within"], target: "river", place: /pahang/i },
  { id: "Q10", category: "Filtering", q: "highest mountains in Sabah", intent: ["within"], target: "mountain", place: /sabah/i },
  { id: "Q11", category: "Filtering", q: "How many hospitals are there in Johor Bahru?", intent: ["within"], target: "hospital", place: /johor bahru/i, answer: /\d/ },
  { id: "Q12", category: "Filtering", q: "Show only clinics in Seremban", intent: ["within"], target: "clinic", place: /seremban/i },
  { id: "Q13", category: "Filtering", q: "hotels in KL", intent: ["within"], target: "accommodation", place: /kuala lumpur/i },
  // Proximity / radius
  { id: "Q14", category: "Proximity", q: "show hotels near KLCC", intent: ["near_place"], target: "accommodation", place: /klcc/i },
  { id: "Q15", category: "Proximity", q: "restaurants within 500 m of KL Sentral", intent: ["near_place"], target: "food", place: /sentral/i },
  { id: "Q16", category: "Proximity", q: "pharmacies near Ipoh", intent: ["near_place", "within"], target: "pharmacy", place: /ipoh/i },
  { id: "Q17", category: "Proximity", q: "schools within 2 km of Bangsar", intent: ["near_place"], target: "school", place: /bangsar/i },
  { id: "Q18", category: "Proximity", q: "nearest hospital to Genting Highlands", intent: ["near_place"], target: "hospital", place: /genting/i },
  { id: "Q19", category: "Proximity", q: "beaches close to Kuantan", intent: ["near_place"], target: "beach", place: /kuantan/i },
  { id: "Q20", category: "Proximity", q: "hotels near tourist attractions in Melaka", intent: ["near_entity"], target: "accommodation", place: /melaka|malacca/i },
  { id: "Q21", category: "Proximity", q: "hospitl in kuantan", intent: ["within"], target: "hospital", place: /kuantan/i },
  // Accessibility
  { id: "Q22", category: "Accessibility", q: "hospitals near LRT stations in Kuala Lumpur", intent: ["accessibility"], target: "hospital", place: /kuala lumpur/i },
  { id: "Q23", category: "Accessibility", q: "hotels within walking distance of a train station in Kuala Lumpur", intent: ["accessibility"], target: "accommodation", place: /kuala lumpur/i },
  { id: "Q24", category: "Accessibility", q: "schools near bus stops in Petaling Jaya", intent: ["accessibility"], target: "school", place: /petaling/i },
  // Comparison (thematic socio-economic analysis)
  { id: "Q25", category: "Thematic (comparison)", q: "Which districts in Selangor have the fewest hospitals?", intent: ["compare_areas"], target: "hospital", place: /selangor/i },
  { id: "Q26", category: "Thematic (comparison)", q: "Which district in Kedah has the most schools?", intent: ["compare_areas"], target: "school", place: /kedah/i },
  { id: "Q27", category: "Thematic (comparison)", q: "Which state has the highest poverty rate?", intent: ["indicator_ranking"], answer: /poverty/i },
  { id: "Q28", category: "Thematic (comparison)", q: "Which districts in Sabah have the lowest household income?", intent: ["indicator_ranking"], answer: /income/i },
  { id: "Q29", category: "Thematic (comparison)", q: "most densely populated districts in Selangor", intent: ["indicator_ranking"], answer: /densit/i },
  { id: "Q30", category: "Thematic", q: "Show me a tourism map of Penang", intent: ["within"], place: /penang|pinang/i, mapType: "tourism" },
  // Connectivity / procedural spatial
  { id: "Q31", category: "Procedural / connectivity", q: "Show highways connecting Selangor and Kuala Lumpur", intent: ["connect"], target: "road" },
  { id: "Q32", category: "Procedural / connectivity", q: "how do I get from Ipoh to Kuala Lumpur by train", intent: ["connect"], target: "railway" },
  { id: "Q33", category: "Procedural / connectivity", q: "roads connecting Johor and Melaka", intent: ["connect"], target: "road" },
  { id: "Q34", category: "Procedural / connectivity", q: "Which roads link Kuala Lumpur and Putrajaya?", intent: ["connect"], target: "road" },
  // Descriptive
  { id: "Q35", category: "Descriptive", q: "Where is Kuala Terengganu?", intent: ["locate", "administrative_lookup"], answer: /terengganu/i },
  { id: "Q36", category: "Descriptive", q: "What is the population of Kedah", intent: ["administrative_lookup"], answer: /2,237,400|population/i },
  { id: "Q37", category: "Descriptive", q: "Tell me about Kuantan district", intent: ["administrative_lookup", "locate"], answer: /kuantan/i },
  { id: "Q38", category: "Descriptive", q: "Tell me about Penang", intent: ["administrative_lookup", "locate"], answer: /penang|pinang/i },
  // Administrative
  { id: "Q39", category: "Administrative", q: "Which state is Ipoh in?", intent: ["administrative_lookup", "locate"], answer: /perak/i },
  { id: "Q40", category: "Administrative", q: "List the mukims in Hulu Langat", intent: ["mukim_lookup"], answer: /mukim/i },
  { id: "Q41", category: "Administrative", q: "What districts are in Perlis?", intent: ["administrative_lookup", "within"], answer: /perlis/i },
  { id: "Q42", category: "Administrative", q: "Which state does Langkawi belong to?", intent: ["administrative_lookup", "locate"], answer: /kedah/i },
  // Relationship (knowledge graph)
  { id: "Q43", category: "Relationship", q: "Which districts does Sungai Pahang flow through?", intent: ["relationship_lookup"], answer: /temerloh|pekan|maran|jerantut|bera/i },
  { id: "Q44", category: "Relationship", q: "Which rivers pass through Temerloh?", intent: ["relationship_lookup", "within"], answer: /sungai|river/i },
  { id: "Q45", category: "Relationship", q: "What is near Batu Caves?", intent: ["near_place", "relationship_lookup", "locate"], answer: /batu caves/i },
  // Temporal (data has no dates: known limitation, reported separately)
  { id: "Q46", category: "Temporal", q: "museums in Melaka opened before 1900", intent: ["within"], target: "museum", place: /melaka|malacca/i, scope: "limitation", answer: /19\d\d|18\d\d|date|year/i },
  { id: "Q47", category: "Temporal", q: "When was Kuala Lumpur founded?", intent: ["administrative_lookup", "locate", "clarification"], scope: "limitation", answer: /18\d\d/ },
  // Invalid / out-of-scope input (validation)
  { id: "Q48", category: "Invalid / out of scope", q: "write me a poem about cats", intent: ["clarification"], clarify: true },
  { id: "Q49", category: "Invalid / out of scope", q: "what is the weather today", intent: ["clarification"], clarify: true },
  { id: "Q50", category: "Invalid / out of scope", q: "show me", intent: ["clarification"], clarify: true },
  { id: "Q51", category: "Invalid / out of scope", q: "hospitals near me", intent: ["clarification"], clarify: true },
  { id: "Q52", category: "Invalid / out of scope", q: "hotels in Singapore", intent: ["clarification"], clarify: true },
  { id: "Q53", category: "Invalid / out of scope", q: "asdfgh qwerty", intent: ["clarification"], clarify: true },
];

const ops = (reply) => reply?.workflow?.operations || [];

// Normalise what the system did into one intent class.
function observedIntent(body) {
  if (body.clarification) return "clarification";
  const reply = body.reply;
  if (!reply) return "error";
  const step = ops(reply)[0]?.detail || "";
  const planner = step.match(/intent (\w+)/);
  if (planner) return planner[1];
  const queryType = reply.spatialAnalysis?.queryType || "";
  if (/mukim/i.test(reply.title || "") || /hierarchy/i.test(queryType)) return "mukim_lookup";
  if (/indicator|ranking/i.test(queryType) || /DOSM/i.test(reply.summary || "") && /rank/i.test(queryType + (reply.title || ""))) return "indicator_ranking";
  return reply.interpretation?.intent || "unknown";
}

function check(testCase, status, body) {
  const reply = body.reply;
  const intent = observedIntent(body);
  const intentOk = testCase.intent.includes(intent);
  const text = body.clarification || reply?.userFriendlyAnswer || "";
  const step = ops(reply)[0]?.detail || "";
  const reasons = [];
  if (status !== 200) reasons.push(`HTTP ${status}`);
  if (testCase.clarify === true) {
    if (!body.clarification) reasons.push("expected a clarification");
  } else if (testCase.clarify === "either") {
    if (!body.clarification && !(testCase.answer?.test(text))) reasons.push("no clarification or out-of-Malaysia notice");
  } else {
    if (!reply) reasons.push(body.clarification ? "asked for clarification instead of answering" : "no reply");
    else {
      const resultCount = Number(reply.spatialAnalysis?.resultCount) || reply.mapMarkers?.length || reply.relatedPlaces?.length || 0;
      if (!resultCount) reasons.push("no results");
      if (testCase.target && !step.includes(PLURAL[testCase.target])) reasons.push(`target not ${PLURAL[testCase.target]}`);
      if (testCase.place && !testCase.place.test(`${reply.focus} ${step} ${ops(reply)[1]?.detail || ""}`)) reasons.push("wrong place");
      if (testCase.answer && !testCase.answer.test(text)) reasons.push("expected fact missing");
      if (testCase.mapType && reply.recommendedMapType !== testCase.mapType) reasons.push(`map type ${reply.recommendedMapType}`);
    }
  }
  const explanation = Boolean(body.clarification) ||
    Boolean(reply && text.length > 20 && (reply.steps?.length || reply.spatialAnalysis?.explanation));
  const interpreter = /^LLM interpreter/.test(step) ? "LLM" : /^Rule/.test(step) ? "Rules" : body.clarification ? "-" : "Tool";
  return { intent, intentOk, resultOk: reasons.length === 0, reasons: reasons.join("; "), explanation, interpreter, answer: text.replace(/\s+/g, " ").slice(0, 160) };
}

const pct = (n, d) => (d ? `${((100 * n) / d).toFixed(1)}%` : "-");
const avg = (list) => (list.length ? Math.round(list.reduce((a, b) => a + b, 0) / list.length) : 0);
const percentile = (list, p) => [...list].sort((a, b) => a - b)[Math.min(list.length - 1, Math.ceil((p / 100) * list.length) - 1)];

const rows = [];
for (const testCase of CASES) {
  const started = performance.now();
  let status = 0;
  let body = {};
  try {
    const response = await fetch(`${API}/api/chat`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ message: testCase.q }) });
    status = response.status;
    body = await response.json();
  } catch (error) {
    body = { error: error.message };
  }
  const ms = Math.round(performance.now() - started);
  const row = { id: testCase.id, category: testCase.category, query: testCase.q, expected: testCase.intent.join(" / "), scope: testCase.scope || "in-scope", ms, ...check(testCase, status, body) };
  rows.push(row);
  console.log(`${row.id} ${row.intentOk ? "I+" : "I-"} ${row.resultOk ? "R+" : "R-"} ${String(ms).padStart(6)} ms  ${row.intent.padEnd(18)} ${testCase.q}${row.reasons ? `  <- ${row.reasons}` : ""}`);
}

function summarise(list) {
  const times = list.map((row) => row.ms);
  return {
    queries: list.length,
    intentCorrect: list.filter((row) => row.intentOk).length,
    resultCorrect: list.filter((row) => row.resultOk).length,
    explained: list.filter((row) => row.explanation).length,
    within5s: times.filter((ms) => ms <= 5000).length,
    avgMs: avg(times),
    medianMs: percentile(times, 50),
    p90Ms: percentile(times, 90),
    maxMs: Math.max(...times),
  };
}
const inScope = rows.filter((row) => row.scope === "in-scope");
const summary = { runAt: new Date().toISOString(), api: API, inScope: summarise(inScope), all: summarise(rows) };
const categories = [...new Set(rows.map((row) => row.category))].map((category) => ({ category, ...summarise(rows.filter((row) => row.category === category)) }));

mkdirSync(OUT, { recursive: true });
writeFileSync(new URL(`${PREFIX}benchmark-results.json`, OUT), JSON.stringify({ summary, categories, rows }, null, 2));
const csvCell = (value) => `"${String(value).replace(/"/g, '""')}"`;
const columns = ["id", "category", "query", "expected", "intent", "intentOk", "resultOk", "explanation", "ms", "interpreter", "scope", "reasons", "answer"];
writeFileSync(new URL(`${PREFIX}benchmark-results.csv`, OUT), [columns.join(","), ...rows.map((row) => columns.map((column) => csvCell(row[column])).join(","))].join("\n"));

const line = (s) => `| ${s.queries} | ${s.intentCorrect}/${s.queries} (${pct(s.intentCorrect, s.queries)}) | ${s.resultCorrect}/${s.queries} (${pct(s.resultCorrect, s.queries)}) | ${s.explained}/${s.queries} (${pct(s.explained, s.queries)}) | ${(s.avgMs / 1000).toFixed(2)} s | ${(s.medianMs / 1000).toFixed(2)} s | ${(s.p90Ms / 1000).toFixed(2)} s | ${s.within5s}/${s.queries} (${pct(s.within5s, s.queries)}) |`;
const head = "| Queries | Intent correct | Result correct | Explanation | Mean time | Median | 90th pct | ≤ 5 s |\n|---|---|---|---|---|---|---|---|";
writeFileSync(new URL(`${PREFIX}benchmark-summary.md`, OUT), `# Benchmark run ${summary.runAt}

## In-scope queries
${head}
${line(summary.inScope)}

## All queries (including temporal limitation cases)
${head}
${line(summary.all)}

## By category
| Category | Queries | Intent correct | Result correct | Mean time |
|---|---|---|---|---|
${categories.map((c) => `| ${c.category} | ${c.queries} | ${c.intentCorrect}/${c.queries} | ${c.resultCorrect}/${c.queries} | ${(c.avgMs / 1000).toFixed(2)} s |`).join("\n")}

## Per query
| ID | Category | Query | Expected intent | Observed | Intent | Result | Time (s) | Notes |
|---|---|---|---|---|---|---|---|---|
${rows.map((r) => `| ${r.id} | ${r.category} | ${r.query} | ${r.expected} | ${r.intent} | ${r.intentOk ? "Pass" : "Fail"} | ${r.resultOk ? "Pass" : "Fail"} | ${(r.ms / 1000).toFixed(2)} | ${r.reasons || ""} |`).join("\n")}
`);
console.log("\nIn scope:", summary.inScope, "\nAll:", summary.all);
