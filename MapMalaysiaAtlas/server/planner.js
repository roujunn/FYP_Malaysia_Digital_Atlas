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
  /\b(in|inside|within|at|near|nearby|around|close to|next to|of|from|to|across|throughout|for|di|dekat|berhampiran|sekitar)\s+(.+?)(?=$|[?!.,;:]|\s+(?:that|which|with|within|and|near|for|by|using|via|having|have|has|where|in|along|on|is|are|was|were)\b)/gi;
const PRICE_WORDS = /\b(cheap\w*|affordable|budget|inexpensive|expensive|pric\w*|cost\w*|per night)\b/i;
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

// "Compare Grand Hyatt and Hotel Maya", "Which is better, X or Y?", "X vs Y"
// Returns the two names, plus a context area from a trailing "in Kuala Lumpur".
const COMPARE_PATTERNS = [
  /^\s*(?:please\s+|can you\s+)?compare\s+(?:the\s+)?(.+?)\s+(?:and|with|vs\.?|versus|to)\s+(?:the\s+)?(.+?)[?.!]*$/i,
  /\b(?:which|what)(?:\s+one)?\s+is\s+(?:better|nicer|bigger|larger|smaller|closer|nearer|cheaper|more\s+\w+)\s*[,:]?\s*(?:between\s+|for\s+me\s*[,:]?\s*)?(?:the\s+)?(.+?)\s+(?:or|and)\s+(?:the\s+)?(.+?)[?.!]*$/i,
  /\bdifferences?\s+between\s+(?:the\s+)?(.+?)\s+and\s+(?:the\s+)?(.+?)[?.!]*$/i,
  /^\s*(.+?)\s+(?:vs\.?|versus)\s+(.+?)[?.!]*$/i,
];
function isOnlyFeatureWords(text, extraKeywords) {
  const matches = findKindMatches(text, extraKeywords);
  const rest = matches.reduce((value, match) => value.replace(new RegExp(`\\b${escapeRegex(match.keyword)}\\b`, "i"), ""), text);
  return matches.length > 0 && !rest.replace(/\b(the|a|an|all|some|of|in|near|and|or)\b/gi, "").trim();
}
function parseComparePlaces(text, extraKeywords) {
  for (const pattern of COMPARE_PATTERNS) {
    const match = text.match(pattern);
    if (!match) continue;
    let [first, second] = [match[1], match[2]].map((value) => value.trim().replace(/^the\s+/i, ""));
    let area = "";
    const trailing = second.match(/^(.+?)\s+(?:in|at|di)\s+([A-Z].+)$/);
    if (trailing) [, second, area] = trailing;
    if (!first || !second || first.length > 80 || second.length > 80) return null;
    // "compare hotels and restaurants in Melaka" names feature types, not places.
    if (isOnlyFeatureWords(first, extraKeywords) || isOnlyFeatureWords(second, extraKeywords)) return null;
    return { places: [first, second], area };
  }
  return null;
}

// "How can I travel to Penang?", "how to get to Langkawi by ferry", "getting around Penang"
const TRAVEL_PATTERN =
  /\b(?:how\s+(?:do|can|should|could|would)\s+(?:i|we|you|one)\s+|how\s+to\s+|ways?\s+to\s+|best\s+way\s+to\s+|getting\s+|i\s+want\s+to\s+)(get|go|travel|reach|come|getting|around)\b\s*(to|around|into)?\s+(.+?)[?.!]*$/i;
const TRAVEL_MODES = { ferry: /\b(ferry|ferries|boat|feri)\b/i, rail: /\b(train|rail|ktm|ets|keretapi)\b/i, air: /\b(fly|flight|plane|air|airport)\b/i, road: /\b(car|drive|driving|road|bus)\b/i };
export function travelModeOf(text) {
  return Object.entries(TRAVEL_MODES).find(([, pattern]) => pattern.test(text))?.[0] || null;
}
function parseTravel(text, extraKeywords) {
  if (/\bfrom\b/i.test(text)) return null;
  const match = text.match(TRAVEL_PATTERN);
  if (!match) return null;
  const around = match[1].toLowerCase() === "around" || (match[2] || "").toLowerCase() === "around";
  if (!match[2] && match[1].toLowerCase() !== "around" && match[1].toLowerCase() !== "reach") return null;
  const destination = match[3]
    .replace(/\s+(?:by|using|via|with)\s+.+$/i, "")
    .replace(/^(?:the\s+)?/i, "")
    .trim();
  if (!destination || destination.length > 60 || isOnlyFeatureWords(destination, extraKeywords) || /^(me|here|there|it)$/i.test(destination)) return null;
  // "how do I get to the nearest hospital" is a feature search, not a destination.
  if (/\b(nearest|closest|a|an|any|some)\b/i.test(destination)) return null;
  return { destination, around };
}

// "Which districts have poor hospital access?", "states with the most schools"
const COMPARE_AREAS = /\b(?:which|what|rank|compare|list)\b[^?]*?\b(districts?|daerah|states?|negeri)\b|\b(districts?|states?)\s+(?:with|that have|having|have|has|lacking|without)\b/i;
const POOR_WORDS = /\b(poor|poorest|low|lowest|lack|lacking|few|fewer|fewest|least|limited|underserved|without|worst|insufficient|inadequate|no)\b/i;
const RICH_WORDS = /\b(most|more|highest|best|good|better|many)\b/i;

export function interpretGoal(message, options = {}) {
  const text = String(message || "").trim();
  const base = { targets: [], reference: null, accessibility: null, radius: null, superlative: null, countOnly: false, keywords: [] };
  const comparison = parseComparePlaces(text, options.extraKeywords);
  if (comparison) return { ...base, intent: "compare_places", places: comparison.places, placeText: comparison.places[0], contextArea: comparison.area };
  const travel = parseTravel(text, options.extraKeywords);
  if (travel) return { ...base, intent: "travel_to", places: [travel.destination], placeText: travel.destination, around: travel.around };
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
export function createTrace() {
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
  if (item.areaM2) return `land area ${formatArea(item.areaM2)}`;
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

// Why some results stand out: review ratings and star ratings from the
// Sub-project 1 knowledge graph. Results are listed by distance, so this tells
// the user which ones are best reviewed rather than only nearest.
function highlightSentence(items) {
  const rated = items
    .filter((item) => Number(item.kg?.rating) && Number(item.kg?.details?.user_ratings_total || 0) >= 50)
    .sort((x, y) => Number(y.kg.rating) - Number(x.kg.rating) || Number(y.kg.details.user_ratings_total) - Number(x.kg.details.user_ratings_total))
    .slice(0, 3);
  const fiveStar = items.filter((item) => Number(item.kg?.details?.stars) >= 5).slice(0, 4);
  const parts = [];
  if (rated.length) parts.push(`Best reviewed: ${rated.map((item) => `${item.name} (${item.kg.rating}/5 from ${Number(item.kg.details.user_ratings_total).toLocaleString("en-US")} reviews)`).join(", ")}.`);
  if (fiveStar.length) parts.push(`5-star: ${fiveStar.map((item) => item.name).join(", ")}.`);
  return parts.length ? `${parts.join(" ")} The list is ordered by distance, so the nearest is not always the best rated.` : "";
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
    // Perlis: the only district-level area is the state itself, unnamed.
    if (!items.length && kind.pluralOnly && section.unnamedAreas) {
      sentences.push(`${where} is not divided into separate ${kind.plural}: the map has one ${kind.singular}-level area there and no separately named ${kind.plural}.`);
      continue;
    }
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
      const highlight = highlightSentence(items);
      if (highlight) sentences.push(highlight);
      continue;
    }
    if (goal.intent === "accessibility" && accessibilitySummary) {
      const { passing, checked, radius, mode } = accessibilitySummary;
      const modeText = mode === "rail" ? "a rail/LRT/MRT/monorail station" : "a bus stop or station";
      sentences.push(passing.length
        ? `${passing.length} of ${checked} ${kind.plural} in ${where} are within ${formatDistance(radius)} (straight-line) of ${modeText}.\nClosest to a station:\n${passing.slice(0, 4).map((item) => `• ${item.name}: ${formatDistance(item.nearest.distanceM)} from ${item.nearest.name}`).join("\n")}`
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
    const highlight = kind.measure ? "" : highlightSentence(items).replace(" The list is ordered by distance, so the nearest is not always the best rated.", "");
    sentences.push(`I found ${count.toLocaleString()} ${count === 1 ? kind.singular : kind.plural} in ${where}${exceeded ? " (the service returns at most 2,000 per query, so the list is partial)" : ""}. ${highlight || `${kind.measure ? "The largest are" : "Examples include"} ${joinNames(items, 4, Boolean(kind.measure))}.`}`);
  }

  if (place?.approximateBoundary) sentences.push(`Note: the service has no official ${place.name} boundary, so an approximate state envelope was used.`);
  if (adaptations.length) sentences.push(adaptations.join(" "));
  // A sentence that ends in a bullet list starts the next one on a new line.
  return sentences.reduce((text, sentence) => (text ? `${text}${text.includes("\n") ? "\n" : " "}${sentence}` : sentence), "");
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
  if (PRICE_WORDS.test(message) && goal.targets.some((kind) => kind.mapType === "tourism")) {
    adaptations.push("The map data has no prices, so I cannot rank by cost; review ratings and star class are shown instead where available.");
  }

  await trace.run("interpret-goal", "nlp", "Interpret user goal", () => ({
    detail: `${deps.goalSource ? `${deps.goalSource}: ` : ""}intent ${goal.intent}; ${goal.targets.length ? `target ${goal.targets.map((kind) => kind.plural).join(" + ")}` : "no feature target"}${goal.reference ? `; reference ${goal.reference.plural}` : ""}${goal.places?.length ? `; places "${goal.places.join('" and "')}"` : goal.placeText ? `; place "${goal.placeText}"` : ""}${goal.compareLevel ? `; compare ${goal.compareLevel}s (${goal.order === "asc" ? "fewest first" : "most first"})` : ""}${goal.radius ? `; radius ${formatDistance(goal.radius)}` : ""}${goal.superlative ? `; rank by "${goal.superlative}"` : ""}${goal.countOnly ? "; count" : ""}.`,
  }));

  if (goal.intent === "compare_areas") return runCompareAreas(message, goal, trace, deps);
  if (goal.intent === "connect") return runConnection(message, goal, trace, deps);
  if (goal.intent === "compare_places") return runComparePlaces(message, goal, trace, deps);
  if (goal.intent === "travel_to") return runTravelGuide(message, goal, trace, deps);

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
          const byNearest = (a, b) => a.nearest.distanceM - b.nearest.distanceM;
          let passing = withNearest.filter((item) => item.nearest && item.nearest.distanceM <= refRadius).sort(byNearest);
          let usedRadius = refRadius;
          if (!passing.length && withNearest.some((item) => item.nearest)) {
            usedRadius = refRadius * 2;
            passing = withNearest.filter((item) => item.nearest && item.nearest.distanceM <= usedRadius).sort(byNearest);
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
    // Districts and mukims: the raw count is polygon pieces (one district can be
    // several parts, plus unnamed slivers), so count the named areas instead.
    const unnamedAreas = kind.pluralOnly && !items.length ? result.rawCount || 0 : 0;
    const total = kind.pluralOnly ? items.length || (unnamedAreas ? 1 : 0) : result.total;
    sections.push({ kind, items, total, unnamedAreas, exceeded: result.exceeded, radius: goal.reference ? result.referenceRadius : radius });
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
export function finishReply({ message, goal, trace, answer, focus, title, mapType, markers, related, graph, mapConfiguration, spatialAnalysis, dataSources }) {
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

// The per-population order can differ from the plain count ("most hospitals":
// Putrajaya per person, Selangor by number). State the count leader too.
function rawCountSentence(areas, ranked, ascending, kind) {
  const byCount = [...areas].sort((a, b) => (ascending ? a.count - b.count : b.count - a.count));
  const lead = byCount[0];
  if (!lead || lead === ranked[0]) return "";
  if (ascending) {
    const none = byCount.filter((area) => area.count === 0);
    if (none.length > 1) return `By number alone, ${none.length} have none: ${none.slice(0, 5).map((area) => area.name).join(", ")}${none.length > 5 ? " and others" : ""}.`;
    return `By number alone, ${lead.name} has the fewest (${lead.count}).`;
  }
  return `By number alone, ${lead.name} has the most (${lead.count} ${lead.count === 1 ? kind.singular : kind.plural}).`;
}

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
      : byPopulation
        ? `Adjusted for population, the ${areaLabel(level, 2)} ${where} with the most ${kind.plural} per 100,000 people are: ${list}.`
        : `The ${areaLabel(level, 2)} ${where} with the most ${kind.plural} are: ${list}.`,
    byPopulation ? rawCountSentence(areas, ranked, ascending, kind) : "",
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
      // Every area's raw numbers, for callers that rank differently (data agent).
      areaFigures: areas.map((area) => ({
        name: area.name,
        count: area.count,
        population: area.population,
        perCapita: area.perCapita === null ? null : Number(area.perCapita.toFixed(1)),
      })),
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
    places.push(resolved);
  }
  const [a, b] = places;

  // "How do I get from A to B?" without asking for roads or railways is a trip
  // question: answer with the stations (and airports) at both ends.
  const trip = isTripQuestion(message) ? await planTrip(trace, a, b) : null;
  if (trip && trip.distanceM <= TRIP_LOCAL_M) return tripReply(message, goal, trace, deps, a, b, trip);

  for (const resolved of places) {
    if (!resolved.rings) {
      resolved.rings = circleRings(resolved.point, resolved.fallbackRadius || 5000);
      resolved.approximateBoundary = true;
      adaptations.push(`${resolved.name} has no boundary polygon, so a ${formatDistance(resolved.fallbackRadius || 5000)} circle around it was used.`);
    }
  }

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
  const answer = trip
    ? [`${a.name} and ${b.name} are about ${formatDistance(trip.distanceM)} apart (straight-line).`, ...trip.lines, `• By road: ${summary}`,
      "This lists the transport links in the map data; it is not a timetable or a route planner.", ...adaptations].join("\n")
    : [summary, `This is based on where the mapped ${kind.plural} cross area boundaries, not a travel route.`, ...adaptations].join(" ");
  if (trip) markers.unshift(...trip.markers.filter((marker) => !markers.some((other) => other.label === marker.label)));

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

// ---------------------------------------------------------------------------
// Comparing two named places ("Compare Grand Hyatt and Hotel Maya",
// "Selangor vs Johor"). Facts come from the Sub-project 1 knowledge graph
// (entity type, district, stars, rooms, rating, nearby attractions) or the
// DOSM profiles for areas; the nearest rail station and the distance between
// the two places are measured on the AFED data. No price data exists, so the
// answer never claims one place is cheaper.
// ---------------------------------------------------------------------------
const AREA_ENTITY_TYPES = new Set(["State", "District", "Division", "Mukim"]);
const number = (value) => Number(String(value ?? "").replace(/,/g, ""));
const formatCount = (value) => number(value).toLocaleString("en-US");

async function runComparePlaces(message, goal, trace, deps) {
  const subjects = [];
  // "Compare X and Y in Kuala Lumpur": prefer entities in that area.
  const contextArea = goal.contextArea ?? (message.match(/\b(?:in|at)\s+([A-Z][A-Za-z' -]+?)\s*[?.!]*$/) || [])[1] ?? "";
  for (const [index, text] of goal.places.slice(0, 2).entries()) {
    const subject = await trace.run(`resolve-place-${index + 1}`, "knowledge_graph", `Resolve "${text}"`, async () => {
      const found = deps.findEntity?.(text, { area: contextArea });
      if (found?.point && !AREA_ENTITY_TYPES.has(found.entity.entity_type)) {
        const { entity, details, relations } = found;
        const inArea = (type) => relations.find((relation) => relation.type === type)?.target;
        return {
          value: {
            kind: "place",
            name: entity.name,
            type: entity.subtype || entity.entity_type,
            entityType: entity.entity_type,
            point: found.point,
            district: entity.district || inArea("IN_DISTRICT") || "",
            state: entity.state || inArea("IN_STATE") || "",
            details: details || {},
            rating: entity.rating ? { value: entity.rating, reviews: entity.user_ratings_total, source: entity.rating_source } : null,
            nearby: relations.filter((relation) => relation.type === "NEAR_ATTRACTION" && relation.distanceM).sort((a, b) => a.distanceM - b.distanceM),
          },
          detail: `${entity.name} → ${entity.entity_type} in the Sub-project 1 knowledge graph (${entity.entity_id}).`,
        };
      }
      const place = await resolvePlace(text);
      if (!place) return { status: "failed", detail: `"${text}" was not found in the knowledge graph, the Malaysia Gazetteer 2022 or AFED OSM places.` };
      const level = ["state", "district"].includes(place.level) ? place.level : null;
      return {
        value: { kind: level ? "area" : "place", name: place.name, type: place.level, point: place.point, rings: place.rings, level, profile: level ? deps.profileFor?.(place.name, level) : null, details: {}, nearby: [] },
        detail: `${place.name} → ${place.level} (${place.source}).`,
      };
    });
    if (!subject) return { failed: "place_not_found", goal, workflow: trace.operations };
    subjects.push(subject);
  }
  const [a, b] = subjects;
  // A distance between two state or district centres says little, so it is only given for places.
  const apart = a.point && b.point && a.kind === "place" && b.kind === "place" ? haversineMeters(a.point, b.point) : null;
  const pointSubjects = subjects.filter((subject) => subject.kind === "place" && subject.point);

  // Nearest rail station within 3 km of each place (AFED OSM transport layers).
  if (pointSubjects.length) {
    await trace.run("spatial-rail_station", "spatial_query", "Spatial query: nearest rail station", async () => {
      const stationKind = FEATURE_KIND_INDEX.rail_station;
      const found = await Promise.all(pointSubjects.map((subject) =>
        fetchKindFeatures(stationKind, { type: "point", point: subject.point, distance: 3000 }).catch(() => ({ items: [] }))));
      pointSubjects.forEach((subject, index) => {
        subject.station = attachNearest([subject], found[index].items)[0].nearest;
      });
      return { detail: pointSubjects.map((subject) => `${subject.name}: ${subject.station ? `${subject.station.name} (${formatDistance(subject.station.distanceM)})` : "no station within 3 km"}`).join("; ") };
    });
  }

  const graphResult = await lookupGraph(trace, deps, null, pointSubjects.map((subject) => ({ name: subject.name, point: subject.point })));
  const graph = [];
  await trace.run("integrate-results", "integration", "Integrate spatial and graph results", () => {
    if (apart !== null) graph.push([a.name, `DISTANCE (${formatDistance(apart)})`, b.name]);
    for (const subject of subjects) {
      if (subject.district) graph.push([subject.name, "IN_DISTRICT", subject.district]);
      if (subject.state) graph.push([subject.name, "IN_STATE", subject.state]);
      if (subject.station) graph.push([subject.name, `NEAR_STATION (${formatDistance(subject.station.distanceM)})`, subject.station.name]);
      for (const near of subject.nearby.slice(0, 3)) graph.push([subject.name, `NEAR_ATTRACTION (${formatDistance(near.distanceM)})`, near.target]);
    }
    for (const edge of graphResult.edges || []) if (!graph.some((existing) => existing.join("|") === edge.join("|"))) graph.push(edge);
    return { detail: `${graph.length} relationship(s) comparing ${a.name} and ${b.name}.` };
  });

  // Facts per place, only the ones the data actually holds.
  const facts = (subject) => {
    if (subject.kind === "area") {
      const profile = subject.profile || {};
      return [
        profile.population && `population ${formatCount(profile.population)} (${profile.population_year || "DOSM"})`,
        profile.area_km2 && `area ${formatCount(Math.round(number(profile.area_km2)))} km²`,
        profile.population && profile.area_km2 && `${formatCount(Math.round(number(profile.population) / number(profile.area_km2)))} people per km²`,
        profile.income_median && `median household income RM ${formatCount(profile.income_median)} a month`,
        profile.poverty_rate && `poverty rate ${profile.poverty_rate}%`,
      ].filter(Boolean);
    }
    const details = subject.details || {};
    return [
      [subject.district, subject.state].filter(Boolean).join(", ") && `in ${[subject.district, subject.state].filter(Boolean).join(", ")}`,
      details.stars && `${details.stars}-star`,
      details.rooms && `${details.rooms} rooms`,
      subject.rating && `rated ${subject.rating.value}/5${subject.rating.reviews ? ` from ${formatCount(subject.rating.reviews)} reviews` : ""}${subject.rating.source ? ` (${subject.rating.source})` : ""}`,
      subject.station ? `nearest rail station ${subject.station.name} (${formatDistance(subject.station.distanceM)})` : subject.kind === "place" && "no rail station within 3 km",
      subject.nearby.length && `near ${subject.nearby.slice(0, 2).map((near) => `${near.target} (${formatDistance(near.distanceM)})`).join(" and ")}`,
    ].filter(Boolean);
  };
  const lines = subjects.map((subject) => `• ${subject.name}${subject.kind === "place" && subject.type ? ` (${String(subject.type).replace(/_/g, " ")})` : ""}: ${facts(subject).join("; ") || "no further details in the atlas data"}.`);

  // Plain comparisons on the measurable facts.
  const verdicts = [];
  const pick = (value, higher) => {
    const [x, y] = subjects.map(value);
    if (!Number.isFinite(x) || !Number.isFinite(y) || x === y) return null;
    return (higher ? x > y : x < y) ? a : b;
  };
  const stars = pick((s) => number(s.details?.stars), true);
  if (stars) verdicts.push(`${stars.name} has the higher star rating`);
  const rated = pick((s) => number(s.rating?.value), true);
  if (rated) verdicts.push(`${rated.name} has the higher review rating`);
  const station = pick((s) => s.station?.distanceM ?? NaN, false);
  if (station) verdicts.push(`${station.name} is closer to a rail station`);
  const people = pick((s) => number(s.profile?.population), true);
  if (people) verdicts.push(`${people.name} has more people`);
  const income = pick((s) => number(s.profile?.income_median), true);
  if (income) verdicts.push(`${income.name} has the higher median household income`);
  const poverty = pick((s) => number(s.profile?.poverty_rate), false);
  if (poverty) verdicts.push(`${poverty.name} has the lower poverty rate`);

  // For places, say what each one is better for, so the user sees why one
  // might suit them and the other might not.
  const reasons = new Map(subjects.map((subject) => [subject, []]));
  if (a.kind === "place" && b.kind === "place") {
    if (station) reasons.get(station).push(`easier train access (${station.station.name}, ${formatDistance(station.station.distanceM)} away)`);
    if (stars) reasons.get(stars).push(`a higher star rating (${stars.details.stars}-star)`);
    if (rated) reasons.get(rated).push(`better reviews (${rated.rating.value}/5)`);
    const bigger = pick((s) => number(s.details?.rooms), true);
    if (bigger) reasons.get(bigger).push(`a larger hotel (${bigger.details.rooms} rooms)`);
    const closer = pick((s) => s.nearby[0]?.distanceM ?? NaN, false);
    if (closer) reasons.get(closer).push(`an attraction within a short walk (${closer.nearby[0].target}, ${formatDistance(closer.nearby[0].distanceM)})`);
  }
  const listOf = (values) => (values.length > 1 ? `${values.slice(0, -1).join(", ")} and ${values.at(-1)}` : values[0]);
  const choose = [a, b].filter((subject) => reasons.get(subject).length)
    .map((subject) => `Choose ${subject.name} for ${listOf(reasons.get(subject))}.`);
  const sameType = a.kind === b.kind && a.type === b.type;
  const intro = a.kind === "area" && b.kind === "area" ? `How ${a.name} and ${b.name} compare (DOSM profiles):` : `${a.name} and ${b.name}${sameType && a.kind === "place" ? ` are both ${String(a.type).replace(/_/g, " ")}s` : ""}${apart !== null ? `${sameType && a.kind === "place" ? "," : " are"} ${formatDistance(apart)} apart (straight-line)` : ""}.`;
  const asksBest = /\b(better|best|cheaper|cheapest|nicer|recommend)\b/i.test(message);
  const answer = [
    intro,
    ...lines,
    choose.length ? choose.join("\n") : verdicts.length ? `In short: ${verdicts.join(", ")}.` : "",
    a.kind === "place" && b.kind === "place" && !choose.length ? "The atlas data shows no clear difference between them on stars, reviews, size or rail access." : "",
    asksBest ? "The atlas has no price, availability or personal-preference data, so it compares only the facts above." : "",
  ].filter(Boolean).join("\n");

  const markers = subjects.filter((subject) => subject.point).map((subject) => ({
    label: subject.name,
    type: String(subject.type || "place").replace(/_/g, " "),
    latitude: subject.point[1],
    longitude: subject.point[0],
    hasCoordinates: true,
    description: facts(subject).join("; "),
    source: subject.kind === "place" ? "Sub-project 1 knowledge graph" : "AFED OSM",
    details: subject.kind === "place" ? { ...subject.details, ...(subject.rating ? { rating: subject.rating.value, user_ratings_total: subject.rating.reviews, rating_source: subject.rating.source } : {}) } : undefined,
  }));
  const related = subjects.map((subject) => ({ name: subject.name, type: String(subject.type || ""), note: facts(subject).join("; ") }));
  const mapType = subjects.some((subject) => subject.entityType === "Accommodation" || subject.entityType === "Attraction") ? "tourism" : subjects.every((subject) => subject.kind === "area") ? "socioeconomic" : "administrative";
  const mapConfiguration = await trace.run("configure-map", "map_control", "Generate map configuration", () => {
    const extentPoints = [...markers.map((marker) => [marker.longitude, marker.latitude]), ...subjects.flatMap((subject) => (subject.rings ? subject.rings.flat() : []))];
    const config = {
      mapType,
      thematicLayers: mapType === "tourism" ? ["accommodation", "tourism-pois"] : ["adm-states", "adm-districts"],
      highlightAreas: subjects.filter((subject) => subject.rings).map((subject, index) => ({ name: subject.name, rings: subject.rings, tone: index ? "secondary" : "primary" })),
      extent: extentPoints.length ? expandBounds(boundsOf(extentPoints), apart !== null && apart < 5000 ? 600 : 2000) : null,
      markerCount: markers.length,
    };
    return { value: config, detail: `${mapType} map; ${markers.length} marker(s) for the compared places.` };
  });

  return finishReply({
    message,
    goal,
    trace,
    answer,
    focus: `${a.name} – ${b.name}`,
    title: `Compare ${a.name} and ${b.name}`,
    mapType,
    markers,
    related,
    graph,
    mapConfiguration,
    spatialAnalysis: {
      queryType: "Place comparison",
      center: `${a.name} – ${b.name}`,
      rule: "Knowledge-graph attributes, DOSM profiles and straight-line distances",
      resultCount: subjects.length,
      explanation: "Each place was matched to its Sub-project 1 knowledge-graph entity (or DOSM profile for areas); the nearest rail station and the distance between them were measured on the AFED OSM data.",
      results: related.map((item) => ({ ...item, source: "Sub-project 1 knowledge graph" })),
    },
    dataSources: ["Sub-project 1 knowledge graph", ...(pointSubjects.length ? ["AFED OSM MapServer"] : []), ...(subjects.some((subject) => subject.profile) ? ["DOSM district and state profiles"] : [])],
  });
}

// ---------------------------------------------------------------------------
// Travel guide to one destination ("How can I travel to Penang?").
// Lists the mapped ways in: airports, ferry terminals (with their district and
// the nearest rail station, so the user knows where to board), rail stations,
// bridges and the major roads that cross the boundary. It is a summary of the
// mapped transport links, not a timetable or route planner.
// ---------------------------------------------------------------------------
const MILITARY = /\b(tudm|rmaf|air\s*base|pangkalan udara|military|rekreasi|recreation|flying club|heliport|helipad|field)\b/i;
const isInternational = (item) => /antarabangsa|international/i.test(item.name);
// Main interchange stations first ("KL Sentral"), then stations named after the place.
const stationBase = (name) => String(name).replace(/^[A-Z]{1,3}\d{1,3}\s+/, "").replace(/\s*\(.*?\)\s*$/, "").trim();
function uniqueStations(items) {
  const seen = new Set();
  return items.filter((item) => {
    const base = stationBase(item.name).toLowerCase();
    if (seen.has(base)) return false;
    seen.add(base);
    return true;
  });
}
function rankStations(items, placeName = "") {
  const place = placeName.toLowerCase();
  const score = (item) => (/\b(sentral|central)\b/i.test(item.name) ? 0 : place && item.name.toLowerCase().includes(place) ? 1 : 2);
  return [...items].sort((x, y) => score(x) - score(y));
}
// Civilian airports inside the area, or else the nearest ones within 80 km.
async function airportsFor(place, insideItems) {
  const inside = insideItems.filter((item) => !MILITARY.test(item.name));
  const main = inside.filter((item) => item.fclass !== "airfield");
  if (inside.length) return { list: (main.length ? main : inside).sort((x, y) => Number(isInternational(y)) - Number(isInternational(x))).slice(0, 3), outside: false };
  const bounds = expandBounds(boundsOf(place.rings ? place.rings.flat() : [place.point]), 80000);
  const near = await fetchKindFeatures(FEATURE_KIND_INDEX.airport, { type: "envelope", bounds }).catch(() => ({ items: [] }));
  const list = near.items
    .filter((item) => !MILITARY.test(item.name) && item.fclass !== "airfield")
    .map((item) => ({ ...item, distanceM: haversineMeters(item.point, place.point) }))
    .sort((x, y) => x.distanceM - y.distanceM)
    .slice(0, 3);
  return { list, outside: true };
}

// ---------------------------------------------------------------------------
// Trip between two places ("How do I get from KL Sentral to Pavilion?").
// Up to 100 km: nearest rail station at each end (where to board and alight),
// or walking when the places are close. Further: airports and main stations at
// each end, then the road analysis. Straight-line distances, not a route planner.
// ---------------------------------------------------------------------------
const TRIP_LOCAL_M = 100000;
const TRIP_WALK_M = 1500;
const TRIP_WORDS = /\b(travel\w*|get|go|going|reach|route|way|commute|journey)\b/i;
const NETWORK_WORDS = /\b(roads?|highways?|expressways?|lebuhraya|motorways?|railways?|rail lines?|train lines?|connect\w*|link\w*|join\w*)\b/i;
const HILL_RAILWAY = /\b(bukit bendera|funicular|upper|middle|lower|viaduct|claremont|tunnel)\b/i;
export const isTripQuestion = (message) => TRIP_WORDS.test(message) && !NETWORK_WORDS.test(message);

async function tripHubs(place, wantAir) {
  const K = FEATURE_KIND_INDEX;
  const isArea = Boolean(place.rings);
  const rings = isArea ? place.rings : circleRings(place.point, TRIP_WALK_M);
  const area = { type: "polygon", rings };
  const [rail, air] = await Promise.all([
    fetchKindFeatures(K.rail_station, area, { areaRings: rings }).catch(() => ({ items: [] })),
    wantAir && isArea ? fetchKindFeatures(K.airport, area, { areaRings: rings }).catch(() => ({ items: [] })) : { items: [] },
  ]);
  // For an area, skip funicular and hill-railway stops (Penang Hill) and halts;
  // prefer a Sentral/Central interchange, else the station nearest the area's centre.
  const mainLine = rail.items.filter((item) => item.fclass !== "railway_halt" && !HILL_RAILWAY.test(item.name));
  const station = isArea
    ? [...(mainLine.length ? mainLine : rail.items)]
      .map((item) => ({ ...item, score: /\b(sentral|central)\b/i.test(item.name) ? 0 : 1, distanceM: haversineMeters(item.point, place.point) }))
      .sort((x, y) => x.score - y.score || x.distanceM - y.distanceM)[0]
    : rail.items.map((item) => ({ ...item, distanceM: haversineMeters(item.point, place.point) })).sort((x, y) => x.distanceM - y.distanceM)[0];
  const airport = wantAir ? (await airportsFor(place, air.items)).list[0] : null;
  return { station: station || null, airport: airport || null, isArea };
}

async function planTrip(trace, a, b) {
  return trace.run("plan-trip", "spatial_query", "Find stations and airports at both ends", async () => {
    const distanceM = haversineMeters(a.point, b.point);
    const local = distanceM <= TRIP_LOCAL_M;
    const [from, to] = await Promise.all([tripHubs(a, !local), tripHubs(b, !local)]);
    // "KL Sentral" station needs no "90 m from KL Sentral".
    const sameName = (station, place) => stationBase(station.name).toLowerCase().includes(place.name.toLowerCase()) || place.name.toLowerCase().includes(stationBase(station.name).toLowerCase());
    const near = (hub, place) => (hub.station ? `${hub.station.name}${hub.isArea || sameName(hub.station, place) ? "" : ` (${formatDistance(hub.station.distanceM)} from ${place.name})`}` : "");
    const lines = [];
    if (distanceM <= TRIP_WALK_M) {
      lines.push(`• On foot: the two places are close enough to walk.`);
    } else if (local) {
      if (from.station && to.station && stationBase(from.station.name) !== stationBase(to.station.name)) {
        lines.push(`• By train: board at ${near(from, a)} and get off at ${near(to, b)}.`);
      } else if (from.station && to.station) {
        lines.push(`• By train: ${stationBase(from.station.name)} is the nearest station to both places.`);
      }
      if (!from.station) lines.push(`• There is no rail station within ${formatDistance(TRIP_WALK_M)} of ${a.name}.`);
      if (!to.station) lines.push(`• There is no rail station within ${formatDistance(TRIP_WALK_M)} of ${b.name}.`);
    } else {
      if (from.airport && to.airport && from.airport.name !== to.airport.name) lines.push(`• By air: fly from ${from.airport.name} to ${to.airport.name}.`);
      if (from.station && to.station) lines.push(`• By train: from ${stationBase(from.station.name)} to ${stationBase(to.station.name)}.`);
    }
    const markerFor = (item, type, description) => ({
      label: item.name, type, fclass: item.fclass || undefined, latitude: item.point[1], longitude: item.point[0], hasCoordinates: true, description, source: "AFED OSM",
    });
    const placeMarker = (place, role) => ({ label: place.name, type: role, latitude: place.point[1], longitude: place.point[0], hasCoordinates: true, description: `${role === "start" ? "Starting point" : "Destination"}: ${place.name}.`, source: place.source });
    const markers = [
      placeMarker(a, "start"),
      placeMarker(b, "destination"),
      ...[[from, a], [to, b]].flatMap(([hub, place]) => [
        hub.station && markerFor(hub.station, "rail station", `Rail station${hub.isArea ? ` in ${place.name}` : ` ${formatDistance(hub.station.distanceM)} from ${place.name}`}.`),
        hub.airport && markerFor(hub.airport, "airport", `Airport for ${place.name}.`),
      ]).filter(Boolean),
    ].filter((marker, index, list) => list.findIndex((other) => other.label === marker.label) === index);
    const value = { distanceM, from, to, lines, markers };
    return { value, detail: `${formatDistance(distanceM)} apart; ${a.name}: ${from.station?.name || "no station"}${from.airport ? `, ${from.airport.name}` : ""}; ${b.name}: ${to.station?.name || "no station"}${to.airport ? `, ${to.airport.name}` : ""}.` };
  });
}

async function tripReply(message, goal, trace, deps, a, b, trip) {
  const answer = [
    `${a.name} and ${b.name} are about ${formatDistance(trip.distanceM)} apart (straight-line).`,
    ...trip.lines,
    trip.distanceM <= TRIP_WALK_M ? "" : "The map data has stations but no timetables or line changes, so check the train route in a transit app.",
  ].filter(Boolean).join("\n");
  const points = trip.markers.map((marker) => [marker.longitude, marker.latitude]);
  const mapConfiguration = await trace.run("configure-map", "map_control", "Generate map configuration", () => {
    const config = {
      mapType: "transport",
      thematicLayers: [...FEATURE_KIND_INDEX.rail_station.thematic],
      highlightLines: [{ name: `${a.name} – ${b.name} (straight line)`, paths: [[a.point, b.point]] }],
      extent: expandBounds(boundsOf(points), 600),
      markerCount: trip.markers.length,
    };
    return { value: config, detail: `Transport map; ${trip.markers.length} marker(s) and the straight line between the two places.` };
  });
  const graph = [[a.name, `DISTANCE ${formatDistance(trip.distanceM)}`, b.name]];
  for (const [hub, place] of [[trip.from, a], [trip.to, b]]) if (hub.station) graph.push([place.name, "NEAREST_STATION", hub.station.name]);
  return finishReply({
    message,
    goal,
    trace,
    answer,
    focus: `${a.name} – ${b.name}`,
    title: `Travel from ${a.name} to ${b.name}`,
    mapType: "transport",
    markers: trip.markers,
    related: trip.markers.map((marker) => ({ name: marker.label, type: marker.type, note: marker.description })),
    graph,
    mapConfiguration,
    spatialAnalysis: {
      queryType: "Trip between two places (nearest stations)",
      center: `${a.name} – ${b.name}`,
      rule: `Nearest rail station within ${formatDistance(TRIP_WALK_M)} of each place; straight-line distance`,
      resultCount: trip.markers.length,
      explanation: "Both places were resolved on the AFED OSM and Gazetteer services; the nearest rail station to each was found on the AFED OSM rail layer and distances were measured in a straight line.",
      results: trip.markers.map((marker) => ({ name: marker.label, type: marker.type, note: marker.description, source: "AFED OSM" })),
    },
    dataSources: ["AFED OSM MapServer"],
  });
}

async function runTravelGuide(message, goal, trace, deps) {
  const K = FEATURE_KIND_INDEX;
  const mode = travelModeOf(message);
  // The LLM goal has no "around" flag, so read it from the question as well.
  const around = goal.around ?? /\baround\b/i.test(message);
  const dest = await trace.run("resolve-place", "gazetteer", "Resolve destination", async () => {
    const value = await resolvePlace(goal.placeText);
    if (!value) return { status: "failed", detail: `"${goal.placeText}" was not found in the Malaysia Gazetteer 2022 or AFED OSM places.` };
    return { value, detail: `${value.name} → ${value.level}${value.rings ? " with boundary polygon" : ""} (${value.source}).` };
  });
  if (!dest) return { failed: "place_not_found", goal, workflow: trace.operations };
  // A landmark or building (KLCC) has no boundary: look for transport within
  // walking distance of it instead of inside an area.
  const isPoint = !dest.rings;
  if (isPoint) {
    dest.rings = circleRings(dest.point, 1500);
    dest.approximateBoundary = true;
  }
  const area = { type: "polygon", rings: dest.rings };
  const fetchIn = (kind) => fetchKindFeatures(kind, area, { areaRings: dest.rings }).catch(() => ({ items: [] }));

  const [airports, ferries, stations, roads] = await trace.run("spatial-transport", "spatial_query", "Spatial query: airports, ferry terminals, rail stations and roads", async () => {
    const value = await Promise.all([fetchIn(K.airport), fetchIn(K.ferry), fetchIn(K.rail_station), fetchIn(K.road)]);
    const [air, ferry, rail, road] = value;
    return { value, detail: `${air.items.length} airport(s), ${ferry.items.length} ferry terminal(s), ${rail.items.length} rail station(s), ${road.items.length} named major road(s) in ${dest.name}.` };
  });

  // Roads that cross the destination boundary are the ways in by road.
  const crossing = await trace.run("spatial-road-boundary", "spatial_query", "Spatial query: major roads crossing the boundary", async () => {
    const value = await fetchKindFeatures(K.road, { type: "polyline", paths: dest.rings }).catch(() => ({ items: [] }));
    return { value: value.items, detail: `${value.items.length} named major road(s) cross the ${dest.name} boundary.` };
  });

  const airportResult = await trace.run("airports", "spatial_query", "Find airports", async () => {
    const value = await airportsFor(dest, airports.items);
    return { value, detail: value.list.length ? `${value.outside ? "Nearest airports outside" : "Airports in"} ${dest.name}: ${value.list.map((item) => item.name).join(", ")}.` : "No civilian airport within 80 km." };
  });
  const airportList = airportResult.list;
  const bridges = isPoint ? [] : roads.items.filter((item) => /\b(jambatan|bridge|causeway|tambak)\b/i.test(item.name)).sort((x, y) => (y.lengthM || 0) - (x.lengthM || 0)).slice(0, 3);
  const entryRoads = isPoint ? [] : crossing.filter((item) => !bridges.some((bridge) => bridge.name === item.name)).sort((x, y) => (y.lengthM || 0) - (x.lengthM || 0)).slice(0, 3);

  // Where to board: the district of each ferry terminal and its nearest rail station.
  const terminals = await trace.run("ferry-context", "spatial_query", "Find where each ferry terminal is", async () => {
    const withStation = attachNearest(ferries.items.slice(0, 12), stations.items);
    const ranked = withStation
      .filter((item) => !/\b(private|marina|yacht|tour)\b/i.test(item.name))
      .sort((x, y) => (x.nearest?.distanceM ?? Infinity) - (y.nearest?.distanceM ?? Infinity))
      .slice(0, 4);
    const areas = await Promise.all(ranked.map((item) => containingAdminAreas(item.point).catch(() => ({}))));
    const value = ranked.map((item, index) => ({ ...item, district: areas[index]?.district || "" }));
    return { value, detail: value.map((item) => `${item.name}${item.district ? ` (${item.district})` : ""}${item.nearest ? `, ${formatDistance(item.nearest.distanceM)} from ${item.nearest.name}` : ""}`).join("; ") || "no ferry terminals" };
  });

  // Islands: the ferry terminals just outside the destination are where the
  // crossing starts (e.g. Kuala Perlis and Kuala Kedah for Langkawi).
  // Only for destinations reached by sea: ferry terminals but no rail station.
  const departures = ferries.items.length && !stations.items.length
    ? await trace.run("ferry-departures", "spatial_query", "Find ferry departure points outside the destination", async () => {
      const bounds = expandBounds(boundsOf(dest.rings.flat()), 60000);
      const outside = await fetchKindFeatures(K.ferry, { type: "envelope", bounds }).catch(() => ({ items: [] }));
      const candidates = outside.items
        .filter((item) => !pointInRings(item.point, dest.rings) && !/\b(private|marina|yacht|tour|resort)\b/i.test(item.name))
        .map((item) => ({ ...item, distanceM: haversineMeters(item.point, dest.point) }))
        .sort((x, y) => x.distanceM - y.distanceM)
        .slice(0, 8);
      const areas = await Promise.all(candidates.map((item) => containingAdminAreas(item.point).catch(() => ({}))));
      // Keep terminals inside a Malaysian state but outside the destination district
      // (this drops piers across the border and points on the destination's own coast).
      const value = candidates
        .map((item, index) => ({ ...item, district: areas[index]?.district || "", state: areas[index]?.state || "" }))
        .filter((item) => item.state && item.district !== dest.name && !item.name.toLowerCase().includes(dest.name.toLowerCase()) && !/river cruise/i.test(item.name))
        .slice(0, 3);
      return { value, status: value.length ? "completed" : "skipped", detail: value.map((item) => `${item.name} (${[item.district, item.state].filter(Boolean).join(", ")})`).join("; ") || "none within 60 km" };
    })
    : [];

  const stationList = isPoint
    ? stations.items.map((item) => ({ ...item, distanceM: haversineMeters(item.point, dest.point) })).sort((x, y) => x.distanceM - y.distanceM).slice(0, 3)
    : ferries.items.length
      ? attachNearest(stations.items, ferries.items).sort((x, y) => (x.nearest?.distanceM ?? Infinity) - (y.nearest?.distanceM ?? Infinity)).slice(0, 4)
      : uniqueStations(rankStations(stations.items, dest.name)).slice(0, 4);

  const names = (items) => items.map((item) => item.name).join(", ");
  const sections = {
    air: airportList.length
      ? airportResult.outside
        ? `• By air: there is no airport in ${dest.name}; the nearest are ${airportList.map((item) => `${item.name} (${formatDistance(item.distanceM)} away)`).join(", ").replace(/, ([^,]*)$/, " and $1")}.`
        : `• By air: ${names(airportList)}.`
      : null,
    ferry: terminals.length
      ? `• By ferry: ${terminals.length} ferry terminal(s) in ${dest.name}: ${terminals.map((item) => `${item.name}${item.district ? ` in ${item.district}` : ""}${item.nearest && item.nearest.distanceM <= 1500 ? `, ${formatDistance(item.nearest.distanceM)} from ${item.nearest.name} (rail)` : ""}`).join("; ")}.${departures.length && !around ? ` Ferry terminals outside ${dest.name}, where a crossing can start: ${departures.map((item) => `${item.name}${item.state ? ` (${[item.district, item.state].filter(Boolean).join(", ")})` : ""}`).join("; ")}.` : ""}`
      : null,
    rail: stations.items.length
      ? isPoint
        ? `• By train: the nearest stations are ${stationList.map((item) => `${item.name} (${formatDistance(item.distanceM)} walk, straight-line)`).join(", ")}.`
        : `• By train: ${stations.items.length} rail station(s), including ${stationList.map((item) => stationBase(item.name)).join(", ")}${/\b(sentral|central)\b/i.test(stationList[0]?.name || "") ? `; ${stationBase(stationList[0].name)} is the main interchange` : ""}.`
      : null,
    road: bridges.length || entryRoads.length
      ? `• By road: ${[bridges.length && `${names(bridges)} ${bridges.length === 1 ? "is a bridge" : "are bridges"} in ${dest.name}`, entryRoads.length && `${names(entryRoads)} ${entryRoads.length === 1 ? "crosses" : "cross"} the ${dest.name} boundary`].filter(Boolean).join("; ")}.`
      : null,
  };
  const order = mode ? [mode, ...["air", "ferry", "rail", "road"].filter((key) => key !== mode)] : ["air", "ferry", "rail", "road"];
  const found = order.map((key) => sections[key]).filter(Boolean);
  const missingMode = mode && !sections[mode]
    ? `I could not find any mapped ${{ ferry: "ferry terminals", rail: "rail stations", air: "airports", road: "major roads" }[mode]} for ${dest.name}.`
    : "";
  const ferryTip = !around && terminals.length && terminals[0].nearest && terminals[0].nearest.distanceM <= 1500
    ? `Tip: ${terminals[0].nearest.name} station is ${formatDistance(terminals[0].nearest.distanceM)} from ${terminals[0].name}, so you can arrive by train and continue by ferry.`
    : "";
  // A state or city is too big to give one route: ask where the trip starts and where it ends.
  const askOrigin = around
    ? ""
    : isPoint
      ? `Tell me where you are starting from for directions by train, for example: "How do I get from KL Sentral to ${dest.name}?".`
      : ["state", "district", "local_area"].includes(dest.level)
        ? `To give a more specific answer, tell me where you are starting from and where in ${dest.name} you want to go, for example: "How do I get from Penang to ${dest.name}?" or "How do I get to KLCC?".`
        : "";
  const answer = [
    `${around ? `Getting around ${dest.name}` : isPoint ? `Ways to get to ${dest.name}` : `Ways to get to ${dest.name}`}, based on the mapped transport facilities${isPoint ? " within 1.5 km" : ""}:`,
    missingMode,
    ...found,
    ferryTip,
    found.length ? "This lists the transport links in the map data; it is not a timetable or a route planner." : `I could not find mapped airports, ferry terminals, rail stations or major roads for ${dest.name}.`,
    askOrigin,
  ].filter(Boolean).join("\n");

  const markerFor = (item, type, description) => ({
    label: item.name,
    type,
    fclass: item.fclass || undefined,
    latitude: item.point[1],
    longitude: item.point[0],
    hasCoordinates: true,
    description,
    source: "AFED OSM",
  });
  const markers = [
    ...airportList.map((item) => markerFor(item, "airport", airportResult.outside ? `Nearest airport, ${formatDistance(item.distanceM)} from ${dest.name}.` : `Airport in ${dest.name}.`)),
    ...(around ? [] : departures).map((item) => markerFor(item, "ferry terminal", `Ferry terminal outside ${dest.name}${item.state ? `, in ${[item.district, item.state].filter(Boolean).join(", ")}` : ""}.`)),
    ...terminals.map((item) => markerFor(item, "ferry terminal", `Ferry terminal${item.district ? ` in ${item.district}` : ""}${item.nearest ? `; nearest rail station ${item.nearest.name} (${formatDistance(item.nearest.distanceM)})` : ""}.`)),
    ...stationList.map((item) => markerFor(item, "rail station", isPoint ? `Rail station ${formatDistance(item.distanceM)} from ${dest.name}.` : `Rail station in ${dest.name}${item.nearest ? `; ${formatDistance(item.nearest.distanceM)} from ${item.nearest.name} (ferry)` : ""}.`)),
  ].filter((marker, index, list) => list.findIndex((other) => other.label === marker.label) === index).slice(0, MAX_MARKERS);
  const lines = [...bridges, ...entryRoads].filter((item) => item.paths?.length);

  const graphResult = await lookupGraph(trace, deps, dest, [...airportList, ...terminals, ...stationList]);
  const graph = [];
  await trace.run("integrate-results", "integration", "Integrate spatial and graph results", () => {
    for (const item of airportList) graph.push([dest.name, "SERVED_BY_AIRPORT", item.name]);
    for (const item of terminals) {
      graph.push([dest.name, "SERVED_BY_FERRY", item.name]);
      if (item.district) graph.push([item.name, "IN_DISTRICT", item.district]);
      if (item.nearest) graph.push([item.name, `NEAR_STATION (${formatDistance(item.nearest.distanceM)})`, item.nearest.name]);
    }
    for (const item of [...bridges, ...entryRoads]) graph.push([item.name, bridges.includes(item) ? "BRIDGE_IN" : "CROSSES_BOUNDARY", dest.name]);
    for (const edge of graphResult.edges || []) if (!graph.some((existing) => existing.join("|") === edge.join("|"))) graph.push(edge);
    return { detail: `${graph.length} transport relationship(s) for ${dest.name}.` };
  });

  const mapConfiguration = await trace.run("configure-map", "map_control", "Generate map configuration", () => {
    const config = {
      mapType: "transport",
      thematicLayers: [...new Set([...K.ferry.thematic, ...K.rail_station.thematic, ...K.road.thematic.slice(0, 1)])],
      highlightArea: { name: dest.name, rings: dest.rings, approximate: Boolean(dest.approximateBoundary) },
      highlightLines: lines.map((item) => ({ name: item.name, paths: item.paths })),
      // Airports far outside the destination would zoom the map out too far.
      extent: boundsOf([...dest.rings.flat(), ...markers.filter((marker) => !(airportResult.outside && marker.type === "airport")).map((marker) => [marker.longitude, marker.latitude])]),
      markerCount: markers.length,
    };
    return { value: config, detail: `Transport map; outline ${dest.name}; ${markers.length} transport marker(s); ${lines.length} road line(s).` };
  });

  return finishReply({
    message,
    goal,
    trace,
    answer,
    focus: dest.name,
    title: `${around ? "Getting around" : "Travel to"} ${dest.name}`,
    mapType: "transport",
    markers,
    related: markers.map((marker) => ({ name: marker.label, type: marker.type, note: marker.description })),
    graph,
    mapConfiguration,
    spatialAnalysis: {
      queryType: "Travel guide (transport access)",
      center: dest.name,
      rule: `Transport facilities inside the ${dest.name} boundary and major roads crossing it`,
      resultCount: markers.length + lines.length,
      explanation: "Airports, ferry terminals, rail stations and major roads from the AFED OSM service were selected inside the destination; ferry terminals were linked to their district and the nearest rail station.",
      results: markers.map((marker) => ({ name: marker.label, type: marker.type, note: marker.description, source: "AFED OSM" })),
    },
    dataSources: ["AFED OSM MapServer", ...(dest.gazetteer || dest.source === "Malaysia Gazetteer 2022" ? ["Malaysia Gazetteer 2022"] : []), ...(graphResult.matched ? [graphResult.source] : [])],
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
