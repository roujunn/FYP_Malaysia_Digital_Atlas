// FR7-04 / FR9-05: the knowledge-graph part of the answer graph shows the
// relationships about the question first; the rest is kept for "Show more".
import test from "node:test";
import assert from "node:assert/strict";
import { createKnowledgeGraphLookup } from "./knowledge-graph.js";

const entity = (entity_id, name, entity_type, longitude, latitude, extra = {}) => ({
  entity_id, name, entity_type, longitude: String(longitude), latitude: String(latitude), ...extra,
});
const entities = [
  // The landmark is stored under its Malay name, 112 m from where the map service puts "KLCC".
  entity("a_towers", "Menara Berkembar Petronas", "Attraction", 101.7112, 3.15797, { subtype: "attraction" }),
  entity("a_view", "Petronas Towers Viewpoint #1", "Attraction", 101.71081, 3.15665, { subtype: "viewpoint" }),
  entity("a_art", "Street Art", "Attraction", 101.7200, 3.1500, { subtype: "artwork" }),
  entity("h_mo", "Mandarin Oriental", "Accommodation", 101.7125, 3.1565, { osm_id: "1" }),
  entity("h_w", "W Kuala Lumpur", "Accommodation", 101.7140, 3.1590, { osm_id: "2" }),
  entity("h_maya", "Hotel Maya", "Accommodation", 101.7100, 3.1610, { osm_id: "3" }),
  entity("s_kl", "Kuala Lumpur", "State", 101.69, 3.14),
  entity("t_kj10", "KJ10 KLCC", "TransportHub", 101.7134, 3.1590, { subtype: "railway_station" }),
];
const rel = (source_entity_id, relationship_type, target_entity_id) => ({ source_entity_id, relationship_type, target_entity_id });
const relationships = [
  rel("h_mo", "NEAR_ATTRACTION", "a_towers"),
  rel("h_w", "NEAR_ATTRACTION", "a_towers"),
  rel("h_maya", "NEAR_ATTRACTION", "a_art"),
  rel("h_mo", "IN_STATE", "s_kl"),
  rel("h_w", "IN_STATE", "s_kl"),
  rel("h_maya", "IN_STATE", "s_kl"),
  rel("a_towers", "IN_STATE", "s_kl"),
  rel("a_towers", "NEAR_TRANSPORT_HUB", "t_kj10"),
];
const lookup = createKnowledgeGraphLookup({
  entities,
  relationships,
  entitiesById: new Map(entities.map((item) => [item.entity_id, item])),
});
const hotels = [
  { name: "Mandarin Oriental", osmId: "1", point: [101.7125, 3.1565] },
  { name: "W Kuala Lumpur", osmId: "2", point: [101.7140, 3.1590] },
  { name: "Hotel Maya", osmId: "3", point: [101.7100, 3.1610] },
];

test("a point place is linked to its graph entity by location and named once", async () => {
  const result = await lookup({ place: { name: "KLCC", level: "landmark", point: [101.7107955, 3.1570448] }, items: hotels });
  assert.equal(result.placeEntity, "Menara Berkembar Petronas", "nearest landmark, not the closer-ranked viewpoint");
  assert.equal(result.placeLabel, "KLCC (Menara Berkembar Petronas)");
  assert.equal(result.nodeTypes["KLCC (Menara Berkembar Petronas)"], "QueryPlace");
  assert.equal(result.nodeTypes["Mandarin Oriental"], "Accommodation");
});

test("relationships about the question are shown; the others go to Show more", async () => {
  const { edges, extraEdges } = await lookup({ place: { name: "KLCC", level: "landmark", point: [101.7107955, 3.1570448] }, items: hotels });
  const shown = edges.map((edge) => edge.join(" | "));
  // hotel -> asked place, and facts about the place itself
  assert.ok(shown.includes("Mandarin Oriental | NEAR_ATTRACTION | KLCC (Menara Berkembar Petronas)"));
  assert.ok(shown.includes("W Kuala Lumpur | NEAR_ATTRACTION | KLCC (Menara Berkembar Petronas)"));
  assert.ok(shown.includes("KLCC (Menara Berkembar Petronas) | NEAR_TRANSPORT_HUB | KJ10 KLCC"));
  // unrelated links of the results are not in the main graph
  assert.ok(!shown.some((edge) => edge.startsWith("Hotel Maya | NEAR_ATTRACTION | Street Art")));
  assert.ok(!shown.some((edge) => edge.startsWith("Mandarin Oriental | IN_STATE")));
  assert.ok(extraEdges.some((edge) => edge.join(" | ") === "Hotel Maya | NEAR_ATTRACTION | Street Art"));
});

test("a place that is not in the graph is not matched to something else nearby", async () => {
  // About 1.3 km from every landmark in the test graph (like Pavilion KL, which is not in the graph).
  const result = await lookup({ place: { name: "Pavilion Kuala Lumpur", level: "landmark", point: [101.71325, 3.14912] }, items: hotels });
  assert.equal(result.placeEntity, null);
  assert.equal(result.placeLabel, "Pavilion Kuala Lumpur");
  // Nothing links the hotels to the place, so their own relationships are shown instead of an empty graph.
  assert.equal(result.fallback, true);
  assert.ok(result.edges.length > 0);
});
