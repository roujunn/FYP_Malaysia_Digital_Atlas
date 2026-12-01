// Offline tests for: area comparison and connectivity workflows (report
// examples), LLM interpretation with validation and fallback, and the
// correction loop (feature-type rules, ratings, statistics).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setFetchImplementation, LAYERS, GAZETTEER_URL } from "./afed.js";
import { interpretGoal, runAtlasPlanner } from "./planner.js";
import { createLlmInterpreter, toGoal } from "./llm-interpreter.js";
import { createCorrectionStore, createRatingStore } from "./corrections.js";
import { pointInRings, pointToPathsMeters } from "./geo.js";

// --- synthetic geography: two adjacent states split into four districts ----
const square = (x1, y1, x2, y2) => [[[x1, y1], [x1, y2], [x2, y2], [x2, y1], [x1, y1]]];
const STATES = { WESTLAND: square(102, 3, 102.5, 4), EASTLAND: square(102.5, 3, 103, 4) };
const DISTRICTS = [
  { name: "Daerah Satu", rings: square(102, 3, 102.5, 3.5) },
  { name: "Daerah Dua", rings: square(102, 3.5, 102.5, 4) },
  { name: "Daerah Tiga", rings: square(102.5, 3, 103, 3.5) },
  { name: "Daerah Empat", rings: square(102.5, 3.5, 103, 4) },
];
const HOSPITALS = [[102.2, 3.2], [102.3, 3.3], [102.7, 3.2]]; // none in Dua or Empat
const ROADS = [
  { name: "Lebuhraya Sempadan", paths: [[[102.3, 3.6], [102.7, 3.6]]] }, // crosses the shared border
  { name: "Jalan Dalam", paths: [[[102.1, 3.1], [102.2, 3.1]]] }, // stays inside Westland
];

const respond = (json) => ({ ok: true, status: 200, json: async () => json });
const segments = (paths) => paths.flatMap((path) => path.slice(1).map((end, i) => [path[i], end]));
const orientation = (a, b, c) => Math.sign((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]));
function linesCross(pathsA, pathsB) {
  return segments(pathsA).some(([p1, p2]) => segments(pathsB).some(([q1, q2]) =>
    orientation(p1, p2, q1) !== orientation(p1, p2, q2) && orientation(q1, q2, p1) !== orientation(q1, q2, p2)));
}
function matchesFilter(params, point, paths) {
  if (!params.geometry) return true;
  const geometry = params.geometry.startsWith("{") ? JSON.parse(params.geometry) : null;
  const vertices = paths ? paths.flat() : [point];
  if (params.geometryType === "esriGeometryPolygon") return vertices.some((vertex) => pointInRings(vertex, geometry.rings));
  if (params.geometryType === "esriGeometryPolyline") {
    if (!paths) return pointToPathsMeters(point, geometry.paths) < 500;
    return linesCross(geometry.paths, paths);
  }
  return true;
}

function fakeArcgis(url, init) {
  const params = Object.fromEntries(new URLSearchParams(init.body));
  const layerId = Number(url.match(/\/(\d+)\/query$/)[1]);
  const where = params.where || "";
  const countOnly = params.returnCountOnly === "true";
  const finish = (features) => respond(countOnly ? { count: features.length } : { features });
  if (url.startsWith(GAZETTEER_URL)) return finish([]);
  if (layerId === LAYERS.admin) {
    const named = where.match(/UPPER\(name\) = '([^']+)'/);
    if (named && STATES[named[1]]) {
      return finish([{ attributes: { name: named[1][0] + named[1].slice(1).toLowerCase(), fclass: "admin_level4", osm_id: named[1] }, geometry: { rings: STATES[named[1]] } }]);
    }
    const byId = where.match(/osm_id = '([^']+)'/);
    if (byId && STATES[byId[1]]) return finish([{ attributes: { name: byId[1], fclass: "admin_level4" }, geometry: { rings: STATES[byId[1]] } }]);
    if (where.includes("admin_level5','admin_level6'")) {
      return finish(DISTRICTS.filter((d) => matchesFilter(params, null, d.rings)).map((d) => ({ attributes: { name: d.name, fclass: "admin_level6", osm_id: d.name }, geometry: { rings: d.rings } })));
    }
    if (where === "fclass = 'admin_level4'") {
      return finish(Object.entries(STATES).map(([name, rings]) => ({ attributes: { name, fclass: "admin_level4", osm_id: name }, geometry: { rings } })));
    }
    return finish([]);
  }
  if (layerId === LAYERS.pois && /hospital/.test(where) && !/UPPER/.test(where)) {
    return finish(HOSPITALS.filter((point) => matchesFilter(params, point)).map(([x, y]) => ({ attributes: { name: "Hospital", fclass: "hospital" }, geometry: { x, y } })));
  }
  if (layerId === LAYERS.roads && !/UPPER/.test(where)) {
    return finish(ROADS.filter((road) => matchesFilter(params, null, road.paths)).map((road) => ({ attributes: { name: road.name, fclass: "primary" }, geometry: { paths: road.paths } })));
  }
  return finish([]);
}

test.beforeEach(() => setFetchImplementation(async (url, init) => fakeArcgis(url, init)));

test("report example: which districts have poor hospital access", async () => {
  const { reply } = await runAtlasPlanner("Which districts have poor hospital access?");
  assert.equal(reply.spatialAnalysis.queryType, "Area comparison (containment + proximity)");
  // Districts with no hospital come first.
  assert.deepEqual(reply.relatedPlaces.slice(0, 2).map((item) => item.name).sort(), ["Daerah Dua", "Daerah Empat"]);
  assert.match(reply.relatedPlaces.at(-1).note, /^2 hospitals/);
  assert.match(reply.userFriendlyAnswer, /number of mapped hospitals/);
  assert.ok(reply.mapConfiguration.highlightAreas.length >= 2);
  assert.ok(reply.workflow.operations.some((operation) => operation.id === "count-per-area"));
});

test("area comparison ranks by facilities per 100,000 people when population is known", async () => {
  const population = { "Daerah Satu": 10000000, "Daerah Dua": 50000, "Daerah Tiga": 1000, "Daerah Empat": 200000 };
  const profileFor = (name) => (population[name] ? { population: String(population[name]) } : null);
  const { reply } = await runAtlasPlanner("Which districts have poor hospital access?", { profileFor });
  // 0 hospitals (more people first), then 2 hospitals for 10 million, then 1 for 1,000.
  assert.deepEqual(reply.relatedPlaces.map((item) => item.name), ["Daerah Empat", "Daerah Dua", "Daerah Satu", "Daerah Tiga"]);
  assert.match(reply.relatedPlaces[2].note, /population 10,000,000, 0\.0 per 100,000 people/);
  assert.match(reply.userFriendlyAnswer, /per 100,000 people \(population from DOSM\)/);
});

test("report example: highways connecting two adjacent areas", async () => {
  const { reply } = await runAtlasPlanner("Show highways connecting Westland and Eastland");
  assert.deepEqual(reply.relatedPlaces.map((item) => item.name), ["Lebuhraya Sempadan"], "only the road crossing the shared border");
  assert.match(reply.userFriendlyAnswer, /share a boundary/);
  assert.equal(reply.mapConfiguration.highlightAreas.length, 2);
  assert.equal(reply.mapConfiguration.highlightLines[0].name, "Lebuhraya Sempadan");
  assert.ok(reply.graph.some((edge) => edge[1] === "CONNECTED_BY Lebuhraya Sempadan"));
});

// --- LLM interpretation -----------------------------------------------------
test("LLM output is validated against the feature vocabulary", () => {
  const goal = toGoal({ intent: "accessibility", targets: ["accommodation"], reference: "rail_station", places: ["Bukit Bintang"], radius_m: 500, superlative: null, count_only: false, compare_level: null, order: null, clarification: null });
  assert.equal(goal.intent, "accessibility");
  assert.deepEqual(goal.accessibility, { mode: "rail", radius: 500 });
  assert.equal(goal.placeText, "Bukit Bintang");
  // Unknown or incomplete structures are rejected so the rules take over.
  assert.equal(toGoal({ intent: "within", targets: [], places: ["Pahang"] }), null);
  assert.equal(toGoal({ intent: "connect", targets: ["road"], places: ["Selangor"] }), null);
  assert.equal(toGoal({ intent: "made_up" }), null);
  assert.deepEqual(toGoal({ intent: "unclear", clarification: "Which state do you mean?" }), { clarification: "Which state do you mean?" });
});

test("LLM interpreter sends a strict schema and parses the response", async () => {
  let request;
  const client = { responses: { create: async (body) => { request = body; return { output_text: JSON.stringify({ intent: "compare_areas", targets: ["hospital"], reference: null, places: [], radius_m: null, superlative: null, count_only: false, compare_level: "district", order: "asc", clarification: null }) }; } } };
  const interpret = createLlmInterpreter({ client, model: "test-model" });
  const goal = await interpret("Which districts lack hospitals?", { extraKeywords: [{ keyword: "surau", kindKey: "mosque" }] });
  assert.equal(request.text.format.strict, true);
  assert.match(request.input[0].content, /"surau" means mosque/, "approved corrections are part of the prompt");
  assert.equal(goal.intent, "compare_areas");
  assert.equal(goal.compareLevel, "district");
  const slow = createLlmInterpreter({ client: { responses: { create: () => new Promise(() => {}) } }, model: "m", timeoutMs: 20 });
  await assert.rejects(() => slow("rivers in Pahang"), /timed out/);

  // No credits / bad key: fail once, then pause instead of waiting on every question.
  let calls = 0;
  const broke = createLlmInterpreter({ client: { responses: { create: async () => { calls += 1; throw Object.assign(new Error("no credits"), { status: 429, code: "credit_balance_exhausted" }); } } }, model: "m" });
  await assert.rejects(() => broke("rivers in Pahang"), /no credits/);
  await assert.rejects(() => broke("rivers in Pahang"), /paused/);
  assert.equal(calls, 1);
});

test("Claude provider sends structured-output request and validates the reply", async () => {
  let request;
  const reply = { intent: "connect", targets: ["railway"], reference: null, places: ["Johor", "Negeri Sembilan"], radius_m: null, superlative: null, count_only: false, compare_level: null, order: null, clarification: null };
  const client = { messages: { create: async (body) => { request = body; return { stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify(reply) }] }; } } };
  const interpret = createLlmInterpreter({ client, provider: "anthropic", model: "claude-haiku-5-5" });
  const goal = await interpret("Which railway links Johor and Negeri Sembilan?");
  assert.equal(request.model, "claude-haiku-5-5");
  assert.equal(request.output_config.format.type, "json_schema");
  assert.equal(request.messages.at(-1).role, "user", "no assistant prefill");
  assert.equal(goal.intent, "connect");
  assert.equal(goal.targets[0].key, "railway");

  const refusing = createLlmInterpreter({ client: { messages: { create: async () => ({ stop_reason: "refusal", content: [] }) } }, provider: "anthropic", model: "m" });
  await assert.rejects(() => refusing("rivers in Pahang"), /refused/);

  let calls = 0;
  const broke = createLlmInterpreter({ client: { messages: { create: async () => { calls += 1; throw Object.assign(new Error("credit balance too low"), { status: 402, type: "billing_error" }); } } }, provider: "anthropic", model: "m" });
  await assert.rejects(() => broke("rivers in Pahang"), /credit/);
  await assert.rejects(() => broke("rivers in Pahang"), /paused after an earlier error: 402 billing_error/);
  const unpaid = createLlmInterpreter({ client: { messages: { create: async () => { calls += 1; throw Object.assign(new Error("rate limited"), { status: 429 }); } } }, provider: "anthropic", model: "m" });
  await assert.rejects(() => unpaid("rivers in Pahang"), /rate limited/);
  await assert.rejects(() => unpaid("rivers in Pahang"), /paused/);
  assert.equal(calls, 2);
});

test("rule fallback understands common Malay phrasing", () => {
  const goal = interpretGoal("Mana sungai paling panjang di Pahang?");
  assert.equal(goal.targets[0].key, "river");
  assert.equal(goal.placeText, "Pahang");
  assert.equal(goal.superlative, "longest");
});

test("planner accepts a goal produced by the LLM", async () => {
  const goal = toGoal({ intent: "compare_areas", targets: ["hospital"], reference: null, places: [], radius_m: null, superlative: null, count_only: false, compare_level: "district", order: "asc", clarification: null });
  const { reply } = await runAtlasPlanner("Mana daerah yang kurang hospital?", { goal, goalSource: "LLM interpreter (test)" });
  assert.match(reply.workflow.operations[0].detail, /^LLM interpreter \(test\)/);
  assert.equal(reply.relatedPlaces.length, 4);
});

// --- correction loop --------------------------------------------------------
test("approved feature-type rules teach the interpreter new words", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "atlas-loop-"));
  const store = createCorrectionStore(path.join(dir, "corrections.json"), { kinds: { mosque: "mosques", school: "schools" } });
  const session = { id: "s1", messages: [{ id: "q", role: "user", text: "surau in Kuantan" }, { id: "a", role: "ai", text: "I could not find..." }] };
  assert.equal(interpretGoal("surau in Kuantan").targets[0]?.key, "mosque", "built-in keyword");
  assert.equal(interpretGoal("madrasah in Kuantan").targets.length, 0, "unknown word before the rule");

  session.messages[0].text = "madrasah in Kuantan";
  const report = store.submit({ messageId: "a", category: "category", problem: "madrasah not understood", suggestedCorrection: "madrasah = school", evidence: "OSM tags madrasah as school" }, session);
  assert.throws(() => store.review(report.id, { status: "approved", reason: "ok", keyword: "madrasah", kindKey: "unknown" }), /feature category/);
  assert.throws(() => store.review(report.id, { status: "approved", reason: "ok", keyword: "pondok", kindKey: "school" }), /must occur/);
  store.review(report.id, { status: "approved", reason: "Verified against OSM tagging", keyword: "madrasah", kindKey: "school" });

  const learned = store.learnedKeywords();
  assert.deepEqual(learned.map(({ keyword, kindKey }) => ({ keyword, kindKey })), [{ keyword: "madrasah", kindKey: "school" }]);
  assert.equal(interpretGoal("madrasah in Kuantan", { extraKeywords: learned }).targets[0]?.key, "school");
  assert.equal(store.apply("madrasah in Kuantan", []).applied.length, 0, "category rules never rewrite the question");

  const ratings = createRatingStore(path.join(dir, "ratings.json"));
  ratings.rate({ messageId: "a", rating: "bad" }, session);
  ratings.rate({ messageId: "a", rating: "good" }, session); // latest rating wins
  ratings.rate({ messageId: "a", rating: "none" }, session); // thumbs-up withdrawn
  assert.equal(ratings.list().length, 0);
  ratings.rate({ messageId: "a", rating: "good" }, session);
  const stats = store.stats(ratings.list());
  assert.deepEqual(stats.ratings, { good: 1, bad: 0 });
  assert.equal(stats.activeRules.category, 1);
  assert.equal(stats.byCategory.category.approved, 1);

  store.review(report.id, { status: "disabled", reason: "Superseded" });
  assert.equal(store.learnedKeywords().length, 0, "disabled rules stop applying");
});

test("search radius boundary values are validated the same way by both interpreters", () => {
  const llmRadius = (radius_m) => toGoal({ intent: "near_place", targets: ["hospital"], places: ["Kuantan"], radius_m })?.radius ?? null;
  const ruleRadius = (text) => interpretGoal(`hospitals within ${text} of Kuantan`).radius;
  // Below the lower bound, on it, on the upper bound, just above it.
  assert.deepEqual([-1, 0, 1, 100000, 100001].map(llmRadius), [null, null, 1, 100000, null]);
  assert.deepEqual(["0 m", "1 m", "100 km", "100.001 km", "500 km"].map(ruleRadius), [null, 1, 100000, null, null]);
});

test("LLM places that mean the user's own location are dropped", () => {
  for (const place of ["me", "here", "my location", "Me"]) {
    const goal = toGoal({ intent: "near_place", targets: ["hospital"], places: [place] });
    assert.equal(goal.placeText, "", `"${place}" is not a place`);
  }
  assert.equal(toGoal({ intent: "near_place", targets: ["hospital"], places: ["Mersing"] }).placeText, "Mersing");
});
