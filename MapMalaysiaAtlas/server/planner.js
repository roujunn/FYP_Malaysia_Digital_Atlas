// Module 7: Dynamic Map Construction System
//   FR7-01 interpret the user goal
//   FR7-02 generate a multi-step workflow of place, spatial, graph and map operations
//   FR7-03 adapt the workflow to the query and to intermediate results
//   FR7-04 integrate knowledge-graph and spatial results
//   FR7-05 generate map configuration / visualization parameters
// Spatial operations (Module 8) run against the AFED ArcGIS services (afed.js).
import {
  AfedServiceError,
  FEATURE_KINDS,
  FEATURE_KIND_INDEX,
  attachNearest,
  boundsForItems,
  containingAdminAreas,
  countKind,
  distanceFrom,
  fetchComparisonAreas,
  fetchKindFeatures,
  fetchKindPoints,
  resolvePlace,
} from "./afed.js";
import {
  boundsOf,
  expandBounds,
  formatArea,
  formatDistance,
  formatLength,
  haversineMeters,
  pointInRings,
  pointToPathsMeters,
} from "./geo.js";

const MAX_MARKERS = 30;
const MAX_LISTED = 60;
const NEAR_WORDS = /\b(near|nearby|around|close to|next to|beside|surrounding|within|walking distance|accessible|reachable|from)\b/i;
const NAME_PREFIX_WORDS = new Set([
  "sungai", "gunung", "pantai", "masjid", "gua", "tasik", "pasar", "kuil", "sekolah", "hospital", "bandar",
  "kampung", "stesen", "muzium", "pulau", "empangan", "hutan", "lebuhraya", "jeti", "klinik",
]);

const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const geometryOf = (kind) => kind.sources[0].geometry;

// ---------------------------------------------------------------------------
// FR5-04 / FR7-01: entity extraction and goal interpretation
// ---------------------------------------------------------------------------
// extraKeywords: approved correction rules ({ keyword, kindKey }) that teach
// the interpreter new words for an existing feature category.
function findKindMatches(text, extraKeywords = []) {
  const matches = [];
  const vocabulary = [
    ...FEATURE_KINDS.map((kind) => ({ kind, keywords: kind.keywords })),
    ...extraKeywords
      .filter((rule) => FEATURE_KIND_INDEX[rule.kindKey])
      .map((rule) => ({ kind: FEATURE_KIND_INDEX[rule.kindKey], keywords: [rule.keyword] })),
  ];
  for (const { kind, keywords } of vocabulary) {
    for (const keyword of keywords) {
      const pattern = new RegExp(`\\b${escapeRegex(keyword)}\\b`, "gi");
      for (const match of text.matchAll(pattern)) {
        const start = match.index;
        const end = start + match[0].length;
        // "Sungai Pahang" / "Gunung Ledang" are names, not feature categories.
        if (NAME_PREFIX_WORDS.has(keyword) && /^\s+[A-Z]/.test(text.slice(end))) continue;
        matches.push({ kind, keyword, start, end });
      }
    }
  }
  matches.sort((a, b) => b.end - b.start - (a.end - a.start));
  const accepted = [];
  for (const match of matches) {
    if (accepted.some((other) => match.start < other.end && other.start < match.end)) continue;
    accepted.push(match);
  }
  return accepted.sort((a, b) => a.start - b.start);
}

const PLACE_PREPOSITIONS =
  /\b(in|inside|within|at|near|nearby|around|close to|next to|of|from|to|across|throughout|for|di|dekat|berhampiran|sekitar)\s+(.+?)(?=$|[?!.,;:]|\s+(?:that|which|with|within|and|near|for|by|using|via|having|have|has|where|in|along|on)\b)/gi;
const NON_PLACE = /^(?:me|here|my area|my location|walking distance|the map|malaysian)$/i;

function extractPlacePhrase(text, kindMatches) {
  // "Where is Taman Negara?" / "Locate Sungai Pahang": the whole remainder is the place.
  const whereIs = text.match(/^(?:where\s+is|where's|where\s+are|locate|show\s+me\s+where\s+is|find\s+the\s+location\s+of)\s+(?:the\s+)?(.+?)(?:\s+located)?[?.!\s]*$/i);
  if (whereIs && !/\b(?:to|near|in|around|from|within)\b/i.test(whereIs[1])) {
    const start = text.indexOf(whereIs[1]);
    return { preposition: "where", phrase: whereIs[1], start, end: start + whereIs[1].length };
  }
  const candidates = [...text.matchAll(PLACE_PREPOSITIONS)].map((match) => {
    let phrase = match[2];
    let preposition = match[1].toLowerCase();
    let start = match.index + match[0].length - match[2].length;
    // "within 3 km of Kota Bharu" / "within walking distance of KLCC"
    const radiusLead = phrase.match(/^(?:\d+(?:\.\d+)?\s*[a-z]+|walking distance)\s+(?:of|from)\s+/i);
    if (radiusLead) {
      phrase = phrase.slice(radiusLead[0].length);
      start += radiusLead[0].length;
      preposition = "of";
    }
    return { preposition, phrase, start, end: start + phrase.length };
  });
  for (const candidate of candidates.reverse()) {
    const phrase = candidate.phrase
      .replace(/^(?:the|a|an|any)\s+/i, "")
      .replace(/\s+(?:area|region|please|now)$/i, "")
      .trim();
    if (!phrase || NON_PLACE.test(phrase) || /^\d/.test(phrase)) continue;
    // Skip phrases that are entirely feature words ("near tourist attractions").
    const inside = kindMatches.filter((match) => match.start >= candidate.start && match.end <= candidate.end);
    const residue = inside.reduce((rest, match) => rest.replace(new RegExp(`\\b${escapeRegex(match.keyword)}\\b`, "i"), ""), phrase);
    if (inside.length && !residue.replace(/\b(an?|any|the|some|all|of)\b/gi, "").trim()) continue;
    return { ...candidate, phrase };
  }
  return null;
}

function parseRadius(text) {
  if (/walking distance/i.test(text)) return 500;
  const match = text.match(/(\d+(?:\.\d+)?)\s*(km|kms|kilomet(?:er|re)s?|m|met(?:er|re)s?)\b/i);
  if (!match) return null;
  const value = Number(match[1]) * (/^k/i.test(match[2]) ? 1000 : 1);
  // Same valid range as the LLM interpreter: 0 < radius <= 100 km.
  return value > 0 && value <= 100000 ? value : null;
}

// "highways connecting Selangor and Kuala Lumpur", "roads between A and B", "from A to B"
function parseConnection(text) {
  const match =
    text.match(/\b(?:connect(?:s|ing|ed)?|link(?:s|ing|ed)?|join(?:s|ing)?|between)\s+(?:the\s+)?(.+?)\s+(?:and|with|to|&)\s+(?:the\s+)?(.+?)[?.!]*$/i) ||
    text.match(/\bfrom\s+(.+?)\s+to\s+(.+?)[?.!]*$/i);
  if (!match) return null;
  const clean = (value) => value.replace(/^the\s+/i, "").replace(/\s+(?:state|area|city)$/i, "").trim();
  return [clean(match[1]), clean(match[2])].filter(Boolean);
}

// "Which districts have poor hospital access?", "states with the most schools"
const COMPARE_AREAS = /\b(?:which|what|rank|compare|list)\b[^?]*?\b(districts?|daerah|states?|negeri)\b|\b(districts?|states?)\s+(?:with|that have|having|have|has|lacking|without)\b/i;
const POOR_WORDS = /\b(poor|poorest|low|lowest|lack|lacking|few|fewer|fewest|least|limited|underserved|without|worst|insufficient|inadequate|no)\b/i;
const RICH_WORDS = /\b(most|more|highest|best|good|better|many)\b/i;

export function interpretGoal(message, options = {}) {
  const text = String(message || "").trim();
  const allMatches = findKindMatches(text, options.extraKeywords);
  const place = extractPlacePhrase(text, allMatches);
  // Feature words inside the place name ("Cameron Highlands") are part of the name.
  const kindMatches = place ? allMatches.filter((match) => match.start < place.start || match.end > place.end) : allMatches;

  const radius = parseRadius(text);
  const MALAY_SUPERLATIVES = { "paling panjang": "longest", terpanjang: "longest", terbesar: "largest", utama: "major", terdekat: "nearest" };
  const rawSuperlative = (text.match(/\b(major|main|biggest|largest|longest|most populated|most populous|highest|nearest|closest|paling panjang|terpanjang|terbesar|utama|terdekat)\b/i) || [])[1]?.toLowerCase() || null;
  const superlative = MALAY_SUPERLATIVES[rawSuperlative] || rawSuperlative;
  const countOnly = /\b(how many|number of|count of|count the|total)\b/i.test(text);

  let targets = kindMatches.map((match) => match.kind);
  let reference = null;
  let accessibility = null;

  if (kindMatches.length >= 2) {
    const [first, second] = kindMatches;
    const between = text.slice(first.end, second.start);
    if (NEAR_WORDS.test(between) || /\bwith\b.*\b(nearby|near)\b/i.test(text)) {
      targets = [first.kind];
      reference = second.kind;
      if (reference.transit) accessibility = { mode: reference.transit, radius: radius || 500 };
    } else {
      // "hotels and restaurants in Melaka": several targets, one query each.
      targets = [...new Map(kindMatches.map((match) => [match.kind.key, match.kind])).values()];
      // "heritage tourism places": the specific kind wins over the generic one.
      const specific = targets.filter((kind) => kind.key !== "tourist_attraction" && kind.mapType === "tourism");
      if (specific.length && targets.some((kind) => kind.key === "tourist_attraction")) {
        targets = targets.filter((kind) => kind.key !== "tourist_attraction");
      }
    }
  }

  // Connectivity between two areas.
  const connection = parseConnection(text);
  const connectKind = kindMatches.find((match) => ["road", "railway", "rail_station"].includes(match.kind.key))?.kind;
  if (connection?.length === 2 && (connectKind || /\b(connect|link|join|travel|route|go)\w*/i.test(text))) {
    const railway = connectKind && connectKind.key !== "road";
    return {
      intent: "connect",
      targets: [railway ? FEATURE_KIND_INDEX.railway : FEATURE_KIND_INDEX.road],
      reference: null,
      accessibility: null,
      places: connection,
      placeText: connection[0],
      radius: null,
      superlative: null,
      countOnly: false,
      keywords: kindMatches.map((match) => match.keyword),
    };
  }

  // Ranking areas by a facility (access analysis per district or state).
  const compare = text.match(COMPARE_AREAS);
  const facility = kindMatches.find((match) => !["district", "mukim", "town", "village"].includes(match.kind.key))?.kind;
  if (compare && facility && !/\bhow many\b/i.test(text) && (POOR_WORDS.test(text) || RICH_WORDS.test(text))) {
    const placeIsArea = place && !/\b(districts?|states?)\b/i.test(place.phrase) &&
      !kindMatches.some((match) => match.start >= place.start && match.end <= place.end);
    return {
      intent: "compare_areas",
      targets: [facility],
      reference: null,
      accessibility: null,
      compareLevel: /district|daerah/i.test(compare[0]) ? "district" : "state",
      order: POOR_WORDS.test(text) ? "asc" : "desc",
      placeText: placeIsArea ? place.phrase : "",
      radius: null,
      superlative: null,
      countOnly: false,
      keywords: kindMatches.map((match) => match.keyword),
    };
  }

  const nearPlace = place && ["near", "nearby", "around", "close to", "next to", "from", "to", "dekat", "berhampiran", "sekitar"].includes(place.preposition);
  const nearUser = /\b(near|around|close to)\s+me\b|\bnearby\??$/i.test(text);
  const withinOf = place && place.preposition === "of" && /\bwithin\b/i.test(text);
  let intent = "locate";
  if (targets.length && reference) intent = accessibility ? "accessibility" : "near_entity";
  else if (targets.length && (nearPlace || withinOf || nearUser || (radius && place))) intent = "near_place";
  else if (targets.length) intent = "within";

  return {
    intent,
    targets,
    reference,
    accessibility,
    placeText: place?.phrase || "",
    radius,
    superlative,
    countOnly,
    keywords: kindMatches.map((match) => match.keyword),
  };
}

// ---------------------------------------------------------------------------
// Workflow trace helpers
// ---------------------------------------------------------------------------
function createTrace() {
  const operations = [];
  return {
    operations,
    async run(id, type, label, fn) {
      const started = Date.now();
      const operation = { id, type, label, status: "running", detail: "" };
      operations.push(operation);
      try {
        const { detail, status = "completed", value } = (await fn()) || {};
        Object.assign(operation, { status, detail: detail || "", durationMs: Date.now() - started });
        return value;
      } catch (error) {
        Object.assign(operation, { status: "failed", detail: error.message, durationMs: Date.now() - started });
        throw error;
      }
    },
    note(id, type, label, detail, status = "adapted") {
      operations.push({ id, type, label, status, detail, durationMs: 0 });
    },
  };
}

// ---------------------------------------------------------------------------
// Result presentation helpers
// ---------------------------------------------------------------------------
function measureText(item) {
  if (item.lengthM) return `${formatLength(item.lengthM)} mapped length`;
  if (item.areaM2) return `${formatArea(item.areaM2)}`;
  if (item.population) return `population ${item.population.toLocaleString()}`;
  return "";
}

function readableClass(item) {
  return String(item.fclass || item.kindKey || "").replace(/_/g, " ").replace(/^admin level\d+$/, "administrative area");
}

function sortItems(items, goal, kind, center) {
  const sorted = [...items];
  const bySize = (item) => item.lengthM || item.areaM2 || item.population || 0;
  if (goal.intent === "near_place" || goal.superlative === "nearest" || goal.superlative === "closest") {
    sorted.sort((a, b) => a.distanceM - b.distanceM);
  } else if (goal.intent === "accessibility" || goal.intent === "near_entity") {
    sorted.sort((a, b) => (a.nearest?.distanceM ?? Infinity) - (b.nearest?.distanceM ?? Infinity));
  } else if (kind.measure || goal.superlative) {
    sorted.sort((a, b) => bySize(b) - bySize(a));
  } else if (center) {
    sorted.sort((a, b) => distanceFrom(a, center) - distanceFrom(b, center));
  }
  return sorted;
}

// FR9-04: structured details for the marker card (knowledge-graph enrichment).
function markerDetails(item) {
  const details = item.kg?.details;
  const area = [item.kg?.district, item.kg?.state].filter(Boolean).join(", ");
  if (!details && !area) return undefined;
  return { ...(details || {}), ...(area ? { area } : {}) };
}

function itemNote(item, goal, place) {
  const parts = [];
  if (Number.isFinite(item.distanceM)) parts.push(`${formatDistance(item.distanceM)} from ${place.name}`);
  if (item.nearest) {
    const label = goal.accessibility ? "nearest station/stop" : `nearest ${goal.reference?.singular || "reference"}`;
    parts.push(`${label}: ${item.nearest.name} (${formatDistance(item.nearest.distanceM)})`);
  }
  const measure = measureText(item);
  if (measure) parts.push(measure);
  if (item.kg?.note) parts.push(item.kg.note);
  return parts.join("; ");
}

function joinNames(items, limit = 4, withMeasure = false) {
  const names = items.slice(0, limit).map((item) => {
    const measure = withMeasure ? measureText(item).replace(" mapped length", "") : "";
    return measure ? `${item.name} (${measure})` : item.name;
  });
  if (!names.length) return "";
  if (names.length === 1) return names[0];
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

function placeLabel(place) {
  if (!place) return "Malaysia";
  if (place.level === "district") return `${place.name} district`;
  return place.name;
}

// FR5-06: textual explanation generated from the integrated result.
function composeAnswer({ goal, place, hierarchy, sections, accessibilitySummary, adaptations }) {
  const where = placeLabel(place);
  const sentences = [];

  if (goal.intent === "locate") {
    const parent = [hierarchy?.district && hierarchy.district !== place.name ? `${hierarchy.district} district` : "", hierarchy?.state && hierarchy.state !== place.name ? hierarchy.state : ""]
      .filter(Boolean)
      .join(", ");
    const levelText = place.level === "state"
      ? "a state of Malaysia"
      : place.level === "district"
        ? "a district"
        : place.level === "river"
          ? `a river with about ${formatLength(place.lengthM)} of mapped channel`
          : place.level === "gazetteer"
            ? `a place listed in the Malaysia Gazetteer 2022 as "${place.gazetteer?.type || "place"}"`
            : `a ${String(place.level).replace(/_/g, " ")}`;
    const located = place.level === "river" ? "with its mid-course near" : "located at about";
    sentences.push(`${place.name} is ${levelText}${parent ? ` in ${parent}` : ""}, ${located} ${place.point[1].toFixed(3)}°N, ${place.point[0].toFixed(3)}°E.`);
    if (place.level === "river") sentences.push("The river is highlighted on the map.");
    if (place.gazetteer && place.level !== "gazetteer") sentences.push(`The Malaysia Gazetteer 2022 lists it as "${place.gazetteer.type}" (${place.gazetteer.state}).`);
    if (place.rings) sentences.push(`Its boundary is highlighted on the map.`);
    return sentences.join(" ");
  }

  for (const section of sections) {
    const { kind, items, total, exceeded } = section;
    const count = total ?? items.length;
    if (!items.length) {
      sentences.push(`I could not find any mapped ${kind.plural} ${goal.intent === "near_place" ? `within ${formatDistance(section.radius)} of ${where}` : `in ${where}`} in the AFED OpenStreetMap data.`);
      continue;
    }
    if (goal.countOnly) {
      sentences.push(`There are ${count.toLocaleString()} ${kind.plural} mapped in ${where} (${items.length.toLocaleString()} with names).`);
      continue;
    }
    if (goal.intent === "near_place" && ["nearest", "closest"].includes(goal.superlative)) {
      const [top, ...rest] = items;
      sentences.push(`The nearest ${kind.singular} to ${place.name} is ${top.name}, about ${formatDistance(top.distanceM)} away (straight-line).${rest.length ? ` Next are ${rest.slice(0, 3).map((item) => `${item.name} (${formatDistance(item.distanceM)})`).join(", ")}.` : ""}`);
      continue;
    }
    if (goal.intent === "near_place") {
      sentences.push(`Within ${formatDistance(section.radius)} of ${place.name} I found ${items.length} ${items.length === 1 ? kind.singular : kind.plural}. The closest are ${items.slice(0, 4).map((item) => `${item.name} (${formatDistance(item.distanceM)})`).join(", ")}.`);
      continue;
    }
    if (goal.intent === "accessibility" && accessibilitySummary) {
      const { passing, checked, radius, mode } = accessibilitySummary;
      const modeText = mode === "rail" ? "a rail/LRT/MRT/monorail station" : "a bus stop or station";
      sentences.push(passing.length
        ? `${passing.length} of ${checked} ${kind.plural} in ${where} are within ${formatDistance(radius)} (straight-line) of ${modeText}. Best connected: ${passing.slice(0, 4).map((item) => `${item.name} (${formatDistance(item.nearest.distanceM)} to ${item.nearest.name})`).join(", ")}.`
        : `None of the ${checked} ${kind.plural} found in ${where} are within ${formatDistance(radius)} of ${modeText}.`);
      continue;
    }
    if (goal.intent === "near_entity") {
      sentences.push(`In ${where}, ${items.length} ${kind.plural} lie within ${formatDistance(section.radius)} of a ${goal.reference.singular}, for example ${items.slice(0, 4).map((item) => `${item.name} (${formatDistance(item.nearest.distanceM)} from ${item.nearest.name})`).join(", ")}.`);
      continue;
    }
    if (goal.superlative && ["major", "main", "biggest", "largest", "longest", "most populated", "most populous", "highest"].includes(goal.superlative) && kind.measure) {
      const [top, ...rest] = items;
      const measureWord = kind.measure === "length" ? "longest" : kind.measure === "population" ? "most populous" : "largest";
      const totalText = kind.measure === "length"
        ? `In total I found ${items.length.toLocaleString()} named ${kind.plural} (${count.toLocaleString()} mapped segments).`
        : `In total I found ${count.toLocaleString()} ${kind.plural}.`;
      sentences.push(`${top.name} is the ${measureWord} ${kind.singular} in ${where} in the AFED OpenStreetMap data (${measureText(top)}${kind.measure === "length" && place?.rings ? ", including any length outside the boundary" : ""}).${rest.length ? ` It is followed by ${joinNames(rest, 3, true)}.` : ""} ${totalText}`);
      continue;
    }
    if (kind.measure === "length") {
      sentences.push(`I found ${items.length.toLocaleString()} named ${kind.plural} in ${where} (${count.toLocaleString()} mapped segments). The longest are ${joinNames(items, 4, true)}.`);
      continue;
    }
    sentences.push(`I found ${count.toLocaleString()} ${count === 1 ? kind.singular : kind.plural} in ${where}${exceeded ? " (the service returns at most 2,000 per query, so the list is partial)" : ""}. ${kind.measure ? "The largest are" : "Examples include"} ${joinNames(items, 4, Boolean(kind.measure))}.`);
  }

  if (place?.approximateBoundary) sentences.push(`Note: the service has no official ${place.name} boundary, so an approximate state envelope was used.`);
  if (adaptations.length) sentences.push(adaptations.join(" "));
  return sentences.join(" ");
}

// ---------------------------------------------------------------------------
// Planner
// ---------------------------------------------------------------------------
export async function runAtlasPlanner(message, deps = {}) {
  // deps.goal: a goal already produced by the LLM interpreter (llm-interpreter.js).
  const goal = deps.goal || interpretGoal(message, { extraKeywords: deps.extraKeywords });
  if (!goal.targets.length && !goal.placeText && !goal.places?.length) return null;
  if (goal.intent === "locate" && !deps.allowLocate) return null;

  const trace = createTrace();
  const adaptations = [];

  await trace.run("interpret-goal", "nlp", "Interpret user goal", () => ({
    detail: `${deps.goalSource ? `${deps.goalSource}: ` : ""}intent ${goal.intent}; ${goal.targets.length ? `target ${goal.targets.map((kind) => kind.plural).join(" + ")}` : "no feature target"}${goal.reference ? `; reference ${goal.reference.plural}` : ""}${goal.places?.length ? `; places "${goal.places.join('" and "')}"` : goal.placeText ? `; place "${goal.placeText}"` : ""}${goal.compareLevel ? `; compare ${goal.compareLevel}s (${goal.order === "asc" ? "fewest first" : "most first"})` : ""}${goal.radius ? `; radius ${formatDistance(goal.radius)}` : ""}${goal.superlative ? `; rank by "${goal.superlative}"` : ""}${goal.countOnly ? "; count" : ""}.`,
  }));

  if (goal.intent === "compare_areas") return runCompareAreas(message, goal, trace, deps);
  if (goal.intent === "connect") return runConnection(message, goal, trace, deps);

  // Step: resolve place (Gazetteer + OSM admin areas/places)
  let place = null;
  if (goal.placeText) {
    place = await trace.run("resolve-place", "gazetteer", "Resolve place name", async () => {
      const resolved = await resolvePlace(goal.placeText);
      if (!resolved) return { status: "failed", detail: `"${goal.placeText}" was not found in the Malaysia Gazetteer 2022 or AFED OSM places.` };
      return {
        value: resolved,
        detail: `${resolved.name} → ${resolved.level}${resolved.rings ? " with boundary polygon" : ""} (${resolved.source}).`,
      };
    });
    if (!place) {
      if (goal.intent === "near_place" || goal.intent === "locate") return { failed: "place_not_found", goal, workflow: trace.operations };
      // FR7-03: fall back to the whole country rather than guessing a place.
      adaptations.push(`I could not match "${goal.placeText}" to a Malaysian place, so I searched Malaysia-wide.`);
      trace.note("adapt-place", "adaptation", "Adapt: widen to Malaysia", `Unmatched place "${goal.placeText}"; searching Malaysia-wide.`);
    }
  } else if (goal.intent === "near_place") {
    return { failed: "place_required", goal, workflow: trace.operations };
  }

  // Step: place hierarchy (state / district) for context and graph edges
  let hierarchy = null;
  if (place && place.level !== "country" && place.level !== "state") {
    hierarchy = await trace.run("place-hierarchy", "spatial_query", "Find containing district and state", async () => {
      const areas = await containingAdminAreas(place.point);
      return { value: areas, detail: [areas.district && `district ${areas.district}`, areas.state && `state ${areas.state}`].filter(Boolean).join(", ") || "no containing area found" };
    }).catch(() => null);
  }

  // Step(s): spatial query per target
  const sections = [];
  let searchRadius = null;
  let accessibilitySummary = null;
  // "around Penang": an area with a boundary means inside it, not a small circle.
  if (goal.intent === "near_place" && !goal.radius && place?.rings && ["state", "district", "local_area", "protected_area"].includes(place.level)) {
    goal.intent = "within";
    trace.note("adapt-around-area", "adaptation", "Adapt: proximity → containment", `"${goal.placeText}" is an area with a boundary, so results inside ${place.name} were used.`);
  }
  const useRadius = goal.intent === "near_place" || (place && !place.rings && place.level !== "country" && goal.targets.length);

  for (const kind of goal.targets) {
    // The radius in "within 500 m of a station" belongs to the reference, not to the area.
    let radius = goal.intent === "near_place"
      ? goal.radius || (geometryOf(kind) === "polyline" ? 5000 : 2000)
      : (goal.reference ? null : goal.radius) || place?.fallbackRadius || 5000;
    if (useRadius && goal.intent !== "near_place") {
      adaptations.push(`${place.name} has no boundary polygon in the service, so I searched within ${formatDistance(radius)} of its location.`);
      trace.note(`adapt-area-${kind.key}`, "adaptation", "Adapt: boundary → radius", `No polygon for ${place.name}; using a ${formatDistance(radius)} radius.`);
    }

    const filterFor = (r) => (useRadius
      ? { type: "point", point: place.point, distance: r }
      : place?.rings ? { type: "polygon", rings: place.rings } : null);

    let result = await trace.run(`spatial-${kind.key}`, "spatial_query", `Spatial query: ${kind.plural}`, async () => {
      const filter = filterFor(radius);
      const [features, total] = await Promise.all([
        fetchKindFeatures(kind, filter, { areaRings: useRadius ? null : place?.rings }),
        countKind(kind, filter).catch(() => null),
      ]);
      const rule = useRadius ? `distance ≤ ${formatDistance(radius)} from ${place.name}` : place?.rings ? `inside ${place.name} boundary` : "Malaysia-wide";
      return { value: { ...features, total }, detail: `${rule}: ${total ?? features.rawCount} feature(s), ${features.items.length} named result(s)${features.exceeded ? " (2,000-record cap reached)" : ""}.` };
    });

    // FR7-03: widen the radius when a proximity search returns nothing.
    for (let attempt = 0; useRadius && !result.items.length && attempt < 2; attempt += 1) {
      const previous = radius;
      radius *= 2.5;
      adaptations.push(`Nothing was found within ${formatDistance(previous)}, so the search radius was widened to ${formatDistance(radius)}.`);
      result = await trace.run(`adapt-radius-${kind.key}-${attempt}`, "adaptation", "Adapt: widen search radius", async () => {
        const features = await fetchKindFeatures(kind, filterFor(radius));
        return { value: { ...features, total: null }, detail: `${formatDistance(previous)} → ${formatDistance(radius)}: ${features.items.length} named result(s).` };
      });
    }
    if (useRadius) searchRadius = { center: place.point, radiusM: radius, label: place.name };

    let items = result.items;
    if (useRadius) items = items.map((item) => ({ ...item, distanceM: distanceFrom(item, place.point) })).filter((item) => item.distanceM <= radius * 1.02);

    // Step: proximity to a reference feature set (FR8-02) or accessibility (FR8-01)
    if (goal.reference && items.length) {
      const refRadius = goal.accessibility?.radius || goal.radius || 1000;
      items = await trace.run(`reference-${goal.reference.key}`, "spatial_query",
        goal.accessibility ? `Accessibility filter: ${goal.reference.plural}` : `Proximity to ${goal.reference.plural}`,
        async () => {
          const bounds = boundsForItems(items, refRadius + 200);
          const references = await fetchKindFeatures(goal.reference, { type: "envelope", bounds });
          const withNearest = attachNearest(items, references.items.length ? references.items : []);
          let passing = withNearest.filter((item) => item.nearest && item.nearest.distanceM <= refRadius);
          let usedRadius = refRadius;
          if (!passing.length && withNearest.some((item) => item.nearest)) {
            usedRadius = refRadius * 2;
            passing = withNearest.filter((item) => item.nearest && item.nearest.distanceM <= usedRadius);
            if (passing.length) adaptations.push(`No result was within ${formatDistance(refRadius)} of a ${goal.reference.singular}, so the threshold was relaxed to ${formatDistance(usedRadius)}.`);
          }
          if (goal.accessibility) accessibilitySummary = { passing, checked: withNearest.length, radius: usedRadius, mode: goal.accessibility.mode };
          result.referenceRadius = usedRadius;
          return {
            value: passing,
            detail: `${references.items.length} ${goal.reference.plural} near the results; ${passing.length} of ${withNearest.length} ${kind.plural} within ${formatDistance(usedRadius)} (straight-line distance, not a travel route).`,
          };
        });
    }

    items = sortItems(items, goal, kind, place?.point);
    sections.push({ kind, items, total: result.total, exceeded: result.exceeded, radius: goal.reference ? result.referenceRadius : radius });
  }

  // Step: knowledge graph query (Neo4j or CSV knowledge graph exports)
  const allItems = sections.flatMap((section) => section.items.slice(0, MAX_LISTED));
  const graphResult = deps.graphLookup
    ? await trace.run("query-knowledge-graph", "knowledge_graph", "Query knowledge graph", async () => {
        const lookup = await deps.graphLookup({ place, items: allItems });
        return {
          value: lookup,
          status: lookup.edges.length || lookup.matched ? "completed" : "skipped",
          detail: `${lookup.source}: ${lookup.matched} result(s) matched to graph entities, ${lookup.edges.length} relationship(s) retrieved.`,
        };
      }).catch(() => ({ edges: [], matched: 0, enrich: new Map(), source: "unavailable" }))
    : { edges: [], matched: 0, enrich: new Map(), source: "none" };

  // Step: integrate spatial + knowledge graph results (FR7-04)
  const graph = [];
  // One node for the place: the knowledge graph may know it under another name.
  const placeNode = graphResult.placeLabel || place?.name;
  const graphNodeTypes = { ...(graphResult.nodeTypes || {}) };
  await trace.run("integrate-results", "integration", "Integrate spatial and graph results", () => {
    for (const section of sections) {
      for (const item of section.items) {
        const enrichment = graphResult.enrich?.get(item.name.toLowerCase());
        if (enrichment) item.kg = enrichment;
      }
    }
    if (place && hierarchy?.district && hierarchy.district !== place.name) graph.push([placeNode, "IN_DISTRICT", hierarchy.district]);
    if (place && hierarchy?.state && hierarchy.state !== place.name) graph.push([hierarchy.district && hierarchy.district !== place.name ? hierarchy.district : placeNode, "IN_STATE", hierarchy.state]);
    for (const section of sections) {
      for (const item of section.items.slice(0, 12)) {
        if (item.nearest) graph.push([item.name, goal.accessibility ? `ACCESSIBLE_VIA (${formatDistance(item.nearest.distanceM)})` : `NEAR (${formatDistance(item.nearest.distanceM)})`, item.nearest.name]);
        else if (Number.isFinite(item.distanceM)) graph.push([item.name, `NEAR (${formatDistance(item.distanceM)})`, placeNode]);
        else if (place) graph.push([item.name, item.geometryType === "polyline" ? "FLOWS_THROUGH" : "LOCATED_IN", placeNode]);
        graphNodeTypes[item.name] ||= item.kg?.entityType || section.kind.singular;
        if (item.nearest) graphNodeTypes[item.nearest.name] ||= goal.reference?.singular || "";
      }
    }
    if (placeNode) graphNodeTypes[placeNode] = "QueryPlace";
    for (const name of [hierarchy?.district, hierarchy?.state]) if (name) graphNodeTypes[name] ||= "Administrative";
    // When the knowledge graph already states "X IN_DISTRICT Petaling", drop the
    // matching spatial "X LOCATED_IN Petaling" so the link is not drawn twice.
    const kgAdminPairs = new Set((graphResult.edges || [])
      .filter((edge) => ["IN_DISTRICT", "IN_STATE", "IN_DIVISION"].includes(edge[1]))
      .map((edge) => `${edge[0].toLowerCase()}|${edge[2].toLowerCase()}`));
    for (let index = graph.length - 1; index >= 0; index -= 1) {
      const [source, relation, target] = graph[index];
      if (relation === "LOCATED_IN" && kgAdminPairs.has(`${source.toLowerCase()}|${target.toLowerCase()}`)) graph.splice(index, 1);
    }
    const before = graph.length;
    for (const edge of graphResult.edges || []) {
      if (!graph.some((existing) => existing.join("|") === edge.join("|"))) graph.push(edge);
    }
    const enriched = allItems.filter((item) => item.kg).length;
    const placeLink = graphResult.placeEntity && graphResult.placeEntity !== place?.name ? ` ${place.name} matched to graph entity "${graphResult.placeEntity}".` : "";
    return { detail: `${before} spatial relationship(s) + ${graph.length - before} knowledge-graph relationship(s) about this question; ${enriched} result(s) enriched with graph attributes.${placeLink}` };
  });
  const shownEdges = new Set(graph.map((edge) => edge.join("|")));
  const graphExtra = (graphResult.extraEdges || []).filter((edge) => !shownEdges.has(edge.join("|")));

  // Step: map configuration (FR7-05)
  const primaryKind = goal.targets[0];
  const markerItems = sections.flatMap((section) => section.items.slice(0, Math.ceil(MAX_MARKERS / sections.length)));
  const mapMarkers = markerItems.map((item) => ({
    label: item.name,
    type: readableClass(item),
    fclass: item.fclass || undefined,
    latitude: item.point[1],
    longitude: item.point[0],
    hasCoordinates: true,
    distance: Number.isFinite(item.distanceM) ? formatDistance(item.distanceM) : item.nearest ? formatDistance(item.nearest.distanceM) : undefined,
    description: itemNote(item, goal, place || { name: "Malaysia" }) || `${readableClass(item)} from AFED OpenStreetMap data.`,
    source: "AFED OSM",
    details: markerDetails(item),
  }));
  if (goal.intent === "locate" && place) {
    mapMarkers.push({ label: place.name, type: place.level, latitude: place.point[1], longitude: place.point[0], hasCoordinates: true, description: place.pointSource, source: place.source });
  }

  const recommendedMapType = primaryKind?.mapType || "administrative";
  // Keep the map readable: each target's main layer, plus the reference context.
  const thematicLayers = [...new Set([
    ...goal.targets.map((kind) => kind.thematic[0]),
    ...(goal.reference ? goal.reference.thematic : []),
    ...(place?.level === "state" ? ["adm-states", "adm-districts"] : place?.level === "district" ? ["adm-districts"] : []),
  ])];
  const extentPoints = [
    ...mapMarkers.map((marker) => [marker.longitude, marker.latitude]),
    ...(place?.rings ? place.rings.flat() : []),
    ...(goal.intent === "locate" && place?.paths ? place.paths.flat() : []),
  ];
  const mapConfiguration = await trace.run("configure-map", "map_control", "Generate map configuration", () => {
    const config = {
      mapType: recommendedMapType,
      thematicLayers,
      highlightArea: place?.rings ? { name: place.name, rings: place.rings, approximate: Boolean(place.approximateBoundary) } : null,
      highlightLine: goal.intent === "locate" && place?.paths ? { name: place.name, paths: place.paths } : null,
      searchRadius,
      extent: extentPoints.length ? (searchRadius ? expandBounds(boundsOf([searchRadius.center]), searchRadius.radiusM) : boundsOf(extentPoints)) : null,
      markerCount: mapMarkers.length,
      labelField: "label",
    };
    return {
      value: config,
      detail: `${recommendedMapType} map; layers ${thematicLayers.join(", ") || "default"}; ${mapMarkers.length} marker(s)${config.highlightArea ? `; highlight ${place.name} boundary` : ""}${searchRadius ? `; ${formatDistance(searchRadius.radiusM)} search circle` : ""}.`,
    };
  });

  const answer = composeAnswer({ goal, place, hierarchy, sections, accessibilitySummary, adaptations });
  const focus = place?.name || "Malaysia";
  const resultItems = sections.flatMap((section) => section.items.slice(0, MAX_LISTED));
  const relatedPlaces = resultItems.map((item) => ({ name: item.name, type: readableClass(item), note: itemNote(item, goal, place || { name: "Malaysia" }) }));
  const totalResults = sections.reduce((sum, section) => sum + (section.total ?? section.items.length), 0);
  const queryTypes = {
    within: place?.rings ? "Containment query" : "Area query",
    near_place: "Radius / proximity query",
    near_entity: "Entity proximity query",
    accessibility: "Accessibility filter query",
    locate: "Place lookup",
  };

  const reply = {
      answer,
      userFriendlyAnswer: answer,
      answerIsFinal: true,
      title: primaryKind ? `${primaryKind.plural} – ${focus}` : `Where is ${focus}`,
      query: message,
      recommendedMapType,
      focus,
      summary: `Dynamic workflow over AFED OSM and Malaysia Gazetteer 2022 services (${trace.operations.length} steps).`,
      relatedPlaces,
      places: relatedPlaces,
      mapMarkers,
      mapAction: "highlight",
      spatialAnalysis: {
        queryType: queryTypes[goal.intent],
        center: focus,
        rule: searchRadius
          ? `Within ${formatDistance(searchRadius.radiusM)} of ${focus}`
          : place?.rings ? `Inside the ${focus} boundary` : goal.intent === "locate" ? "Gazetteer / OSM name match" : "Malaysia-wide",
        radius: searchRadius ? formatDistance(searchRadius.radiusM) : undefined,
        resultCount: goal.intent === "locate" ? 1 : totalResults,
        explanation: `${queryTypes[goal.intent]} on the AFED ArcGIS services${goal.accessibility ? `, filtered to results within ${formatDistance(accessibilitySummary?.radius || goal.accessibility.radius)} straight-line distance of public transport` : ""}. Unnamed features are counted but not listed.`,
        results: relatedPlaces.map((placeItem, index) => ({
          name: placeItem.name,
          type: placeItem.type,
          distance: mapMarkers[index]?.distance,
          note: placeItem.note,
          source: "AFED OSM",
        })),
      },
      steps: trace.operations.map((operation) => `${operation.label}: ${operation.detail}`),
      graph: graph.slice(0, 60),
      // FR9-05: other knowledge-graph links of the results, behind "Show more".
      graphExtra,
      graphNodeTypes,
      interpretation: {
        intent: goal.intent,
        location: focus,
        normalizedQuery: {
          target_entity: primaryKind?.key || "",
          reference_entity: goal.reference?.key || "",
          location: focus,
          spatial_relation: { within: "within", near_place: "near", near_entity: "near", accessibility: "accessible", locate: "" }[goal.intent],
          map_theme: recommendedMapType,
        },
      },
      workflow: {
        intent: goal.intent,
        location: focus,
        mapType: recommendedMapType,
        operations: trace.operations,
        mapConfig: { layer: recommendedMapType, action: "highlight", focus, markerCount: mapMarkers.length, graphEdgeCount: graph.length },
      },
      mapConfiguration,
      dataSources: ["AFED OSM MapServer", ...(place?.gazetteer || place?.source === "Malaysia Gazetteer 2022" ? ["Malaysia Gazetteer 2022"] : []), ...(graphResult.matched ? [graphResult.source] : [])],
  };
  reply.cinematic = createPlannerCinematic(reply);
  return { reply, goal };
}

// Module 10 (FR10-01/02/04): a data-driven guided tour. Each scene names a map
// action the frontend animates (overview → area → result stops → hold) and its
// narration is generated from the integrated result, not from a template story.
// ---------------------------------------------------------------------------
// Shared reply builder for the compare / connect workflows
// ---------------------------------------------------------------------------
function finishReply({ message, goal, trace, answer, focus, title, mapType, markers, related, graph, mapConfiguration, spatialAnalysis, dataSources }) {
  const reply = {
    answer,
    userFriendlyAnswer: answer,
    answerIsFinal: true,
    title,
    query: message,
    recommendedMapType: mapType,
    focus,
    summary: `Dynamic workflow over AFED OSM services (${trace.operations.length} steps).`,
    relatedPlaces: related,
    places: related,
    mapMarkers: markers,
    mapAction: "highlight",
    spatialAnalysis,
    steps: trace.operations.map((operation) => `${operation.label}: ${operation.detail}`),
    graph: graph.slice(0, 60),
    interpretation: {
      intent: goal.intent,
      location: focus,
      normalizedQuery: { target_entity: goal.targets[0]?.key || "", reference_entity: "", location: focus, spatial_relation: goal.intent, map_theme: mapType },
    },
    workflow: {
      intent: goal.intent,
      location: focus,
      mapType,
      operations: trace.operations,
      mapConfig: { layer: mapType, action: "highlight", focus, markerCount: markers.length, graphEdgeCount: graph.length },
    },
    mapConfiguration,
    dataSources,
  };
  reply.cinematic = createPlannerCinematic(reply);
  return { reply, goal };
}

async function lookupGraph(trace, deps, place, items) {
  if (!deps.graphLookup) return { edges: [], matched: 0, enrich: new Map(), source: "none" };
  return trace.run("query-knowledge-graph", "knowledge_graph", "Query knowledge graph", async () => {
    const lookup = await deps.graphLookup({ place, items });
    return {
      value: lookup,
      status: lookup.edges.length || lookup.matched ? "completed" : "skipped",
      detail: `${lookup.source}: ${lookup.matched} result(s) matched to graph entities, ${lookup.edges.length} relationship(s) retrieved.`,
    };
  }).catch(() => ({ edges: [], matched: 0, enrich: new Map(), source: "unavailable" }));
}

const areaLabel = (level, count) => (level === "state" ? (count === 1 ? "state" : "states") : count === 1 ? "district" : "districts");

// ---------------------------------------------------------------------------
// Access comparison across districts / states
// ("Which districts have poor hospital access?")
// Access = number of mapped facilities in the area, their density per 1,000 km²
// and the straight-line distance from the area's centre to the nearest one.
// Population data is not available in the connected services.
// ---------------------------------------------------------------------------
async function runCompareAreas(message, goal, trace, deps) {
  const kind = goal.targets[0];
  const level = goal.compareLevel;
  const adaptations = [];

  let place = null;
  if (goal.placeText) {
    place = await trace.run("resolve-place", "gazetteer", "Resolve place name", async () => {
      const resolved = await resolvePlace(goal.placeText);
      if (!resolved?.rings) return { status: "adapted", detail: `"${goal.placeText}" has no boundary; comparing across Malaysia.` };
      return { value: resolved, detail: `${resolved.name} → ${resolved.level} with boundary polygon (${resolved.source}).` };
    });
    if (!place) adaptations.push(`I could not use "${goal.placeText}" as an area boundary, so I compared ${areaLabel(level, 2)} across Malaysia.`);
  }
  const scopeRings = place?.rings || null;
  const scopeName = place?.name || "Malaysia";

  const areas = await trace.run("fetch-areas", "spatial_query", `Retrieve ${areaLabel(level, 2)}`, async () => {
    const value = await fetchComparisonAreas(level, scopeRings);
    return { value, detail: `${value.length} ${areaLabel(level, value.length)} in ${scopeName} (admin boundaries; Brunei, Singapore and Philippine areas excluded).` };
  });
  if (!areas.length) return { failed: "no_areas", goal, workflow: trace.operations };

  const facilities = await trace.run(`spatial-${kind.key}`, "spatial_query", `Spatial query: ${kind.plural}`, async () => {
    const value = await fetchKindPoints(kind, scopeRings ? { type: "polygon", rings: scopeRings } : null);
    return { value, detail: `${value.points.length} mapped ${kind.plural} in ${scopeName}${value.exceeded ? " (2,000-record cap reached)" : ""}.` };
  });

  // Count per area (containment). If the service cap was hit, ask the service
  // to count inside each area instead of counting the partial point list.
  await trace.run("count-per-area", "spatial_query", `Count ${kind.plural} per ${areaLabel(level, 1)}`, async () => {
    if (facilities.exceeded) {
      const queue = [...areas];
      const workers = Array.from({ length: 8 }, async () => {
        for (let area = queue.shift(); area; area = queue.shift()) {
          area.count = await countKind(kind, { type: "polygon", rings: area.rings });
        }
      });
      await Promise.all(workers);
      adaptations.push(`There are more than 2,000 ${kind.plural} in the area, so each ${areaLabel(level, 1)} was counted separately by the service.`);
    } else {
      for (const area of areas) area.count = facilities.points.filter((point) => pointInRings(point, area.rings)).length;
    }
    for (const area of areas) {
      const population = Number(deps.profileFor?.(area.name, level)?.population);
      area.population = Number.isFinite(population) && population > 0 ? population : null;
      area.perCapita = area.population ? (area.count / area.population) * 1e5 : null;
      area.density = area.areaM2 ? (area.count / area.areaM2) * 1e9 : 0;
      area.nearestM = facilities.points.reduce((best, point) => Math.min(best, haversineMeters(area.point, point)), Infinity);
    }
    return { detail: `Point-in-polygon containment for ${areas.length} ${areaLabel(level, areas.length)}; density per 1,000 km² and nearest-facility distance from each centre.` };
  });

  const ascending = goal.order === "asc";
  // With population (DOSM, district_profiles.csv) for every area, rank by
  // facilities per 100,000 people; among equals, more people = worse served.
  const byPopulation = areas.every((area) => area.population);
  const ranked = [...areas].sort((a, b) =>
    byPopulation
      ? ascending
        ? a.perCapita - b.perCapita || b.population - a.population || b.nearestM - a.nearestM
        : b.perCapita - a.perCapita || a.nearestM - b.nearestM
      : ascending
        ? a.count - b.count || a.density - b.density || b.nearestM - a.nearestM
        : b.count - a.count || b.density - a.density || a.nearestM - b.nearestM,
  );
  if (!byPopulation && deps.profileFor) adaptations.push(`Population is not available for every ${areaLabel(level, 1)} here, so the ranking uses facility counts and density only.`);
  const top = ranked.slice(0, 5);

  const graphResult = await lookupGraph(trace, deps, place, top);
  const graph = [];
  await trace.run("integrate-results", "integration", "Integrate spatial and graph results", () => {
    for (const area of ranked.slice(0, 12)) graph.push([area.name, `HAS ${area.count} ${area.count === 1 ? kind.singular.toUpperCase() : kind.plural.toUpperCase()}`, scopeName]);
    for (const edge of graphResult.edges || []) graph.push(edge);
    return { detail: `${graph.length} relationship(s) for the knowledge graph view.` };
  });

  const describe = (area) => {
    const nearest = Number.isFinite(area.nearestM) ? `nearest ${kind.singular} ${formatDistance(area.nearestM)} from the centre` : `no ${kind.singular} found nearby`;
    const people = area.population ? `, population ${area.population.toLocaleString("en-US")}, ${area.perCapita.toFixed(1)} per 100,000 people` : "";
    return `${area.count} ${area.count === 1 ? kind.singular : kind.plural}${people}, ${area.density.toFixed(1)} per 1,000 km², ${nearest}`;
  };
  const markers = top.map((area) => ({
    label: area.name,
    type: areaLabel(level, 1),
    latitude: area.point[1],
    longitude: area.point[0],
    hasCoordinates: true,
    distance: `${area.count} ${kind.plural}`,
    description: `${area.name}: ${describe(area)}${area.approximate ? " (approximate boundary)" : ""}.`,
    source: "AFED OSM",
  }));
  const related = ranked.slice(0, MAX_LISTED).map((area) => ({ name: area.name, type: areaLabel(level, 1), note: describe(area) }));

  const mapConfiguration = await trace.run("configure-map", "map_control", "Generate map configuration", () => {
    const config = {
      mapType: kind.mapType,
      thematicLayers: [kind.thematic[0], level === "state" ? "adm-states" : "adm-districts", "adm-states"].filter((key, index, list) => list.indexOf(key) === index),
      highlightArea: place?.rings ? { name: place.name, rings: place.rings } : null,
      highlightAreas: top.map((area, index) => ({ name: area.name, rings: area.rings, tone: ascending ? "warning" : "positive", rank: index + 1 })),
      extent: boundsOf((place?.rings || top.flatMap((area) => area.rings)).flat()),
      markerCount: markers.length,
    };
    return { value: config, detail: `${kind.mapType} map; highlight the ${top.length} ${ascending ? "least" : "best"} served ${areaLabel(level, top.length)}; layers ${config.thematicLayers.join(", ")}.` };
  });

  const where = scopeName === "Malaysia" ? "in Malaysia" : `in ${scopeName}`;
  const list = top.map((area) => `${area.name} (${describe(area)})`).join("; ");
  const zero = areas.filter((area) => area.count === 0).length;
  const answer = [
    ascending
      ? `Based on the mapped data, the ${areaLabel(level, 2)} ${where} with the poorest ${kind.singular} access are: ${list}.`
      : `The ${areaLabel(level, 2)} ${where} with the most ${kind.plural} are: ${list}.`,
    zero && ascending ? `${zero} of ${areas.length} ${areaLabel(level, areas.length)} have no mapped ${kind.singular} at all.` : "",
    byPopulation
      ? `Access is ranked by mapped ${kind.plural} per 100,000 people (population from DOSM), with density and the straight-line distance to the nearest one as supporting measures. Unmapped facilities in OpenStreetMap are not counted.`
      : `Access is measured by the number of mapped ${kind.plural} in each ${areaLabel(level, 1)}, their density and the straight-line distance to the nearest one. Unmapped facilities in OpenStreetMap are not counted.`,
    ...adaptations,
  ].filter(Boolean).join(" ");

  return finishReply({
    message,
    goal,
    trace,
    answer,
    focus: scopeName,
    title: `${kind.singular} access by ${areaLabel(level, 1)} – ${scopeName}`,
    mapType: kind.mapType,
    markers,
    related,
    graph,
    mapConfiguration,
    spatialAnalysis: {
      queryType: "Area comparison (containment + proximity)",
      center: scopeName,
      rule: `Count ${kind.plural} inside each ${areaLabel(level, 1)}; rank ${ascending ? "fewest" : "most"} first`,
      resultCount: areas.length,
      explanation: `Facilities from the AFED OSM service were assigned to ${areaLabel(level, 2)} by point-in-polygon containment. Ties are broken by density and nearest-facility distance.`,
      results: related.map((item, index) => ({ ...item, distance: ranked[index] ? `${ranked[index].count} ${kind.plural}` : undefined, source: "AFED OSM" })),
    },
    dataSources: ["AFED OSM MapServer", ...(graphResult.matched ? [graphResult.source] : [])],
  });
}

// ---------------------------------------------------------------------------
// Connectivity between two areas
// ("Show highways connecting Selangor and Kuala Lumpur")
// Adjacent areas: roads crossing the shared boundary. Non-adjacent areas:
// named roads crossing both boundaries. This is not route planning.
// ---------------------------------------------------------------------------
function circleRings([lon, lat], radiusM, steps = 48) {
  const ring = [];
  for (let i = 0; i <= steps; i += 1) {
    const angle = (2 * Math.PI * i) / steps;
    ring.push([lon + (radiusM / (111320 * Math.cos((lat * Math.PI) / 180))) * Math.cos(angle), lat + (radiusM / 110540) * Math.sin(angle)]);
  }
  return [ring];
}

function sharedBorderPaths(ringsA, ringsB, toleranceM = 1500) {
  const paths = [];
  for (const ring of ringsA) {
    let current = [];
    for (const vertex of ring) {
      if (pointToPathsMeters(vertex, ringsB) <= toleranceM) current.push(vertex);
      else {
        if (current.length >= 2) paths.push(current);
        current = [];
      }
    }
    if (current.length >= 2) paths.push(current);
  }
  return paths;
}

async function runConnection(message, goal, trace, deps) {
  const kind = goal.targets[0];
  const adaptations = [];
  const places = [];
  for (const [index, text] of goal.places.entries()) {
    const resolved = await trace.run(`resolve-place-${index + 1}`, "gazetteer", `Resolve place ${index + 1}`, async () => {
      const value = await resolvePlace(text);
      if (!value) return { status: "failed", detail: `"${text}" was not found in the Malaysia Gazetteer 2022 or AFED OSM places.` };
      return { value, detail: `${value.name} → ${value.level}${value.rings ? " with boundary polygon" : ""} (${value.source}).` };
    });
    if (!resolved) return { failed: "place_not_found", goal, workflow: trace.operations };
    if (!resolved.rings) {
      resolved.rings = circleRings(resolved.point, resolved.fallbackRadius || 5000);
      resolved.approximateBoundary = true;
      adaptations.push(`${resolved.name} has no boundary polygon, so a ${formatDistance(resolved.fallbackRadius || 5000)} circle around it was used.`);
    }
    places.push(resolved);
  }
  const [a, b] = places;

  const border = await trace.run("shared-border", "spatial_query", "Find shared boundary", () => {
    const value = sharedBorderPaths(a.rings, b.rings);
    const vertices = value.reduce((sum, path) => sum + path.length, 0);
    return { value, detail: value.length ? `${a.name} and ${b.name} share a boundary (${vertices} boundary vertices within 1.5 km).` : `${a.name} and ${b.name} do not share a boundary.` };
  });

  let items;
  let via = null;
  const adjacent = border.length > 0;
  if (!adjacent) {
    // FR7-03 adaptation: look for a state that borders both areas and report
    // the boundary crossings on each leg (A → via → B).
    via = await trace.run("find-intermediate", "spatial_query", "Find an area bordering both", async () => {
      const states = await fetchComparisonAreas("state", null);
      const pathLength = (paths) => paths.reduce((sum, path) => sum + path.length, 0);
      const candidates = states
        .filter((state) => !state.approximate && ![a.name, b.name].includes(state.name))
        .map((state) => ({ state, legA: sharedBorderPaths(a.rings, state.rings), legB: sharedBorderPaths(state.rings, b.rings) }))
        .filter((candidate) => candidate.legA.length && candidate.legB.length)
        .sort((x, y) => pathLength(y.legA) + pathLength(y.legB) - pathLength(x.legA) - pathLength(x.legB));
      const value = candidates[0] || null;
      return { value, status: value ? "adapted" : "skipped", detail: value ? `${value.state.name} borders both ${a.name} and ${b.name}.` : "No single state borders both areas." };
    });
  }
  if (via) {
    const [legA, legB] = await Promise.all([
      fetchKindFeatures(kind, { type: "polyline", paths: via.legA }),
      fetchKindFeatures(kind, { type: "polyline", paths: via.legB }),
    ]);
    trace.note(`spatial-${kind.key}`, "spatial_query", `Spatial query: ${kind.plural} on each leg`,
      `${legA.items.length} cross ${a.name}–${via.state.name}; ${legB.items.length} cross ${via.state.name}–${b.name}.`, "completed");
    const onB = new Set(legB.items.map((item) => item.name.toLowerCase()));
    const through = legA.items.filter((item) => onB.has(item.name.toLowerCase()));
    via.through = through;
    via.legAItems = legA.items;
    via.legBItems = legB.items;
    items = [...through, ...legA.items.filter((item) => !onB.has(item.name.toLowerCase())), ...legB.items.filter((item) => !through.some((t) => t.name.toLowerCase() === item.name.toLowerCase()))];
    via.bRings = via.state.rings;
  } else if (adjacent) {
    const result = await trace.run(`spatial-${kind.key}`, "spatial_query", `Spatial query: ${kind.plural} crossing the boundary`, async () => {
      const value = await fetchKindFeatures(kind, { type: "polyline", paths: border });
      return { value, detail: `${value.items.length} named ${kind.plural} intersect the ${a.name}–${b.name} boundary (${value.rawCount} segments).` };
    });
    items = result.items;
  } else {
    const [crossA, crossB] = await Promise.all([
      trace.run(`spatial-${kind.key}-1`, "spatial_query", `Spatial query: ${kind.plural} crossing ${a.name}`, async () => {
        const value = await fetchKindFeatures(kind, { type: "polyline", paths: a.rings });
        return { value, detail: `${value.items.length} named ${kind.plural} cross the ${a.name} boundary.` };
      }),
      trace.run(`spatial-${kind.key}-2`, "spatial_query", `Spatial query: ${kind.plural} crossing ${b.name}`, async () => {
        const value = await fetchKindFeatures(kind, { type: "polyline", paths: b.rings });
        return { value, detail: `${value.items.length} named ${kind.plural} cross the ${b.name} boundary.` };
      }),
    ]);
    const namesB = new Set(crossB.items.map((item) => item.name.toLowerCase()));
    items = crossA.items.filter((item) => namesB.has(item.name.toLowerCase()));
    trace.note("adapt-non-adjacent", "adaptation", "Adapt: non-adjacent areas", `No shared boundary; kept ${items.length} ${kind.plural} that cross both boundaries.`);
  }
  if (!via) items.sort((x, y) => (y.segments || 1) - (x.segments || 1) || y.lengthM - x.lengthM);

  const graphResult = await lookupGraph(trace, deps, a, items.slice(0, MAX_LISTED));
  const graph = [];
  await trace.run("integrate-results", "integration", "Integrate spatial and graph results", () => {
    for (const item of items.slice(0, 15)) graph.push([a.name, `CONNECTED_BY ${item.name}`, b.name], [item.name, "CROSSES_BOUNDARY", adjacent ? `${a.name}–${b.name}` : b.name]);
    for (const edge of graphResult.edges || []) graph.push(edge);
    return { detail: `${graph.length} relationship(s) for the knowledge graph view.` };
  });

  const markers = items.slice(0, MAX_MARKERS).map((item) => ({
    label: item.name,
    type: readableClass(item),
    fclass: item.fclass || undefined,
    latitude: item.point[1],
    longitude: item.point[0],
    hasCoordinates: true,
    description: `${item.name} (${readableClass(item)}) ${adjacent ? `crosses the ${a.name}–${b.name} boundary` : via ? `crosses a boundary on the way via ${via.state.name}` : `crosses both the ${a.name} and ${b.name} boundaries`}.`,
    source: "AFED OSM",
  }));
  const related = items.slice(0, MAX_LISTED).map((item) => ({ name: item.name, type: readableClass(item), note: markers.find((marker) => marker.label === item.name)?.description || "" }));

  const mapConfiguration = await trace.run("configure-map", "map_control", "Generate map configuration", () => {
    const config = {
      mapType: "transport",
      thematicLayers: [...kind.thematic, "adm-states"].filter((key, index, list) => list.indexOf(key) === index),
      highlightAreas: [
        { name: a.name, rings: a.rings, tone: "primary", approximate: a.approximateBoundary },
        { name: b.name, rings: b.rings, tone: "secondary", approximate: b.approximateBoundary },
        ...(via ? [{ name: via.state.name, rings: via.state.rings, tone: "muted" }] : []),
      ],
      highlightLines: items.slice(0, 40).map((item) => ({ name: item.name, paths: item.paths })),
      // Adjacent areas: zoom to the shared boundary where the connections are.
      extent: adjacent
        ? expandBounds(boundsOf(border.flat()), 3000)
        : boundsOf([...a.rings.flat(), ...b.rings.flat(), ...(via ? via.state.rings.flat() : [])]),
      markerCount: markers.length,
    };
    return { value: config, detail: `Transport map; outline ${a.name} and ${b.name}; draw ${config.highlightLines.length} connecting ${kind.plural}.` };
  });

  const plural = (count) => (count === 1 ? kind.singular : kind.plural);
  const verb = (count) => (count === 1 ? "crosses" : "cross");
  const list = (values, limit = 6) => `${values.slice(0, limit).map((item) => item.name).join(", ")}${values.length > limit ? ` and ${values.length - limit} more` : ""}`;
  let summary;
  if (via) {
    summary = `${a.name} and ${b.name} do not share a boundary, but both border ${via.state.name}.` +
      (via.through.length ? ` ${list(via.through, 4)} ${via.through.length === 1 ? "runs" : "run"} from ${a.name} through ${via.state.name} to ${b.name}.` : "") +
      ` ${a.name}–${via.state.name}: ${via.legAItems.length ? list(via.legAItems, 4) : `no named ${kind.plural}`}. ${via.state.name}–${b.name}: ${via.legBItems.length ? list(via.legBItems, 4) : `no named ${kind.plural}`}.`;
  } else if (!items.length) {
    summary = `I could not find a named ${kind.singular} that ${adjacent ? `crosses the boundary between ${a.name} and ${b.name}` : `crosses both ${a.name} and ${b.name}`} in the AFED OpenStreetMap data.${adjacent ? "" : " The two areas do not share a boundary and no single state borders both, so travel passes through several areas (route planning is not supported)."}`;
  } else if (adjacent) {
    summary = `${a.name} and ${b.name} share a boundary. ${items.length} named ${plural(items.length)} ${verb(items.length)} it, connecting the two areas: ${list(items)}.`;
  } else {
    summary = `${a.name} and ${b.name} do not share a boundary. ${items.length} named ${plural(items.length)} ${verb(items.length)} both boundaries: ${list(items)}.`;
  }
  const answer = [summary, `This is based on where the mapped ${kind.plural} cross area boundaries, not a travel route.`, ...adaptations].join(" ");

  return finishReply({
    message,
    goal,
    trace,
    answer,
    focus: `${a.name} – ${b.name}`,
    title: `${kind.plural} connecting ${a.name} and ${b.name}`,
    mapType: "transport",
    markers,
    related,
    graph,
    mapConfiguration,
    spatialAnalysis: {
      queryType: "Connectivity query (boundary intersection)",
      center: `${a.name} – ${b.name}`,
      rule: adjacent ? `${kind.plural} intersecting the shared boundary` : `${kind.plural} crossing both boundaries`,
      resultCount: items.length,
      explanation: "Major roads (motorway, trunk, primary) or railways from the AFED OSM service were intersected with the area boundaries.",
      results: related.map((item) => ({ ...item, source: "AFED OSM" })),
    },
    dataSources: ["AFED OSM MapServer", ...(graphResult.matched ? [graphResult.source] : [])],
  });
}

export function createPlannerCinematic(reply) {
  const focus = reply.focus || "Malaysia";
  const config = reply.mapConfiguration || {};
  const markers = reply.mapMarkers || [];
  const kindText = reply.title?.split(" – ")[0] || "results";
  const scenes = [
    {
      title: "Scene 1: Malaysia overview",
      narration: `We begin with the whole of Malaysia, then fly to ${focus} to answer the question: ${reply.query}`,
      mapAction: "overview",
      focus: "Malaysia",
    },
    {
      title: `Scene 2: Into ${focus}`,
      narration: config.highlightArea
        ? `This orange outline is the ${focus} boundary from the AFED OSM data${reply.interpretation?.intent === "locate" ? "." : ". Everything in this answer was searched inside it."}`
        : config.searchRadius
          ? `The dashed circle marks the ${formatDistance(config.searchRadius.radiusM)} search radius around ${focus}.`
          : config.highlightLine
            ? `The orange line traces ${focus} across the map.`
            : `${focus} is now in view.`,
      mapAction: "zoom",
      mapType: reply.recommendedMapType,
      focus,
    },
  ];
  if (config.thematicLayers?.length) {
    scenes.push({
      title: "Scene 3: Thematic layers",
      narration: `The ${reply.recommendedMapType} map is switched on with ${config.thematicLayers.length} thematic layer(s), so the ${kindText.toLowerCase()} can be read in their geographic context.`,
      mapAction: "switch_layer",
      mapType: reply.recommendedMapType,
      focus,
    });
  }
  markers.slice(0, 4).forEach((marker, index) => {
    scenes.push({
      title: `Stop ${index + 1}: ${marker.label}`,
      narration: `${index === 0 ? "First" : index === 3 ? "Finally" : "Next"}, ${marker.label}. ${marker.description || ""}`.trim(),
      mapAction: "highlight",
      focus: marker.label,
    });
  });
  scenes.push({
    title: `Final scene: ${focus}`,
    narration: `${reply.userFriendlyAnswer} Data: ${(reply.dataSources || ["AFED OSM MapServer"]).join(", ")}.`,
    mapAction: "zoom",
    focus,
  });
  return {
    mode: "data_driven_guided_exploration",
    description: "Guided tour generated from the dynamic workflow result: animated overview, area, result stops and summary.",
    scenes,
  };
}

export function isAfedError(error) {
  return error instanceof AfedServiceError;
}
