// Offline tests for Modules 5/7/8: goal interpretation, spatial operations and
// the dynamic workflow. The AFED ArcGIS services are replaced by a fake that
// answers from a tiny synthetic dataset, so no network access is needed.
import test from "node:test";
import assert from "node:assert/strict";
import { setFetchImplementation, LAYERS, GAZETTEER_URL } from "./afed.js";
import { interpretGoal, runAtlasPlanner } from "./planner.js";
import { haversineMeters, pathsLengthMeters, pointInRings, pointToPathsMeters } from "./geo.js";

// --- synthetic geography -------------------------------------------------
// "Testland" state: a 1° x 1° square at (102..103, 3..4).
const TESTLAND = [[[102, 3], [102, 4], [103, 4], [103, 3], [102, 3]]];
const RIVERS = [
  { name: "Sungai Besar", paths: [[[102.1, 3.5], [102.5, 3.5], [102.9, 3.5]]] }, // ~89 km, inside
  { name: "Sungai Besar", paths: [[[102.9, 3.5], [102.95, 3.6]]] }, // second segment of the same river
  { name: "Sungai Kecil", paths: [[[102.2, 3.2], [102.3, 3.2]]] }, // ~11 km, inside
  { name: "Sungai Luar", paths: [[[104.0, 3.5], [104.5, 3.5]]] }, // outside the state
  { name: " ", paths: [[[102.4, 3.4], [102.41, 3.41]]] }, // unnamed
];
const TOWN = { name: "Pekan Ujian", fclass: "town", x: 102.5, y: 3.5 };
const HOTELS = [
  { name: "Hotel Dekat", x: 102.502, y: 3.5 }, // ~220 m from town
  { name: "Hotel Jauh", x: 102.53, y: 3.5 }, // ~3.3 km from town
];
const STATIONS = [{ name: "Stesen Ujian", x: 102.503, y: 3.501 }];

function intersectsFilter(params, point) {
  if (!params.geometry) return true;
  const geometry = params.geometry.startsWith("{") ? JSON.parse(params.geometry) : null;
  if (params.geometryType === "esriGeometryPolygon") return pointInRings(point, geometry.rings);
  if (params.geometryType === "esriGeometryEnvelope") {
    return point[0] >= geometry.xmin && point[0] <= geometry.xmax && point[1] >= geometry.ymin && point[1] <= geometry.ymax;
  }
  if (params.geometryType === "esriGeometryPoint") {
    const [x, y] = params.geometry.split(",").map(Number);
    return haversineMeters([x, y], point) <= Number(params.distance || 0);
  }
  return true;
}

const respond = (json) => ({ ok: true, status: 200, json: async () => json });
const queriedLayers = [];

function fakeArcgis(url, init) {
  const params = Object.fromEntries(new URLSearchParams(init.body));
  const layerId = Number(url.match(/\/(\d+)\/query$/)[1]);
  const where = params.where || "";
  queriedLayers.push(layerId);
  const countOnly = params.returnCountOnly === "true";
  const finish = (features) => respond(countOnly ? { count: features.length } : { features });

  if (url.startsWith(GAZETTEER_URL)) return finish([]);
  if (layerId === LAYERS.admin) {
    if (/UPPER\(name\) = 'TESTLAND'/.test(where) || /osm_id = '1'/.test(where)) {
      return finish([{ attributes: { name: "Testland", fclass: "admin_level4", osm_id: "1" }, geometry: { rings: TESTLAND } }]);
    }
    if (params.geometryType === "esriGeometryPoint" && pointInRings(params.geometry.split(",").map(Number), TESTLAND)) {
      return finish([{ attributes: { name: "Testland", fclass: "admin_level4" } }]);
    }
    return finish([]);
  }
  if (layerId === LAYERS.places) {
    const match = /UPPER\(name\) = 'PEKAN UJIAN'/.test(where) || (/fclass IN/.test(where) && intersectsFilter(params, [TOWN.x, TOWN.y]));
    return finish(match ? [{ attributes: { name: TOWN.name, fclass: TOWN.fclass }, geometry: { x: TOWN.x, y: TOWN.y } }] : []);
  }
  if (layerId === LAYERS.waterways) {
    if (/UPPER\(name\)/.test(where)) return finish([]);
    return finish(
      RIVERS.filter((river) => river.paths[0].some((vertex) => intersectsFilter(params, vertex)))
        .map((river) => ({ attributes: { name: river.name, fclass: "river" }, geometry: { paths: river.paths } })),
    );
  }
  if (layerId === LAYERS.pois && /hotel/.test(where) && !/UPPER/.test(where)) {
    return finish(HOTELS.filter((hotel) => intersectsFilter(params, [hotel.x, hotel.y]))
      .map((hotel) => ({ attributes: { name: hotel.name, fclass: "hotel" }, geometry: { x: hotel.x, y: hotel.y } })));
  }
  if (layerId === LAYERS.transport && /railway_station/.test(where) && !/UPPER/.test(where)) {
    return finish(STATIONS.filter((station) => intersectsFilter(params, [station.x, station.y]))
      .map((station) => ({ attributes: { name: station.name, fclass: "railway_station" }, geometry: { x: station.x, y: station.y } })));
  }
  return finish([]);
}

test.beforeEach(() => {
  queriedLayers.length = 0;
  setFetchImplementation(async (url, init) => fakeArcgis(url, init));
});

// --- FR5-04 / FR7-01 -----------------------------------------------------
test("interprets containment, proximity, accessibility and lookup goals", () => {
  const major = interpretGoal("What is the major river in Pahang");
  assert.equal(major.intent, "within");
  assert.equal(major.targets[0].key, "river");
  assert.equal(major.placeText, "Pahang");
  assert.equal(major.superlative, "major");

  const near = interpretGoal("mosques within 3 km of Kota Bharu");
  assert.equal(near.intent, "near_place");
  assert.equal(near.radius, 3000);
  assert.equal(near.placeText, "Kota Bharu");

  const access = interpretGoal("hotels within 500 m of an LRT station in Bukit Bintang");
  assert.equal(access.intent, "accessibility");
  assert.equal(access.reference.key, "rail_station");
  assert.deepEqual(access.accessibility, { mode: "rail", radius: 500 });
  assert.equal(access.placeText, "Bukit Bintang");

  const entity = interpretGoal("Which river are near tourist attractions in Selangor?");
  assert.equal(entity.intent, "near_entity");
  assert.equal(entity.reference.key, "tourist_attraction");

  const locate = interpretGoal("Where is Sungai Pahang?");
  assert.equal(locate.intent, "locate");
  assert.equal(locate.placeText, "Sungai Pahang");
  assert.equal(locate.targets.length, 0, "Sungai in a proper name is not a feature category");

  const nested = interpretGoal("rivers in Cameron Highlands");
  assert.deepEqual(nested.targets.map((kind) => kind.key), ["river"], "feature words inside the place name are ignored");

  assert.equal(interpretGoal("How many schools are there in Kuantan district?").countOnly, true);
  assert.deepEqual(interpretGoal("Show heritage tourism places in Melaka").targets.map((kind) => kind.key), ["heritage"]);
});

// --- geometry ------------------------------------------------------------
test("geometry helpers measure distance, length and containment", () => {
  assert.ok(Math.abs(haversineMeters([101, 3], [102, 3]) - 111000) < 1500);
  assert.ok(Math.abs(pathsLengthMeters([[[102, 3], [103, 3]]]) - 111000) < 1500);
  assert.ok(pointToPathsMeters([102.5, 3.01], [[[102, 3], [103, 3]]]) < 1200);
  assert.equal(pointInRings([102.5, 3.5], TESTLAND), true);
  assert.equal(pointInRings([104, 3.5], TESTLAND), false);
});

// --- FR7-02..05 / FR8-02 -------------------------------------------------
test("containment workflow ranks rivers inside the area and builds the map configuration", async () => {
  const lookups = [];
  const result = await runAtlasPlanner("What is the major river in Testland", {
    graphLookup: async (input) => {
      lookups.push(input);
      return { edges: [["Sungai Besar", "PASSES_THROUGH", "Daerah Ujian"]], matched: 1, enrich: new Map(), source: "test graph" };
    },
  });
  const { reply } = result;
  assert.match(reply.userFriendlyAnswer, /^Sungai Besar is the longest river in Testland/);
  assert.deepEqual(reply.relatedPlaces.map((place) => place.name), ["Sungai Besar", "Sungai Kecil"], "outside and unnamed rivers are excluded");
  assert.equal(reply.recommendedMapType, "physical");
  assert.ok(reply.mapConfiguration.highlightArea.rings.length);
  assert.ok(reply.mapConfiguration.thematicLayers.includes("waterways"));
  assert.ok(reply.mapMarkers.every((marker) => Number.isFinite(marker.latitude) && Number.isFinite(marker.longitude)));
  // FR7-04: graph relationships are merged with spatial relationships.
  assert.ok(reply.graph.some((edge) => edge[1] === "PASSES_THROUGH"));
  assert.ok(reply.graph.some((edge) => edge[1] === "FLOWS_THROUGH" && edge[2] === "Testland"));
  assert.equal(lookups[0].items.length, 2);
  // FR7-02: the workflow records each operation in order.
  assert.deepEqual(
    reply.workflow.operations.map((operation) => operation.id),
    ["interpret-goal", "resolve-place", "spatial-river", "query-knowledge-graph", "integrate-results", "configure-map"],
  );
  assert.ok(queriedLayers.includes(LAYERS.waterways));
});

test("radius query widens its search when nothing is found (FR7-03)", async () => {
  const { reply } = await runAtlasPlanner("hotels within 100 m of Pekan Ujian");
  assert.ok(reply.workflow.operations.some((operation) => operation.status === "adapted" || operation.id.startsWith("adapt-radius")));
  assert.equal(reply.relatedPlaces[0].name, "Hotel Dekat");
  assert.ok(reply.mapConfiguration.searchRadius.radiusM > 100);
  assert.match(reply.userFriendlyAnswer, /widened/);
});

test("accessibility filter keeps only results near public transport (FR8-01)", async () => {
  const { reply } = await runAtlasPlanner("hotels within 500 m of a train station near Pekan Ujian");
  assert.equal(reply.spatialAnalysis.queryType, "Accessibility filter query");
  assert.deepEqual(reply.relatedPlaces.map((place) => place.name), ["Hotel Dekat"]);
  assert.match(reply.relatedPlaces[0].note, /Stesen Ujian/);
  assert.ok(reply.graph.some((edge) => edge[0] === "Hotel Dekat" && edge[1].startsWith("ACCESSIBLE_VIA")));
});

test("proximity questions without a place ask for one", async () => {
  const result = await runAtlasPlanner("schools near me");
  assert.equal(result.failed, "place_required");
});

test("service failures surface as errors so the caller can fall back", async () => {
  setFetchImplementation(async () => ({ ok: false, status: 503, json: async () => ({}) }));
  await assert.rejects(() => runAtlasPlanner("rivers in Testland"), { name: "AfedServiceError" });
});

test("interprets place comparisons and travel questions", () => {
  const compare = interpretGoal("Compare Grand Hyatt and Hotel Maya in Kuala Lumpur");
  assert.equal(compare.intent, "compare_places");
  assert.deepEqual(compare.places, ["Grand Hyatt", "Hotel Maya"]);
  assert.equal(compare.contextArea, "Kuala Lumpur");
  assert.deepEqual(interpretGoal("Which is better, Grand Hyatt or Hotel Maya?").places, ["Grand Hyatt", "Hotel Maya"]);
  assert.deepEqual(interpretGoal("Selangor vs Johor").places, ["Selangor", "Johor"]);
  // Feature types are not places to compare.
  assert.notEqual(interpretGoal("compare hotels and restaurants in Melaka").intent, "compare_places");

  const travel = interpretGoal("How can I travel to Penang?");
  assert.equal(travel.intent, "travel_to");
  assert.equal(travel.placeText, "Penang");
  assert.equal(interpretGoal("how to get to Langkawi by ferry").placeText, "Langkawi");
  assert.equal(interpretGoal("getting around Penang").around, true);
  // A starting point makes it a connection question; "nearest X" is a feature search.
  assert.equal(interpretGoal("how do I get from Ipoh to Kuala Lumpur by train").intent, "connect");
  assert.notEqual(interpretGoal("How do I get to the nearest hospital?").intent, "travel_to");
});
