// Module 5 (FR5-04) / Module 7 (FR7-01): LLM semantic parsing of the user's
// question into a structured goal.
//
// Two providers are supported: Anthropic Claude (Messages API, default model
// claude-haiku-5-5) and OpenAI (Responses API). Both use structured output
// with the same JSON schema.
//
// The LLM only *interprets* the question. It never answers it and never sees
// map data: it fills a strict JSON schema whose feature categories are limited
// to the planner's vocabulary (afed.js FEATURE_KINDS). The result is validated
// here, and any failure (no key, timeout, invalid output) falls back to the
// rule-based interpreter (planner.js interpretGoal). Retrieval and calculation
// stay deterministic, which avoids hallucinated places or counts.
import { FEATURE_KINDS, FEATURE_KIND_INDEX } from "./afed.js";

const INTENTS = ["within", "near_place", "near_entity", "accessibility", "compare_areas", "connect", "compare_places", "travel_to", "locate", "open_question", "unclear", "not_geographic"];
const KIND_KEYS = FEATURE_KINDS.map((kind) => kind.key);

// Nullable fields use anyOf so the schema is accepted by both providers'
// structured-output modes.
const nullable = (schema) => ({ anyOf: [schema, { type: "null" }] });

const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["intent", "targets", "reference", "places", "radius_m", "superlative", "count_only", "compare_level", "order", "clarification"],
  properties: {
    intent: { type: "string", enum: INTENTS },
    targets: { type: "array", items: { type: "string", enum: KIND_KEYS } },
    reference: nullable({ type: "string", enum: KIND_KEYS }),
    places: { type: "array", items: { type: "string" } },
    radius_m: nullable({ type: "number" }),
    superlative: nullable({ type: "string", enum: ["major", "longest", "largest", "highest", "most populous", "nearest"] }),
    count_only: { type: "boolean" },
    compare_level: nullable({ type: "string", enum: ["district", "state"] }),
    order: nullable({ type: "string", enum: ["asc", "desc"] }),
    clarification: nullable({ type: "string" }),
  },
};

function systemPrompt(extraKeywords) {
  const categories = FEATURE_KINDS.map((kind) => `- ${kind.key}: ${kind.plural} (e.g. ${kind.keywords.slice(0, 4).join(", ")})`).join("\n");
  const learned = extraKeywords.length
    ? `\nVerified vocabulary from approved user corrections:\n${extraKeywords.map((rule) => `- "${rule.keyword}" means ${rule.kindKey}`).join("\n")}`
    : "";
  return `You convert questions about Malaysian geography into a structured query for a map system. Do not answer the question.

Intents:
- within: features inside a place ("rivers in Pahang", "how many schools in Kuantan district").
- near_place: features near or within a distance of a place ("hotels near KLCC", "mosques within 3 km of Kota Bharu").
- near_entity: target features near another feature type, inside a place ("rivers near tourist attractions in Selangor"). Put the second feature type in "reference".
- accessibility: like near_entity, but the reference is public transport (rail_station or bus) ("hotels within 500 m of an LRT station in Bukit Bintang").
- compare_areas: rank districts or states by a facility ("which districts have poor hospital access"). Set compare_level, order asc for poor/fewest/least, desc for most/best.
- connect: roads or railways connecting two places ("highways connecting Selangor and Kuala Lumpur", "how to travel from KL to Pahang"). Put both places in "places"; target road (default) or railway.
- compare_places: compare two named places such as hotels, attractions, towns, districts or states ("compare Grand Hyatt and Hotel Maya", "which is better, Mandarin Oriental or Hotel Maya?", "Selangor vs Johor"). Put both names in "places". Use compare_areas instead when ranking many districts or states by a facility.
- travel_to: how to get to, or get around, one destination when no starting point is given ("how can I travel to Penang", "how to get to Langkawi by ferry", "getting around Penang"). Put the destination in "places". When a starting point is given, use connect.
- locate: where a single named place is ("where is Taman Negara").
- open_question: a question about Malaysian places or features that the atlas data could answer, but that none of the intents above expresses. Examples: comparing how many of a feature two named areas have ("does Petaling or Klang have more hotels?"), the distance between two named places ("how far is KLCC from KL Sentral?"), a fact about one named place ("how many rooms does Hotel Maya have?", "what district is Batu Caves in and what is nearby?"), or combining features with population or income ("which district in Penang has the most schools per person?"). Prefer the specific intents above whenever one fits. Put any named places in "places".
- unclear: a geographical request that is too ambiguous to run. Write a short clarification question.
- not_geographic: greetings or questions unrelated to Malaysian geography.

Rules:
- targets and reference must come only from the category list. Use [] / null when none applies.
- places: copy place names as written in the question, expanding common abbreviations (KL = Kuala Lumpur, JB = Johor Bahru, PJ = Petaling Jaya). Fix obvious misspellings, and when the user names a well-known landmark by a short form or by its area, give its full name as it appears on maps ("pavillion bukit bintang" = Pavilion Kuala Lumpur, "mid valley" = Mid Valley Megamall, "sunway pyramid" = Sunway Pyramid). Keep names that maps already use in short form (KLCC, KL Sentral, KLIA, TRX) and keep the user's wording when unsure. Do not invent places. Proper names that start with a feature word (Sungai Pahang, Gunung Tahan, Masjid Negara) are places, not categories.
- radius_m: only when the question states a distance ("500 m" = 500, "3 km" = 3000, "walking distance" = 500).
- clarification: only for intent unclear, otherwise null.

Categories:
${categories}${learned}`;
}

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`LLM interpretation timed out after ${ms} ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

// Convert and validate the model output. Returns null when it is unusable.
const USER_LOCATION_WORDS = /^(me|my|here|my (current )?(location|area|place|position)|current location|nearby|around here|saya|sini)$/i;

export function toGoal(parsed) {
  if (!parsed || !INTENTS.includes(parsed.intent)) return null;
  if (parsed.intent === "unclear") {
    return parsed.clarification ? { clarification: String(parsed.clarification).slice(0, 300) } : null;
  }
  if (parsed.intent === "not_geographic") return { notGeographic: true };

  const targets = (parsed.targets || []).map((key) => FEATURE_KIND_INDEX[key]).filter(Boolean);
  const reference = parsed.reference ? FEATURE_KIND_INDEX[parsed.reference] || null : null;
  // "near me" / "around here" name no place: drop them so the planner asks
  // which place to search around instead of looking for a town called "Me".
  const places = (parsed.places || []).map((place) => String(place).trim())
    .filter((place) => place && place.length <= 80 && !USER_LOCATION_WORDS.test(place)).slice(0, 2);
  const radius = Number.isFinite(parsed.radius_m) && parsed.radius_m > 0 && parsed.radius_m <= 100000 ? parsed.radius_m : null;
  const base = {
    intent: parsed.intent,
    targets,
    reference,
    accessibility: null,
    placeText: places[0] || "",
    radius,
    superlative: parsed.superlative || null,
    countOnly: Boolean(parsed.count_only),
    keywords: [],
  };

  switch (parsed.intent) {
    case "within":
      return targets.length ? base : null;
    case "near_place":
      return targets.length ? base : null;
    case "near_entity":
    case "accessibility": {
      if (!targets.length || !reference) return null;
      const transit = reference.transit;
      return {
        ...base,
        intent: transit ? "accessibility" : "near_entity",
        targets: targets.slice(0, 1),
        accessibility: transit ? { mode: transit, radius: radius || 500 } : null,
      };
    }
    case "compare_areas":
      if (!targets.length || !["district", "state"].includes(parsed.compare_level)) return null;
      return { ...base, targets: targets.slice(0, 1), compareLevel: parsed.compare_level, order: parsed.order === "desc" ? "desc" : "asc" };
    case "connect": {
      if (places.length !== 2) return null;
      const railway = targets.some((kind) => kind.key === "railway" || kind.key === "rail_station");
      return { ...base, targets: [railway ? FEATURE_KIND_INDEX.railway : FEATURE_KIND_INDEX.road], places };
    }
    case "compare_places":
      return places.length === 2 ? { ...base, targets: [], reference: null, places } : null;
    case "travel_to":
      return places.length ? { ...base, targets: [], reference: null, places: places.slice(0, 1) } : null;
    case "locate":
      return places.length ? { ...base, targets: [] } : null;
    case "open_question":
      return { ...base, places };
    default:
      return null;
  }
}

// After a billing/auth/rate-limit error the LLM is paused for a while, so each
// question falls back to the rules immediately instead of waiting for a timeout.
const PAUSE_MS = 5 * 60 * 1000;

// One request per provider. Each returns the model's JSON text.
const PROVIDERS = {
  async anthropic({ client, model, system, message, timeoutMs }) {
    const response = await client.messages.create(
      {
        model,
        max_tokens: 1024,
        system,
        messages: [{ role: "user", content: message }],
        output_config: { format: { type: "json_schema", schema: SCHEMA } },
      },
      { maxRetries: 0, timeout: timeoutMs },
    );
    if (response.stop_reason === "refusal") throw new Error("LLM refused the request");
    if (response.stop_reason === "max_tokens") throw new Error("LLM output was cut off");
    const text = response.content.find((block) => block.type === "text");
    if (!text) throw new Error("LLM returned no text");
    return text.text;
  },
  async openai({ client, model, system, message, timeoutMs }) {
    const response = await client.responses.create(
      {
        model,
        input: [
          { role: "system", content: system },
          { role: "user", content: message },
        ],
        text: { format: { type: "json_schema", name: "atlas_query", strict: true, schema: SCHEMA } },
      },
      { maxRetries: 0, timeout: timeoutMs },
    );
    return response.output_text;
  },
};

export function createLlmInterpreter({ client, model, provider = "openai", timeoutMs = 8000 }) {
  if (!client) return null;
  const call = PROVIDERS[provider];
  if (!call) throw new Error(`Unknown LLM provider: ${provider}`);
  let pausedUntil = 0;
  let pauseReason = "";
  return async function interpretWithLlm(message, { extraKeywords = [] } = {}) {
    if (Date.now() < pausedUntil) throw new Error(`LLM paused after an earlier error: ${pauseReason}`);
    try {
      const text = await withTimeout(
        call({ client, model, system: systemPrompt(extraKeywords), message: String(message).slice(0, 1000), timeoutMs }),
        timeoutMs,
      );
      return toGoal(JSON.parse(text));
    } catch (error) {
      // 401/403: bad key; 429: rate limit or no credits; 402: billing (Anthropic).
      if ([401, 402, 403, 429].includes(error?.status)) {
        pausedUntil = Date.now() + PAUSE_MS;
        pauseReason = `${error.status} ${error.type || error.code || ""}`.trim();
      }
      throw error;
    }
  };
}
