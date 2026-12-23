// Module 7 extension: open questions that no planner template covers.
//
// The template workflows (planner.js) answer the supported question types.
// When a question needs a combination of lookups they do not express ("Does
// Petaling or Klang have more hotels?", "How far is KLCC from KL Sentral?",
// "How many rooms does Hotel Maya have?"), this agent lets the LLM choose data
// tools, runs them on the same AFED services, knowledge graph and DOSM
// profiles, and asks the LLM to answer from the tool results only.
//
// Safeguards:
//   - The LLM never sees anything except the question and the tool results.
//   - Every number in the final answer must appear in the tool results (or the
//     question); otherwise the LLM gets one chance to correct it, and if it
//     still fails the agent gives up and the normal clarification is returned.
//   - Limited turns and an overall time budget.
import { FEATURE_KINDS, FEATURE_KIND_INDEX, MALAYSIA_BOUNDS, resolvePlace } from "./afed.js";
import { boundsOf, expandBounds, formatDistance, haversineMeters } from "./geo.js";
import { createTrace, finishReply } from "./planner.js";

const MAX_TURNS = 6;
const TIME_BUDGET_MS = 40000;
const CALL_TIMEOUT_MS = 20000;
const MAX_RESULTS = 15;

const KIND_KEYS = FEATURE_KINDS.map((kind) => kind.key);

const TOOLS = [
  {
    name: "search_features",
    description:
      "Find mapped features of one category inside a Malaysian place (state, district, town, area) or within a radius of a place or landmark, from the AFED OpenStreetMap service. Returns the total count and up to 15 named results with distances and knowledge-graph attributes (stars, rooms, ratings) where available.",
    input_schema: {
      type: "object",
      properties: {
        category: { type: "string", enum: KIND_KEYS, description: "Feature category." },
        place: { type: "string", description: "Malaysian place or landmark name, e.g. Petaling, Kuala Lumpur, KLCC." },
        radius_m: { type: "integer", description: "Search radius in metres around the place. Omit to search inside the place boundary." },
      },
      required: ["category", "place"],
    },
  },
  {
    name: "rank_areas",
    description:
      "Count one feature category in every district or state (optionally only those inside one state) and return each area's count, DOSM population and count per 100,000 people. Use for 'which district/state has the most/fewest X' or comparing counts between areas.",
    input_schema: {
      type: "object",
      properties: {
        category: { type: "string", enum: KIND_KEYS },
        level: { type: "string", enum: ["district", "state"] },
        within: { type: "string", description: "Optional state name to limit the districts, e.g. Selangor." },
      },
      required: ["category", "level"],
    },
  },
  {
    name: "place_details",
    description:
      "Look up one named place (hotel, attraction, natural feature, station, town) in the Sub-project 1 knowledge graph: type, district, state, coordinates, attributes (stars, rooms, ratings, opening details if recorded) and its relationships (nearby features with distances).",
    input_schema: {
      type: "object",
      properties: { name: { type: "string" } },
      required: ["name"],
    },
  },
  {
    name: "area_profile",
    description: "DOSM socio-economic profile of a district or state: population, area, density, median household income, poverty rate, Gini.",
    input_schema: {
      type: "object",
      properties: {
        name: { type: "string" },
        level: { type: "string", enum: ["district", "state"] },
      },
      required: ["name"],
    },
  },
  {
    name: "distance_between",
    description: "Straight-line distance between two named Malaysian places (not a travel route). Areas are measured from their centre point.",
    input_schema: {
      type: "object",
      properties: { from: { type: "string" }, to: { type: "string" } },
      required: ["from", "to"],
    },
  },
];

const SYSTEM = `You answer questions about Malaysian geography for the Malaysia Digital Atlas, using only the data tools provided.

Rules:
- Get facts by calling tools. Make independent calls together, and only the calls you need.
- Use only facts from the tool results. Do not use outside knowledge for any fact, number or name. You may use general knowledge only to decide which place or category to look up.
- Copy numbers exactly as they appear in the tool results. Do not calculate new numbers (no sums, differences, averages or percentages).
- If the tools cannot answer (for example prices, opening hours, safety, history, opinions, events), say so plainly in one sentence and say what the data can show instead.
- If the question needs a place the user did not give (for example "near me"), ask which place they mean.
- Distances are straight-line, not travel routes; say so when you give one. Counts cover mapped OpenStreetMap features only.
- Write data field names as plain words ("per 100,000 people", not "per_100000_people").
- Write for an ordinary user: do not mention internal sources or record types ("knowledge graph", "Sub-project 1", "DOSM profile entry", "CityTown") and do not say which record lacked a field; just give the answer.
- Reply in English, 2 to 5 short sentences of plain text, no markdown. Start with the direct answer, then the main supporting figures. The app lists the data sources separately, so do not name them in the answer.

Feature categories: ${FEATURE_KINDS.map((kind) => `${kind.key} (${kind.plural})`).join(", ")}.`;

// Numbers in a text, without thousands separators ("1,234" -> 1234).
function numbersIn(text) {
  return (String(text).match(/\d[\d,]*(?:\.\d+)?/g) || []).map((value) => Number(value.replace(/,/g, ""))).filter(Number.isFinite);
}

// Numbers in the answer that appear neither in the tool results nor in the
// question. Small integers (list positions, "two hotels") are allowed.
export function unsupportedNumbers(answer, evidenceText, question = "") {
  const allowed = new Set([...numbersIn(evidenceText), ...numbersIn(question)]);
  return [...new Set(numbersIn(answer))].filter((value) => !(Number.isInteger(value) && value <= 10) && !allowed.has(value));
}

const clean = (object) => Object.fromEntries(Object.entries(object || {}).filter(([, value]) => value !== null && value !== undefined && value !== ""));

export function createDataAgent({ client, model, runPlanner, findEntity, profileFor }) {
  if (!client) return null;

  return async function answerOpenQuestion(question) {
    const started = Date.now();
    const trace = createTrace();
    const evidence = [];
    const markers = new Map();
    const kinds = new Map();
    const sources = new Set();
    const graph = [];

    const addMarker = (marker) => {
      if (marker?.label && Number.isFinite(marker.latitude) && Number.isFinite(marker.longitude) && !markers.has(marker.label) && markers.size < 30) markers.set(marker.label, marker);
    };

    const tools = {
      async search_features({ category, place, radius_m }) {
        const kind = FEATURE_KIND_INDEX[category];
        if (!kind) return { error: `Unknown category ${category}.` };
        kinds.set(kind.key, kind);
        const radius = Number.isFinite(radius_m) && radius_m > 0 ? Math.min(radius_m, 50000) : null;
        const goal = {
          intent: radius ? "near_place" : "within", targets: [kind], reference: null, accessibility: null,
          placeText: String(place), radius, superlative: null, countOnly: false, keywords: [],
        };
        const result = await runPlanner(`${kind.plural} ${radius ? "near" : "in"} ${place}`, goal);
        const reply = result?.reply;
        if (!reply) return { error: `No ${kind.plural} search could be run for "${place}".` };
        sources.add("AFED OSM MapServer");
        (reply.dataSources || []).forEach((source) => sources.add(source));
        (reply.mapMarkers || []).slice(0, MAX_RESULTS).forEach(addMarker);
        const analysis = reply.spatialAnalysis || {};
        (analysis.results || []).slice(0, 8).forEach((item) => graph.push([item.name, radius ? `NEAR (${item.distance || ""})`.replace(" ()", "") : "LOCATED_IN", analysis.center || place]));
        return clean({
          place: analysis.center,
          search: analysis.rule,
          total_found: analysis.resultCount,
          results: (analysis.results || []).slice(0, MAX_RESULTS).map((item) => clean({ name: item.name, type: item.type, distance: item.distance, details: item.note })),
          summary: String(reply.answer || "").slice(0, 700),
        });
      },

      async rank_areas({ category, level, within }) {
        const kind = FEATURE_KIND_INDEX[category];
        if (!kind || !["district", "state"].includes(level)) return { error: "Unknown category or level." };
        kinds.set(kind.key, kind);
        const goal = {
          intent: "compare_areas", targets: [kind], reference: null, accessibility: null,
          compareLevel: level, order: "desc", placeText: within ? String(within) : "", radius: null, superlative: null, countOnly: false, keywords: [],
        };
        const result = await runPlanner(`${level}s with the most ${kind.plural}${within ? ` in ${within}` : ""}`, goal);
        const figures = result?.reply?.spatialAnalysis?.areaFigures;
        if (!figures?.length) return { error: `Could not count ${kind.plural} by ${level}.` };
        (result.reply.mapMarkers || []).forEach(addMarker);
        sources.add("AFED OSM MapServer");
        sources.add("DOSM district profiles");
        const byCount = [...figures].sort((a, b) => b.count - a.count);
        byCount.slice(0, 10).forEach((area) => graph.push([area.name, `HAS ${area.count} ${kind.plural.toUpperCase()}`, within || "Malaysia"]));
        return {
          scope: within || "Malaysia",
          areas_compared: figures.length,
          // Every area, highest count first, so specific areas can be compared.
          areas_by_count: byCount.map((area) => clean({ name: area.name, count: area.count, population: area.population, per_100000_people: area.perCapita })),
        };
      },

      async place_details({ name }) {
        const found = findEntity?.(String(name));
        if (!found) return { error: `"${name}" was not found in the knowledge graph.` };
        sources.add("Sub-project 1 knowledge graph");
        const { entity, point, details, relations } = found;
        if (point) addMarker({ label: entity.name, type: entity.entity_type, latitude: point[1], longitude: point[0], hasCoordinates: true, description: `${entity.name} (${entity.entity_type})`, source: "Knowledge graph" });
        (relations || []).slice(0, 10).forEach((relation) => graph.push([entity.name, relation.type, relation.target]));
        return clean({
          name: entity.name,
          type: entity.entity_type,
          district: entity.district,
          state: entity.state,
          rating: entity.rating,
          attributes: clean(Object.fromEntries(Object.entries(details || {}).filter(([key]) => !/(^|_)id$|latitude|longitude/i.test(key)))),
          relationships: (relations || []).slice(0, 15).map((relation) => clean({ type: relation.type, target: relation.target, distance: relation.distanceM ? formatDistance(relation.distanceM) : null })),
        });
      },

      async area_profile({ name, level }) {
        const levels = level ? [level] : ["district", "state"];
        for (const each of levels) {
          const profile = profileFor?.(String(name), each);
          if (profile) {
            sources.add("DOSM district profiles");
            return { name, level: each, profile: clean(profile) };
          }
        }
        return { error: `No DOSM profile found for "${name}".` };
      },

      async distance_between({ from, to }) {
        // Gazetteer / AFED first ("KLCC" is the landmark, not "KLCC Dorm Hostel");
        // the knowledge graph covers hotels and attractions the gazetteer lacks.
        const locate = async (text) => {
          const place = await resolvePlace(String(text)).catch(() => null);
          if (place?.point && place.level !== "country") return { name: place.name, point: place.point };
          const entity = findEntity?.(String(text));
          return entity?.point ? { name: entity.entity.name, point: entity.point } : null;
        };
        const [a, b] = await Promise.all([locate(from), locate(to)]);
        if (!a || !b) return { error: `Could not locate ${!a ? from : to}.` };
        sources.add("Malaysia Gazetteer 2022");
        for (const item of [a, b]) addMarker({ label: item.name, type: "place", latitude: item.point[1], longitude: item.point[0], hasCoordinates: true, description: item.name, source: "AFED / knowledge graph" });
        const distance = formatDistance(haversineMeters(a.point, b.point));
        graph.push([a.name, `DISTANCE (${distance})`, b.name]);
        return { from: a.name, to: b.name, straight_line_distance: distance };
      },
    };

    const toolLabels = {
      search_features: (input) => `Search ${FEATURE_KIND_INDEX[input.category]?.plural || input.category} ${input.radius_m ? `within ${formatDistance(input.radius_m)} of` : "in"} ${input.place}`,
      rank_areas: (input) => `Count ${FEATURE_KIND_INDEX[input.category]?.plural || input.category} by ${input.level}${input.within ? ` in ${input.within}` : ""}`,
      place_details: (input) => `Knowledge graph details: ${input.name}`,
      area_profile: (input) => `DOSM profile: ${input.name}`,
      distance_between: (input) => `Distance: ${input.from} → ${input.to}`,
    };
    const toolTypes = { search_features: "spatial_query", rank_areas: "spatial_query", place_details: "knowledge_graph", area_profile: "knowledge_graph", distance_between: "spatial_analysis" };

    const messages = [{ role: "user", content: String(question).slice(0, 1000) }];
    let answer = "";
    let corrected = false;
    let step = 0;

    trace.note("interpret-goal", "nlp", "Interpret user goal", "No template workflow fits this question; the LLM data agent selects data tools.", "completed");

    for (let turn = 0; turn < MAX_TURNS; turn += 1) {
      if (Date.now() - started > TIME_BUDGET_MS) return null;
      const response = await client.messages.create(
        { model, max_tokens: 1024, system: SYSTEM, tools: TOOLS, messages },
        { maxRetries: 0, timeout: CALL_TIMEOUT_MS },
      );
      if (response.stop_reason === "refusal" || response.stop_reason === "max_tokens") return null;
      messages.push({ role: "assistant", content: response.content });

      const calls = response.content.filter((block) => block.type === "tool_use");
      if (!calls.length) {
        answer = response.content.filter((block) => block.type === "text").map((block) => block.text).join(" ").trim();
        const evidenceText = JSON.stringify(evidence);
        const unsupported = unsupportedNumbers(answer, evidenceText, question);
        if (!answer) return null;
        if (!unsupported.length) {
          trace.note("check-grounding", "validation", "Check answer against the data", `Every number in the answer appears in the ${evidence.length} tool result(s).`, "completed");
          break;
        }
        if (corrected) {
          trace.note("check-grounding", "validation", "Check answer against the data", `Numbers not found in the data: ${unsupported.join(", ")}. Answer rejected.`, "failed");
          return null;
        }
        corrected = true;
        messages.push({ role: "user", content: `These numbers are not in the tool results: ${unsupported.join(", ")}. Rewrite the answer using only numbers that appear in the tool results.` });
        answer = "";
        continue;
      }

      const results = await Promise.all(calls.map(async (call) => {
        step += 1;
        const label = toolLabels[call.name]?.(call.input || {}) || call.name;
        let output;
        try {
          output = await trace.run(`agent-${step}-${call.name}`, toolTypes[call.name] || "tool", label, async () => {
            const value = tools[call.name] ? await tools[call.name](call.input || {}) : { error: `Unknown tool ${call.name}.` };
            return {
              value,
              status: value?.error ? "skipped" : "completed",
              detail: value?.error || (value?.total_found !== undefined ? `${value.total_found} found` : value?.areas_compared ? `${value.areas_compared} areas compared` : value?.straight_line_distance || value?.type || value?.level || "done"),
            };
          });
        } catch (error) {
          output = { error: `Tool failed: ${error.message}` };
        }
        evidence.push({ tool: call.name, input: call.input, output });
        return { type: "tool_result", tool_use_id: call.id, content: JSON.stringify(output).slice(0, 12000), ...(output?.error ? { is_error: true } : {}) };
      }));
      messages.push({ role: "user", content: results });
    }
    if (!answer || !evidence.length) return null;

    const markerList = [...markers.values()];
    const kindList = [...kinds.values()];
    const mapType = kindList[0]?.mapType || "administrative";
    const points = markerList.map((marker) => [marker.longitude, marker.latitude]);
    const focus = markerList[0]?.label && markerList.length === 1 ? markerList[0].label : "Malaysia";
    const mapConfiguration = {
      mapType,
      thematicLayers: [...new Set(kindList.map((kind) => kind.thematic?.[0]).filter(Boolean))],
      highlightArea: null,
      extent: points.length ? expandBounds(boundsOf(points), 1500) : MALAYSIA_BOUNDS,
      markerCount: markerList.length,
    };
    const { reply } = finishReply({
      message: question,
      goal: { intent: "open_question", targets: kindList },
      trace,
      answer,
      focus,
      title: "Open question answered from the atlas data",
      mapType,
      markers: markerList,
      related: markerList.map((marker) => ({ name: marker.label, type: marker.type, note: marker.description })),
      graph,
      mapConfiguration,
      spatialAnalysis: {
        queryType: "Open question (LLM data agent)",
        center: focus,
        rule: "The LLM chose the data tools; the answer uses only their results, and every number was checked against them.",
        resultCount: markerList.length,
        explanation: `${evidence.length} data tool call(s): ${evidence.map((item) => item.tool).join(", ")}.`,
        results: markerList.map((marker) => ({ name: marker.label, type: marker.type, distance: marker.distance, note: marker.description, source: marker.source })),
      },
      dataSources: [...sources],
    });
    reply.summary = `Open question answered by the LLM data agent from ${evidence.length} data tool call(s).`;
    return reply;
  };
}
