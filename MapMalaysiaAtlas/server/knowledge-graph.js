// FR7-04: knowledge-graph side of the integration.
// Matches spatial results from the AFED services to Malaysia Digital Atlas
// knowledge-graph entities (by OSM id when both sides come from AFED OSM,
// otherwise by normalised name confirmed by distance) and retrieves their
// relationships from Neo4j, or from the exported relationships.csv when Neo4j
// is unavailable. Matched entities also bring their enrichment details
// (accommodation, attraction and natural-feature detail exports).
import { haversineMeters } from "./geo.js";

const MATCH_DISTANCE_M = 3000;
// A cold Neo4j can take several seconds for its first query; it is warmed up at start.
const NEO4J_TIMEOUT_MS = 4000;
const NEO4J_RETRY_MS = 15000;
// Structural relationships first; NEAR_* edges are numerous and less informative.
const RELATION_PRIORITY = ["PASSES_THROUGH", "IN_DISTRICT", "IN_DIVISION", "IN_STATE", "CONNECTS_TO", "ADJACENT_TO", "IN_COUNTRY", "NEAR_TRANSPORT_HUB", "NEAR_CITY_TOWN", "NEAR_ATTRACTION"];

const key = (value) => String(value || "").trim().toLowerCase().replace(/\s+/g, " ");

const PLACE_MATCH_DISTANCE_M = 150;
const PLACE_TYPES = new Set(["Attraction", "Landmark"]);
const MINOR_SUBTYPES = new Set(["viewpoint", "artwork", "information", "picnic_site"]);
// Relationships shown for the query place itself (its state, nearest station...).
const MAX_PLACE_EDGES = 4;
// Results whose knowledge-graph links are shown when the graph has nothing
// linking them to the place (e.g. the place is not in the graph).
const FALLBACK_RESULTS = 6;
const MAX_FOCUSED_EDGES = 30;
// Areas are matched by name only; location matching is for point places.
const ADMIN_RELATIONS = new Set(["IN_STATE", "IN_DISTRICT", "IN_DIVISION", "IN_COUNTRY"]);
const TARGET_TYPE = {
  NEAR_TRANSPORT_HUB: "TransportHub", NEAR_ATTRACTION: "Attraction", NEAR_CITY_TOWN: "CityTown",
  IN_STATE: "State", IN_DISTRICT: "District", IN_DIVISION: "Division", IN_COUNTRY: "Country", ADJACENT_TO: "District",
};
const AREA_LEVELS = new Set(["state", "district", "country", "local_area", "protected_area", "division", "mukim"]);

// Keep the graph balanced: for each result, at most one relationship of each
// type (e.g. one nearby station, not two) and at most three in total, chosen by
// RELATION_PRIORITY (administrative before proximity).
const MAX_EDGES_PER_RESULT = 3;
function diversify(edges, resultNames) {
  const rank = (relation) => {
    const index = RELATION_PRIORITY.indexOf(relation);
    return index < 0 ? RELATION_PRIORITY.length : index;
  };
  const perResult = new Map();
  for (const edge of [...edges].sort((a, b) => rank(a[1]) - rank(b[1]))) {
    const owner = resultNames.has(key(edge[0])) ? key(edge[0]) : key(edge[2]);
    const list = perResult.get(owner) || [];
    if (list.length >= MAX_EDGES_PER_RESULT || list.some((kept) => kept[1] === edge[1])) continue;
    list.push(edge);
    perResult.set(owner, list);
  }
  // Results arrive ranked: keep that order, so when the answer caps the edge
  // count the top results still show their different relationship types.
  return [...resultNames, ...perResult.keys()]
    .filter((owner, index, all) => all.indexOf(owner) === index)
    .flatMap((owner) => perResult.get(owner) || []);
}

function entityPoint(entity) {
  const lon = Number(entity.longitude);
  const lat = Number(entity.latitude);
  return Number.isFinite(lon) && Number.isFinite(lat) && lon && lat ? [lon, lat] : null;
}

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("Neo4j timed out")), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

export function createKnowledgeGraphLookup({ entities, relationships, entitiesById, runCypher, detailsById = new Map() }) {
  const byName = new Map();
  const byOsmId = new Map();
  for (const entity of entities) {
    if (entity.osm_id) byOsmId.set(String(entity.osm_id), entity);
    if (!entity.name) continue;
    const list = byName.get(key(entity.name)) || [];
    list.push(entity);
    byName.set(key(entity.name), list);
  }
  const relationsByEntity = new Map();
  for (const relationship of relationships) {
    for (const id of [relationship.source_entity_id, relationship.target_entity_id]) {
      const list = relationsByEntity.get(id) || [];
      list.push(relationship);
      relationsByEntity.set(id, list);
    }
  }
  // A point place from AFED ("KLCC") may be stored in the graph under another
  // name ("Menara Berkembar Petronas"): match it to the nearest landmark-type
  // entity within a short distance.
  const landmarkEntities = entities.filter((entity) => PLACE_TYPES.has(entity.entity_type)
    && !MINOR_SUBTYPES.has(entity.subtype) && entityPoint(entity));
  let neo4jDownUntil = 0;
  // Warm-up: the first query on a cold database is slow; run one now, in the
  // background, so the first real question does not time out.
  if (runCypher) {
    Promise.resolve()
      .then(() => runCypher("MATCH (n)-[r]->(m) WHERE toLower(n.name) IN $names RETURN n.name AS source LIMIT 1", { names: ["warm-up"] }))
      .catch(() => {});
  }

  function matchPlaceByLocation(point) {
    let best = null;
    for (const entity of landmarkEntities) {
      const distance = haversineMeters(point, entityPoint(entity));
      if (distance <= PLACE_MATCH_DISTANCE_M && (!best || distance < best.distance)) best = { entity, distance };
    }
    return best?.entity || null;
  }

  function matchEntity(name, point, osmId) {
    const byId = osmId ? byOsmId.get(String(osmId)) : null;
    if (byId) return byId;
    const candidates = byName.get(key(name));
    if (!candidates?.length) return null;
    if (!point) return candidates[0];
    let best = null;
    for (const candidate of candidates) {
      const candidatePoint = entityPoint(candidate);
      const distance = candidatePoint ? haversineMeters(point, candidatePoint) : MATCH_DISTANCE_M - 1;
      if (distance < MATCH_DISTANCE_M && (!best || distance < best.distance)) best = { entity: candidate, distance };
    }
    return best?.entity || null;
  }

  function csvEdges(matched) {
    const edges = [];
    for (const entity of matched) {
      // Outgoing edges only, the same as the Neo4j query.
      for (const relationship of relationsByEntity.get(entity.entity_id) || []) {
        if (relationship.source_entity_id !== entity.entity_id) continue;
        const source = entitiesById.get(relationship.source_entity_id)?.name || relationship.source_entity_id;
        const target = entitiesById.get(relationship.target_entity_id)?.name || relationship.target_entity_id;
        edges.push([source, relationship.relationship_type, target]);
      }
    }
    return edges;
  }

  async function neo4jEdges(names) {
    if (!runCypher || Date.now() < neo4jDownUntil) return null;
    try {
      const records = await withTimeout(
        runCypher(
          // Outgoing edges only: the results' own facts (hotel -> NEAR_ATTRACTION,
          // district -> IN_STATE). Incoming edges of a place such as a
          // district number in the thousands and would crowd them out.
          `MATCH (n)-[r]->(m)
           WHERE toLower(n.name) IN $names
           RETURN n.name AS source, type(r) AS relation, m.name AS target
           LIMIT 2000`,
          { names },
        ),
        NEO4J_TIMEOUT_MS,
      );
      return records.map((record) => [record.get("source"), record.get("relation"), record.get("target")]);
    } catch {
      neo4jDownUntil = Date.now() + NEO4J_RETRY_MS;
      return null;
    }
  }

  // Find one named entity for "compare A and B": an exact name first, then a
  // name that contains the words ("Mandarin Oriental" → "Mandarin Oriental
  // Kuala Lumpur"). Entities with details or a rating, and inside the context
  // area when one is given, are preferred.
  const NAMED_TYPES = ["Accommodation", "Attraction", "Landmark", "Facility", "TransportHub", "PlaceOfWorship", "NaturalFeature", "Island", "CityTown"];
  function findEntity(name, { area } = {}) {
    const wanted = key(name).replace(/^the\s+/, "");
    if (wanted.length < 3) return null;
    let candidates = byName.get(wanted) || [];
    if (!candidates.length) {
      const words = new RegExp(`(^|\\s)${wanted.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(\\s|$)`);
      candidates = entities.filter((entity) => entity.name && entity.name.length <= wanted.length + 40 && words.test(key(entity.name)));
    }
    if (!candidates.length) return null;
    const areaKey = key(area);
    const score = (entity) => {
      const typeRank = NAMED_TYPES.indexOf(entity.entity_type);
      return (key(entity.name) === wanted ? 0 : 10)
        + (areaKey && [entity.state, entity.district].some((value) => key(value) === areaKey) ? 0 : 5)
        + (detailsById.has(entity.entity_id) || entity.rating ? 0 : 3)
        + (typeRank < 0 ? 4 : typeRank * 0.1)
        + entity.name.length / 100;
    };
    const entity = [...candidates].sort((a, b) => score(a) - score(b))[0];
    const relations = (relationsByEntity.get(entity.entity_id) || [])
      .filter((relationship) => relationship.source_entity_id === entity.entity_id)
      .map((relationship) => ({
        type: relationship.relationship_type,
        target: entitiesById.get(relationship.target_entity_id)?.name || relationship.target_entity_id,
        distanceM: Number(relationship.distance_m) || null,
      }));
    return { entity, point: entityPoint(entity), details: detailsById.get(entity.entity_id) || null, relations };
  }

  async function knowledgeGraphLookup({ place, items = [] }) {
    const matched = [];
    const enrich = new Map();
    for (const item of items) {
      const entity = matchEntity(item.name, item.point, item.osmId);
      if (!entity) continue;
      matched.push(entity);
      const details = detailsById.get(entity.entity_id) || null;
      // The entity type is internal; users see ratings, stars and elevation only.
      const notes = [];
      if (entity.rating) {
        notes.push(`rating ${entity.rating}${entity.user_ratings_total ? ` (${Number(entity.user_ratings_total).toLocaleString()} reviews` : ""}${entity.rating_source ? `, ${entity.rating_source})` : entity.user_ratings_total ? ")" : ""}`);
      }
      if (details?.stars) notes.push(`${details.stars}-star`);
      if (details?.elevation_m) notes.push(`elevation about ${Math.round(Number(details.elevation_m))} m`);
      enrich.set(key(item.name), {
        entityId: entity.entity_id,
        entityType: entity.entity_type,
        rating: entity.rating,
        district: entity.district || "",
        state: entity.state || "",
        details: { ...(details || {}), ...(entity.rating ? { rating: entity.rating, user_ratings_total: entity.user_ratings_total, rating_source: entity.rating_source } : {}) },
        note: notes.join(", "),
      });
    }
    const resultCount = matched.length;
    let placeEntity = place ? matchEntity(place.name, place.point) : null;
    if (!placeEntity && place?.point && !place.rings && !AREA_LEVELS.has(place.level)) placeEntity = matchPlaceByLocation(place.point);
    if (placeEntity) matched.push(placeEntity);

    const names = [...new Set(matched.map((entity) => key(entity.name)))];
    const fromNeo4j = names.length ? await neo4jEdges(names) : null;
    const raw = fromNeo4j?.length ? fromNeo4j : csvEdges(matched);

    // The graph node for the place uses the question's name, and also shows the
    // graph's own name when they differ: "KLCC (Menara Berkembar Petronas)".
    const placeKey = placeEntity ? key(placeEntity.name) : null;
    const placeLabel = placeEntity && place
      ? (placeKey === key(place.name) ? place.name : `${place.name} (${placeEntity.name})`)
      : place?.name || null;
    // Results keep the spelling of the map service, so one place is one node
    // even when the graph writes it differently ("KIDDO CLINIC" / "Kiddo Clinic").
    const resultNames = new Map(items.map((item) => [key(item.name), item.name]));
    const rename = (name) => (placeKey && key(name) === placeKey ? placeLabel : resultNames.get(key(name)) || name);
    const resultOrder = [...new Set(matched.slice(0, resultCount).map((entity) => key(entity.name)))];
    const isResult = new Set(resultOrder);

    // Relevant to the question: links between a result and the place, links
    // between two results, and a few facts about the place itself.
    const focused = [];
    const placeOwn = [];
    const rest = [];
    for (const edge of raw) {
      const [s, , t] = [key(edge[0]), edge[1], key(edge[2])];
      if (placeKey && ((isResult.has(s) && t === placeKey) || (s === placeKey && isResult.has(t)))) focused.push(edge);
      else if (isResult.has(s) && isResult.has(t) && s !== t) focused.push(edge);
      else if (placeKey && s === placeKey) placeOwn.push(edge);
      else rest.push(edge);
    }
    const rank = (edge) => resultOrder.indexOf(key(edge[0]) === placeKey ? key(edge[2]) : key(edge[0]));
    focused.sort((a, b) => rank(a) - rank(b));
    const placeFacts = diversify(placeOwn, new Set(placeKey ? [placeKey] : [])).slice(0, MAX_PLACE_EDGES);
    let main = [...focused.slice(0, MAX_FOCUSED_EDGES), ...placeFacts];
    const shown = new Set(main.map((edge) => edge.join("|")));
    const others = diversify([...rest, ...focused.slice(MAX_FOCUSED_EDGES), ...placeOwn], new Set(resultOrder))
      .filter((edge) => !shown.has(edge.join("|")));

    // Nothing links the results to the place (e.g. the place is not in the
    // graph): show the top results' own relationships so the graph is not empty.
    let fallback = false;
    if (main.length < 3 && others.length) {
      // Skip "-> IN_STATE -> Kuala Lumpur" repeated for every result.
      const top = new Set(resultOrder.slice(0, FALLBACK_RESULTS));
      const picked = others.filter((edge) => top.has(key(edge[0])) && !ADMIN_RELATIONS.has(edge[1])).slice(0, 2 * FALLBACK_RESULTS);
      main = [...main, ...picked];
      fallback = picked.length > 0;
    }
    const mainSet = new Set(main.map((edge) => edge.join("|")));
    const toDisplay = (edge) => [rename(edge[0]), edge[1], rename(edge[2])];
    const edges = main.map(toDisplay);
    const extraEdges = others.filter((edge) => !mainSet.has(edge.join("|"))).slice(0, 40).map(toDisplay);

    const nodeTypes = {};
    for (const [source, relation, target] of [...edges, ...extraEdges]) {
      for (const name of [source, target]) {
        if (nodeTypes[name]) continue;
        // The relationship also tells the target's type when the entity list does not.
        const fromRelation = name === target ? TARGET_TYPE[relation] : "";
        nodeTypes[name] = name === placeLabel ? "QueryPlace" : byName.get(key(name))?.[0]?.entity_type || fromRelation || "";
      }
    }
    if (placeLabel) nodeTypes[placeLabel] = "QueryPlace";

    return {
      edges,
      extraEdges,
      nodeTypes,
      placeLabel,
      placeEntity: placeEntity?.name || null,
      fallback,
      matched: matched.length,
      enrich,
      source: fromNeo4j?.length ? "Neo4j knowledge graph" : "Atlas knowledge graph (CSV export)",
    };
  }
  knowledgeGraphLookup.findEntity = findEntity;
  return knowledgeGraphLookup;
}
