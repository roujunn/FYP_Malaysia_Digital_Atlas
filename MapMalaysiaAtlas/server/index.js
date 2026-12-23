import express from "express";
import { createCorrectionStore, createRatingStore, registerCorrectionRoutes } from "./corrections.js";
import { FEATURE_KINDS, canonicalPlaceText, fetchComparisonAreas, isNonMalaysianPlaceName } from "./afed.js";
import { createSessionStore } from "./session-store.js";
import { prepareQuestion, completePlaceFollowUp, resolveReferences, PLACE_QUESTION } from "./query-language.js";
import { createPlannerCinematic, interpretGoal, isAfedError, runAtlasPlanner } from "./planner.js";
import { createKnowledgeGraphLookup } from "./knowledge-graph.js";
import Anthropic from "@anthropic-ai/sdk";
import { createLlmInterpreter } from "./llm-interpreter.js";
import { createDataAgent } from "./data-agent.js";
import { createAnswerWriter } from "./answer-writer.js";
import cors from "cors";
import dotenv from "dotenv";
import OpenAI from "openai";
import neo4j from "neo4j-driver";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.join(__dirname, ".env") });
// Data lives in MapMalaysiaAtlas/data (bundled copy); fall back to the sibling
// malaysia-digital-atlas pipeline repo when the bundled copy is absent.
const bundledDataRoot = path.resolve(__dirname, "..");
const atlasRoot = fs.existsSync(path.join(bundledDataRoot, "data/exports/entities.csv"))
  ? bundledDataRoot
  : path.resolve(__dirname, "../../../malaysia-digital-atlas");
const entitiesCsvPath = path.join(atlasRoot, "data/exports/entities.csv");
const johorAdminCsvPath = path.join(
  atlasRoot,
  "data/exports/johor_admin_divisions_clean.csv",
);
const selangorAdminCsvPath = path.join(
  atlasRoot,
  "data/exports/selangor_admin_divisions_clean.csv",
);
const relationshipsCsvPath = path.join(
  atlasRoot,
  "data/exports/relationships.csv",
);
const accommodationRatingsCsvPath = path.join(
  atlasRoot,
  "data/exports/accommodation_ratings.csv",
);
// Enrichment exports keyed by entity_id (Module 1–4 pipeline, national scale).
const detailsCsvPaths = ["accommodation_details.csv", "attraction_details.csv", "naturalfeature_details.csv"]
  .map((file) => path.join(atlasRoot, "data/exports", file));
const districtProfilesCsvPath = path.join(
  atlasRoot,
  "data/exports/district_profiles.csv",
);
const tourismGeoJsonPath = path.join(
  atlasRoot,
  "data/processed/Kuala_Lumpur_Malaysia_tourism_processed.geojson",
);
const riversGeoJsonPath = path.join(
  atlasRoot,
  "data/processed/Kuala_Lumpur_Malaysia_rivers_processed.geojson",
);

const app = express();
const allowedOrigins = [
  process.env.CLIENT_ORIGIN,
  "http://localhost:5173",
  "http://127.0.0.1:5173",
].filter(Boolean);

app.use(cors({ origin: allowedOrigins }));
app.use(express.json());

const chatSessions = createSessionStore(process.env.SESSION_STORE_PATH || path.join(__dirname, "data", "sessions.json"));

const featureKindLabels = Object.fromEntries(FEATURE_KINDS.map((kind) => [kind.key, kind.plural]));
const corrections = createCorrectionStore(process.env.CORRECTION_STORE_PATH || path.join(__dirname, "data", "corrections.json"), { kinds: featureKindLabels });
const ratings = createRatingStore(process.env.RATING_STORE_PATH || path.join(__dirname, "data", "ratings.json"));
registerCorrectionRoutes(app, { store: corrections, sessions: { get: (id, req) => chatSessions.owned(id, clientId(req)) }, entities: () => atlasData.entities, token: process.env.ADMIN_REVIEW_TOKEN, ratings, kinds: featureKindLabels });

const client = process.env.OPENAI_API_KEY ? new OpenAI({
  apiKey: process.env.OPENAI_API_KEY,
}) : null;

const neo4jUri = process.env.NEO4J_URI || "bolt://localhost:7687";
const neo4jUser = process.env.NEO4J_USER || "neo4j";
const neo4jPassword = process.env.NEO4J_PASSWORD || "password123";
const neo4jDriver = neo4j.driver(
  neo4jUri,
  neo4j.auth.basic(neo4jUser, neo4jPassword),
);

function parseCsvRecords(content) {
  const records = [];
  let current = "";
  let row = [];
  let quoted = false;

  for (let index = 0; index < content.length; index += 1) {
    const char = content[index];
    const next = content[index + 1];

    if (char === '"' && quoted && next === '"') {
      current += '"';
      index += 1;
    } else if (char === '"') {
      quoted = !quoted;
    } else if (char === "," && !quoted) {
      row.push(current);
      current = "";
    } else if ((char === "\n" || char === "\r") && !quoted) {
      if (char === "\r" && next === "\n") index += 1;
      row.push(current);
      current = "";

      if (row.some((value) => value.trim())) {
        records.push(row);
      }
      row = [];
    } else {
      current += char;
    }
  }

  row.push(current);
  if (row.some((value) => value.trim())) {
    records.push(row);
  }

  return records;
}

function readCsv(filePath) {
  if (!fs.existsSync(filePath)) return [];

  const records = parseCsvRecords(fs.readFileSync(filePath, "utf8"));
  if (!records.length) return [];

  const [headerRecord, ...rows] = records;
  const headers = headerRecord.map((header) => header.replace(/^\uFEFF/, ""));

  return rows.map((values) => {
    return headers.reduce((row, header, index) => {
      row[header] = values[index] || "";
      return row;
    }, {});
  });
}

function slug(value = "") {
  return String(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function normalizeCsvEntity(row, index, sourceFile) {
  const state = row.state || "";
  const district = row.district || "";
  const name = row.name || row.entity_id || "";
  const entityType = row.entity_type || "Entity";
  const syntheticId = `${slug(entityType)}_${slug(state)}_${slug(district)}_${slug(name)}_${index}`;

  return {
    ...row,
    entity_id: row.entity_id || syntheticId,
    name,
    entity_type: entityType,
    source: row.source || sourceFile,
    sourceFile,
    state,
    district,
    longitude: row.longitude || "",
    latitude: row.latitude || "",
  };
}

function readGeoJsonEntities(filePath, sourceFile) {
  if (!fs.existsSync(filePath)) return [];

  try {
    const geojson = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return (geojson.features || [])
      .map((feature, index) => {
        const properties = feature.properties || {};
        const coordinates = feature.geometry?.coordinates;
        const firstCoordinate = Array.isArray(coordinates?.[0])
          ? coordinates[0]
          : coordinates;

        return {
          entity_id:
            properties.entity_id ||
            `${slug(properties.entity_type || "entity")}_${slug(properties.name || index)}`,
          name:
            properties.name ||
            properties["name:en"] ||
            properties["name:ms"] ||
            "",
          entity_type: properties.entity_type || "Entity",
          subtype: properties.tourism || properties.waterway || "",
          source: sourceFile,
          sourceFile,
          state: properties["addr:state"] || "",
          district: properties["addr:district"] || "",
          longitude: Array.isArray(firstCoordinate) ? firstCoordinate[0] : "",
          latitude: Array.isArray(firstCoordinate) ? firstCoordinate[1] : "",
        };
      })
      .filter((entity) => entity.name);
  } catch (error) {
    console.warn(`Could not load ${sourceFile}: ${error.message}`);
    return [];
  }
}

function uniqueByEntityKey(entities) {
  const seen = new Set();
  return entities.filter((entity) => {
    const key =
      `${entity.sourceFile}:${entity.state}:${entity.district}:${entity.entity_type}:${entity.name}`.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function uniqueItemsByEntityName(items) {
  const seen = new Set();
  return items.filter((item) => {
    const entity = item.entity || item;
    const nameKey = normalizeMatchText(entity.name)
      .replace(/\bsungei\b/g, "sungai")
      .replace(/\bsg\b/g, "sungai");
    const typeKey = normalizeMatchText(entity.entity_type);
    const key = `${typeKey}:${nameKey}`;

    if (!nameKey || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function buildAdminRelationships(adminEntities) {
  const relationships = [];
  const districts = new Set();

  adminEntities.forEach((entity) => {
    if (!entity.district || entity.name === entity.district) return;

    const districtId = `district_${slug(entity.state)}_${slug(entity.district)}`;
    districts.add(`${entity.state}|${entity.district}`);

    relationships.push({
      source_entity_id: entity.entity_id,
      target_entity_id: districtId,
      source_name: entity.name,
      target_name: entity.district,
      relationship_type: "IN_DISTRICT",
      method: "admin_export",
    });
  });

  districts.forEach((item) => {
    const [state, district] = item.split("|");
    relationships.push({
      source_entity_id: `district_${slug(state)}_${slug(district)}`,
      target_entity_id: `state_${slug(state)}`,
      source_name: district,
      target_name: state,
      relationship_type: "IN_STATE",
      method: "admin_export",
    });
  });

  return relationships;
}

const baseCsvEntities = readCsv(entitiesCsvPath).map((row, index) =>
  normalizeCsvEntity(row, index, "entities.csv"),
);
const accommodationRatings = readCsv(accommodationRatingsCsvPath);
const accommodationRatingsById = new Map(
  accommodationRatings.map((rating) => [rating.entity_id, rating]),
);
const enrichedBaseCsvEntities = baseCsvEntities.map((entity) => {
  const rating = accommodationRatingsById.get(entity.entity_id);
  if (!rating) return entity;

  return {
    ...entity,
    rating: rating.rating || "",
    user_ratings_total: rating.user_ratings_total || "",
    rating_source: rating.rating_source || "",
    match_status: rating.match_status || "",
  };
});
// district_profiles.csv holds district rows and (since the national export)
// one row per state; keep them apart so state totals are not double counted.
const allProfiles = readCsv(districtProfilesCsvPath);
const districtProfiles = allProfiles.filter((profile) => !profile.level || profile.level === "District");
const stateProfiles = allProfiles.filter((profile) => profile.level === "State");
const normalizeProfileName = (value) => String(value || "").toLowerCase().replace(/[^a-z]/g, "");
const profileIndex = {
  district: new Map(districtProfiles.map((profile) => [normalizeProfileName(profile.district), profile])),
  state: new Map(stateProfiles.map((profile) => [normalizeProfileName(profile.state), profile])),
};
// Used by the planner (population per area) and the map (socio-economic layer).
function profileFor(name, level) {
  return profileIndex[level]?.get(normalizeProfileName(name)) || null;
}
function describeEconomy(profile) {
  if (!profile) return "";
  const parts = [];
  if (profile.income_median) parts.push(`median household income RM ${formatProfileNumber(profile.income_median)} a month`);
  if (profile.poverty_rate) parts.push(`poverty rate ${profile.poverty_rate}%`);
  if (profile.gini) parts.push(`Gini ${profile.gini}`);
  return parts.length ? `${parts.join(", ")} (${profile.income_source || "DOSM"}${profile.income_year ? `, ${profile.income_year}` : ""})` : "";
}
const johorAdminEntities = readCsv(johorAdminCsvPath).map((row, index) =>
  normalizeCsvEntity(row, index, "johor_admin_divisions_clean.csv"),
);
const selangorAdminEntities = readCsv(selangorAdminCsvPath).map((row, index) =>
  normalizeCsvEntity(row, index, "selangor_admin_divisions_clean.csv"),
);
const tourismEntities = readGeoJsonEntities(
  tourismGeoJsonPath,
  "Kuala_Lumpur_Malaysia_tourism_processed.geojson",
);
const riverEntities = readGeoJsonEntities(
  riversGeoJsonPath,
  "Kuala_Lumpur_Malaysia_rivers_processed.geojson",
);
// Name index for findAdminContext, built on first use.
let adminByName = null;
const adminEntities = uniqueByEntityKey([
  ...johorAdminEntities,
  ...selangorAdminEntities,
]);

const allAtlasEntities = [
  ...enrichedBaseCsvEntities,
  ...adminEntities,
  ...tourismEntities,
  ...riverEntities,
];
const atlasData = {
  entities: uniqueByEntityKey(allAtlasEntities),
  relationships: [
    ...readCsv(relationshipsCsvPath),
    ...buildAdminRelationships(adminEntities),
  ],
  districtProfiles,
};

// Built from every row, not the de-duplicated list: the export has repeated
// names with different ids (e.g. two "Pasar Seni Kuala Lumpur" towns), and
// relationships may point at either id. A missing id would show up as a raw
// entity id such as "citytown_57158d061b" in the graph.
const entitiesById = new Map();
for (const entity of allAtlasEntities) {
  if (!entitiesById.has(entity.entity_id)) entitiesById.set(entity.entity_id, entity);
}

function classifyMapType(message) {
  const text = message.toLowerCase();

  if (
    text.includes("tourism") ||
    text.includes("tourist") ||
    text.includes("visit") ||
    text.includes("heritage") ||
    text.includes("attraction") ||
    text.includes("hotel") ||
    text.includes("accommodation") ||
    text.includes("resort") ||
    text.includes("homestay") ||
    text.includes("hostel")
  ) {
    return "tourism";
  }

  if (
    text.includes("road") ||
    text.includes("transport") ||
    text.includes("ferry") ||
    text.includes("rail") ||
    text.includes("bus") ||
    text.includes("route") ||
    text.includes("lrt") ||
    text.includes("mrt") ||
    text.includes("sentral")
  ) {
    return "transport";
  }

  if (
    text.includes("river") ||
    text.includes("sungai") ||
    text.includes("mountain") ||
    text.includes("terrain") ||
    text.includes("forest") ||
    text.includes("physical")
  ) {
    return "physical";
  }

  if (
    text.includes("parliament") ||
    text.includes("dun") ||
    text.includes("political") ||
    text.includes("constituency")
  ) {
    return "political";
  }

  if (
    text.includes("school") ||
    text.includes("hospital") ||
    text.includes("market") ||
    text.includes("amenity") ||
    text.includes("facility") ||
    text.includes("facilities") ||
    text.includes("building") ||
    text.includes("buildings")
  ) {
    return "socioeconomic";
  }

  return "administrative";
}

function normalizeMatchText(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function phraseExistsInText(text, phrase) {
  if (!phrase) return false;
  const pattern = new RegExp(`(^|\\s)${escapeRegex(phrase)}(?=\\s|$)`);
  return pattern.test(text);
}

function aliasTargetExists(target) {
  return atlasData.entities.some(
    (entity) => entity.name?.toLowerCase() === target.toLowerCase(),
  );
}

function resolvePlaceAlias(value) {
  const normalized = normalizeMatchText(value);
  const aliases = {
    jb: "Johor Bahru",
    pj: "Petaling Jaya",
    kl: "Kuala Lumpur",
    kv: "Klang Valley",
  };
  const target = aliases[normalized];

  return target && aliasTargetExists(target) ? target : value;
}

const focusEntityTypes = new Set([
  "country",
  "state",
  "district",
  "mukim",
  "citytown",
  "locality",
]);

function matchFocusEntities(normalizedText) {
  const compactText = normalizedText.replace(/\s+/g, "");

  return atlasData.entities
    .filter(
      (entity) =>
        entity.name && focusEntityTypes.has(entity.entity_type?.toLowerCase()),
    )
    .map((entity) => ({
      entity,
      normalizedName: normalizeMatchText(entity.name),
    }))
    .filter(({ normalizedName }) => normalizedName.length >= 3)
    .filter(({ normalizedName }) => {
      const compactName = normalizedName.replace(/\s+/g, "");
      return (
        phraseExistsInText(normalizedText, normalizedName) ||
        (compactName.length >= 3 && compactText.includes(compactName))
      );
    })
    .sort((left, right) => {
      if (left.normalizedName.length !== right.normalizedName.length) {
        return right.normalizedName.length - left.normalizedName.length;
      }

      const typeRank = {
        district: 0,
        citytown: 1,
        state: 2,
        mukim: 3,
        locality: 4,
        country: 5,
      };
      return (
        (typeRank[left.entity.entity_type?.toLowerCase()] ?? 9) -
        (typeRank[right.entity.entity_type?.toLowerCase()] ?? 9)
      );
    });
}

function getFocus(message) {
  const normalizedText = normalizeMatchText(message);
  const aliasMatches = [
    { pattern: /\bjb\b/i, target: "Johor Bahru" },
    { pattern: /\bpj\b/i, target: "Petaling Jaya" },
    { pattern: /\bkl\b/i, target: "Kuala Lumpur" },
    { pattern: /\bkv\b/i, target: "Klang Valley" },
  ];
  const aliasMatch = aliasMatches.find(
    (alias) =>
      alias.pattern.test(String(message || "")) &&
      aliasTargetExists(alias.target),
  );

  if (aliasMatch) return aliasMatch.target;

  // English state names ("Penang", "Malacca") are tried only when nothing
  // matches literally, so "Penang Hill" keeps its own entity.
  let matches = matchFocusEntities(normalizedText);
  if (!matches.length) {
    const official = normalizedText.replace(/\b(penang|malacca|johore|trengganu)\b/g, (name) => normalizeMatchText(canonicalPlaceText(name)));
    if (official !== normalizedText) matches = matchFocusEntities(official);
  }

  return matches.length ? matches[0].entity.name : "Malaysia";
}

function titleCasePlace(value) {
  return String(value || "")
    .trim()
    .split(/\s+/)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
    .join(" ");
}

function resolveExtractedPlace(value) {
  const place = resolvePlaceAlias(titleCasePlace(value));
  const matchedPlace = getFocus(place);
  if (matchedPlace === "Malaysia") return place;

  // Keep the user's phrase when the match covers only part of it, e.g. the
  // locality "Taman" inside "Taman Negara". Generic words ("district") may remain.
  const leftover = normalizeMatchText(place)
    .replace(normalizeMatchText(matchedPlace), " ")
    .replace(/\b(district|state|city|town|daerah|negeri|bandar|area)\b/g, " ")
    .trim();
  return leftover ? place : matchedPlace;
}

function extractLocationQuestionFocus(message) {
  const text = String(message || "").trim();
  const match = text.match(
    /^(?:where\s+is|where's|locate|show\s+me\s+where)\s+(.+?)[?.!]*$/i,
  );

  if (!match) return "";

  return resolveExtractedPlace(
    match[1]
      .replace(/\b(in|near|around|within)\b.*$/i, "")
      .replace(/[?.!]+$/g, ""),
  );
}

function extractPlaceFromQuery(message) {
  const locationFocus = extractLocationQuestionFocus(message);
  if (locationFocus) return locationFocus;

  const text = String(message || "").trim();
  const match = text.match(
    /\b(?:in|near|nearby|around|within)\s+(.+?)[?.!]*$/i,
  );
  if (!match) return "";

  return resolveExtractedPlace(
    match[1]
      .replace(/\b(with|and|that|which|where)\b.*$/i, "")
      .replace(/[?.!]+$/g, ""),
  );
}

function cleanEntitySearchTerm(message) {
  return resolveExtractedPlace(
    String(message || "")
      .replace(
        /^(?:where\s+is|where's|locate|show\s+me\s+where|what\s+is|tell\s+me\s+about|show\s+me|show|find|list)\s+/i,
        "",
      )
      .replace(
        /\b(hotel|hotels|accommodation|river|rivers|tourist|tourism|attraction|attractions|school|hospital|facility|facilities|near|nearby|around|in|within)\b.*$/i,
        "",
      )
      .replace(/[?.!]+$/g, "")
      .trim(),
  );
}

function exactAnyEntity(focus) {
  const lowerFocus = String(focus || "").toLowerCase();
  if (!lowerFocus) return null;

  return atlasData.entities.find(
    (entity) => entity.name?.toLowerCase() === lowerFocus,
  );
}

function searchEntitiesByName(term, limit = 12, intent = "") {
  const lowerTerm = String(term || "")
    .toLowerCase()
    .trim();
  if (!lowerTerm || lowerTerm.length < 2) return [];

  return atlasData.entities
    .filter((entity) => entity.name)
    .filter((entity) => entity.name.toLowerCase().includes(lowerTerm))
    .sort((left, right) => {
      const leftExact = left.name.toLowerCase() === lowerTerm;
      const rightExact = right.name.toLowerCase() === lowerTerm;
      if (leftExact !== rightExact) return leftExact ? -1 : 1;
      const priorityDiff =
        entityTypePriorityForIntent(left, intent) -
        entityTypePriorityForIntent(right, intent);
      if (priorityDiff !== 0) return priorityDiff;
      return left.name.length - right.name.length;
    })
    .slice(0, limit);
}

function normalizeEntityKind(text, fallback = "") {
  const lower = String(text || "").toLowerCase();

  if (lower.includes("river") || lower.includes("sungai")) return "river";
  if (
    lower.includes("tourist") ||
    lower.includes("tourism") ||
    lower.includes("attraction") ||
    lower.includes("poi") ||
    lower.includes("place of interest")
  ) {
    return "tourist_attraction";
  }
  if (
    lower.includes("hotel") ||
    lower.includes("accommodation") ||
    lower.includes("resort") ||
    lower.includes("homestay") ||
    lower.includes("hostel") ||
    lower.includes("inn")
  ) {
    return "accommodation";
  }
  if (
    /\b(city|cities|town|towns|citytown)\b/.test(lower)
  ) {
    return "citytown";
  }
  if (
    lower.includes("road") ||
    lower.includes("street") ||
    lower.includes("transport") ||
    lower.includes("route")
  ) {
    return "transport";
  }
  if (
    lower.includes("school") ||
    lower.includes("hospital") ||
    lower.includes("facility") ||
    lower.includes("amenity")
  ) {
    return "facility";
  }
  if (
    lower.includes("district") ||
    lower.includes("state") ||
    lower.includes("city") ||
    lower.includes("mukim")
  ) {
    return "administrative_area";
  }

  return fallback;
}

function getSpatialRelation(message) {
  const text = String(message || "").toLowerCase();
  if (/\b(near|nearby|around|close to|within walking distance)\b/.test(text)) {
    return "near";
  }
  if (/\b(in|inside|within)\b/.test(text)) return "within";
  return "";
}

function getMapThemeFromKinds(targetEntity, referenceEntity) {
  if (targetEntity === "river" && referenceEntity === "tourist_attraction") {
    return "physical_tourism";
  }
  if (
    targetEntity === "tourist_attraction" ||
    targetEntity === "accommodation"
  ) {
    return "tourism";
  }
  if (targetEntity === "river") return "physical";
  if (targetEntity === "transport") return "transport";
  if (targetEntity === "facility") return "socioeconomic";
  return "administrative";
}

function normalizeQuery(message) {
  const cleanMessage = String(message || "").trim();
  const lower = cleanMessage.toLowerCase();
  const spatialRelation = getSpatialRelation(cleanMessage);
  let targetText = lower;
  let referenceText = "";

  if (spatialRelation === "near") {
    const nearMatch = lower.match(
      /(?:which|what|show me|show|find)?\s*(.*?)\s+(?:are\s+|is\s+)?(?:near|nearby|around|close to)\s+(.*?)(?:\s+in\s+|\s+within\s+|$)/,
    );
    if (nearMatch) {
      targetText = nearMatch[1];
      referenceText = nearMatch[2];
    }
  }

  const targetEntity =
    normalizeEntityKind(targetText) ||
    normalizeEntityKind(cleanMessage) ||
    (/^\s*where\s+is\b/.test(lower) ? "administrative_area" : "");
  const referenceEntity = normalizeEntityKind(referenceText);
  const location =
    extractPlaceFromQuery(cleanMessage) || getFocus(cleanMessage);

  return {
    target_entity: targetEntity,
    reference_entity: referenceEntity,
    location,
    spatial_relation: spatialRelation,
    map_theme: getMapThemeFromKinds(targetEntity, referenceEntity),
    filters: {
      exclude_accommodation:
        referenceEntity === "tourist_attraction" &&
        /\battractions?\b/.test(lower),
    },
    original_query: cleanMessage,
  };
}

function interpretQuery(message) {
  const cleanMessage = String(message || "").trim();
  const normalizedQuery = normalizeQuery(cleanMessage);
  const intent = normalizedQuery.spatial_relation
    ? "spatial_relationship_lookup"
    : isRelationshipQuestion(cleanMessage)
      ? "relationship_lookup"
      : `${classifyMapType(cleanMessage)}_lookup`;

  return {
    originalQuery: cleanMessage,
    intent,
    location: getFocus(cleanMessage),
    mapType: classifyMapType(cleanMessage),
    normalizedQuery,
    entities: [
      extractSungaiName(cleanMessage),
      getFocus(cleanMessage) === "Malaysia" ? "" : getFocus(cleanMessage),
    ].filter(Boolean),
  };
}

function entityMatchesMapType(entity, mapType) {
  const type = entity.entity_type?.toLowerCase() || "";
  const name = entity.name?.toLowerCase() || "";

  if (mapType === "transport") {
    return (
      type === "street" ||
      (type === "facility" &&
        (name === "kl sentral" ||
          name.includes("station") ||
          name.includes("terminal") ||
          name.includes("bus station") ||
          name.includes("lrt") ||
          name.includes("mrt")))
    );
  }

  if (mapType === "tourism") {
    return (
      type === "attraction" ||
      type === "placeofinterest" ||
      type === "accommodation"
    );
  }
  if (mapType === "physical") {
    return type === "river" || name.includes("sungai");
  }
  if (mapType === "socioeconomic") return type === "facility";
  if (mapType === "political") {
    return ["state", "district", "mukim", "citytown"].includes(type);
  }
  return [
    "country",
    "state",
    "district",
    "mukim",
    "citytown",
    "locality",
  ].includes(type);
}

function entityMatchesFocus(entity, focus) {
  return entityReallyBelongsToFocus(entity, focus);
}

function entityReallyBelongsToFocus(entity, focus) {
  if (focus === "Malaysia") return true;

  const lowerFocus = String(focus || "").toLowerCase();
  const lowerName = entity.name?.toLowerCase() || "";
  const lowerType = entity.entity_type?.toLowerCase() || "";
  const adminTypes = new Set([
    "country",
    "state",
    "district",
    "mukim",
    "citytown",
    "locality",
  ]);

  if (lowerName === lowerFocus && adminTypes.has(lowerType)) return true;
  if (entity.state?.toLowerCase() === lowerFocus) return true;
  if (entity.district?.toLowerCase() === lowerFocus) return true;

  const adminContext = findAdminContext(entity.name);
  if (adminContext?.state?.toLowerCase() === lowerFocus) return true;
  if (adminContext?.district?.toLowerCase() === lowerFocus) return true;

  const bounds = getFocusBounds(focus);
  if (bounds && entityHasValidCoordinates(entity)) {
    return entityWithinFocusBounds(entity, focus);
  }

  const focusEntity = exactFocusEntity(focus);
  if (
    entityHasValidCoordinates(entity) &&
    entityHasValidCoordinates(focusEntity)
  ) {
    const distanceMeters = distanceMetersBetween(entity, focusEntity);
    const radiusMeters =
      lowerType === "district" || lowerType === "state" ? 50000 : 30000;
    return Number.isFinite(distanceMeters) && distanceMeters <= radiusMeters;
  }

  return false;
}

function getStateDistrictCoordinateBounds(focus) {
  const districtNames = atlasData.districtProfiles
    .filter(
      (profile) =>
        profile.state?.toLowerCase() === String(focus || "").toLowerCase(),
    )
    .map((profile) => profile.district)
    .filter(Boolean);

  if (districtNames.length < 2) return null;

  const districtCoordinates = districtNames
    .map((district) => exactFocusEntity(district))
    .filter((entity) => entityHasValidCoordinates(entity))
    .map((entity) => ({
      lon: parseCoordinate(entity.longitude),
      lat: parseCoordinate(entity.latitude),
    }));

  if (districtCoordinates.length < 2) return null;

  const lonValues = districtCoordinates.map((coordinate) => coordinate.lon);
  const latValues = districtCoordinates.map((coordinate) => coordinate.lat);
  const padding = 0.3;

  return {
    minLon: Math.min(...lonValues) - padding,
    maxLon: Math.max(...lonValues) + padding,
    minLat: Math.min(...latValues) - padding,
    maxLat: Math.max(...latValues) + padding,
  };
}

const getFocusBounds = memoByFocus(function getFocusBoundsUncached(focus) {
  const stateBounds = getStateDistrictCoordinateBounds(focus);
  if (stateBounds) return stateBounds;

  if (focus === "Kuala Lumpur") {
    return {
      minLon: 101.55,
      maxLon: 101.82,
      minLat: 2.98,
      maxLat: 3.25,
    };
  }

  if (focus === "Selangor") {
    return {
      minLon: 100.7,
      maxLon: 102.1,
      minLat: 2.6,
      maxLat: 3.9,
    };
  }

  if (focus === "Petaling Jaya") {
    return {
      minLon: 101.52,
      maxLon: 101.68,
      minLat: 3.03,
      maxLat: 3.22,
    };
  }

  if (focus === "Johor Bahru") {
    return {
      minLon: 103.55,
      maxLon: 103.95,
      minLat: 1.35,
      maxLat: 1.75,
    };
  }

  return null;
});

function markerPosition(entity) {
  const lon = parseCoordinate(entity.longitude);
  const lat = parseCoordinate(entity.latitude);

  if (isMalaysiaCoordinate(entity)) {
    return {
      longitude: lon,
      latitude: lat,
      hasCoordinates: true,
    };
  }

  return {
    hasCoordinates: false,
  };
}

function distanceMetersBetween(left, right) {
  const leftLat = parseCoordinate(left?.latitude);
  const leftLon = parseCoordinate(left?.longitude);
  const rightLat = parseCoordinate(right?.latitude);
  const rightLon = parseCoordinate(right?.longitude);

  if (
    !Number.isFinite(leftLat) ||
    !Number.isFinite(leftLon) ||
    !Number.isFinite(rightLat) ||
    !Number.isFinite(rightLon)
  ) {
    return null;
  }

  const radius = 6371000;
  const toRad = (degree) => (degree * Math.PI) / 180;
  const deltaLat = toRad(rightLat - leftLat);
  const deltaLon = toRad(rightLon - leftLon);
  const a =
    Math.sin(deltaLat / 2) ** 2 +
    Math.cos(toRad(leftLat)) *
      Math.cos(toRad(rightLat)) *
      Math.sin(deltaLon / 2) ** 2;

  return 2 * radius * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function formatDistance(meters) {
  if (!Number.isFinite(meters)) return "unknown distance";
  if (meters >= 1000) return `${(meters / 1000).toFixed(1)} km`;
  return `${Math.round(meters)} m`;
}

function parseCoordinate(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === "string" && !value.trim()) return null;

  const coordinate = Number(value);
  return Number.isFinite(coordinate) ? coordinate : null;
}

function isMalaysiaCoordinate(entity) {
  const lon = parseCoordinate(entity?.longitude);
  const lat = parseCoordinate(entity?.latitude);

  return (
    lon !== null &&
    lat !== null &&
    lon >= 99 &&
    lon <= 120 &&
    lat >= 0 &&
    lat <= 8
  );
}

function nearbyEntitiesByType(centerEntity, entityTypes, radiusMeters) {
  const wantedTypes = new Set(entityTypes.map((type) => type.toLowerCase()));

  return atlasData.entities
    .filter((entity) => wantedTypes.has(entity.entity_type?.toLowerCase()))
    .filter(isMalaysiaCoordinate)
    .map((entity) => ({
      entity,
      distanceMeters: distanceMetersBetween(entity, centerEntity),
    }))
    .filter((item) => Number.isFinite(item.distanceMeters))
    .filter((item) => item.distanceMeters <= radiusMeters)
    .sort((left, right) => left.distanceMeters - right.distanceMeters);
}

const exactFocusEntity = memoByFocus(function exactFocusEntityUncached(focus) {
  const lowerFocus = String(focus || "").toLowerCase();

  return (
    atlasData.entities.find((entity) => {
      const name = entity.name?.toLowerCase() || "";
      const type = entity.entity_type?.toLowerCase() || "";
      return (
        name === lowerFocus &&
        ["district", "citytown", "state", "mukim", "locality"].includes(type)
      );
    }) || exactAnyEntity(focus)
  );
});

function entityTypePriorityForIntent(entity, intent = "") {
  const type = entity.entity_type?.toLowerCase() || "";

  if (intent === "river") {
    if (type === "river") return 0;
    if (type === "locality") return 1;
    if (type === "mukim") return 2;
    return 5;
  }

  if (intent === "facility") {
    if (type === "facility") return 0;
    return 5;
  }

  if (intent === "administrative_area") {
    if (type === "citytown") return 0;
    if (type === "mukim") return 1;
    if (type === "district") return 2;
    if (type === "locality") return 3;
    return 5;
  }

  if (type === "citytown") return 0;
  if (type === "district") return 1;
  if (type === "state") return 2;
  if (type === "mukim") return 3;
  if (type === "locality") return 4;
  return 5;
}

function exactEntityForIntent(focus, intent = "") {
  const lowerFocus = String(focus || "").toLowerCase();
  if (!lowerFocus) return null;

  return atlasData.entities
    .filter((entity) => entity.name?.toLowerCase() === lowerFocus)
    .sort(
      (left, right) =>
        entityTypePriorityForIntent(left, intent) -
        entityTypePriorityForIntent(right, intent),
    )[0];
}

function entityHasValidCoordinates(entity) {
  return isMalaysiaCoordinate(entity);
}

function entityWithinFocusBounds(entity, focus) {
  const bounds = getFocusBounds(focus);
  if (!bounds) return true;
  const lon = parseCoordinate(entity.longitude);
  const lat = parseCoordinate(entity.latitude);

  return (
    lon !== null &&
    lat !== null &&
    lon >= bounds.minLon &&
    lon <= bounds.maxLon &&
    lat >= bounds.minLat &&
    lat <= bounds.maxLat
  );
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);

  return sorted.length % 2
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2;
}

function computedStateFocusEntity(focus) {
  const districtNames = atlasData.districtProfiles
    .filter(
      (profile) =>
        profile.state?.toLowerCase() === String(focus || "").toLowerCase(),
    )
    .map((profile) => profile.district)
    .filter(Boolean);

  if (districtNames.length < 2) return null;

  const districtEntities = districtNames
    .map((district) => exactFocusEntity(district))
    .filter((entity) => entityHasValidCoordinates(entity));

  if (districtEntities.length < 2) return null;

  const longitude = median(
    districtEntities.map((entity) => parseCoordinate(entity.longitude)),
  );
  const latitude = median(
    districtEntities.map((entity) => parseCoordinate(entity.latitude)),
  );

  if (!Number.isFinite(longitude) || !Number.isFinite(latitude)) return null;

  return {
    name: focus,
    entity_type: "State",
    source: "district_profiles.csv + entities.csv",
    longitude,
    latitude,
  };
}

function bestFocusEntity(primaryFocus, secondaryFocus = "", intent = "") {
  const computedStateEntity = computedStateFocusEntity(primaryFocus);
  if (entityHasValidCoordinates(computedStateEntity)) {
    return computedStateEntity;
  }

  const primaryEntity =
    exactEntityForIntent(primaryFocus, intent) ||
    exactFocusEntity(primaryFocus);
  if (
    entityHasValidCoordinates(primaryEntity) &&
    entityWithinFocusBounds(primaryEntity, primaryFocus)
  ) {
    return primaryEntity;
  }

  const secondaryEntity =
    exactEntityForIntent(secondaryFocus, intent) ||
    exactFocusEntity(secondaryFocus);
  if (
    entityHasValidCoordinates(secondaryEntity) &&
    entityWithinFocusBounds(secondaryEntity, primaryFocus)
  ) {
    return secondaryEntity;
  }

  return primaryEntity || secondaryEntity || {};
}

function getRelationshipGraph(entities) {
  const selectedIds = new Set(entities.map((entity) => entity.entity_id));
  const graph = atlasData.relationships
    .filter(
      (relationship) =>
        selectedIds.has(relationship.source_entity_id) ||
        selectedIds.has(relationship.target_entity_id),
    )
    .slice(0, 8)
    .map((relationship) => {
      const source =
        relationship.source_name ||
        entitiesById.get(relationship.source_entity_id)?.name ||
        relationship.source_entity_id;
      const target =
        relationship.target_name ||
        entitiesById.get(relationship.target_entity_id)?.name ||
        relationship.target_entity_id;
      return [source, relationship.relationship_type, target];
    });

  if (graph.length > 0) return graph;

  return entities
    .slice(0, 5)
    .map((entity) => [entity.name, "IN_DATASET", "Malaysia Digital Atlas"]);
}

function isRelationshipQuestion(message) {
  const text = message.toLowerCase();
  return (
    text.includes("which district") ||
    text.includes("connect") ||
    text.includes("passes") ||
    text.includes("pass through") ||
    text.includes("belongs to")
  );
}

function extractSungaiName(message) {
  const match = message.match(
    /\bsungai\s+([a-z0-9' -]+?)(?=\s+(?:connects?|passes?|pass|flows?|runs?|crosses?|through|which|district|to|does|is|in)\b|[?.!,]|$)/i,
  );
  if (!match) return "";

  return `Sungai ${match[1]}`.trim();
}

function buildRelationshipReply(message) {
  const interpretation = interpretQuery(message);
  const requestedName = extractSungaiName(message);
  if (!requestedName) return null;

  const requestedLower = requestedName.toLowerCase();
  const exactMatches = adminEntities.filter(
    (entity) => entity.name.toLowerCase() === requestedLower,
  );
  const exactAtlasEntity = atlasData.entities.find(
    (entity) => entity.name?.toLowerCase() === requestedLower,
  );
  const graphRelationships = exactAtlasEntity
    ? atlasData.relationships.filter(
        (relationship) =>
          relationship.source_entity_id === exactAtlasEntity.entity_id &&
          ["PASSES_THROUGH", "LOCATED_IN", "IN_DISTRICT"].includes(
            relationship.relationship_type,
          ),
      )
    : [];
  const graphTargets = uniqueByEntityKey(
    graphRelationships
      .map((relationship) => entitiesById.get(relationship.target_entity_id))
      .filter(Boolean),
  );

  if (!exactMatches.length && exactAtlasEntity && graphTargets.length) {
    const districtNames = [
      ...new Set(graphTargets.map((entity) => entity.name)),
    ];
    const selectedMarkers = [exactAtlasEntity, ...graphTargets].filter(
      isMalaysiaCoordinate,
    );
    const answer = `${requestedName} passes through ${districtNames.join(", ")}.`;
    const relatedPlaces = graphTargets.map((entity) => ({
      name: entity.name,
      type: entity.entity_type,
      note: `${requestedName} -> PASSES_THROUGH -> ${entity.name} from relationships.csv.`,
    }));

    return {
      answer,
      title: `${requestedName} district relationship`,
      query: message,
      recommendedMapType: "physical",
      focus: districtNames.join(", "),
      summary: `Found exact ${requestedName} relationship rows in relationships.csv.`,
      userFriendlyAnswer: answer,
      relatedPlaces,
      mapMarkers: selectedMarkers.map((entity) => ({
        label: entity.name,
        type: entity.entity_type,
        distance:
          entity.entity_id === exactAtlasEntity.entity_id
            ? "River location"
            : "District passed through",
        description:
          entity.entity_id === exactAtlasEntity.entity_id
            ? `${entity.name} is the river entity from entities.csv.`
            : `${requestedName} passes through ${entity.name}.`,
        ...markerPosition(entity),
      })),
      spatialAnalysis: {
        queryType: "River relationship lookup",
        center: requestedName,
        radius: "relationships.csv PASSES_THROUGH",
        explanation:
          "The chat API matched the exact river entity in entities.csv and read PASSES_THROUGH relationships from relationships.csv.",
        results: relatedPlaces.map((place) => ({
          name: place.name,
          type: place.type,
          distance: "PASSES_THROUGH",
          note: place.note,
          source: "entities.csv + relationships.csv",
        })),
      },
      steps: [
        "Detected a river relationship question.",
        `Matched exact river entity: ${requestedName}.`,
        "Read PASSES_THROUGH relationships from relationships.csv.",
        "Returned the river and related district markers.",
      ],
      graph: graphTargets.map((entity) => [
        requestedName,
        "PASSES_THROUGH",
        entity.name,
      ]),
      interpretation,
      mapAction: "show_relation",
      places: relatedPlaces,
    };
  }

  const closestMatches = adminEntities.filter((entity) => {
    const name = entity.name.toLowerCase();
    if (exactMatches.length) return false;
    if (requestedLower.includes("muar")) {
      return entity.district === "Muar" && name.includes("sungai");
    }
    return name.includes(requestedLower.replace("sungai", "").trim());
  });
  const selected = uniqueByEntityKey(
    exactMatches.length ? exactMatches : closestMatches,
  )
    .filter(
      (entity, index, entities) =>
        entities.findIndex(
          (item) =>
            item.name === entity.name && item.district === entity.district,
        ) === index,
    )
    .slice(0, 8);

  if (!selected.length) return null;

  const isExact = exactMatches.length > 0;
  const districtNames = [...new Set(selected.map((entity) => entity.district))];
  const answer = isExact
    ? `${requestedName} is listed under ${districtNames.join(", ")} district.`
    : `I could not find an exact "${requestedName}" entity. The closest Sungai-named records in Muar are ${selected
        .map((entity) => entity.name)
        .join(", ")}, and they are listed under Muar district.`;

  const relatedPlaces = selected.map((entity) => ({
    name: entity.name,
    type: entity.entity_type,
    note: `${entity.name} -> IN_DISTRICT -> ${entity.district} from ${entity.sourceFile}.`,
  }));

  return {
    answer,
    title: `${requestedName} district relationship`,
    query: message,
    recommendedMapType: "physical",
    focus: districtNames.join(", ") || "Johor",
    summary: isExact
      ? `Found exact relationship rows for ${requestedName}.`
      : `No exact ${requestedName} row; returned closest Sungai records in Muar.`,
    userFriendlyAnswer: answer,
    relatedPlaces,
    mapMarkers: selected.map((entity, index) => ({
      label: entity.name,
      type: entity.entity_type,
      distance: `In ${entity.district} district`,
      description: `${entity.name} is linked to ${entity.district} district.`,
      ...markerPosition(entity, index, selected.length),
    })),
    spatialAnalysis: {
      queryType: "River/admin relationship lookup",
      center: requestedName,
      radius: "Admin export relationship",
      explanation:
        "The chat API checked Johor/Selangor admin exports for Sungai-named records and mapped them to their district column.",
      results: relatedPlaces.map((place) => ({
        name: place.name,
        type: place.type,
        distance: "IN_DISTRICT",
        note: place.note,
        source: "malaysia-digital-atlas/data/exports",
      })),
    },
    steps: [
      "Detected a relationship question.",
      `Extracted target entity: ${requestedName}.`,
      "Looked up Johor/Selangor admin division exports.",
      isExact
        ? "Returned exact district relationship."
        : "Returned closest available records because the exact entity was missing.",
    ],
    graph: selected.map((entity) => [
      entity.name,
      "IN_DISTRICT",
      entity.district,
    ]),
    interpretation,
    mapAction: "highlight",
    places: relatedPlaces,
  };
}

function numberFromNeo4j(value) {
  if (value && typeof value.toNumber === "function") return value.toNumber();
  return value;
}

function nodeToEntity(node) {
  const properties = node?.properties || {};
  return {
    entity_id: properties.entity_id || "",
    name: properties.name || "",
    entity_type: properties.entity_type || node?.labels?.[0] || "Entity",
    subtype: properties.subtype || "",
    source: properties.source || "Neo4j",
    sourceFile: "Neo4j",
    longitude: numberFromNeo4j(properties.longitude) || "",
    latitude: numberFromNeo4j(properties.latitude) || "",
  };
}

function entityKindToCypherLabel(entityKind) {
  if (entityKind === "river") return "River";
  if (entityKind === "tourist_attraction") return "PlaceOfInterest";
  if (entityKind === "accommodation") return "Accommodation";
  if (entityKind === "transport") return "Street";
  if (entityKind === "facility") return "Facility";
  return "";
}

function entityKindToMapType(entityKind, mapTheme = "") {
  if (mapTheme === "physical_tourism") return "physical";
  if (entityKind === "river") return "physical";
  if (entityKind === "tourist_attraction" || entityKind === "accommodation") {
    return "tourism";
  }
  if (entityKind === "transport") return "transport";
  if (entityKind === "facility") return "socioeconomic";
  return "administrative";
}

// Neo4j enforces this per transaction; callers fall back to the CSV export on
// error. Unindexed text scans over the national graph could otherwise take
// over a minute (benchmark run 3b, Q45: 90 s).
const NEO4J_QUERY_TIMEOUT_MS = Number(process.env.NEO4J_QUERY_TIMEOUT_MS) || 5000;
async function runCypher(query, parameters = {}) {
  const session = neo4jDriver.session();
  try {
    const result = await session.run(query, parameters, { timeout: NEO4J_QUERY_TIMEOUT_MS });
    return result.records;
  } finally {
    await session.close();
  }
}

async function getNeo4jStats() {
  const records = await runCypher(`
    CALL {
      MATCH (n)
      RETURN count(n) AS nodes
    }
    CALL {
      MATCH ()-[r]->()
      RETURN count(r) AS relationships
    }
    RETURN nodes, relationships
  `);
  const first = records[0];
  return {
    nodes: numberFromNeo4j(first.get("nodes")),
    relationships: numberFromNeo4j(first.get("relationships")),
  };
}

async function getEntityCountByNormalizedKind(entityKind, focus) {
  const label = entityKindToCypherLabel(entityKind);
  const focusBounds = getFocusBounds(focus);
  if (!label) return 0;

  const records = await runCypher(
    `
    MATCH (n:${label})
    WHERE n.longitude IS NOT NULL
      AND n.latitude IS NOT NULL
      AND (
        $hasBounds = false
        OR (
          toFloat(n.longitude) >= $minLon
          AND toFloat(n.longitude) <= $maxLon
          AND toFloat(n.latitude) >= $minLat
          AND toFloat(n.latitude) <= $maxLat
        )
      )
    RETURN count(n) AS count
    `,
    {
      hasBounds: Boolean(focusBounds),
      minLon: focusBounds?.minLon || 0,
      maxLon: focusBounds?.maxLon || 0,
      minLat: focusBounds?.minLat || 0,
      maxLat: focusBounds?.maxLat || 0,
    },
  );

  return numberFromNeo4j(records[0]?.get("count") || 0);
}

function buildSpatialValidationReply(message, normalizedQuery, validation) {
  const focus = normalizedQuery.location;
  const targetLabel = normalizedQuery.target_entity || "target entity";
  const referenceLabel = normalizedQuery.reference_entity || "reference entity";

  let answer;
  if (!validation.hasTargetEntity && !validation.hasReferenceEntity) {
    answer = `I could not find ${targetLabel} or ${referenceLabel} data for ${focus} in the knowledge graph. Please check whether both entity types are available.`;
  } else if (!validation.hasTargetEntity) {
    answer = `I found ${referenceLabel} data for ${focus}, but I could not find ${targetLabel} data. Please check whether ${targetLabel} entities are available in the knowledge graph.`;
  } else if (!validation.hasReferenceEntity) {
    answer = `I found ${targetLabel} data for ${focus}, but I could not find ${referenceLabel} data. Please check whether ${referenceLabel} entities are available in the knowledge graph.`;
  } else {
    answer = `I found both ${targetLabel} and ${referenceLabel} data for ${focus}, but no pair matched the "${normalizedQuery.spatial_relation}" spatial relation within the current distance threshold.`;
  }

  return {
    answer,
    title: `Spatial validation for ${focus}`,
    query: message,
    recommendedMapType: entityKindToMapType(
      normalizedQuery.target_entity,
      normalizedQuery.map_theme,
    ),
    focus,
    summary: "Spatial query validation completed before answering.",
    userFriendlyAnswer: answer,
    relatedPlaces: [],
    mapMarkers: [],
    spatialAnalysis: {
      queryType: "Validated spatial relationship lookup",
      center: focus,
      radius: `${validation.distanceMeters} meters`,
      explanation:
        "The chat API normalized the user query into target entity, reference entity, location, and spatial relation before running Cypher.",
      results: [],
    },
    steps: [
      "Normalized the user question into structured JSON.",
      `Validated target entity: ${validation.hasTargetEntity ? "available" : "missing"}.`,
      `Validated reference entity: ${validation.hasReferenceEntity ? "available" : "missing"}.`,
      `Applied location filter: ${focus}.`,
      `Applied spatial relation: ${normalizedQuery.spatial_relation}.`,
    ],
    graph: [],
    interpretation: interpretQuery(message),
    mapAction: "highlight",
    places: [],
    validation,
  };
}

async function buildCypherSpatialRelationshipReply(message, normalizedQuery) {
  if (normalizedQuery.spatial_relation !== "near") return null;
  if (!normalizedQuery.target_entity || !normalizedQuery.reference_entity) {
    return null;
  }

  const targetLabel = entityKindToCypherLabel(normalizedQuery.target_entity);
  const referenceLabel = entityKindToCypherLabel(
    normalizedQuery.reference_entity,
  );
  if (!targetLabel || !referenceLabel) return null;

  const focusBounds = getFocusBounds(normalizedQuery.location);
  const distanceMeters = 1000;
  const validation = {
    target_entity: normalizedQuery.target_entity,
    reference_entity: normalizedQuery.reference_entity,
    location: normalizedQuery.location,
    spatial_relation: normalizedQuery.spatial_relation,
    distanceMeters,
    hasTargetEntity: false,
    hasReferenceEntity: false,
    appliedLocationFilter: Boolean(focusBounds),
    appliedSpatialRelation: true,
  };

  validation.hasTargetEntity =
    (await getEntityCountByNormalizedKind(
      normalizedQuery.target_entity,
      normalizedQuery.location,
    )) > 0;
  validation.hasReferenceEntity =
    (await getEntityCountByNormalizedKind(
      normalizedQuery.reference_entity,
      normalizedQuery.location,
    )) > 0;

  if (!validation.hasTargetEntity || !validation.hasReferenceEntity) {
    return buildSpatialValidationReply(message, normalizedQuery, validation);
  }

  const records = await runCypher(
    `
    MATCH (target:${targetLabel}), (reference:${referenceLabel})
    WHERE target.longitude IS NOT NULL
      AND target.latitude IS NOT NULL
      AND reference.longitude IS NOT NULL
      AND reference.latitude IS NOT NULL
      AND (
        $excludeAccommodation = false
        OR NOT toLower(reference.name) =~ '.*(hotel|suite|sheraton|resort|inn|motel|hostel|homestay|apartment|residence).*'
      )
      AND (
        $hasBounds = false
        OR (
          toFloat(target.longitude) >= $minLon
          AND toFloat(target.longitude) <= $maxLon
          AND toFloat(target.latitude) >= $minLat
          AND toFloat(target.latitude) <= $maxLat
          AND toFloat(reference.longitude) >= $minLon
          AND toFloat(reference.longitude) <= $maxLon
          AND toFloat(reference.latitude) >= $minLat
          AND toFloat(reference.latitude) <= $maxLat
        )
      )
    WITH target, reference, point.distance(
      point({longitude: toFloat(target.longitude), latitude: toFloat(target.latitude)}),
      point({longitude: toFloat(reference.longitude), latitude: toFloat(reference.latitude)})
    ) AS distance
    WHERE distance <= $distanceMeters
    RETURN target, reference, distance
    ORDER BY distance ASC
    LIMIT 20
    `,
    {
      hasBounds: Boolean(focusBounds),
      minLon: focusBounds?.minLon || 0,
      maxLon: focusBounds?.maxLon || 0,
      minLat: focusBounds?.minLat || 0,
      maxLat: focusBounds?.maxLat || 0,
      distanceMeters,
      excludeAccommodation: Boolean(
        normalizedQuery.filters?.exclude_accommodation,
      ),
    },
  );

  if (!records.length) {
    return buildSpatialValidationReply(message, normalizedQuery, validation);
  }

  const pairs = records.map((record) => ({
    target: nodeToEntity(record.get("target")),
    reference: nodeToEntity(record.get("reference")),
    distance: Math.round(numberFromNeo4j(record.get("distance"))),
  }));
  const selectedTargets = uniqueByEntityKey(pairs.map((pair) => pair.target));
  const relatedPlaces = pairs.slice(0, 8).map((pair) => ({
    name: pair.target.name,
    type: pair.target.entity_type,
    note: `${pair.target.name} is ${pair.distance}m from ${pair.reference.name}.`,
  }));
  const examplePairs = pairs
    .slice(0, 4)
    .map((pair) => `${pair.target.name} near ${pair.reference.name}`)
    .join(", ");
  const answer = `I found ${pairs.length} nearby ${normalizedQuery.target_entity} to ${normalizedQuery.reference_entity} match(es) for ${normalizedQuery.location} using structured intent extraction and Cypher. Examples include ${examplePairs}.`;

  return {
    answer,
    title: `${normalizedQuery.target_entity} near ${normalizedQuery.reference_entity}`,
    query: message,
    recommendedMapType: entityKindToMapType(
      normalizedQuery.target_entity,
      normalizedQuery.map_theme,
    ),
    focus: normalizedQuery.location,
    summary:
      "Result generated from normalized spatial intent and Neo4j Cypher query.",
    userFriendlyAnswer: answer,
    relatedPlaces,
    mapMarkers: selectedTargets.slice(0, 8).map((entity, index) => ({
      label: entity.name,
      type: entity.entity_type,
      distance: "Within 1km of tourist attraction",
      description:
        pairs.find((pair) => pair.target.name === entity.name)?.reference
          ?.name || "Nearby reference entity found.",
      ...markerPosition(entity, index, selectedTargets.length),
    })),
    spatialAnalysis: {
      queryType: "Normalized near spatial relationship",
      center: normalizedQuery.location,
      radius: `${distanceMeters} meters`,
      explanation:
        "The chat API extracted target entity, reference entity, location, and spatial relation, then applied a point-distance Cypher query.",
      results: pairs.slice(0, 8).map((pair) => ({
        name: pair.target.name,
        type: pair.target.entity_type,
        distance: `${pair.distance}m from ${pair.reference.name}`,
        note: `Reference entity type: ${pair.reference.entity_type}.`,
        source: "Neo4j",
      })),
    },
    steps: [
      "Normalized the user question into structured JSON.",
      `Target entity: ${normalizedQuery.target_entity}.`,
      `Reference entity: ${normalizedQuery.reference_entity}.`,
      `Applied location filter: ${normalizedQuery.location}.`,
      `Applied spatial relation: ${normalizedQuery.spatial_relation} within ${distanceMeters}m.`,
    ],
    graph: pairs
      .slice(0, 8)
      .map((pair) => [
        pair.target.name,
        `NEAR_${pair.distance}M`,
        pair.reference.name,
      ]),
    interpretation: interpretQuery(message),
    mapAction: "highlight",
    places: relatedPlaces,
    validation: {
      ...validation,
      resultCount: pairs.length,
    },
  };
}

function buildCypherResultFromEntities(message, mapType, focus, entities) {
  const interpretation = interpretQuery(message);
  const selected = entities.slice(0, 12);
  const relatedPlaces = selected.slice(0, 8).map((entity) => ({
    name: entity.name,
    type: entity.entity_type,
    note: `Loaded from Neo4j label ${entity.entity_type}.`,
  }));

  const answer = selected.length
    ? `I found ${selected.length} ${mapType} entities for "${message}" using Cypher from Neo4j. Examples include ${selected
        .slice(0, 4)
        .map((entity) => entity.name)
        .join(", ")}.`
    : `I ran a Cypher lookup for "${message}" but Neo4j did not return matching ${mapType} entities.`;

  return {
    answer,
    title: `${mapType} results from Neo4j`,
    query: message,
    recommendedMapType: mapType,
    focus,
    summary: "Result generated from Neo4j Cypher query.",
    userFriendlyAnswer: answer,
    relatedPlaces,
    mapMarkers: selected.slice(0, 8).map((entity, index) => ({
      label: entity.name,
      type: entity.entity_type,
      distance: "Neo4j result",
      description: `${entity.name} was returned by a Cypher query from Neo4j.`,
      ...markerPosition(entity, index, selected.length),
    })),
    spatialAnalysis: {
      queryType: `${mapType} Cypher lookup`,
      center: focus,
      radius: "Neo4j graph query",
      explanation:
        "The chat API queried Neo4j first and used returned graph nodes as the factual source.",
      results: relatedPlaces.map((place) => ({
        name: place.name,
        type: place.type,
        distance: "Neo4j result",
        note: place.note,
        source: "Neo4j",
      })),
    },
    steps: [
      `Detected a ${mapType} query.`,
      "Selected Cypher query template.",
      "Queried Neo4j knowledge graph.",
      "Returned Neo4j records to the frontend.",
    ],
    graph: selected
      .slice(0, 5)
      .map((entity) => [entity.name, "IN_GRAPH", "Neo4j"]),
    interpretation,
    mapAction: "highlight",
    places: relatedPlaces,
  };
}

async function buildCypherRelationshipReply(message) {
  const interpretation = interpretQuery(message);
  const requestedName = extractSungaiName(message);
  if (!requestedName) return null;

  const records = await runCypher(
    `
    MATCH (source)-[rel]->(target)
    WHERE toLower(source.name) = toLower($name)
       OR toLower(source.name) CONTAINS toLower($name)
    RETURN source, type(rel) AS relationship, target
    LIMIT 12
    `,
    { name: requestedName },
  );

  if (!records.length) return null;

  const graph = records.map((record) => {
    const source = nodeToEntity(record.get("source"));
    const target = nodeToEntity(record.get("target"));
    return [source.name, record.get("relationship"), target.name];
  });
  const relatedPlaces = graph.map(([source, relationship, target]) => ({
    name: source,
    type: relationship,
    note: `${source} -> ${relationship} -> ${target} from Neo4j.`,
  }));
  const targets = [...new Set(graph.map((edge) => edge[2]))];
  const answer = `${requestedName} has ${graph.length} relationship(s) in Neo4j. Connected target(s): ${targets.join(", ")}.`;

  return {
    answer,
    title: `${requestedName} relationships from Neo4j`,
    query: message,
    recommendedMapType: classifyMapType(message),
    focus: requestedName,
    summary: "Relationship answer generated by Cypher.",
    userFriendlyAnswer: answer,
    relatedPlaces,
    mapMarkers: relatedPlaces.slice(0, 8).map((place, index) => ({
      label: place.name,
      type: place.type,
      distance: "Neo4j relationship",
      description: place.note,
      ...markerPosition(place, index, relatedPlaces.length),
    })),
    spatialAnalysis: {
      queryType: "Cypher relationship lookup",
      center: requestedName,
      radius: "Outgoing graph relationships",
      explanation:
        "The chat API matched the source node by name and returned outgoing Neo4j relationships.",
      results: relatedPlaces.map((place) => ({
        name: place.name,
        type: place.type,
        distance: "Neo4j relationship",
        note: place.note,
        source: "Neo4j",
      })),
    },
    steps: [
      "Detected a relationship question.",
      `Matched Neo4j source node by name: ${requestedName}.`,
      "Ran MATCH (source)-[rel]->(target).",
      "Returned connected graph targets.",
    ],
    graph,
    interpretation,
    mapAction: "highlight",
    places: relatedPlaces,
  };
}

async function buildCypherAtlasReply(message) {
  const normalizedQuery = normalizeQuery(message);
  const spatialRelationshipReply = await buildCypherSpatialRelationshipReply(
    message,
    normalizedQuery,
  );
  if (spatialRelationshipReply) return spatialRelationshipReply;

  if (isRelationshipQuestion(message)) {
    const relationshipReply = await buildCypherRelationshipReply(message);
    if (relationshipReply) return relationshipReply;
    return null;
  }

  const mapType = classifyMapType(message);
  const focus = getFocus(message);
  const lowerFocus = focus.toLowerCase();
  const focusBounds = getFocusBounds(focus);

  let label = "Entity";
  if (mapType === "tourism") label = "PlaceOfInterest";
  if (mapType === "physical") label = "River";
  if (mapType === "transport") label = "Street";
  if (mapType === "socioeconomic") label = "Facility";
  if (mapType === "administrative") label = "";

  const records = await runCypher(
    mapType === "administrative"
      ? `
    MATCH (n)
    WHERE any(label IN labels(n) WHERE label IN ['Country', 'State', 'District', 'Mukim', 'CityTown', 'Locality'])
      AND (
        $focus = 'malaysia'
        OR toLower(n.name) CONTAINS $focus
        OR (
          $hasBounds = true
          AND n.longitude IS NOT NULL
          AND n.latitude IS NOT NULL
          AND toFloat(n.longitude) >= $minLon
          AND toFloat(n.longitude) <= $maxLon
          AND toFloat(n.latitude) >= $minLat
          AND toFloat(n.latitude) <= $maxLat
        )
      )
    RETURN n
    LIMIT 12
    `
      : `
    MATCH (n:${label})
    WHERE $focus = 'malaysia'
       OR (
         $hasBounds = true
         AND n.longitude IS NOT NULL
         AND n.latitude IS NOT NULL
         AND toFloat(n.longitude) >= $minLon
         AND toFloat(n.longitude) <= $maxLon
         AND toFloat(n.latitude) >= $minLat
         AND toFloat(n.latitude) <= $maxLat
       )
       OR toLower(n.name) CONTAINS $focus
       OR toLower(coalesce(n.source, '')) CONTAINS $focus
    RETURN n
    LIMIT 12
    `,
    {
      focus: lowerFocus,
      hasBounds: Boolean(focusBounds),
      minLon: focusBounds?.minLon || 0,
      maxLon: focusBounds?.maxLon || 0,
      minLat: focusBounds?.minLat || 0,
      maxLat: focusBounds?.maxLat || 0,
    },
  );
  const entities = records.map((record) => nodeToEntity(record.get("n")));
  if (!entities.length) return null;

  return buildCypherResultFromEntities(message, mapType, focus, entities);
}

function buildAtlasReply(message) {
  const interpretation = interpretQuery(message);
  const isThematicLookup = isThematicEntityLookup(message);
  if (isRelationshipQuestion(message)) {
    const relationshipReply = buildRelationshipReply(message);
    if (relationshipReply) return relationshipReply;
  }

  if (!isThematicLookup) {
    if (extractLocationQuestionFocus(message)) {
      const locationReply = buildLocationLookupReply(message);
      if (locationReply) return locationReply;
    }
    const districtProfileReply = buildDistrictProfileReply(message);
    if (districtProfileReply) return districtProfileReply;

    const locationLookupReply = buildLocationLookupReply(message);
    if (locationLookupReply) return locationLookupReply;
  }

  const accommodationReply = buildAccommodationReply(message);
  if (accommodationReply) return accommodationReply;

  const recommendedMapType = classifyMapType(message);
  const focus = interpretation.normalizedQuery?.location || getFocus(message);
  const searchTerm =
    extractPlaceFromQuery(message) || cleanEntitySearchTerm(message);
  const displayFocus = searchTerm || focus;
  const nameMatches =
    focus === "Malaysia" && searchTerm
      ? searchEntitiesByName(
          searchTerm,
          12,
          interpretation.normalizedQuery?.target_entity,
        )
          .filter((entity) => entityMatchesMapType(entity, recommendedMapType))
          .filter((entity) =>
            typeMatchesTarget(
              entity.entity_type,
              interpretation.normalizedQuery?.target_entity,
            ),
          )
      : [];

  const matches = nameMatches.length
    ? nameMatches
    : atlasData.entities
        .filter((entity) => entity.name)
        .filter((entity) => entityMatchesMapType(entity, recommendedMapType))
        .filter((entity) =>
          typeMatchesTarget(
            entity.entity_type,
            interpretation.normalizedQuery?.target_entity,
          ),
        )
        .filter((entity) => entityMatchesFocus(entity, focus))
        .sort((left, right) => {
          const leftExact = left.name?.toLowerCase() === focus.toLowerCase();
          const rightExact = right.name?.toLowerCase() === focus.toLowerCase();
          if (leftExact !== rightExact) return leftExact ? -1 : 1;

          const typeRank = {
            district: 0,
            citytown: 1,
            state: 2,
            mukim: 3,
            locality: 4,
          };
          const leftRank =
            typeRank[left.entity_type?.toLowerCase()] ??
            Number.MAX_SAFE_INTEGER;
          const rightRank =
            typeRank[right.entity_type?.toLowerCase()] ??
            Number.MAX_SAFE_INTEGER;
          return leftRank - rightRank;
        })
        .slice(0, 12);

  const selected = matches.length
    ? matches
    : focus === "Malaysia" && !searchTerm
      ? atlasData.entities.filter((entity) => entity.name).slice(0, 8)
      : [];

  const relatedPlaces = selected.slice(0, 8).map((entity) => ({
    name: entity.name,
    type: entity.entity_type || "Entity",
    note: `Loaded from malaysia-digital-atlas (${entity.source || "local export"}).`,
  }));

  const mapMarkers = selected.slice(0, 8).map((entity, index) => ({
    label: entity.name,
    type: entity.entity_type || "Entity",
    distance: focus === "Malaysia" ? "Atlas result" : `Near ${focus}`,
    description: describeEntityLocation(entity, entity.name),
    ...markerPosition(entity, index, selected.length),
  }));

  const graph = getRelationshipGraph(selected);
  const resultCount = selected.length;
  const plural = resultCount === 1 ? "entity" : "entities";
  const normalizedTarget = interpretation.normalizedQuery?.target_entity;
  const exampleNames = [
    ...new Set(selected.slice(0, 4).map((entity) => entity.name)),
  ];
  const hasRiverEntity = selected.some(
    (entity) => entity.entity_type?.toLowerCase() === "river",
  );
  const resultLabel =
    normalizedTarget === "accommodation"
      ? `accommodation ${plural}`
      : recommendedMapType === "physical" && !hasRiverEntity
        ? `Sungai-named administrative ${plural}`
        : `${recommendedMapType} ${plural}`;
  const queryLabel =
    normalizedTarget === "accommodation" ? "accommodation" : recommendedMapType;
  const queryArticle = /^[aeiou]/i.test(queryLabel) ? "an" : "a";
  const answerText = resultCount
    ? `For ${displayFocus}, I found ${resultCount} ${resultLabel}. Examples include ${exampleNames.join(", ")}.`
    : `I understood "${message}" as ${queryArticle} ${queryLabel} query for ${displayFocus}, but I could not find matching records.`;

  return {
    answer: answerText,
    title: `${recommendedMapType} results for ${displayFocus}`,
    query: message,
    recommendedMapType,
    focus: displayFocus,
    summary: `Loaded ${resultCount} matching records from malaysia-digital-atlas/data/exports/entities.csv.`,
    userFriendlyAnswer: answerText,
    relatedPlaces,
    mapMarkers,
    spatialAnalysis: {
      queryType: `${recommendedMapType} atlas lookup`,
      center: displayFocus,
      radius:
        focus === "Malaysia" && !searchTerm
          ? "National dataset"
          : "Local coordinate filter",
      explanation: `The chat API classified the question as ${recommendedMapType}, filtered Malaysia Digital Atlas entities by type and location, then returned matching records to the frontend.`,
      results: relatedPlaces.map((place) => ({
        name: place.name,
        type: place.type,
        distance:
          focus === "Malaysia" && searchTerm
            ? "Name match"
            : focus === "Malaysia"
              ? "Atlas result"
              : `Near ${focus}`,
        note: place.note,
        source: "malaysia-digital-atlas/data/exports/entities.csv",
      })),
    },
    steps: [
      `Detected a ${recommendedMapType} query.`,
      `Identified focus area: ${displayFocus}.`,
      "Read local Malaysia Digital Atlas exported entities.",
      "Returned matching entities, map markers, spatial results, and graph edges.",
    ],
    graph,
    interpretation,
    mapAction: "switch_layer",
    places: relatedPlaces,
  };
}

function isDistrictProfileQuestion(message) {
  const text = String(message || "").toLowerCase();
  return (
    (/^\s*(where is|where's|locate|show me where)\b/.test(text) &&
      !isSpecificSpatialQuestion(message)) ||
    isAboutPlaceQuery(message) ||
    text.includes("population") ||
    text.includes("area") ||
    text.includes("history") ||
    text.includes("profile")
  );
}

function isSpecificSpatialQuestion(message) {
  const text = String(message || "").toLowerCase();
  return /\b(river|rivers|sungai|near|nearby|around|close to|within)\b/.test(
    text,
  );
}

function isThematicEntityLookup(message) {
  const text = String(message || "").toLowerCase();
  return /\b(tourist|tourism|attraction|attractions|poi|hotel|hotels|accommodation|resort|homestay|hostel|river|rivers|sungai|road|roads|street|streets|transport|facility|facilities|school|schools|hospital|hospitals|city|cities|town|towns)\b/.test(
    text,
  );
}

function isAboutPlaceQuery(message) {
  const text = String(message || "").trim();
  if (isSpecificSpatialQuestion(text) || isThematicEntityLookup(text)) return false;

  return /^(tell me about|what is|describe|explain)\s+/i.test(text);
}

function isLocationQuestion(message) {
  const text = String(message || "");
  if (isSpecificSpatialQuestion(text) || isThematicEntityLookup(text)) return false;

  return /^\s*(where is|where's|locate|show me where|tell me about|what is|describe|explain)\b/i.test(
    text,
  );
}

function formatProfileNumber(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return value;
  return number.toLocaleString("en-MY");
}

function describeEntityLocation(entity, focus) {
  const adminContext = findAdminContext(focus);
  const type = entity.entity_type || "Place";
  const district = entity.district || adminContext?.district || "";
  const state = entity.state || adminContext?.state || "";

  if (district && district !== focus && state) {
    return `${focus} is listed as a ${type} in ${district} district, ${state}, in the Malaysia Digital Atlas export.`;
  }
  if (district && district !== focus) {
    return `${focus} is listed as a ${type} in ${district} district in the Malaysia Digital Atlas export.`;
  }
  if (state) {
    return `${focus} is listed as a ${type} in ${state} in the Malaysia Digital Atlas export.`;
  }

  return `${focus} is listed as a ${type} in the Malaysia Digital Atlas export.`;
}

function normalizeAdminName(value) {
  return String(value || "")
    .replace(/\[.*?\]/g, "")
    .trim()
    .toLowerCase();
}

// The atlas data is loaded once at start-up, so per-name and per-focus lookups
// are cached. Without the caches, filtering 128k entities against a focus
// rescanned the whole dataset for every entity (about 2 minutes of blocked
// event loop for "What is near Batu Caves?").
function findAdminContext(name) {
  const target = normalizeAdminName(name);
  if (!target) return null;
  if (!adminByName) {
    adminByName = new Map();
    for (const entity of adminEntities) {
      const key = normalizeAdminName(entity.name);
      if (key && !adminByName.has(key)) adminByName.set(key, entity);
    }
  }
  return adminByName.get(target);
}

function memoByFocus(compute) {
  const cache = new Map();
  return (focus) => {
    const key = String(focus ?? "");
    if (!cache.has(key)) cache.set(key, compute(focus));
    return cache.get(key);
  };
}

function buildProfileLocationAnswer(profile, displayFocus, requestedParts) {
  const base =
    displayFocus === profile.district
      ? `${displayFocus} is a district in ${profile.state}.`
      : `${displayFocus} is linked to the ${profile.district} district profile in ${profile.state}.`;

  if (requestedParts.length) {
    return `${base} ${requestedParts.join(" ")}`;
  }

  const economy = describeEconomy(profile);
  return `${base} The current district profile records a population of ${formatProfileNumber(profile.population)}${profile.population_year ? ` (${profile.population_year})` : ""} and an area of ${formatProfileNumber(profile.area_km2)} km2.${economy ? ` Economy: ${economy}.` : ""} ${profile.history || ""}`.trim();
}

function findStateProfiles(focus) {
  // "Penang" -> "Pulau Pinang", "Malacca" -> "Melaka" (same aliases as the planner).
  const lowerFocus = canonicalPlaceText(focus).toLowerCase();
  if (!lowerFocus) return [];

  return atlasData.districtProfiles.filter(
    (profile) => profile.state?.toLowerCase() === lowerFocus,
  );
}

function buildStateProfileReply(message) {
  if (!isDistrictProfileQuestion(message)) return null;

  const requestedFocus =
    extractLocationQuestionFocus(message) || getFocus(message);
  const profiles = findStateProfiles(requestedFocus);
  if (!profiles.length) return null;

  const stateEntity = bestFocusEntity(requestedFocus);
  const totalPopulation = profiles.reduce(
    (sum, profile) => sum + (Number(profile.population) || 0),
    0,
  );
  const totalArea = profiles.reduce(
    (sum, profile) => sum + (Number(profile.area_km2) || 0),
    0,
  );
  const districtNames = profiles.map((profile) => profile.district);
  const districtExamples = districtNames.slice(0, 5).join(", ");
  const stateProfile = profileFor(requestedFocus, "state");
  const economy = describeEconomy(stateProfile);
  const historyExamples = stateProfile?.history || profiles
    .slice(0, 2)
    .map((profile) => profile.history)
    .join(" ");
  const answer =
    `${requestedFocus} is a Malaysian state represented by ${profiles.length} district record(s). ` +
    `The districts include ${districtExamples}${districtNames.length > 5 ? ` and ${districtNames.length - 5} more` : ""}. ` +
    (stateProfile?.population
      ? `The state population is ${formatProfileNumber(stateProfile.population)}${stateProfile.population_year ? ` (${stateProfile.population_year})` : ""} and its area is ${formatProfileNumber(stateProfile.area_km2 || totalArea.toFixed(2))} km2. `
      : `Based on these district records, the combined recorded population is ${formatProfileNumber(totalPopulation)} and the combined recorded area is ${formatProfileNumber(totalArea.toFixed(2))} km2. `) +
    (economy ? `Economy: ${economy}. ` : "") +
    (String(message || "")
      .toLowerCase()
      .includes("history") ||
    String(message || "")
      .toLowerCase()
      .includes("tell me about")
      ? historyExamples
      : "");
  const marker = entityHasValidCoordinates(stateEntity)
    ? [
        {
          label: requestedFocus,
          type: "State",
          distance: `${profiles.length} district profiles`,
          description: answer,
          ...markerPosition(stateEntity, 0, 1),
        },
      ]
    : [];
  const relatedPlaces = profiles.slice(0, 8).map((profile) => ({
    name: profile.district,
    type: "District",
    note: `Population: ${profile.population}; Area: ${profile.area_km2} km2.`,
  }));

  return {
    answer,
    title: `${requestedFocus} state profile`,
    query: message,
    recommendedMapType: "administrative",
    focus: requestedFocus,
    summary:
      "Result generated by aggregating district_profiles.csv records by state.",
    userFriendlyAnswer: answer,
    relatedPlaces,
    mapMarkers: marker,
    spatialAnalysis: {
      queryType: "State profile lookup",
      center: requestedFocus,
      radius: "State profile aggregated from district records",
      explanation:
        "The chat API matched the requested state and aggregated its district profile records instead of treating the state as a district.",
      results: relatedPlaces.map((place) => ({
        name: place.name,
        type: place.type,
        distance: "District in state",
        note: place.note,
        source: "district_profiles.csv",
      })),
    },
    steps: [
      "Detected a state profile question.",
      `Matched state: ${requestedFocus}.`,
      "Aggregated district profile records from district_profiles.csv.",
      "Returned a state-level profile instead of falling back to name matching.",
    ],
    graph: [
      ...profiles
        .slice(0, 8)
        .map((profile) => [profile.district, "IN_STATE", requestedFocus]),
      [requestedFocus, "HAS_DISTRICT_COUNT", String(profiles.length)],
      [requestedFocus, "HAS_TOTAL_POPULATION", String(totalPopulation)],
    ],
    interpretation: interpretQuery(message),
    mapAction: "highlight",
    places: relatedPlaces,
  };
}

function findDistrictProfile(message) {
  const text = String(message || "").toLowerCase();
  const focus = (
    extractLocationQuestionFocus(message) || getFocus(message)
  ).toLowerCase();

  return atlasData.districtProfiles.find((profile) => {
    const district = profile.district?.toLowerCase() || "";
    return (
      district === focus ||
      text.includes(district) ||
      (focus === "johor bahru" && district === "johor bahru") ||
      (focus === "petaling jaya" && district === "petaling")
    );
  });
}

function buildDistrictProfileReply(message) {
  if (!isDistrictProfileQuestion(message)) return null;

  const profile = findDistrictProfile(message);
  if (!profile) return null;
  const requestedFocus =
    extractLocationQuestionFocus(message) || getFocus(message);
  const displayFocus =
    requestedFocus !== "Malaysia" ? requestedFocus : profile.district;
  const focusEntity = bestFocusEntity(displayFocus, profile.district);

  const text = String(message || "").toLowerCase();
  const requestedParts = [];
  if (text.includes("population")) {
    requestedParts.push(
      `population ${formatProfileNumber(profile.population)}`,
    );
  }
  if (text.includes("area")) {
    requestedParts.push(`area ${formatProfileNumber(profile.area_km2)} km2`);
  }
  if (/\b(income|poverty|poor|gini|economy|economic)\b/.test(text)) {
    const economy = describeEconomy(profile);
    if (economy) requestedParts.push(`${economy}.`);
  }
  if (text.includes("history") || text.includes("tell me about")) {
    requestedParts.push(profile.history);
  }

  const answer = buildProfileLocationAnswer(
    profile,
    displayFocus,
    requestedParts,
  );
  const profileMarker = entityHasValidCoordinates(focusEntity)
    ? [
        {
          label: displayFocus,
          type: "District",
          distance: `In ${profile.state}`,
          description: profile.history,
          ...markerPosition(focusEntity, 0, 1),
        },
      ]
    : [];

  return {
    answer,
    title: `${displayFocus} location profile`,
    query: message,
    recommendedMapType: "administrative",
    focus: displayFocus,
    summary: "Result generated from district_profiles.csv.",
    userFriendlyAnswer: answer,
    relatedPlaces: [
      {
        name: displayFocus,
        type: "District",
        note: `Population: ${profile.population}; Area: ${profile.area_km2} km2.`,
      },
    ],
    mapMarkers: profileMarker,
    spatialAnalysis: {
      queryType: "District profile lookup",
      center: displayFocus,
      radius: "District profile record",
      explanation:
        "The chat API matched the district name to district_profiles.csv and returned population, area and history fields.",
      results: [
        {
          name: displayFocus,
          type: "District",
          distance: `${profile.area_km2} km2`,
          note: `Population ${profile.population}.`,
          source: "district_profiles.csv",
        },
      ],
    },
    steps: [
      "Detected a location or district profile question.",
      `Matched district profile: ${profile.district}.`,
      "Loaded population, area and history from district_profiles.csv.",
      "Returned profile data to chat and map panels.",
    ],
    graph: [
      [profile.district, "IN_STATE", profile.state],
      [profile.district, "HAS_POPULATION", profile.population],
      [profile.district, "HAS_AREA_KM2", profile.area_km2],
    ],
    interpretation: interpretQuery(message),
    mapAction: "highlight",
    places: [
      {
        name: displayFocus,
        type: "District",
        note: profile.history,
      },
    ],
  };
}

function buildLocationLookupReply(message) {
  if (!isLocationQuestion(message)) return null;

  const focus = extractLocationQuestionFocus(message) || getFocus(message);
  if (focus === "Malaysia") return null;

  const normalizedQuery = normalizeQuery(message);
  const focusEntity = bestFocusEntity(focus, "", normalizedQuery.target_entity);
  const hasCoordinate = isMalaysiaCoordinate(focusEntity);

  if (!hasCoordinate) {
    const answer = `I could not find a latitude and longitude record for ${focus}.`;

    return {
      answer,
      title: `${focus} location unavailable`,
      query: message,
      recommendedMapType: "administrative",
      focus,
      summary: "No matching coordinate record found in current CSV exports.",
      userFriendlyAnswer: answer,
      relatedPlaces: [],
      mapMarkers: [],
      spatialAnalysis: {
        queryType: "Location lookup",
        center: focus,
        radius: "Coordinate lookup",
        explanation:
          "The chat API recognized a location question, but no coordinate record was available for the requested place.",
        results: [],
      },
      steps: [
        "Detected a location question.",
        `Resolved the place name or alias to ${focus}.`,
        "Checked available atlas data for coordinates.",
        "No map marker was generated because no coordinate was found.",
      ],
      graph: [],
      interpretation: interpretQuery(message),
      mapAction: "none",
      places: [],
    };
  }

  const answer = describeEntityLocation(focusEntity, focus);
  const entityType = focusEntity.entity_type || "Place";

  return {
    answer,
    title: `${focus} location`,
    query: message,
    recommendedMapType: "administrative",
    focus,
    summary: "Result generated from location intent and atlas coordinates.",
    userFriendlyAnswer: answer,
    relatedPlaces: [
      {
        name: focus,
        type: entityType,
        note: answer,
      },
    ],
    mapMarkers: [
      {
        label: focus,
        type: entityType,
        distance: "Location focus",
        description: answer,
        ...markerPosition(focusEntity, 0, 1),
      },
    ],
    spatialAnalysis: {
      queryType: "Location lookup",
      center: focus,
      radius: "Focused map location",
      explanation:
        "The chat API recognized this as a location question and centered the map on the requested place.",
      results: [
        {
          name: focus,
          type: entityType,
          distance: "Location focus",
          note: answer,
          source: focusEntity.source || "atlas coordinate fallback",
        },
      ],
    },
    steps: [
      "Detected a location question.",
      `Resolved the place name or alias to ${focus}.`,
      "Selected exact atlas coordinates or a verified fallback center.",
      "Returned one focused map marker for the requested place.",
    ],
    graph: [[focus, "LOCATED_IN", "Malaysia"]],
    interpretation: interpretQuery(message),
    mapAction: "zoom",
    places: [
      {
        name: focus,
        type: entityType,
        note: answer,
      },
    ],
  };
}

function buildCsvNearLocationReply(message) {
  const normalizedQuery = normalizeQuery(message);
  if (
    normalizedQuery.spatial_relation !== "near" ||
    !normalizedQuery.target_entity ||
    normalizedQuery.reference_entity
  ) {
    return null;
  }

  const focus = normalizedQuery.location;
  if (!focus || focus === "Malaysia") return null;

  const focusEntity = bestFocusEntity(focus);
  if (!entityHasValidCoordinates(focusEntity)) return null;

  const sortedCandidates = atlasData.entities
    .filter((entity) => entity.name)
    .filter((entity) =>
      typeMatchesTarget(entity.entity_type, normalizedQuery.target_entity),
    )
    .filter((entity) => entityHasValidCoordinates(entity))
    .map((entity) => ({
      entity,
      distanceMeters: distanceMetersBetween(entity, focusEntity),
    }))
    .filter((item) => Number.isFinite(item.distanceMeters))
    .sort((left, right) => left.distanceMeters - right.distanceMeters);

  const candidates = uniqueItemsByEntityName(sortedCandidates).slice(0, 8);

  if (!candidates.length) return null;

  const targetLabel = readableEntityKind(
    normalizedQuery.target_entity,
    candidates.length,
  );
  const answer = `For ${focus}, the nearest ${targetLabel} include ${candidates
    .slice(0, 4)
    .map(
      (item) => `${item.entity.name} (${formatDistance(item.distanceMeters)})`,
    )
    .join(", ")}.`;

  const relatedPlaces = candidates.map((item) => ({
    name: item.entity.name,
    type: item.entity.entity_type,
    note: `${item.entity.name} is ${formatDistance(item.distanceMeters)} from ${focus} using latitude and longitude.`,
  }));

  return {
    answer,
    title: `${targetLabel} near ${focus}`,
    query: message,
    recommendedMapType: entityKindToMapType(normalizedQuery.target_entity),
    focus,
    summary: "Result generated from CSV coordinate distance calculation.",
    userFriendlyAnswer: answer,
    relatedPlaces,
    mapMarkers: candidates.map((item, index) => ({
      label: item.entity.name,
      type: item.entity.entity_type,
      distance: formatDistance(item.distanceMeters),
      description: `${item.entity.name} is ${formatDistance(item.distanceMeters)} from ${focus} based on map coordinates.`,
      ...markerPosition(item.entity, index, candidates.length),
    })),
    spatialAnalysis: {
      queryType: "Near-location distance lookup",
      center: focus,
      radius: "Nearest coordinate matches",
      explanation:
        "The chat API interpreted the query as a target entity near a place, then ranked matching records by distance from the place coordinate.",
      results: candidates.map((item) => ({
        name: item.entity.name,
        type: item.entity.entity_type,
        distance: formatDistance(item.distanceMeters),
        note: `Distance from ${focus} computed from latitude and longitude.`,
        source: item.entity.sourceFile || item.entity.source || "CSV export",
      })),
    },
    steps: [
      "Detected a near-location question.",
      `Resolved target entity type: ${normalizedQuery.target_entity}.`,
      `Resolved reference place: ${focus}.`,
      "Ranked matching CSV entities by coordinate distance.",
    ],
    graph: candidates.map((item) => [
      item.entity.name,
      `NEAR_${formatDistance(item.distanceMeters)}`,
      focus,
    ]),
    interpretation: interpretQuery(message),
    mapAction: "highlight",
    places: relatedPlaces,
  };
}

function isDistrictSuggestionQuestion(message) {
  const text = String(message || "").toLowerCase();

  return (
    /\b(suggest|recommend|which|best)\b/.test(text) &&
    text.includes("district") &&
    /\b(attraction|attractions|tourist|tourism|visit)\b/.test(text) &&
    /\b(accommodation|hotel|hotels|resort|homestay|hostel)\b/.test(text)
  );
}

function buildDistrictSuggestionReply(message) {
  if (!isDistrictSuggestionQuestion(message)) return null;

  const interpretation = interpretQuery(message);
  const focusState = /johor/i.test(message) ? "Johor" : getFocus(message);
  const radiusMeters = 25000;
  const districtRows = atlasData.districtProfiles.filter(
    (profile) => profile.state === focusState,
  );

  if (!districtRows.length) return null;

  const districtCandidates = districtRows
    .map((profile) => {
      const districtEntity = exactFocusEntity(profile.district);
      if (!isMalaysiaCoordinate(districtEntity)) return null;

      const attractions = nearbyEntitiesByType(
        districtEntity,
        ["Attraction", "PlaceOfInterest"],
        radiusMeters,
      );
      const accommodations = nearbyEntitiesByType(
        districtEntity,
        ["Accommodation"],
        radiusMeters,
      );

      const ratingValues = accommodations
        .map((item) => Number(item.entity.rating))
        .filter(Number.isFinite);
      const averageRating = ratingValues.length
        ? ratingValues.reduce((sum, rating) => sum + rating, 0) /
          ratingValues.length
        : 0;

      return {
        profile,
        districtEntity,
        attractions,
        accommodations,
        averageRating,
        score:
          attractions.length * 2 +
          accommodations.length +
          Math.round(averageRating * 2),
      };
    })
    .filter(Boolean);
  const scoredDistricts = districtCandidates
    .filter((item) => item.attractions.length && item.accommodations.length)
    .sort((left, right) => right.score - left.score)
    .slice(0, 5);

  if (!scoredDistricts.length) {
    const attractionCount = districtCandidates.reduce(
      (count, item) => count + item.attractions.length,
      0,
    );
    const accommodationCount = districtCandidates.reduce(
      (count, item) => count + item.accommodations.length,
      0,
    );
    const answer =
      `I found ${attractionCount} nearby attraction record(s) around ${focusState} districts, ` +
      `but ${accommodationCount} nearby accommodation record(s) within ${formatDistance(radiusMeters)}. ` +
      "So I cannot honestly recommend a district that has both attractions and accommodation from the available data yet.";

    return {
      answer,
      title: `District recommendation for ${focusState}`,
      query: message,
      recommendedMapType: "tourism",
      focus: focusState,
      summary:
        "Result generated from district_profiles.csv and entities.csv coordinate checks.",
      userFriendlyAnswer: answer,
      relatedPlaces: [],
      mapMarkers: [],
      spatialAnalysis: {
        queryType: "District recommendation lookup",
        center: focusState,
        radius: formatDistance(radiusMeters),
        explanation:
        "The chat API checked each district profile and counted nearby Attraction and Accommodation records using latitude and longitude.",
        results: [],
      },
      steps: [
        "Detected a district recommendation query.",
        `Filtered district profiles for ${focusState}.`,
        "Checked nearby Attraction and Accommodation records from entities.csv.",
        "No district passed both data requirements.",
      ],
      graph: [],
      interpretation,
      mapAction: "switch_layer",
      places: [],
    };
  }

  const topDistrict = scoredDistricts[0];
  const topAttractions = topDistrict.attractions.slice(0, 3);
  const topAccommodations = topDistrict.accommodations.slice(0, 3);
  const answer =
    `I suggest ${topDistrict.profile.district} in ${focusState}. ` +
    `Using coordinate distance, it has ${topDistrict.attractions.length} nearby attraction record(s) and ${topDistrict.accommodations.length} nearby accommodation record(s) within ${formatDistance(radiusMeters)}. ` +
    `Example attractions: ${topAttractions.map((item) => item.entity.name).join(", ")}. ` +
    `Example accommodation: ${topAccommodations.map((item) => item.entity.name).join(", ")}.`;

  const relatedPlaces = scoredDistricts.slice(0, 4).map((item) => ({
    name: item.profile.district,
    type: "District",
    note:
      `${item.attractions.length} attraction record(s), ` +
      `${item.accommodations.length} accommodation record(s)` +
      (item.averageRating
        ? `, average accommodation rating ${item.averageRating.toFixed(1)}/5`
        : ""),
  }));

  const mapMarkers = scoredDistricts.slice(0, 4).map((item, index) => ({
    label: item.profile.district,
    type: "District",
    distance: `${item.attractions.length} attractions + ${item.accommodations.length} accommodations`,
    description:
      `${item.profile.district} has nearby attraction and accommodation records. ` +
      `Examples: ${item.attractions
        .slice(0, 2)
        .map((nearby) => nearby.entity.name)
        .join(", ")}.`,
    ...markerPosition(item.districtEntity, index, scoredDistricts.length),
  }));

  return {
    answer,
    title: `District recommendation for ${focusState}`,
    query: message,
    recommendedMapType: "tourism",
    focus: topDistrict.profile.district,
    summary:
      "Result generated from district_profiles.csv plus entities.csv attraction/accommodation coordinates.",
    userFriendlyAnswer: answer,
    relatedPlaces,
    mapMarkers,
    spatialAnalysis: {
      queryType: "District recommendation lookup",
      center: focusState,
      radius: formatDistance(radiusMeters),
      explanation:
        "The chat API scored each district by counting nearby Attraction and Accommodation records from the atlas data.",
      results: scoredDistricts.slice(0, 4).map((item) => ({
        name: item.profile.district,
        type: "District",
        distance: `Within ${formatDistance(radiusMeters)} district-center radius`,
        note: `${item.attractions.length} attraction records and ${item.accommodations.length} accommodation records found.`,
        source:
          "district_profiles.csv + entities.csv + accommodation_ratings.csv",
      })),
    },
    steps: [
      "Detected a district recommendation query.",
      `Loaded ${focusState} districts from district_profiles.csv.`,
      "Counted nearby Attraction and Accommodation records from entities.csv.",
      "Ranked districts that contain both tourism and accommodation evidence.",
    ],
    graph: [
      [topDistrict.profile.district, "HAS_NEARBY", "Attraction"],
      [topDistrict.profile.district, "HAS_NEARBY", "Accommodation"],
      [topDistrict.profile.district, "IN_STATE", focusState],
    ],
    interpretation,
    mapAction: "highlight",
    places: relatedPlaces,
  };
}

function buildAccommodationReply(message) {
  const interpretation = interpretQuery(message);
  if (interpretation.normalizedQuery?.target_entity !== "accommodation") {
    return null;
  }

  const focus = interpretation.location;
  const text = String(message || "").toLowerCase();
  const wantsRating =
    text.includes("rating") ||
    text.includes("rated") ||
    text.includes("best") ||
    text.includes("top") ||
    text.includes("highest");
  let selected = atlasData.entities
    .filter((entity) => entity.entity_type?.toLowerCase() === "accommodation")
    .filter((entity) => entityMatchesFocus(entity, focus));

  if (wantsRating) {
    selected = selected.sort(
      (left, right) => Number(right.rating || 0) - Number(left.rating || 0),
    );
  }

  selected = selected.slice(0, 12);
  const resultCount = selected.length;
  const answer = resultCount
    ? `I found ${resultCount} accommodation result(s) for ${focus}. Examples include ${selected
        .slice(0, 4)
        .map((entity) =>
          entity.rating ? `${entity.name} (${entity.rating}/5)` : entity.name,
        )
        .join(", ")}.`
    : `I understood "${message}" as an accommodation query for ${focus}, but I could not find matching accommodation records.`;

  const relatedPlaces = selected.slice(0, 8).map((entity) => ({
    name: entity.name,
    type: entity.entity_type,
    note: entity.rating
      ? `Rating ${entity.rating}/5 from ${entity.user_ratings_total || "unknown"} reviews (${entity.rating_source}).`
      : "Accommodation record without rating.",
  }));

  return {
    answer,
    title: `Accommodation results for ${focus}`,
    query: message,
    recommendedMapType: "tourism",
    focus,
    summary:
      "Result generated by joining entities.csv accommodation rows with accommodation_ratings.csv where available.",
    userFriendlyAnswer: answer,
    relatedPlaces,
    mapMarkers: selected.slice(0, 8).map((entity, index) => ({
      label: entity.name,
      type: entity.entity_type,
      distance: focus === "Malaysia" ? "Accommodation result" : `Near ${focus}`,
      description: entity.rating
        ? `${entity.name} has rating ${entity.rating}/5 from ${entity.user_ratings_total || "unknown"} reviews.`
        : `${entity.name} is an accommodation record from the Malaysia Digital Atlas export.`,
      ...markerPosition(entity, index, selected.length),
    })),
    spatialAnalysis: {
      queryType: wantsRating
        ? "Accommodation rating lookup"
        : "Accommodation lookup",
      center: focus,
      radius:
        focus === "Malaysia" ? "National dataset" : "Local coordinate filter",
      explanation:
        "The chat API filtered accommodation entities by location and attached rating fields from accommodation_ratings.csv when available.",
      results: relatedPlaces.map((place) => ({
        name: place.name,
        type: place.type,
        distance:
          focus === "Malaysia" ? "Accommodation result" : `Near ${focus}`,
        note: place.note,
        source: "entities.csv + accommodation_ratings.csv",
      })),
    },
    steps: [
      "Detected an accommodation query.",
      `Identified focus area: ${focus}.`,
      "Filtered Accommodation entities from entities.csv.",
      "Joined rating fields from accommodation_ratings.csv where available.",
    ],
    graph: selected.slice(0, 8).flatMap((entity) => {
      const edges = [[entity.name, "IS_TYPE", "Accommodation"]];
      if (entity.rating) edges.push([entity.name, "HAS_RATING", entity.rating]);
      return edges;
    }),
    interpretation,
    mapAction: "highlight",
    places: relatedPlaces,
  };
}

function createAgenticWorkflow(reply, dataSource) {
  const interpretation =
    reply.interpretation || interpretQuery(reply.query || "");
  const mapMarkers = reply.mapMarkers || [];
  const graph = reply.graph || [];
  const sourceStatus = dataSource === "Neo4j" ? "completed" : "fallback";

  return {
    intent: interpretation.intent,
    location: interpretation.location || reply.focus,
    mapType: reply.recommendedMapType,
    operations: [
      {
        id: "interpret-query",
        type: "nlp",
        label: "Interpret user goal",
        status: "completed",
        detail: `Intent: ${interpretation.intent}`,
      },
      {
        id: "query-knowledge-graph",
        type: "knowledge_graph",
        label: "Query knowledge graph",
        status: sourceStatus,
        detail:
          dataSource === "Neo4j"
            ? "Cypher query executed against Neo4j."
            : "Neo4j returned no usable result or failed, so local atlas exports were used.",
      },
      {
        id: "integrate-spatial-results",
        type: "spatial_query",
        label: "Integrate spatial results",
        status: mapMarkers.length ? "completed" : "skipped",
        detail: `${mapMarkers.length} map marker(s) prepared for visualization.`,
      },
      {
        id: "configure-map",
        type: "map_control",
        label: "Configure map view",
        status: "completed",
        detail: `${reply.mapAction || "highlight"} ${reply.recommendedMapType} layer for ${reply.focus}.`,
      },
    ],
    mapConfig: {
      layer: reply.recommendedMapType,
      action: reply.mapAction || "highlight",
      focus: reply.focus,
      markerCount: mapMarkers.length,
      graphEdgeCount: graph.length,
    },
  };
}

function createIntegratedPayload(reply, dataSource) {
  const mapMarkers = reply.mapMarkers || [];
  const graph = reply.graph || [];
  const relatedPlaces = reply.relatedPlaces || [];
  const hasSpatialCoordinates = mapMarkers.some((marker) =>
    isMalaysiaCoordinate(marker),
  );

  return {
    status: "ready",
    source: dataSource,
    entities: relatedPlaces.map((place, index) => ({
      id: slug(`${place.name || "entity"}-${index}`),
      name: place.name,
      type: place.type,
      note: place.note,
    })),
    mapMarkers,
    graph,
    hasSpatialCoordinates,
    warnings: hasSpatialCoordinates
      ? []
      : [
          "Spatial coordinates were empty; textual graph results are still available.",
        ],
  };
}

function createCinematicGuide(reply) {
  const focus =
    reply.focus || reply.spatialAnalysis?.center || "the selected area";
  const mapType = reply.recommendedMapType || "administrative";
  const markers = reply.mapMarkers || [];
  const relatedPlaces = reply.relatedPlaces || [];
  const graph = reply.graph || [];
  const normalizedQuery = reply.interpretation?.normalizedQuery || {};
  const readableMapType = `${mapType} map`;
  const firstMarker = markers[0];
  const firstPlace = relatedPlaces[0];
  const profilePlace = relatedPlaces.find(
    (place) =>
      place.type === "District" &&
      (place.note?.includes("Population") || place.note?.length > 80),
  );
  const storyNote =
    reply.places?.find((place) => place.note?.length > 80)?.note ||
    markers.find((marker) => marker.description?.length > 80)?.description ||
    profilePlace?.note ||
    "";
  const ratingPlaces = relatedPlaces.filter((place) =>
    /rating/i.test(place.note || ""),
  );
  const nearEdges = graph.filter((edge) =>
    String(edge[1] || "")
      .toLowerCase()
      .includes("near"),
  );
  const resultCount =
    reply.spatialAnalysis?.results?.length ||
    reply.relatedPlaces?.length ||
    markers.length;
  const scenes = [];
  const isDistrictProfileTour =
    reply.spatialAnalysis?.queryType === "District profile lookup";
  const isLocationTour = reply.spatialAnalysis?.queryType === "Location lookup";

  if (isDistrictProfileTour || isLocationTour) {
    return {
      mode: "story_driven_map_explanation",
      description:
        "Cinematic AI presents the answer as a narrated guided map experience with zooming, highlighting, labels and voice narration.",
      scenes: [
        {
          title: `Scene 1: Locate ${focus}`,
          narration: `Let's locate ${focus} on the administrative map. We start wide enough to understand its position in Malaysia, then move closer to the district itself.`,
          mapAction: "zoom",
          focus,
        },
        {
          title: `Scene 2: Regional context`,
          narration:
            reply.userFriendlyAnswer ||
            storyNote ||
            `${focus} is the selected map focus from the current Malaysia Digital Atlas data.`,
          mapType,
          mapAction: "switch_layer",
          focus,
        },
        {
          title: `Scene 3: Place story`,
          narration: storyNote
            ? `${storyNote}`
            : reply.userFriendlyAnswer ||
              `${focus} is the main focus of this map story.`,
          mapAction: "narrate_context",
          focus,
        },
        {
          title: `Final Scene: Hold ${focus}`,
          narration: `We keep ${focus} highlighted so the user can inspect the location, read the profile details, and continue exploring related places on the map.`,
          mapAction: "hold",
          focus,
        },
      ],
    };
  }

  scenes.push(
    {
      title: `Scene 1: Explore ${focus}`,
      narration: `Let's explore ${focus}. We begin with a wide view on the ${readableMapType}, then move closer to the place where this story unfolds.`,
      mapAction: "zoom",
      focus,
    },
    {
      title: `Scene 2: Locate ${focus}`,
      narration: `Here, ${focus} comes into focus. Its surrounding places, routes, and landmarks give us the first clues about why this area matters.`,
      mapType,
      mapAction: "switch_layer",
      focus,
    },
  );

  if (profilePlace || storyNote) {
    scenes.push({
      title: `Scene 3: Tell the story of ${focus}`,
      narration: `${focus} is more than a name on the map. ${storyNote} As we continue, keep this background in mind while we look at the places connected to it.`,
      mapAction: "narrate_context",
      focus,
    });
  } else if (normalizedQuery.spatial_relation) {
    scenes.push({
      title: "Scene 3: Follow the spatial clue",
      narration: `Now we follow the spatial clue: ${normalizedQuery.spatial_relation}. We look for ${normalizedQuery.target_entity || "the target places"} close to ${normalizedQuery.reference_entity || focus}, letting the map reveal the connection step by step.`,
      mapAction: "show_relation",
      focus,
    });
  } else if (ratingPlaces.length) {
    scenes.push({
      title: "Scene 3: Compare places to stay",
      narration: `Here, the journey turns practical. We look at accommodation options around ${focus}, paying attention to ratings so the strongest choices stand out naturally.`,
      mapAction: "show_labels",
      focus,
    });
  } else {
    scenes.push({
      title: "Scene 3: Read the place story",
      narration:
        reply.userFriendlyAnswer ||
        `The map brings together the important clues around ${focus}, turning the result into a short guided story.`,
      mapAction: "narrate_context",
      focus,
    });
  }

  if (firstMarker) {
    scenes.push({
      title: `Scene ${scenes.length + 1}: Highlight ${firstMarker.label}`,
      narration: `Next, we stop at ${firstMarker.label}. This is the first point to notice, and it helps anchor the story on the map before we move to the next connection.`,
      mapAction: "highlight",
      focus: firstMarker.label,
    });
  } else if (firstPlace) {
    scenes.push({
      title: `Scene ${scenes.length + 1}: Focus on ${firstPlace.name}`,
      narration: `Next, we focus on ${firstPlace.name}. Even without a precise marker, it becomes an important stop in the story of ${focus}.`,
      mapAction: "label",
      focus: firstPlace.name,
    });
  }

  if (nearEdges.length) {
    scenes.push({
      title: `Scene ${scenes.length + 1}: Reveal nearby connections`,
      narration: `Now the nearby connection becomes clearer. ${nearEdges[0][0]} sits close to ${nearEdges[0][2]}, showing how the answer is shaped by distance, not just by names.`,
      mapAction: "animate_relation",
      focus,
    });
  } else if (resultCount > 1) {
    scenes.push({
      title: `Scene ${scenes.length + 1}: Walk through the results`,
      narration: `There are ${resultCount} places in this result. We move through them like stops on a guided route, so each one can be understood in relation to ${focus}.`,
      mapAction: "show_labels",
      focus,
    });
  }

  scenes.push({
    title: "Final Scene: Stay with the map",
    narration: `We end with ${focus} still in view. From here, the user can pause, inspect the highlighted places, or continue exploring the relationships behind the story.`,
    mapAction: "hold",
    focus,
  });

  return {
    mode: "story_driven_map_explanation",
    description:
      "Cinematic AI presents the answer as a narrated guided map experience with zooming, highlighting, labels and voice narration.",
    scenes,
  };
}

function isAliasResolved(query, normalizedQuery) {
  const text = String(query || "").toLowerCase();
  const location = normalizedQuery.location;

  return (
    (/\bkl\b/.test(text) && location === "Kuala Lumpur") ||
    (/\bpj\b/.test(text) && location === "Petaling Jaya") ||
    (/\bjb\b/.test(text) && location === "Johor Bahru") ||
    (/\bkt\b/.test(text) && location === "Kuala Terengganu") ||
    (/\bkk\b/.test(text) && location === "Kota Kinabalu") ||
    (/\bkv\b/.test(text) && location === "Klang Valley")
  );
}

function queryContainsAlias(query) {
  return /\b(kl|pj|jb|kt|kk|kv)\b/i.test(String(query || ""));
}

function typeMatchesTarget(type = "", targetEntity = "") {
  const lowerType = String(type).toLowerCase();
  if (!targetEntity) return true;

  if (targetEntity === "river") {
    return lowerType === "river" || lowerType.includes("river");
  }
  if (targetEntity === "tourist_attraction") {
    return (
      lowerType === "placeofinterest" ||
      lowerType.includes("tour") ||
      lowerType.includes("attraction")
    );
  }
  if (targetEntity === "accommodation") {
    return lowerType === "accommodation" || lowerType.includes("hotel");
  }
  if (targetEntity === "transport") {
    return lowerType === "street" || lowerType.includes("transport");
  }
  if (targetEntity === "facility") {
    return lowerType === "facility";
  }
  if (targetEntity === "citytown") {
    return lowerType === "citytown";
  }
  if (targetEntity === "administrative_area") {
    return [
      "country",
      "state",
      "district",
      "mukim",
      "citytown",
      "locality",
    ].includes(lowerType);
  }

  return true;
}

function extractAnswerEntityNames(reply) {
  const names = [
    ...(reply.relatedPlaces || []).map((place) => place.name),
    ...(reply.mapMarkers || []).map((marker) => marker.label),
    ...(reply.graph || []).flatMap((edge) => [edge[0], edge[2]]),
  ];

  return new Set(
    names.filter(Boolean).map((name) => String(name).trim().toLowerCase()),
  );
}

function answerIsGrounded(reply) {
  const answer = String(
    reply.userFriendlyAnswer || reply.answer || "",
  ).toLowerCase();
  const entityNames = [...extractAnswerEntityNames(reply)].filter(
    (name) => name.length >= 3,
  );

  if (!answer || !entityNames.length) return Boolean(reply.validation);
  return entityNames.some((name) => answer.includes(name));
}

function scoreCheck(checks, id, label, passed, points, detail = "") {
  checks.push({
    id,
    label,
    passed: Boolean(passed),
    points: passed ? points : 0,
    maxPoints: points,
    detail,
  });
}

function computeConfidence(reply, dataSource) {
  const interpretation =
    reply.interpretation || interpretQuery(reply.query || "");
  const normalizedQuery =
    interpretation.normalizedQuery || normalizeQuery(reply.query || "");
  const validation = reply.validation || {};
  const relatedPlaces = reply.relatedPlaces || [];
  const mapMarkers = reply.mapMarkers || [];
  const spatialResults = reply.spatialAnalysis?.results || [];
  const checks = [];
  const hasAlias = queryContainsAlias(reply.query);
  const targetEntity =
    normalizedQuery.target_entity ||
    normalizeEntityKind(reply.recommendedMapType || "");

  scoreCheck(
    checks,
    "location_identified",
    "Location identified",
    normalizedQuery.location && normalizedQuery.location !== "Malaysia",
    15,
    normalizedQuery.location || "No location detected.",
  );
  scoreCheck(
    checks,
    "alias_resolved",
    "Alias resolved",
    !hasAlias || isAliasResolved(reply.query, normalizedQuery),
    10,
    hasAlias ? normalizedQuery.location : "No alias in query.",
  );
  scoreCheck(
    checks,
    "target_entity_detected",
    "Target entity detected",
    Boolean(targetEntity),
    15,
    targetEntity || "No target entity detected.",
  );
  scoreCheck(
    checks,
    "spatial_relation_detected",
    "Spatial relation detected",
    !normalizedQuery.spatial_relation ||
      Boolean(normalizedQuery.spatial_relation),
    10,
    normalizedQuery.spatial_relation || "No spatial relation required.",
  );
  scoreCheck(
    checks,
    "results_returned",
    "Retrieval returned results",
    relatedPlaces.length > 0 ||
      mapMarkers.length > 0 ||
      spatialResults.length > 0,
    15,
    `${relatedPlaces.length || mapMarkers.length || spatialResults.length} result(s).`,
  );

  const entityTypes = [
    ...relatedPlaces.map((place) => place.type),
    ...mapMarkers.map((marker) => marker.type),
    ...spatialResults.map((result) => result.type),
  ].filter(Boolean);
  const hasEntityTypeMismatch =
    targetEntity &&
    entityTypes.length > 0 &&
    !entityTypes.some((type) => typeMatchesTarget(type, targetEntity));

  scoreCheck(
    checks,
    "entity_type_consistent",
    "Retrieved entity type matches target",
    !hasEntityTypeMismatch,
    15,
    entityTypes.slice(0, 4).join(", ") || "No typed entities returned.",
  );
  const locationFilterApplied =
    normalizedQuery.location === "Malaysia" ||
    Boolean(validation.appliedLocationFilter) ||
    reply.focus === normalizedQuery.location ||
    reply.spatialAnalysis?.center === normalizedQuery.location;

  scoreCheck(
    checks,
    "location_filter_applied",
    "Location filter applied",
    locationFilterApplied,
    10,
    reply.focus || reply.spatialAnalysis?.center || "No focus recorded.",
  );
  scoreCheck(
    checks,
    "spatial_relation_applied",
    "Spatial relation applied",
    !normalizedQuery.spatial_relation ||
      Boolean(validation.appliedSpatialRelation) ||
      (normalizedQuery.spatial_relation === "within" &&
        locationFilterApplied) ||
      (reply.graph || []).some((edge) =>
        String(edge[1] || "")
          .toLowerCase()
          .includes(normalizedQuery.spatial_relation),
      ),
    10,
    normalizedQuery.spatial_relation || "No spatial relation required.",
  );
  scoreCheck(
    checks,
    "answer_grounded",
    "Answer grounded in retrieved entities",
    answerIsGrounded(reply),
    10,
    dataSource,
  );

  const score = checks.reduce((total, check) => total + check.points, 0);
  const maxScore = checks.reduce((total, check) => total + check.maxPoints, 0);
  const percentage = Math.round((score / maxScore) * 100);
  const failedChecks = checks.filter((check) => !check.passed);

  return {
    score,
    maxScore,
    percentage,
    level: percentage >= 85 ? "high" : percentage >= 60 ? "medium" : "low",
    source: dataSource,
    checks,
    warnings: failedChecks.map((check) => check.label),
  };
}

function readableEntityKind(kind, count = 2) {
  const labels = {
    accommodation:
      count === 1 ? "accommodation option" : "accommodation options",
    administrative_area:
      count === 1 ? "administrative area" : "administrative areas",
    facility: count === 1 ? "facility" : "facilities",
    citytown: count === 1 ? "city or town" : "cities or towns",
    river: count === 1 ? "river" : "rivers",
    tourism: count === 1 ? "tourist attraction" : "tourist attractions",
    tourist_attraction:
      count === 1 ? "tourist attraction" : "tourist attractions",
    transport: count === 1 ? "transport place" : "transport places",
  };

  return labels[kind] || (count === 1 ? "result" : "results");
}

function formatResultNames(items, limit = 4) {
  const names = [
    ...new Set(items.map((item) => item.name || item.label).filter(Boolean)),
  ];

  if (!names.length) return "";
  if (names.length <= limit) return names.join(", ");
  return `${names.slice(0, limit).join(", ")} and ${names.length - limit} more`;
}

function getAnswerItems(reply) {
  const relatedPlaces = reply.relatedPlaces || [];
  if (relatedPlaces.length) return relatedPlaces;

  const spatialResults = reply.spatialAnalysis?.results || [];
  if (spatialResults.length) return spatialResults;

  return reply.mapMarkers || [];
}

function isPoliticalRepresentationQuestion(message) {
  return /\b(parliament(?:ary)?|constituenc(?:y|ies)|dun|state assembly|member of parliament|\bmp\b|ahli parlimen|wakil rakyat|represent(?:s|ative|atives)?)\b/i.test(message);
}

function shouldUseCsvFirst(message) {
  const term = extractPlaceFromQuery(message) || cleanEntitySearchTerm(message);
  if (!term) return false;

  return searchEntitiesByName(term, 1).length > 0;
}

// Follow-up questions shown under the chat after an answer. Each one is a full
// question built from the answer itself (its place and named results), so it
// can be sent as it is and does not depend on remembering the conversation.
function buildFollowUps(reply) {
  const intent = reply.interpretation?.intent || reply.workflow?.intent || "";
  const markers = (reply.mapMarkers || []).filter((marker) => marker.label && marker.label.length <= 60 && !/^unnamed/i.test(marker.label));
  const names = [...new Set(markers.map((marker) => marker.label))];
  // Prefer the places the answer text actually names, in the order it names them.
  // Longer names are matched first and masked, so "Imperial" cannot match inside "Sheraton Imperial".
  let answerText = String(reply.userFriendlyAnswer || reply.answer || "");
  const firstType = markers[0]?.type;
  const typeLabels = [...new Set(markers.filter((marker) => marker.type === firstType).map((marker) => marker.label))];
  const positions = new Map();
  [...typeLabels].sort((a, b) => b.length - a.length).forEach((label) => {
    const at = answerText.indexOf(label);
    positions.set(label, at < 0 ? Infinity : at);
    if (at >= 0) answerText = answerText.slice(0, at) + "\u0000".repeat(label.length) + answerText.slice(at + label.length);
  });
  const sameType = typeLabels
    .map((label, index) => ({ label, index }))
    .sort((a, b) => positions.get(a.label) - positions.get(b.label) || a.index - b.index)
    .map((item) => item.label);
  const focus = reply.focus && reply.focus !== "Malaysia" && !reply.focus.includes(" – ") && !reply.focus.includes(",") ? reply.focus : "";
  const isArea = Boolean(reply.mapConfiguration?.highlightArea?.rings?.length) || /profile|indicator/i.test(reply.spatialAnalysis?.queryType || "");
  const out = [];
  const add = (question) => {
    if (question && !out.some((item) => item.toLowerCase() === question.toLowerCase()) && question.toLowerCase() !== String(reply.query || "").toLowerCase()) out.push(question);
  };
  // Comparing two states or districts (shown on the socio-economic map).
  if (intent === "compare_places" && reply.recommendedMapType === "socioeconomic") {
    const [first, second] = names;
    if (first) add(`How can I travel to ${first}?`);
    if (second) add(`Show tourist attractions in ${second}`);
    if (first) add(`Which districts in ${first} have the fewest hospitals?`);
  } else if (intent === "compare_places") {
    const [first, second] = names;
    if (first) add(`Show restaurants near ${first}`);
    if (second) add(`Show tourist attractions near ${second}`);
    if (first) add(`Show rail stations near ${first}`);
  } else if (intent === "travel_to") {
    const ferry = markers.find((marker) => marker.type === "ferry terminal")?.label;
    // A landmark destination: offer directions from a common starting point.
    if (focus && reply.mapConfiguration?.highlightArea?.approximate) add(`How do I get from KL Sentral to ${focus}?`);
    if (focus) add(`Show hotels in ${focus}`);
    if (focus) add(`Show tourist attractions in ${focus}`);
    if (ferry) add(`Show restaurants near ${ferry}`);
  } else if (intent === "connect") {
    const destination = String(reply.focus || "").split(" – ")[1];
    if (destination) add(`How can I travel to ${destination}?`);
    if (destination) add(`Show tourist attractions in ${destination}`);
  } else {
    if (sameType.length >= 2) add(`Compare ${sameType[0]} and ${sameType[1]}`);
    if (sameType[0] && reply.recommendedMapType === "tourism") add(`Show restaurants near ${sameType[0]}`);
    if (focus && isArea) add(`How can I travel to ${focus}?`);
    if (focus && reply.recommendedMapType !== "tourism") add(isArea ? `Show tourist attractions in ${focus}` : `Show tourist attractions near ${focus}`);
    if (focus && !isArea) add(`Show rail stations near ${focus}`);
    if (focus && isArea) add(`Show hotels in ${focus}`);
    const area = markers.find((marker) => /district|state/i.test(marker.type || ""))?.label;
    if (!out.length && area) {
      add(`Show tourist attractions in ${area}`);
      add(`How can I travel to ${area}?`);
      add(`Show hotels in ${area}`);
    }
  }
  return out.slice(0, 4);
}

function composeAdaptiveUserAnswer(reply, message) {
  if (reply.answerIsFinal) return reply.userFriendlyAnswer || reply.answer;
  const normalizedQuery =
    reply.interpretation?.normalizedQuery || normalizeQuery(message);
  const focus = reply.focus || normalizedQuery.location || "Malaysia";
  const items = getAnswerItems(reply);
  const resultCount = items.length;
  const resultNames = formatResultNames(items);
  const targetLabel = readableEntityKind(
    normalizedQuery.target_entity || reply.recommendedMapType,
    resultCount,
  );

  if (
    reply.spatialAnalysis?.queryType === "District profile lookup" ||
    reply.spatialAnalysis?.queryType === "State profile lookup" ||
    reply.spatialAnalysis?.queryType === "Location lookup" ||
    reply.spatialAnalysis?.queryType === "Near-location distance lookup" ||
    reply.spatialAnalysis?.queryType === "District recommendation lookup"
  ) {
    return reply.userFriendlyAnswer || reply.answer;
  }

  if (!resultCount) {
    return `I understood your question as looking for ${targetLabel} in ${focus}, but I could not find matching records.`;
  }

  if (normalizedQuery.spatial_relation) {
    const referenceLabel = readableEntityKind(
      normalizedQuery.reference_entity,
      2,
    );

    if (normalizedQuery.reference_entity) {
      return `For ${focus}, I found ${resultCount} ${targetLabel} ${normalizedQuery.spatial_relation} ${referenceLabel}. Examples: ${resultNames}.`;
    }

    if (normalizedQuery.spatial_relation === "within") {
      return `For ${focus}, I found ${resultCount} ${targetLabel}. Examples: ${resultNames}.`;
    }

    return `For ${focus}, I found ${resultCount} ${targetLabel} related to the "${normalizedQuery.spatial_relation}" spatial question. Examples: ${resultNames}.`;
  }

  if (normalizedQuery.target_entity === "accommodation") {
    const hasRatings = items.some((item) => /rating/i.test(item.note || ""));
    return `For ${focus}, I found ${resultCount} accommodation option(s). Examples: ${resultNames}.${hasRatings ? " I included rating information where it is available." : ""}`;
  }

  if (reply.interpretation?.intent === "relationship_lookup") {
    return reply.userFriendlyAnswer || reply.answer;
  }

  return `For ${focus}, I found ${resultCount} ${targetLabel}. Examples: ${resultNames}. The map has been adjusted to show these result locations where coordinates are available.`;
}

function attachWorkflowMetadata(reply, dataSource) {
  return {
    ...reply,
    confidence: computeConfidence(reply, dataSource),
    cinematic: reply.cinematic || createCinematicGuide(reply),
    workflow: reply.workflow || createAgenticWorkflow(reply, dataSource),
    integration: createIntegratedPayload(reply, dataSource),
  };
}

// Anonymous per-browser ID sent by the frontend. It keeps each user's chat
// history private: sessions are only listed or opened for the browser that owns them.
function clientId(req) {
  const id = req.get("x-atlas-client");
  return typeof id === "string" && /^[A-Za-z0-9-]{16,100}$/.test(id) ? id : "";
}
function createSession(owner) { return chatSessions.create(owner); }
function appendSessionMessage(sessionId, message) { return chatSessions.append(sessionId, message); }

// Merge the detail exports; keep only filled-in values.
const entityDetailsById = new Map();
for (const file of detailsCsvPaths) {
  for (const row of readCsv(file)) {
    if (!row.entity_id) continue;
    const filled = Object.fromEntries(Object.entries(row).filter(([field, value]) => field !== "entity_id" && String(value || "").trim()));
    entityDetailsById.set(row.entity_id, { ...(entityDetailsById.get(row.entity_id) || {}), ...filled });
  }
}
const knowledgeGraphLookup = createKnowledgeGraphLookup({
  detailsById: entityDetailsById,
  entities: atlasData.entities,
  relationships: atlasData.relationships,
  entitiesById,
  runCypher,
});
const afedEnabled = process.env.AFED_ENABLED !== "false";
// LLM_PROVIDER=anthropic (default when ANTHROPIC_API_KEY is set) or openai.
const llmProvider = process.env.LLM_PROVIDER || (process.env.ANTHROPIC_API_KEY ? "anthropic" : "openai");
const interpreterModel = llmProvider === "anthropic"
  ? process.env.ANTHROPIC_MODEL || "claude-haiku-5-5"
  : process.env.OPENAI_MODEL || "gpt-4.1-mini";
const interpreterClient = llmProvider === "anthropic"
  ? (process.env.ANTHROPIC_API_KEY
    // Organisation-level keys must name a workspace (ANTHROPIC_WORKSPACE_ID).
    ? new Anthropic(process.env.ANTHROPIC_WORKSPACE_ID
      ? { defaultHeaders: { "anthropic-workspace-id": process.env.ANTHROPIC_WORKSPACE_ID } }
      : {})
    : null)
  : client;
const llmInterpreter = process.env.USE_LLM_INTERPRETER === "false"
  ? null
  : createLlmInterpreter({ client: interpreterClient, provider: llmProvider, model: interpreterModel, timeoutMs: Number(process.env.LLM_INTERPRETER_TIMEOUT_MS) || 8000 });
console.log(llmInterpreter ? `Query interpreter: ${llmProvider} ${interpreterModel}, rules as fallback` : "Query interpreter: rules only (no LLM key)");

// Open questions that no template workflow covers: the LLM picks data tools
// and answers from their results only (data-agent.js). Anthropic provider only.
const dataAgent = llmInterpreter && llmProvider === "anthropic" && process.env.USE_DATA_AGENT !== "false"
  ? createDataAgent({
      client: interpreterClient,
      model: interpreterModel,
      runPlanner: (message, goal) => atlasToolRegistry.find((tool) => tool.name === "afed_dynamic_workflow_tool").execute({ message, goal, goalSource: "LLM data agent" }),
      findEntity: (name) => knowledgeGraphLookup.findEntity(name),
      profileFor,
    })
  : null;
// After the workflow has the facts, the LLM shortens the template answer and
// suggests follow-ups that fit the question (answer-writer.js). The template
// answer stays as the detailed answer and as the fallback.
const answerWriter = llmInterpreter && llmProvider === "anthropic" && process.env.USE_ANSWER_WRITER !== "false"
  ? createAnswerWriter({ client: interpreterClient, model: interpreterModel, timeoutMs: Number(process.env.ANSWER_WRITER_TIMEOUT_MS) || 6000 })
  : null;

async function polishReply(reply, message) {
  const intent = reply.interpretation?.intent || reply.workflow?.intent || "";
  if (!answerWriter) return;
  // Data-agent answers are already short and written by the LLM: keep them and
  // take only the follow-up questions.
  const followUpsOnly = intent === "open_question";
  const answer = reply.userFriendlyAnswer;
  const trace = reply.mcpReadyToolTrace || (reply.mcpReadyToolTrace = []);
  try {
    const places = [...new Set((reply.mapMarkers || []).map((marker) => marker.label).filter((label) => label && !/^unnamed/i.test(label)))];
    const written = await answerWriter({ question: message, answer, places, followUps: followUpsOnly ? [] : reply.followUps || [] });
    if (!followUpsOnly) {
      reply.detailedAnswer = answer;
      reply.userFriendlyAnswer = written.answer;
      reply.answer = written.answer;
    }
    if (written.followUps.length) reply.followUps = written.followUps;
    trace.push({ tool: "answer_writer", status: followUpsOnly ? "follow-ups only" : "rewritten" });
  } catch (error) {
    trace.push({ tool: "answer_writer", status: "kept template", detail: error.message });
  }
}

async function runDataAgent(message, toolTrace) {
  if (!dataAgent || !afedEnabled) return null;
  try {
    const reply = await dataAgent(message);
    toolTrace.push({ tool: "data_agent", status: reply ? "matched" : "skipped" });
    return reply;
  } catch (error) {
    console.warn(`Data agent failed: ${error.message}`);
    toolTrace.push({ tool: "data_agent", status: "failed", detail: error.message });
    return null;
  }
}

const NOT_GEOGRAPHIC_REPLY = "I can only answer questions about Malaysian geography. Try asking about places and features, for example: hospitals in Kuantan, hotels near KLCC, or rivers in Pahang.";

// FR5-04 / FR7-01: LLM semantic parsing first, rule-based interpreter as fallback.
async function interpretQuestion(message, extraKeywords, toolTrace) {
  const rules = interpretGoal(message, { extraKeywords });
  // DOSM indicator questions ("population of Kedah") are answered from the
  // district/state profiles even though they name no map feature.
  const rulesUnderstood = rules.targets.length || rules.places?.length || AREA_INDICATORS.some((item) => item.pattern.test(message));
  if (!llmInterpreter) return { goal: rules, source: "Rule-based interpreter" };
  try {
    const result = await llmInterpreter(message, { extraKeywords });
    if (result?.clarification) {
      toolTrace.push({ tool: "query_interpreter", status: rulesUnderstood ? "overridden" : "clarify" });
      return rulesUnderstood ? { goal: rules, source: "Rule-based interpreter" } : { clarification: result.clarification };
    }
    if (result?.notGeographic || !result) {
      toolTrace.push({ tool: "query_interpreter", status: result ? "not_geographic" : "invalid_output" });
      // Neither interpreter found a feature or place: say what the atlas can
      // answer instead of guessing with the generic lookup.
      if (result?.notGeographic && !rulesUnderstood) return { clarification: NOT_GEOGRAPHIC_REPLY, notGeographic: true };
      return { goal: rules, source: "Rule-based interpreter" };
    }
    toolTrace.push({ tool: "query_interpreter", status: "matched" });
    return { goal: result, rules, source: `LLM interpreter (${interpreterModel})` };
  } catch (error) {
    console.warn(`LLM interpreter unavailable, using rules: ${error.message}`);
    toolTrace.push({ tool: "query_interpreter", status: "failed", detail: error.message });
    return { goal: rules, source: "Rule-based interpreter (LLM unavailable)" };
  }
}

const atlasToolRegistry = [
  {
    name: "area_indicator_tool",
    description: "Ranks districts or states by DOSM population, density, household income, poverty or Gini and shows the socio-economic map.",
    inputSchema: { message: "Natural language ranking question." },
    execute: async ({ message }) => buildAreaIndicatorReply(message).catch(() => null),
  },
  {
    name: "mukim_lookup_tool",
    description: "Lists the mukims (sub-districts) of a district or state from the administrative division records.",
    inputSchema: { message: "Natural language mukim question." },
    execute: async ({ message }) => buildMukimReply(message),
  },
  {
    name: "afed_dynamic_workflow_tool",
    description:
      "Module 7 planner: interprets the goal, resolves places with the Malaysia Gazetteer 2022 and AFED OSM admin areas, runs containment / radius / proximity / accessibility queries on the AFED OSM MapServer, integrates Neo4j or CSV knowledge-graph relationships and returns a map configuration.",
    inputSchema: {
      message: "Natural language geographical query.",
      allowLocate: "Also answer plain place lookups (default false).",
    },
    execute: async ({ message, allowLocate = false, goal, goalSource }) =>
      runAtlasPlanner(message, {
        graphLookup: knowledgeGraphLookup,
        findEntity: knowledgeGraphLookup.findEntity,
        profileFor,
        allowLocate,
        goal,
        goalSource,
        extraKeywords: corrections.learnedKeywords(),
      }),
  },
  {
    name: "profile_lookup_tool",
    description:
      "Resolves state, district, and place profile questions from Malaysia Digital Atlas CSV exports.",
    inputSchema: {
      message: "Natural language place/profile query.",
    },
    execute: async ({ message }) =>
      isThematicEntityLookup(message)
        ? null
        : (extractLocationQuestionFocus(message) && buildLocationLookupReply(message)) ||
          buildStateProfileReply(message) ||
          buildDistrictProfileReply(message) ||
          buildLocationLookupReply(message),
  },
  {
    name: "spatial_query_tool",
    description:
      "Runs distance, proximity, recommendation, and accommodation lookups using CSV coordinates and ratings.",
    inputSchema: {
      message: "Natural language spatial query.",
    },
    execute: async ({ message }) =>
      buildCsvNearLocationReply(message) ||
      buildDistrictSuggestionReply(message) ||
      buildAccommodationReply(message),
  },
  {
    name: "relationship_lookup_tool",
    description:
      "Resolves entity relationship questions such as rivers passing through districts from relationships.csv and admin exports.",
    inputSchema: {
      message: "Natural language relationship query.",
    },
    execute: async ({ message }) => buildRelationshipReply(message),
  },
  {
    name: "local_atlas_lookup_tool",
    description:
      "Reads matching entities and relationships from Malaysia Digital Atlas local exports.",
    inputSchema: {
      message: "Natural language atlas lookup query.",
    },
    execute: async ({ message }) =>
      shouldUseCsvFirst(message) ? buildAtlasReply(message) : null,
  },
  {
    name: "graph_query_tool",
    description:
      "Queries Neo4j/Cypher and falls back to Malaysia Digital Atlas exports when graph retrieval is unavailable.",
    inputSchema: {
      message: "Natural language graph query.",
    },
    execute: async ({ message }) => buildCypherAtlasReply(message),
  },
  {
    name: "map_control_tool",
    description:
      "Packages map markers, map action, map type, and spatial analysis metadata for the ArcGIS map frontend.",
    inputSchema: {
      reply: "Resolved atlas reply payload.",
    },
    execute: async ({ reply }) => createIntegratedPayload(reply, "tool"),
  },
  {
    name: "cinematic_guide_tool",
    description:
      "Creates story-driven scene narration and map action steps for Cinematic AI.",
    inputSchema: {
      reply: "Resolved atlas reply payload.",
    },
    execute: async ({ reply }) => createCinematicGuide(reply),
  },
];

function listAtlasTools() {
  return atlasToolRegistry.map(({ name, description, inputSchema }) => ({
    name,
    description,
    inputSchema,
  }));
}

async function callAtlasTool(name, input) {
  const tool = atlasToolRegistry.find((item) => item.name === name);
  if (!tool) {
    throw new Error(`Unknown atlas tool: ${name}`);
  }

  return tool.execute(input);
}

// Mukims (sub-districts). The national export has few Mukim rows, so the
// scraped Johor and Selangor administrative division lists are merged in.
// "Which districts does Sungai Pahang flow through?", "Which state is Ipoh in?".
const RELATIONSHIP_QUESTION = /\b(flows?|flowing|pass(?:es)? through|runs? through|belongs?|tributar\w*|borders?|which (?:state|district|mukim)|what (?:state|district)|located in|part of)\b/i;
// "Tell me about Penang", "population of Kedah": answered by the profile tool.
const PROFILE_QUESTION = /\b(tell me about|about|profile|overview|describe|population|people live|how big|area of|size of)\b/i;
const MUKIM_QUESTION = /\b(mukims?|sub-?districts?|daerah kecil)\b/i;
function mukimRecords() {
  return atlasData.entities.filter((entity) => entity.entity_type === "Mukim" && entity.district);
}
function buildMukimReply(message) {
  if (!MUKIM_QUESTION.test(message)) return null;
  const text = normalizeMatchText(message);
  const records = mukimRecords();
  const districts = [...new Set(records.map((entity) => entity.district))]
    .filter((district) => new RegExp(`(^| )${escapeRegex(normalizeMatchText(district))}( |$)`).test(text))
    .sort((a, b) => b.length - a.length);
  const states = [...new Set(records.map((entity) => entity.state))]
    .filter((state) => new RegExp(`(^| )${escapeRegex(normalizeMatchText(state))}( |$)`).test(text));
  // "Johor Bahru" is a district; "Johor" alone is the state.
  const district = districts[0] && !(states.includes(districts[0]) && !/\b(district|daerah)\b/i.test(message)) ? districts[0] : null;
  const state = district ? null : states[0];
  if (!district && !state) return null;

  const seen = new Set();
  const mukims = records
    .filter((entity) => (district ? entity.district === district : entity.state === state))
    .filter((entity) => {
      const key = `${entity.district}|${normalizeMatchText(entity.name)}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => a.district.localeCompare(b.district) || a.name.localeCompare(b.name));
  if (!mukims.length) return null;

  const focus = district || state;
  const located = mukims.map((mukim) => {
    if (isMalaysiaCoordinate(mukim)) return mukim;
    const match = atlasData.entities.find((entity) => normalizeMatchText(entity.name) === normalizeMatchText(mukim.name) &&
      entity.state === mukim.state && isMalaysiaCoordinate(entity));
    return match ? { ...mukim, longitude: match.longitude, latitude: match.latitude } : mukim;
  });
  const byDistrict = district ? null : Object.entries(Object.groupBy(mukims, (mukim) => mukim.district));
  const answer = district
    ? `${district} district (${mukims[0].state}) has ${mukims.length} mukim${mukims.length === 1 ? "" : "s"}: ${mukims.map((mukim) => mukim.name).join(", ")}.`
    : `${state} has ${mukims.length} mukims in ${byDistrict.length} districts. ${byDistrict.map(([name, items]) => `${name}: ${items.map((item) => item.name).join(", ")}`).join(". ")}.`;
  const sources = [...new Set(mukims.map((mukim) => mukim.sourceFile || mukim.source))].join(", ");
  const markers = located.filter(isMalaysiaCoordinate).map((mukim) => ({
    label: mukim.name, type: "Mukim", description: `Mukim ${mukim.name}, ${mukim.district} district, ${mukim.state}.`, ...markerPosition(mukim),
  }));
  return {
    answer: `${answer}${markers.length < mukims.length ? ` ${mukims.length - markers.length} of them have no coordinates in the data, so they are listed but not mapped.` : ""}`,
    answerIsFinal: true,
    title: `Mukims in ${focus}`,
    query: message,
    recommendedMapType: "administrative",
    focus,
    summary: `Mukim list from ${sources}.`,
    userFriendlyAnswer: answer,
    relatedPlaces: mukims.map((mukim) => ({ name: mukim.name, type: "Mukim", note: `${mukim.district} district, ${mukim.state}` })),
    mapMarkers: markers,
    spatialAnalysis: {
      queryType: "Administrative hierarchy lookup",
      center: focus,
      radius: "IN_DISTRICT",
      explanation: "Mukims are listed from the administrative division records of the district or state.",
      results: mukims.map((mukim) => `${mukim.name} (${mukim.district})`),
    },
    steps: [
      "Detected a mukim (sub-district) question.",
      `Resolved ${focus} as a ${district ? "district" : "state"}.`,
      `Listed ${mukims.length} mukim records (${sources}).`,
    ],
    graph: mukims.slice(0, 40).map((mukim) => [mukim.name, "IN_DISTRICT", mukim.district]),
    interpretation: interpretQuery(message),
    mapAction: markers.length ? "highlight" : "none",
    places: markers,
  };
}

// FR6-05 / FR8-02: rank districts or states by a DOSM indicator and switch the
// map to the matching socio-economic layer.
const AREA_INDICATORS = [
  { field: "poverty_rate", layer: "district-poverty", label: "poverty rate", pattern: /\b(poverty|poorest|miskin|kemiskinan)\b/i, format: (value) => `${value}%` },
  { field: "income_median", layer: "district-income", label: "median household income", pattern: /\b(income|salary|wages?|richest|wealthiest|wealthy|pendapatan)\b/i, format: (value) => `RM ${Math.round(value).toLocaleString("en-US")} a month` },
  { field: "gini", layer: "district-income", label: "income inequality (Gini)", pattern: /\b(gini|inequality|unequal)\b/i, format: (value) => value.toFixed(3) },
  { field: "density", layer: "district-density", label: "population density", pattern: /\b(density|densest|densely|dense|crowded|padat)\b/i, format: (value) => `${Math.round(value).toLocaleString("en-US")} people/km²` },
  { field: "population", layer: "district-density", label: "population", pattern: /\b(population|populous|penduduk)\b/i, format: (value) => Math.round(value).toLocaleString("en-US") },
];
const RANK_LOW = /\b(lowest|least|fewest|smallest|bottom|minimum)\b/i;
const RANK_WORDS = /\b(highest|lowest|most|least|richest|poorest|wealthiest|largest|smallest|top|bottom|rank|ranking|compare|which|densest|maximum|minimum|paling)\b/i;

async function buildAreaIndicatorReply(message) {
  const text = String(message || "");
  if (!/\b(districts?|daerah|states?|negeri)\b/i.test(text) || !RANK_WORDS.test(text)) return null;
  const indicator = AREA_INDICATORS.find((item) => item.pattern.test(text));
  if (!indicator) return null;
  const level = /\b(districts?|daerah)\b/i.test(text) ? "district" : "state";
  const expanded = text.replace(/\bKL\b/g, "Kuala Lumpur");
  const scopeState = level === "district"
    ? stateProfiles.map((profile) => profile.state).find((state) => new RegExp(`\\b${escapeRegex(state)}\\b`, "i").test(expanded))
    : null;

  const collection = await buildAreaProfiles(level);
  const areas = collection.features
    .filter((feature) => !scopeState || feature.attributes.state === scopeState)
    .filter((feature) => Number.isFinite(feature.attributes[indicator.field]));
  if (!areas.length) return null;
  // "poorest" = highest poverty rate; otherwise "lowest/least/..." ranks upward.
  const ascending = RANK_LOW.test(text);
  const ranked = [...areas].sort((a, b) => (ascending ? 1 : -1) * (a.attributes[indicator.field] - b.attributes[indicator.field]));
  const top = ranked.slice(0, 5);
  const scope = scopeState || "Malaysia";
  const unit = level === "district" ? "districts" : "states";
  const describe = (feature) => `${feature.attributes.name}${level === "district" && !scopeState ? ` (${feature.attributes.state})` : ""}: ${indicator.format(feature.attributes[indicator.field])}`;
  const year = ["population", "density"].includes(indicator.field) ? top[0].attributes.population_year : top[0].attributes.income_year;
  const answer = `The ${unit} in ${scope} with the ${ascending ? "lowest" : "highest"} ${indicator.label} are ${top.map(describe).join("; ")}. ` +
    `${areas.length} ${unit} were compared using DOSM data${year ? ` (${year})` : ""}; the map is coloured by ${indicator.layer === "district-density" ? "population density" : indicator.layer === "district-poverty" ? "poverty rate" : "median household income"} per district.`;
  const markers = top.map((feature, index) => ({
    label: feature.attributes.name,
    type: level === "district" ? "District" : "State",
    longitude: feature.point?.[0],
    latitude: feature.point?.[1],
    hasCoordinates: Boolean(feature.point),
    distance: `#${index + 1}`,
    description: `${describe(feature)}. Population ${Math.round(feature.attributes.population || 0).toLocaleString("en-US")}.`,
    source: feature.attributes.source,
  }));
  const corners = top.flatMap((feature) => feature.rings.flat());
  const lons = corners.map((point) => point[0]);
  const lats = corners.map((point) => point[1]);
  return {
    answer,
    answerIsFinal: true,
    title: `${indicator.label} by ${level} – ${scope}`,
    query: message,
    recommendedMapType: "socioeconomic",
    focus: scope,
    summary: `Ranked ${areas.length} ${unit} by ${indicator.label}.`,
    userFriendlyAnswer: answer,
    relatedPlaces: ranked.slice(0, 15).map((feature) => ({ name: feature.attributes.name, type: level, note: describe(feature) })),
    mapMarkers: markers,
    spatialAnalysis: {
      queryType: "Area comparison (socio-economic indicator)",
      center: scope,
      radius: `${unit} ranked by ${indicator.label}`,
      explanation: `AFED ${level} boundaries joined with DOSM indicators from district_profiles.csv, ranked ${ascending ? "lowest" : "highest"} first.`,
      results: ranked.map(describe),
    },
    steps: [
      `Detected a ${level} ranking by ${indicator.label}.`,
      scopeState ? `Limited the comparison to ${scopeState}.` : "Compared across Malaysia.",
      `Joined ${areas.length} AFED ${level} boundaries with DOSM indicators.`,
      `Switched the map to the "${indicator.layer}" socio-economic layer.`,
    ],
    graph: top.map((feature) => [feature.attributes.name, `HAS ${indicator.label.toUpperCase()} ${indicator.format(feature.attributes[indicator.field])}`, feature.attributes.state]),
    interpretation: interpretQuery(message),
    mapAction: "highlight",
    places: markers,
    mapConfiguration: {
      mapType: "socioeconomic",
      thematicLayers: [indicator.layer, "adm-states"],
      highlightAreas: top.map((feature, index) => ({ name: feature.attributes.name, rings: feature.rings, tone: "outline", rank: index + 1 })),
      extent: lons.length ? [Math.min(...lons), Math.min(...lats), Math.max(...lons), Math.max(...lats)] : null,
      markerCount: markers.length,
    },
  };
}

// FR9-04: give markers without details the enrichment of the matching atlas
// entity (same name, within 3 km): detail exports, rating, district and state.
let entitiesByNameIndex = null;
function attachMarkerDetails(reply) {
  entitiesByNameIndex ||= atlasData.entities.reduce((index, entity) => {
    const name = normalizeMatchText(entity.name);
    if (name) index.set(name, [...(index.get(name) || []), entity]);
    return index;
  }, new Map());
  for (const marker of reply.mapMarkers || []) {
    if (marker.details || !marker.hasCoordinates) continue;
    const point = { latitude: marker.latitude, longitude: marker.longitude };
    const entity = (entitiesByNameIndex.get(normalizeMatchText(marker.label)) || [])
      .map((candidate) => ({ candidate, distance: distanceMetersBetween(point, candidate) }))
      .filter((match) => Number.isFinite(match.distance) && match.distance <= 3000)
      .sort((a, b) => a.distance - b.distance)[0]?.candidate;
    if (!entity) continue;
    const details = {
      ...(entityDetailsById.get(entity.entity_id) || {}),
      ...(entity.rating ? { rating: entity.rating, user_ratings_total: entity.user_ratings_total, rating_source: entity.rating_source } : {}),
    };
    const area = [entity.district, entity.state].filter(Boolean).join(", ");
    if (area) details.area = area;
    if (Object.keys(details).length) marker.details = details;
  }
  return reply;
}

async function runMcpReadyAtlasWorkflow(message) {
  const toolTrace = [];
  const callTool = async (name, input) => {
    const result = await callAtlasTool(name, input);
    toolTrace.push({
      tool: name,
      status: result ? "matched" : "skipped",
    });
    return result;
  };

  let dataSource = "CSV fallback";
  if (afedEnabled && isPoliticalRepresentationQuestion(message)) {
    const trailingPlace = (message.match(/\b(?:represents?|for|of|in|covers?)\s+([A-Z][\w'-]*(?:\s+[A-Z][\w'-]*)*)/) || [])[1];
    const placeText = interpretGoal(message).placeText || trailingPlace || "Malaysia";
    const result = await callTool("afed_dynamic_workflow_tool", { message: `government buildings in ${placeText}` }).catch(() => null);
    if (result?.reply) {
      const note = `The connected data sources (AFED OSM and the Malaysia Gazetteer 2022) do not include parliament (P) or state assembly (DUN) constituency boundaries or elected representatives, so I cannot say which constituency covers ${result.reply.focus}.`;
      const reply = {
        ...result.reply,
        recommendedMapType: "political",
        userFriendlyAnswer: `${note} Instead, the map shows the governance geography. ${result.reply.userFriendlyAnswer}`,
      };
      reply.answer = reply.userFriendlyAnswer;
      reply.cinematic = createPlannerCinematic(reply);
      return { atlasReply: reply, dataSource: "AFED ArcGIS services", toolTrace };
    }
  }
  const interpreted = await interpretQuestion(message, corrections.learnedKeywords(), toolTrace);
  if (interpreted.clarification) {
    // "Tell me about Kuantan district" names no feature type, but the
    // district/state profile still answers it.
    const profile = interpreted.notGeographic ? null : await callTool("profile_lookup_tool", { message }).catch(() => null);
    if (profile) return { atlasReply: profile, dataSource: "Malaysia Digital Atlas exports", toolTrace };
    // No template fits: let the data agent try before asking the user to rephrase.
    const agentReply = interpreted.notGeographic ? null : await runDataAgent(message, toolTrace);
    if (agentReply) return { atlasReply: agentReply, dataSource: "AFED ArcGIS services (LLM data agent)", toolTrace };
    return { clarification: interpreted.clarification, toolTrace };
  }
  const goal = interpreted.goal;
  if (goal.intent === "open_question") {
    // Template answers first: DOSM indicators, mukims, river/district
    // relationships and place profiles keep their tested workflows. Only a
    // question none of them answers goes to the data agent.
    const specialised =
      (AREA_INDICATORS.some((item) => item.pattern.test(message)) && await callTool("area_indicator_tool", { message })) ||
      (MUKIM_QUESTION.test(message) && await callTool("mukim_lookup_tool", { message })) ||
      (RELATIONSHIP_QUESTION.test(message) && await callTool("relationship_lookup_tool", { message })) ||
      (PROFILE_QUESTION.test(message) && await callTool("profile_lookup_tool", { message }));
    if (specialised) return { atlasReply: specialised, dataSource: "Malaysia Digital Atlas exports", toolTrace };
    const agentReply = await runDataAgent(message, toolTrace);
    if (agentReply) return { atlasReply: agentReply, dataSource: "AFED ArcGIS services (LLM data agent)", toolTrace };
    // The agent could not answer: continue with the rule-based reading.
    Object.assign(goal, interpretGoal(message, { extraKeywords: corrections.learnedKeywords() }));
    if (!goal.targets.length && !goal.placeText && !goal.places?.length) {
      return { clarification: "I could not answer that from the atlas data. Try asking about places and features, for example: hotels near KLCC, or which districts in Selangor have the fewest hospitals.", toolTrace };
    }
  }
  // "hotels in Singapore": say it is outside the atlas rather than silently
  // searching the whole of Malaysia instead.
  const foreignPlace = [goal.placeText, ...(goal.places || [])].find(isNonMalaysianPlaceName);
  if (foreignPlace) {
    return { clarification: `${foreignPlace} is outside Malaysia. The atlas covers Malaysian places only. Try a Malaysian place instead, for example: hotels in Johor Bahru.`, toolTrace };
  }
  const plannerFirst = ["compare_areas", "connect", "compare_places", "travel_to"].includes(goal.intent);
  // "most densely populated districts" ranks areas by a DOSM indicator, not by
  // counting districts inside districts.
  const comparesAdminUnits = goal.intent === "compare_areas" && goal.targets.every((kind) => ["district", "mukim", "town", "village"].includes(kind.key));
  if ((goal.intent !== "compare_areas" || comparesAdminUnits) && AREA_INDICATORS.some((item) => item.pattern.test(message))) {
    const indicatorReply = await callTool("area_indicator_tool", { message });
    if (indicatorReply) return { atlasReply: indicatorReply, dataSource: "DOSM indicators + AFED boundaries", toolTrace };
  }
  if (MUKIM_QUESTION.test(message)) {
    const mukimReply = await callTool("mukim_lookup_tool", { message });
    if (mukimReply) return { atlasReply: mukimReply, dataSource: "Malaysia Digital Atlas exports", toolTrace };
  }
  // Specialised knowledge-graph answers (river-district relationships,
  // district profiles/recommendations) stay first; feature searches go to the
  // AFED services, which cover all of Malaysia.
  let atlasReply = plannerFirst ? null : await callTool("relationship_lookup_tool", { message });
  if (!atlasReply && !plannerFirst && isDistrictSuggestionQuestion(message)) atlasReply = await callTool("spatial_query_tool", { message });

  let plannerFailure = null;
  const runPlanner = async (allowLocate) => {
    if (!afedEnabled) return null;
    try {
      let result = await callTool("afed_dynamic_workflow_tool", { message, allowLocate, goal });
      // The LLM may rewrite a place name the map does not use ("klcc" ->
      // "Kuala Lumpur City Centre"): retry with the name as the user wrote it.
      const fallbackPlace = interpreted.rules?.placeText;
      if (result?.failed === "place_not_found" && fallbackPlace && fallbackPlace.toLowerCase() !== String(goal.placeText || "").toLowerCase()) {
        Object.assign(goal, { placeText: fallbackPlace, ...(interpreted.rules.places?.length ? { places: interpreted.rules.places } : {}) });
        result = await callTool("afed_dynamic_workflow_tool", { message, allowLocate, goal });
      }
      if (result?.reply) {
        dataSource = "AFED ArcGIS services";
        return result.reply;
      }
      if (result?.failed) plannerFailure = result.failed;
    } catch (error) {
      if (!isAfedError(error)) throw error;
      console.warn(`AFED services unavailable, using local atlas data: ${error.message}`);
      toolTrace.push({ tool: "afed_dynamic_workflow_tool", status: "failed", detail: error.message });
    }
    return null;
  };

  if (!atlasReply && (goal.targets.length || plannerFirst)) atlasReply = await runPlanner(false);
  // "schools near me": ask for the place instead of guessing from local data.
  if (!atlasReply && plannerFailure === "place_required") {
    return { clarification: `${PLACE_QUESTION} For example: schools near Kuantan, or hotels within 1 km of KLCC.`, toolTrace };
  }

  atlasReply =
    atlasReply ||
    (await callTool("spatial_query_tool", { message })) ||
    (await callTool("profile_lookup_tool", { message })) ||
    (await callTool("local_atlas_lookup_tool", { message }));

  // Local exports only cover part of Malaysia: if they found nothing, resolve
  // the place through the Gazetteer / AFED services instead.
  const localIsEmpty = (reply) => !reply || (!(reply.mapMarkers || []).length && !(reply.relatedPlaces || []).length);
  if (localIsEmpty(atlasReply) && goal.placeText && !goal.targets.length) {
    atlasReply = (await runPlanner(true)) || atlasReply;
  }

  if (!atlasReply) {
    try {
      atlasReply = await callTool("graph_query_tool", { message });
      dataSource = "Neo4j";
    } catch (error) {
      console.warn(`Neo4j query failed, using CSV fallback: ${error.message}`);
      toolTrace.push({
        tool: "graph_query_tool",
        status: "failed",
        detail: error.message,
      });
      atlasReply = buildAtlasReply(message);
      dataSource = "CSV fallback";
    }
  }

  if (!atlasReply) {
    atlasReply = buildAtlasReply(message);
    toolTrace.push({
      tool: "local_atlas_lookup_tool",
      status: "fallback",
    });
  }

  return {
    atlasReply,
    dataSource,
    toolTrace,
  };
}

// Module 6 socio-economic map: AFED district / state polygons joined with the
// DOSM indicators in district_profiles.csv. Geometry stays in Esri JSON rings
// (WGS84) so the map can build a client-side FeatureLayer directly. Built once
// per level and cached; geometry is generalised by the AFED query.
const areaProfileCache = new Map();
function buildAreaProfiles(level) {
  if (!areaProfileCache.has(level)) {
    const promise = fetchComparisonAreas(level, null).then((areas) => ({
      level,
      features: areas.flatMap((area, index) => {
        const profile = profileFor(area.name, level);
        if (!profile) return [];
        const number = (value) => (String(value ?? "").trim() === "" || !Number.isFinite(Number(value)) ? null : Number(value));
        const population = number(profile.population);
        const areaKm2 = number(profile.area_km2) || area.areaM2 / 1e6;
        return [{
          rings: area.rings,
          point: area.point,
          attributes: {
            ObjectID: index + 1,
            name: area.name,
            state: profile.state,
            level,
            population,
            population_year: number(profile.population_year),
            density: population && areaKm2 ? Math.round((population / areaKm2) * 10) / 10 : null,
            area_km2: Math.round(areaKm2 * 10) / 10,
            income_median: number(profile.income_median),
            income_mean: number(profile.income_mean),
            poverty_rate: number(profile.poverty_rate),
            gini: number(profile.gini),
            income_year: number(profile.income_year),
            source: [profile.population_source, profile.income_source].filter(Boolean).join("; "),
          },
        }];
      }),
    }));
    promise.catch(() => areaProfileCache.delete(level));
    areaProfileCache.set(level, promise);
  }
  return areaProfileCache.get(level);
}

app.get("/api/area-profiles", async (req, res) => {
  const level = req.query.level === "state" ? "state" : "district";
  try {
    const collection = await buildAreaProfiles(level);
    res.set("Cache-Control", "public, max-age=3600");
    res.json(collection);
  } catch (error) {
    res.status(503).json({ error: `Area boundaries are unavailable from the AFED service: ${error.message}` });
  }
});

// FR9-04: atlas details for a feature clicked on a thematic map layer. The AFED
// OSM layers only carry name, class and OSM id, so the popup asks here for the
// knowledge-graph record with the same OSM id (stars, rating, phone, ...).
const entitiesByOsmId = new Map();
for (const entity of atlasData.entities) {
  if (entity.osm_id && !entitiesByOsmId.has(String(entity.osm_id))) entitiesByOsmId.set(String(entity.osm_id), entity);
}

app.get("/api/places/osm/:osmId", (req, res) => {
  const osmId = String(req.params.osmId);
  if (!/^\d{1,20}$/.test(osmId)) return res.status(400).json({ error: "OSM id must be a number." });
  const entity = entitiesByOsmId.get(osmId);
  res.set("Cache-Control", "public, max-age=3600");
  if (!entity) return res.json({ found: false });
  const details = {
    ...(entityDetailsById.get(entity.entity_id) || {}),
    ...(entity.rating ? { rating: entity.rating, user_ratings_total: entity.user_ratings_total, rating_source: entity.rating_source } : {}),
  };
  res.json({
    found: true,
    name: entity.name,
    type: entity.entity_type || "",
    district: entity.district || "",
    state: entity.state || "",
    details,
  });
});

app.get("/api/health", async (req, res) => {
  let neo4jStatus = {
    connected: false,
    nodes: 0,
    relationships: 0,
  };

  try {
    neo4jStatus = {
      connected: true,
      ...(await getNeo4jStats()),
    };
  } catch (error) {
    neo4jStatus.error = error.message;
  }

  res.json({
    ok: true,
    service: "Malaysia Digital Atlas chat API",
    hasApiKey: Boolean(process.env.OPENAI_API_KEY),
    llmInterpreter: llmInterpreter ? `${llmProvider} ${interpreterModel}` : "off",
    atlasEntities: atlasData.entities.length,
    atlasRelationships: atlasData.relationships.length,
    neo4j: neo4jStatus,
  });
});

app.post("/api/sessions", (req, res) => {
  try {
    const owner = clientId(req);
    if (!owner) return res.status(400).json({ error: "Missing browser ID. Reload the page and try again." });
    res.status(201).json({ session: createSession(owner) });
  } catch (error) {
    res.status(500).json({
      error: "Unable to initialize chat session",
      detail: error.message,
    });
  }
});

app.get("/api/sessions", (req, res) => res.json({ sessions: chatSessions.list(clientId(req)) }));
app.patch("/api/sessions/:id", (req, res) => {
  const title = req.body.title;
  if (typeof title !== "string" || !title.trim() || title.trim().length > 80) return res.status(400).json({ error: "Enter a title between 1 and 80 characters." });
  const session = chatSessions.owned(req.params.id, clientId(req)) && chatSessions.rename(req.params.id, title.trim());
  return session ? res.json({ session }) : res.status(404).json({ error: "Chat session not found" });
});
app.delete("/api/sessions/:id", (req, res) => {
  return chatSessions.owned(req.params.id, clientId(req)) && chatSessions.delete(req.params.id) ? res.status(204).end() : res.status(404).json({ error: "Chat session not found" });
});

app.get("/api/sessions/:id", (req, res) => {
  const session = chatSessions.owned(req.params.id, clientId(req));
  if (!session) {
    return res.status(404).json({ error: "Chat session not found" });
  }
  return res.json({ session });
});

app.get("/api/mcp-ready/tools", (req, res) => {
  res.json({
    protocol: "mcp-ready-express-tool-registry",
    note: "This exposes the current atlas tools in an MCP-ready shape. A formal MCP stdio/server wrapper can reuse this registry later.",
    tools: listAtlasTools(),
  });
});

app.post("/api/mcp-ready/call", async (req, res) => {
  try {
    const { tool, input = {} } = req.body;
    if (!tool) {
      return res.status(400).json({ error: "Tool name is required" });
    }

    const result = await callAtlasTool(tool, input);
    return res.json({
      tool,
      result,
    });
  } catch (error) {
    return res.status(500).json({
      error: "Unable to call atlas tool",
      detail: error.message,
    });
  }
});

app.post("/api/chat", async (req, res) => {
  try {
    const { message: originalMessage, sessionId } = req.body;
    let message = originalMessage;

    if (!message || typeof message !== "string") {
      return res.status(400).json({ error: "Message is required" });
    }

    if (message.length > 4000) return res.status(400).json({ error: "Please keep the query under 4000 characters." });
    const session = sessionId ? chatSessions.owned(sessionId, clientId(req)) : null;
    if (sessionId && !session) return res.status(404).json({ error: "Chat session not found. Please start a new chat." });
    // A reply to "Which place should I search around?" completes the earlier question.
    const completed = completePlaceFollowUp(session?.messages, message);
    // "how do I get there" / "compare them": use the places of the previous answer.
    const reference = completed ? null : resolveReferences(session?.messages, message);
    if (reference?.clarification) {
      appendSessionMessage(sessionId, { role: "user", text: originalMessage });
      const saved = appendSessionMessage(sessionId, { role: "ai", text: reference.clarification });
      return res.json({ clarification: reference.clarification, messageId: saved?.id });
    }
    message = completed || reference?.question || message;
    const correction = corrections.apply(message, atlasData.entities);
    const prepared = correction.clarification ? { clarification: correction.clarification } : prepareQuestion(correction.question);
    appendSessionMessage(sessionId, { role: "user", text: originalMessage });
    if (prepared.clarification) {
      const saved = appendSessionMessage(sessionId, { role: "ai", text: prepared.clarification });
      return res.json({ clarification: prepared.clarification, messageId: saved?.id });
    }
    message = prepared.normalized;

    const workflowResult = await runMcpReadyAtlasWorkflow(message);
    if (workflowResult.clarification) {
      const text = reference ? `${reference.note} ${workflowResult.clarification}` : workflowResult.clarification;
      const saved = appendSessionMessage(sessionId, { role: "ai", text });
      return res.json({ clarification: text, messageId: saved?.id });
    }
    let { atlasReply, dataSource } = workflowResult;

    atlasReply.userFriendlyAnswer = composeAdaptiveUserAnswer(
      atlasReply,
      message,
    );
    if (reference) atlasReply.userFriendlyAnswer = `${reference.note}\n${atlasReply.userFriendlyAnswer}`;
    atlasReply.answer = atlasReply.userFriendlyAnswer;
    atlasReply = attachWorkflowMetadata(atlasReply, dataSource);
    atlasReply.mcpReadyToolTrace = workflowResult.toolTrace;
    attachMarkerDetails(atlasReply);
    // Approved feature-type rules whose keyword occurs in this question.
    const learnedApplied = corrections.learnedKeywords()
      .filter((rule) => new RegExp(`(?<![\\p{L}\\p{N}])${rule.keyword.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}])`, "iu").test(message))
      .map((rule) => ({ id: rule.id, keyword: rule.keyword, kindKey: rule.kindKey, type: "category" }));
    atlasReply.appliedCorrections = [...(correction.applied || []), ...learnedApplied];
    atlasReply.summary = `${atlasReply.summary} Source: ${dataSource}.`;
    atlasReply.followUps = buildFollowUps(atlasReply);
    await polishReply(atlasReply, message);
    if (process.env.USE_OPENAI_CHAT !== "true") {
      const saved = appendSessionMessage(sessionId, { role: "ai", text: atlasReply.userFriendlyAnswer, result: atlasReply });
      return res.json({ reply: atlasReply, messageId: saved?.id });
    }

    if (!client) return res.status(503).json({ error: "AI narration is enabled but its API key is missing. Configure the backend API key or disable USE_OPENAI_CHAT." });
    const response = await client.responses.create({
      model: process.env.OPENAI_MODEL || "gpt-4.1-mini",
      input: `
You are an AI assistant for Malaysia Digital Atlas.
The user asks: "${message}"
Use this Malaysia Digital Atlas data summary as the factual source:
${JSON.stringify({
  focus: atlasReply.focus,
  recommendedMapType: atlasReply.recommendedMapType,
  relatedPlaces: atlasReply.relatedPlaces,
  spatialAnalysis: atlasReply.spatialAnalysis,
})}

Return JSON only:
{
  "answer": "user friendly explanation",
  "recommendedMapType": "administrative | physical | transport | tourism | socioeconomic | political",
  "mapAction": "zoom | highlight | switch_layer | none",
  "places": []
}
`,
    });

    const text = response.output_text;
    const aiReply = JSON.parse(text);
    const finalReply = { ...atlasReply, userFriendlyAnswer: aiReply.answer || atlasReply.userFriendlyAnswer };
    const saved = appendSessionMessage(sessionId, { role: "ai", text: finalReply.userFriendlyAnswer, result: finalReply });
    res.json({ reply: finalReply, messageId: saved?.id });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "The query could not be completed. Please try again." });
  }
});

// Production: serve the built frontend (npm run build -> ../dist) from the same
// server, so one address hosts both the atlas and /api. Any other page path
// (for example /admin) gets index.html and is handled by the React app.
const distDir = path.resolve(__dirname, "..", "dist");
if (fs.existsSync(path.join(distDir, "index.html"))) {
  app.use(express.static(distDir));
  app.use((req, res, next) => {
    if (req.method !== "GET" || req.path.startsWith("/api")) return next();
    res.sendFile(path.join(distDir, "index.html"));
  });
}

// Last-resort error handler: malformed JSON bodies and unexpected errors get a
// short JSON message instead of Express's HTML page with a stack trace.
// eslint-disable-next-line no-unused-vars
app.use((error, req, res, next) => {
  if (error.type === "entity.parse.failed") return res.status(400).json({ error: "The request body is not valid JSON." });
  if (error.type === "entity.too.large") return res.status(413).json({ error: "The request body is too large." });
  console.error(error);
  res.status(500).json({ error: "The request could not be completed. Please try again." });
});

// PORT=0 (used by the tests) means "any free port", so only fall back when unset.
const port = process.env.PORT ? Number(process.env.PORT) : 5000;
const server = app.listen(port, (error) => {
  if (error) {
    console.error(
      error.code === "EADDRINUSE"
        ? `Port ${port} is already in use. Another copy of the server is probably running; stop it first.`
        : `Server could not start: ${error.message}`,
    );
    process.exit(1);
  }
  console.log(`Server running on port ${server.address().port}`);
});
