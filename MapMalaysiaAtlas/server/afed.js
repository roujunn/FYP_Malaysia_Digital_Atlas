// AFED ArcGIS REST adapter (collaborator data sources).
//
//   OSM MapServer:        https://gis.afedholdings.com/server/rest/services/OSM/MapServer
//   Malaysia Gazetteer:   https://gis.afedholdings.com/server/rest/services/raja/Malaysia_Gazetteer_2022/MapServer
//
// Observed service limits (checked against the live services):
//   - maxRecordCount 2000, NO pagination, NO statistics / distinct queries
//   - supports distance queries, polygon geometry filters and returnCountOnly
// So every query is filtered by attribute and geometry, counts are requested
// separately, and truncated results are reported as such.
import {
  boundsOf,
  expandBounds,
  haversineMeters,
  pathsAnchor,
  pathsLengthMeters,
  pointInRings,
  pointToPathsMeters,
  ringsAreaSqMeters,
  ringsLabelPoint,
} from "./geo.js";

export const OSM_URL = "https://gis.afedholdings.com/server/rest/services/OSM/MapServer";
export const GAZETTEER_URL =
  "https://gis.afedholdings.com/server/rest/services/raja/Malaysia_Gazetteer_2022/MapServer";
export const MAX_RECORDS = 2000;

export const LAYERS = {
  transport: 1,
  pois: 3,
  pofw: 4,
  places: 5,
  natural: 6,
  waterways: 7,
  roads: 8,
  railways: 9,
  water_area: 11,
  transport_area: 12,
  protected_areas: 14,
  pois_area: 15,
  natural_area: 18,
  landuse: 19,
  admin: 20,
};

const LAYER_NAMES = Object.fromEntries(Object.entries(LAYERS).map(([name, id]) => [id, name]));
const inList = (values) => `fclass IN (${values.map((value) => `'${value}'`).join(", ")})`;
const src = (layer, where, geometry = "point") => ({ layer, where, geometry });

// ---------------------------------------------------------------------------
// Feature vocabulary: natural-language words -> AFED layers and fclass values.
// `thematic` keys match the frontend thematic layer catalogue (Module 6).
// ---------------------------------------------------------------------------
export const FEATURE_KINDS = [
  {
    key: "river", singular: "river", plural: "rivers", mapType: "physical", measure: "length",
    keywords: ["rivers", "river", "sungai", "waterways", "waterway", "canals", "canal"],
    sources: [src(LAYERS.waterways, inList(["river", "canal"]), "polyline")],
    thematic: ["waterways", "water-areas"],
  },
  {
    key: "lake", singular: "lake or reservoir", plural: "lakes and reservoirs", mapType: "physical", measure: "area",
    keywords: ["lakes", "lake", "reservoirs", "reservoir", "tasik", "empangan", "dams", "dam", "wetlands", "wetland", "mangroves", "mangrove"],
    sources: [src(LAYERS.water_area, inList(["water", "reservoir", "wetland", "wetland_mangrove", "wetland_marsh", "wetland_swamp"]), "polygon")],
    thematic: ["water-areas", "waterways"],
  },
  {
    key: "mountain", singular: "mountain or peak", plural: "mountains and peaks", mapType: "physical",
    keywords: ["mountains", "mountain", "peaks", "peak", "gunung", "hills", "hill", "highlands"],
    sources: [src(LAYERS.natural, inList(["peak", "volcano"]))],
    thematic: ["natural-points", "protected-areas", "landcover"],
  },
  {
    key: "beach", singular: "beach", plural: "beaches", mapType: "physical",
    keywords: ["beaches", "beach", "pantai", "coast", "coastline"],
    sources: [src(LAYERS.natural, "fclass = 'beach'"), src(LAYERS.natural_area, "fclass = 'beach'", "polygon")],
    thematic: ["natural-points", "water-areas"],
  },
  {
    key: "cave", singular: "cave", plural: "caves", mapType: "physical",
    keywords: ["caves", "cave", "gua"],
    sources: [src(LAYERS.natural, "fclass = 'cave_entrance'")],
    thematic: ["natural-points", "protected-areas"],
  },
  {
    key: "protected_area", singular: "national park or nature reserve", plural: "national parks and nature reserves",
    mapType: "physical", measure: "area",
    keywords: ["national parks", "national park", "nature reserves", "nature reserve", "taman negara", "protected areas",
      "protected area", "forest reserves", "forest reserve", "wildlife reserves", "reserves"],
    sources: [src(LAYERS.protected_areas, "1=1", "polygon")],
    thematic: ["protected-areas", "landcover"],
  },
  {
    key: "forest", singular: "forest", plural: "forests", mapType: "physical", measure: "area",
    keywords: ["forests", "forest", "hutan", "jungle", "rainforest"],
    sources: [src(LAYERS.landuse, "fclass = 'forest'", "polygon")],
    thematic: ["landcover", "protected-areas"],
  },
  {
    key: "museum", singular: "museum", plural: "museums", mapType: "tourism",
    keywords: ["museums", "museum", "muzium", "galleries", "art galleries"],
    sources: [src(LAYERS.pois, inList(["museum", "arts_centre"])), src(LAYERS.pois_area, "fclass = 'museum'", "polygon")],
    thematic: ["tourism-pois", "tourism-areas"],
  },
  {
    key: "heritage", singular: "heritage site", plural: "heritage sites", mapType: "tourism",
    keywords: ["heritage sites", "heritage site", "heritage places", "heritage", "historical sites", "historic sites",
      "historical places", "monuments", "monument", "memorials", "memorial", "forts", "fort"],
    sources: [src(LAYERS.pois, inList(["monument", "memorial", "castle", "ruins", "archaeological", "fort", "museum"])),
      src(LAYERS.pois_area, inList(["castle", "monument"]), "polygon")],
    thematic: ["tourism-pois", "tourism-areas"],
  },
  {
    key: "park", singular: "park", plural: "parks", mapType: "tourism", measure: "area",
    keywords: ["parks", "park", "recreational parks", "recreation parks", "gardens", "garden", "playgrounds", "golf courses"],
    sources: [src(LAYERS.pois_area, inList(["park", "golf_course"]), "polygon")],
    thematic: ["tourism-areas", "protected-areas"],
  },
  {
    key: "tourist_attraction", singular: "tourist attraction", plural: "tourist attractions", mapType: "tourism",
    keywords: ["tourist attractions", "tourist attraction", "tourism places", "tourist places", "tourist spots",
      "places to visit", "places can i visit", "places i can visit", "places to go", "places to see", "what to see",
      "things to do", "sightseeing", "attractions", "attraction", "landmarks", "landmark",
      "theme parks", "theme park", "zoos", "zoo", "viewpoints", "viewpoint", "tourism"],
    sources: [
      src(LAYERS.pois, inList(["attraction", "theme_park", "zoo", "museum", "monument", "memorial", "viewpoint", "castle", "ruins", "artwork"])),
      src(LAYERS.pois_area, inList(["attraction", "theme_park", "zoo", "museum", "castle"]), "polygon"),
    ],
    thematic: ["tourism-pois", "tourism-areas", "protected-areas"],
  },
  {
    key: "accommodation", singular: "hotel or accommodation", plural: "hotels and accommodation", mapType: "tourism",
    keywords: ["hotels", "hotel", "accommodations", "accommodation", "hostels", "hostel", "guesthouses", "guesthouse",
      "guest houses", "resorts", "resort", "somewhere to sleep", "place to sleep", "penginapan", "motels", "motel", "chalets", "places to stay", "where to stay", "homestays", "homestay"],
    sources: [src(LAYERS.pois, inList(["hotel", "hostel", "guesthouse", "motel", "chalet", "camp_site"])),
      src(LAYERS.pois_area, "fclass = 'hotel'", "polygon")],
    thematic: ["accommodation", "tourism-pois"],
  },
  {
    key: "food", singular: "place to eat", plural: "places to eat", mapType: "tourism",
    keywords: ["restaurants", "restaurant", "places to eat", "food courts", "food court", "cafes", "cafe", "eateries",
      "hawker centres", "hawker", "food"],
    sources: [src(LAYERS.pois, inList(["restaurant", "cafe", "fast_food", "food_court"]))],
    thematic: ["food", "tourism-pois"],
  },
  {
    key: "school", singular: "school", plural: "schools", mapType: "socioeconomic",
    keywords: ["schools", "school", "sekolah", "kindergartens", "kindergarten", "tadika"],
    sources: [src(LAYERS.pois, inList(["school", "kindergarten"])), src(LAYERS.pois_area, inList(["school", "kindergarten"]), "polygon")],
    thematic: ["social-services", "social-areas"],
  },
  {
    key: "university", singular: "university or college", plural: "universities and colleges", mapType: "socioeconomic",
    keywords: ["universities", "university", "universiti", "colleges", "college", "higher education", "campuses", "campus"],
    sources: [src(LAYERS.pois, inList(["university", "college"])), src(LAYERS.pois_area, inList(["university", "college"]), "polygon")],
    thematic: ["social-services", "social-areas"],
  },
  {
    key: "hospital", singular: "hospital", plural: "hospitals", mapType: "socioeconomic",
    keywords: ["hospitals", "hospital"],
    sources: [src(LAYERS.pois, "fclass = 'hospital'"), src(LAYERS.pois_area, "fclass = 'hospital'", "polygon")],
    thematic: ["social-services", "social-areas"],
  },
  {
    key: "clinic", singular: "clinic", plural: "clinics", mapType: "socioeconomic",
    keywords: ["clinics", "clinic", "klinik", "doctors", "dentists", "dentist", "healthcare", "health facilities"],
    sources: [src(LAYERS.pois, inList(["clinic", "doctors", "dentist"]))],
    thematic: ["social-services"],
  },
  {
    key: "pharmacy", singular: "pharmacy", plural: "pharmacies", mapType: "socioeconomic",
    keywords: ["pharmacies", "pharmacy", "farmasi", "chemists", "chemist"],
    sources: [src(LAYERS.pois, inList(["pharmacy", "chemist"]))],
    thematic: ["social-services"],
  },
  {
    key: "mosque", singular: "mosque", plural: "mosques", mapType: "socioeconomic",
    keywords: ["mosques", "mosque", "masjid", "surau"],
    sources: [src(LAYERS.pofw, "fclass LIKE 'muslim%'")],
    thematic: ["worship"],
  },
  {
    key: "church", singular: "church", plural: "churches", mapType: "socioeconomic",
    keywords: ["churches", "church", "gereja", "cathedrals", "cathedral"],
    sources: [src(LAYERS.pofw, "fclass LIKE 'christian%'")],
    thematic: ["worship"],
  },
  {
    key: "temple", singular: "temple", plural: "temples", mapType: "socioeconomic",
    keywords: ["temples", "temple", "kuil", "tokong", "gurdwaras", "gurdwara"],
    sources: [src(LAYERS.pofw, inList(["buddhist", "taoist", "hindu", "sikh"]))],
    thematic: ["worship"],
  },
  {
    key: "worship", singular: "place of worship", plural: "places of worship", mapType: "socioeconomic",
    keywords: ["places of worship", "place of worship", "religious places", "religious sites", "religious buildings"],
    sources: [src(LAYERS.pofw, "1=1")],
    thematic: ["worship"],
  },
  {
    key: "mall", singular: "shopping mall", plural: "shopping malls", mapType: "socioeconomic",
    keywords: ["shopping malls", "shopping mall", "shopping centres", "shopping centers", "malls", "mall", "shopping",
      "department stores"],
    sources: [src(LAYERS.pois, inList(["mall", "department_store"])), src(LAYERS.pois_area, inList(["mall", "department_store"]), "polygon")],
    thematic: ["social-services", "social-areas"],
  },
  {
    key: "market", singular: "market", plural: "markets", mapType: "socioeconomic",
    keywords: ["markets", "market", "pasar", "marketplaces", "night markets", "pasar malam"],
    sources: [src(LAYERS.pois, "fclass = 'marketplace'"), src(LAYERS.pois_area, "fclass = 'marketplace'", "polygon")],
    thematic: ["social-services", "social-areas"],
  },
  {
    key: "supermarket", singular: "supermarket", plural: "supermarkets", mapType: "socioeconomic",
    keywords: ["supermarkets", "supermarket", "groceries", "grocery", "hypermarkets", "hypermarket"],
    sources: [src(LAYERS.pois, "fclass = 'supermarket'"), src(LAYERS.pois_area, "fclass = 'supermarket'", "polygon")],
    thematic: ["social-services"],
  },
  {
    key: "bank", singular: "bank or ATM", plural: "banks and ATMs", mapType: "socioeconomic",
    keywords: ["banks", "bank", "atms", "atm"],
    sources: [src(LAYERS.pois, inList(["bank", "atm"]))],
    thematic: ["social-services"],
  },
  {
    key: "police", singular: "police station", plural: "police stations", mapType: "socioeconomic",
    keywords: ["police stations", "police station", "balai polis", "police"],
    sources: [src(LAYERS.pois, "fclass = 'police'"), src(LAYERS.pois_area, "fclass = 'police'", "polygon")],
    thematic: ["social-services", "pol-civic"],
  },
  {
    key: "fire_station", singular: "fire station", plural: "fire stations", mapType: "socioeconomic",
    keywords: ["fire stations", "fire station", "balai bomba", "bomba"],
    sources: [src(LAYERS.pois, "fclass = 'fire_station'"), src(LAYERS.pois_area, "fclass = 'fire_station'", "polygon")],
    thematic: ["social-services", "pol-civic"],
  },
  {
    key: "government", singular: "government building", plural: "government buildings", mapType: "political",
    keywords: ["government offices", "government buildings", "government building", "government office", "town halls",
      "town hall", "city halls", "city hall", "courthouses", "courthouse", "courts", "embassies", "embassy",
      "consulates", "public buildings", "local authority", "local council", "majlis"],
    sources: [src(LAYERS.pois, inList(["town_hall", "courthouse", "embassy", "consulate", "public_building"])),
      src(LAYERS.pois_area, inList(["town_hall", "courthouse", "embassy", "consulate", "public_building"]), "polygon")],
    thematic: ["pol-civic", "pol-gazetteer-gov"],
  },
  {
    key: "rail_station", singular: "rail station", plural: "rail stations", mapType: "transport", transit: "rail",
    keywords: ["lrt stations", "mrt stations", "ktm stations", "monorail stations", "train stations", "railway stations",
      "rail stations", "lrt station", "mrt station", "ktm station", "monorail station", "train station",
      "railway station", "rail station", "stesen", "stations", "station", "lrt", "mrt", "ktm", "monorail", "train", "rail"],
    // Most stations are mapped as station areas (transport_area) rather than points.
    sources: [src(LAYERS.transport, inList(["railway_station", "railway_halt"])),
      src(LAYERS.transport_area, inList(["railway_station", "railway_halt"]), "polygon")],
    thematic: ["railways", "transport-hubs"],
  },
  {
    key: "bus", singular: "bus stop or station", plural: "bus stops and stations", mapType: "transport", transit: "bus",
    keywords: ["bus terminals", "bus terminal", "bus stations", "bus station", "bus stops", "bus stop", "buses", "bus"],
    sources: [src(LAYERS.transport, inList(["bus_station", "bus_stop"])),
      src(LAYERS.transport_area, inList(["bus_station", "bus_stop"]), "polygon")],
    thematic: ["transport-hubs", "bus-stops"],
  },
  {
    key: "airport", singular: "airport", plural: "airports", mapType: "transport",
    keywords: ["airports", "airport", "lapangan terbang", "airfields", "airfield", "airstrips"],
    sources: [src(LAYERS.transport, inList(["airport", "airfield"])),
      src(LAYERS.transport_area, inList(["airport", "airfield"]), "polygon")],
    thematic: ["transport-hubs", "transport-areas"],
  },
  {
    key: "ferry", singular: "ferry terminal", plural: "ferry terminals", mapType: "transport",
    keywords: ["ferry terminals", "ferry terminal", "jetties", "jetty", "ferries", "ferry", "boat terminals", "jeti"],
    sources: [src(LAYERS.transport, "fclass = 'ferry_terminal'"), src(LAYERS.transport_area, "fclass = 'ferry_terminal'", "polygon")],
    thematic: ["transport-hubs", "transport-areas"],
  },
  {
    key: "railway", singular: "railway line", plural: "railway lines", mapType: "transport", measure: "length",
    keywords: ["railway lines", "railway line", "rail lines", "rail line", "train lines", "rail network", "railways", "railway"],
    sources: [src(LAYERS.railways, inList(["rail", "subway", "light_rail", "monorail"]), "polyline")],
    thematic: ["railways", "transport-hubs"],
  },
  {
    key: "road", singular: "major road", plural: "major roads", mapType: "transport", measure: "length",
    keywords: ["highways", "highway", "expressways", "expressway", "lebuhraya", "major roads", "main roads", "trunk roads",
      "roads", "road"],
    sources: [src(LAYERS.roads, inList(["motorway", "trunk", "primary"]), "polyline")],
    thematic: ["roads-major", "roads-secondary"],
  },
  {
    key: "town", singular: "city or town", plural: "cities and towns", mapType: "administrative", measure: "population",
    keywords: ["cities", "city", "towns", "town", "bandar", "urban areas", "urban centres"],
    sources: [src(LAYERS.places, inList(["city", "town", "national_capital"]))],
    thematic: ["places-major", "adm-states", "adm-districts"],
  },
  {
    key: "village", singular: "village or suburb", plural: "villages and suburbs", mapType: "administrative",
    keywords: ["villages", "village", "kampung", "kampungs", "suburbs", "suburb", "hamlets", "localities"],
    sources: [src(LAYERS.places, inList(["village", "suburb", "hamlet", "locality"]))],
    thematic: ["places-local", "places-major", "adm-districts"],
  },
  {
    key: "district", singular: "district", plural: "districts", mapType: "administrative", measure: "area", pluralOnly: true,
    keywords: ["districts", "daerah"],
    sources: [src(LAYERS.admin, inList(["admin_level5", "admin_level6"]), "polygon")],
    thematic: ["adm-districts", "adm-states", "places-major"],
  },
  {
    key: "mukim", singular: "mukim", plural: "mukims", mapType: "administrative", measure: "area", pluralOnly: true,
    keywords: ["mukims", "subdistricts", "sub-districts"],
    sources: [src(LAYERS.admin, inList(["admin_level7", "admin_level8"]), "polygon")],
    thematic: ["adm-mukim", "adm-districts"],
  },
];

export const FEATURE_KIND_INDEX = Object.fromEntries(FEATURE_KINDS.map((kind) => [kind.key, kind]));

const STATE_ALIASES = {
  penang: "Pulau Pinang",
  "pulau pinang": "Pulau Pinang",
  malacca: "Melaka",
  johore: "Johor",
  trengganu: "Terengganu",
  "negri sembilan": "Negeri Sembilan",
  n9: "Negeri Sembilan",
  "federal territory of kuala lumpur": "Kuala Lumpur",
  "wilayah persekutuan kuala lumpur": "Kuala Lumpur",
  "federal territory of putrajaya": "Putrajaya",
  "federal territory of labuan": "Labuan",
  // Landmarks whose official name uses the short form.
  "kuala lumpur sentral": "KL Sentral",
  "kuala lumpur tower": "KL Tower",
};

// adminareas_area also contains Brunei districts at admin_level4; exclude them.
const NON_MALAYSIAN_AREAS = ["Brunei-Muara", "Belait", "Tutong", "Temburong"];
const NON_MALAYSIAN_PLACES = /^(singapore|singapura|brunei|bandar seri begawan|thailand|hat yai|indonesia|batam|philippines)$/i;
export const isNonMalaysianPlaceName = (text) => NON_MALAYSIAN_PLACES.test(String(text || "").trim());
// Sabah has no admin_level4 polygon in the AFED service. Use a coarse,
// clearly-labelled envelope rather than pretending to have a boundary.
const APPROXIMATE_AREAS = {
  sabah: { name: "Sabah", rings: [[[115.15, 4.0], [115.15, 7.45], [119.35, 7.45], [119.35, 4.0], [115.15, 4.0]]] },
};

export const MALAYSIA_BOUNDS = [99.6, 0.8, 119.4, 7.5];

// ---------------------------------------------------------------------------
// REST client with an in-memory cache.
// ---------------------------------------------------------------------------
let fetchImpl = (...args) => fetch(...args);
const cache = new Map();
const CACHE_TTL_MS = 15 * 60 * 1000;
const CACHE_MAX = 400;

export function setFetchImplementation(fn) {
  fetchImpl = fn;
  cache.clear();
}

export class AfedServiceError extends Error {
  constructor(message, cause) {
    super(message);
    this.name = "AfedServiceError";
    this.cause = cause;
  }
}

async function postQuery(serviceUrl, layerId, params, { timeoutMs = 25000 } = {}) {
  const body = new URLSearchParams({ f: "json", outSR: "4326", ...params });
  const url = `${serviceUrl}/${layerId}/query`;
  const key = `${url}?${body}`;
  const hit = cache.get(key);
  if (hit && hit.expires > Date.now()) return hit.value;

  let json;
  try {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    json = await response.json();
  } catch (error) {
    throw new AfedServiceError(`AFED service request failed (${LAYER_NAMES[layerId] || layerId}): ${error.message}`, error);
  }
  if (json.error) {
    throw new AfedServiceError(`AFED service rejected the query (${LAYER_NAMES[layerId] || layerId}): ${json.error.message}`);
  }
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
  cache.set(key, { value: json, expires: Date.now() + CACHE_TTL_MS });
  return json;
}

const sqlText = (value) => String(value).replace(/'/g, "''");

function geometryParams(filter) {
  if (!filter) return {};
  if (filter.type === "polygon") {
    return {
      geometry: JSON.stringify({ rings: filter.rings, spatialReference: { wkid: 4326 } }),
      geometryType: "esriGeometryPolygon",
      inSR: "4326",
      spatialRel: "esriSpatialRelIntersects",
    };
  }
  if (filter.type === "polyline") {
    return {
      geometry: JSON.stringify({ paths: filter.paths, spatialReference: { wkid: 4326 } }),
      geometryType: "esriGeometryPolyline",
      inSR: "4326",
      spatialRel: "esriSpatialRelIntersects",
    };
  }
  if (filter.type === "envelope") {
    const [xmin, ymin, xmax, ymax] = filter.bounds;
    return {
      geometry: JSON.stringify({ xmin, ymin, xmax, ymax, spatialReference: { wkid: 4326 } }),
      geometryType: "esriGeometryEnvelope",
      inSR: "4326",
      spatialRel: "esriSpatialRelIntersects",
    };
  }
  if (filter.type === "point") {
    return {
      geometry: `${filter.point[0]},${filter.point[1]}`,
      geometryType: "esriGeometryPoint",
      inSR: "4326",
      spatialRel: "esriSpatialRelIntersects",
      ...(filter.distance ? { distance: String(Math.round(filter.distance)), units: "esriSRUnit_Meter" } : {}),
    };
  }
  return {};
}

function generalisationFor(geometry) {
  if (geometry === "polyline") return "0.0005"; // ~50 m, keeps lengths realistic
  if (geometry === "polygon") return "0.0005";
  return undefined;
}

// Query one layer. Returns { features, exceeded }.
export async function queryLayer(source, filter, { outFields = "name,fclass,osm_id", returnGeometry = true, serviceUrl = OSM_URL } = {}) {
  const offset = generalisationFor(source.geometry);
  const json = await postQuery(serviceUrl, source.layer, {
    where: source.where,
    outFields,
    returnGeometry: String(returnGeometry),
    ...(returnGeometry && offset ? { maxAllowableOffset: offset } : {}),
    ...geometryParams(filter),
  });
  return { features: json.features || [], exceeded: Boolean(json.exceededTransferLimit) };
}

export async function countLayer(source, filter, { serviceUrl = OSM_URL } = {}) {
  const json = await postQuery(serviceUrl, source.layer, {
    where: source.where,
    returnCountOnly: "true",
    ...geometryParams(filter),
  });
  return Number(json.count) || 0;
}

// ---------------------------------------------------------------------------
// Feature normalisation
// ---------------------------------------------------------------------------
function featurePoint(feature, geometryType) {
  const geometry = feature.geometry || {};
  if (geometryType === "point") return Number.isFinite(geometry.x) ? [geometry.x, geometry.y] : null;
  if (geometryType === "polyline") return pathsAnchor(geometry.paths);
  if (geometryType === "polygon") return ringsLabelPoint(geometry.rings);
  return null;
}

// Some OSM names are bilingual (Jawi / Latin, e.g. "... / Gua Musang"); keep the Latin part.
export function cleanName(value) {
  const name = String(value || "").trim();
  if (!name) return "";
  if (name.includes(" / ")) return name.split(" / ").find((part) => /[A-Za-z]/.test(part))?.trim() || name;
  return name;
}

function normaliseFeatures(rawFeatures, source, kind) {
  return rawFeatures
    .map((feature) => {
      const attributes = feature.attributes || {};
      const point = featurePoint(feature, source.geometry);
      return {
        name: cleanName(attributes.name),
        fclass: attributes.fclass || "",
        osmId: attributes.osm_id || "",
        population: Number(attributes.population) || undefined,
        kindKey: kind.key,
        layer: LAYER_NAMES[source.layer],
        geometryType: source.geometry,
        point,
        paths: source.geometry === "polyline" ? feature.geometry?.paths : undefined,
        rings: source.geometry === "polygon" ? feature.geometry?.rings : undefined,
      };
    })
    .filter((item) => item.point);
}

// Merge line segments that share a name (OSM splits rivers/roads into many ways).
function groupLines(items, areaRings) {
  const groups = new Map();
  for (const item of items) {
    if (!item.name) continue;
    const group = groups.get(item.name) || { ...item, paths: [], segments: 0 };
    group.paths.push(...(item.paths || []));
    group.segments += 1;
    groups.set(item.name, group);
  }
  return [...groups.values()].map((group) => {
    let anchor = pathsAnchor(group.paths);
    if (areaRings && anchor && !pointInRings(anchor, areaRings)) {
      // Prefer a label position inside the queried area.
      const inside = group.paths.flat().find((vertex) => pointInRings(vertex, areaRings));
      if (inside) anchor = inside;
    }
    return { ...group, point: anchor, lengthM: pathsLengthMeters(group.paths) };
  });
}

function dedupeNamed(items) {
  const seen = new Map();
  for (const item of items) {
    if (!item.name) continue;
    const key = item.name.toLowerCase();
    const previous = seen.get(key);
    if (!previous || (previous.point && item.point && haversineMeters(previous.point, item.point) > 1500)) {
      seen.set(previous ? `${key}@${item.point.join(",")}` : key, item);
    } else if ((item.areaM2 || 0) > (previous.areaM2 || 0)) {
      seen.set(key, item);
    }
  }
  return [...seen.values()];
}

// Fetch features of a kind inside a filter and normalise them.
export async function fetchKindFeatures(kind, filter, { areaRings } = {}) {
  const results = await Promise.all(
    kind.sources.map(async (source) => {
      const outFields = source.layer === LAYERS.places ? "name,fclass,osm_id,population" : "name,fclass,osm_id";
      const { features, exceeded } = await queryLayer(source, filter, { outFields });
      return { source, items: normaliseFeatures(features, source, kind), exceeded, raw: features.length };
    }),
  );
  let items = [];
  for (const { source, items: sourceItems } of results) {
    if (source.geometry === "polyline") items.push(...groupLines(sourceItems, areaRings));
    else if (source.geometry === "polygon") {
      items.push(...sourceItems.map((item) => ({ ...item, areaM2: ringsAreaSqMeters(item.rings) })));
    } else items.push(...sourceItems);
  }
  // Polygons returned by "intersects" may only touch the area; keep those whose
  // label point is inside (true containment for areas such as districts).
  if (areaRings) items = items.filter((item) => item.geometryType === "polyline" || pointInRings(item.point, areaRings));
  const unnamed = items.filter((item) => !item.name).length;
  return {
    items: dedupeNamed(items),
    unnamed,
    exceeded: results.some((result) => result.exceeded),
    rawCount: results.reduce((sum, result) => sum + result.raw, 0),
  };
}

export async function countKind(kind, filter) {
  const counts = await Promise.all(kind.sources.map((source) => countLayer(source, filter)));
  return counts.reduce((sum, value) => sum + value, 0);
}

// Nearest reference feature for each item (FR8-01 / FR8-02 proximity).
// Every feature point of a kind (named or not), for counting per area.
// A facility mapped both as a point and as a site outline counts once.
export async function fetchKindPoints(kind, filter) {
  const results = await Promise.all(
    kind.sources.map(async (source) => {
      const { features, exceeded } = await queryLayer(source, filter, { outFields: "osm_id" });
      return { source, features, exceeded };
    }),
  );
  const outlines = results
    .filter((result) => result.source.geometry === "polygon")
    .flatMap((result) => result.features.map((feature) => feature.geometry?.rings).filter(Boolean));
  const points = [];
  for (const { source, features } of results) {
    for (const feature of features) {
      const point = featurePoint(feature, source.geometry);
      if (!point) continue;
      if (source.geometry === "point" && outlines.some((rings) => pointInRings(point, rings))) continue;
      points.push(point);
    }
  }
  return { points, exceeded: results.some((result) => result.exceeded) };
}

// Districts (or states) for area comparisons. The admin layer mixes in Brunei
// mukims and Singapore regions, and Sabah/Sarawak only have divisions
// ("Bahagian", admin_level5) in places without admin_level6 districts.
// Brunei mukims, Singapore regions and Philippine municipalities near Sabah.
const NON_MALAYSIAN_NAME = /\bregion$|\bmukim\b|disputed|^(sibutu|turtle islands|sitangkai|mapun|cagayan de tawi-tawi|taganak)$/i;
export async function fetchComparisonAreas(level, areaRings) {
  const where = level === "state"
    ? "fclass = 'admin_level4'"
    : "fclass IN ('admin_level5','admin_level6')";
  const json = await postQuery(OSM_URL, LAYERS.admin, {
    where,
    outFields: "name,fclass,osm_id",
    returnGeometry: "true",
    maxAllowableOffset: level === "state" ? "0.01" : "0.003",
    ...geometryParams(areaRings ? { type: "polygon", rings: areaRings } : null),
  });
  let areas = [];
  for (const feature of json.features || []) {
    const { name, fclass, osm_id: osmId } = feature.attributes;
    const rings = feature.geometry?.rings;
    if (!rings?.length || !name || NON_MALAYSIAN_AREAS.includes(name) || NON_MALAYSIAN_NAME.test(name)) continue;
    const point = ringsLabelPoint(rings);
    if (await isOutsideMalaysia(point)) continue;
    if (areaRings && !pointInRings(point, areaRings)) continue;
    areas.push({ name: cleanName(name), fclass, osmId, rings, point, areaM2: ringsAreaSqMeters(rings) });
  }
  if (level !== "state") {
    // The service also holds Singapore planning areas and Thai districts:
    // keep only areas whose label point lies inside a Malaysian state.
    const stateRings = await getMalaysianStateRings();
    if (stateRings.length) areas = areas.filter((area) => pointInRings(area.point, stateRings));
    const districts = areas.filter((area) => area.fclass === "admin_level6");
    const divisions = areas.filter((area) => area.fclass === "admin_level5" &&
      !districts.some((district) => pointInRings(district.point, area.rings)));
    areas = [...districts, ...divisions];
  } else if (!areaRings) {
    areas.push({ ...APPROXIMATE_AREAS.sabah, fclass: "approximate", point: ringsLabelPoint(APPROXIMATE_AREAS.sabah.rings), areaM2: ringsAreaSqMeters(APPROXIMATE_AREAS.sabah.rings), approximate: true });
  }
  return areas;
}

let stateRingsPromise = null;
function getMalaysianStateRings() {
  stateRingsPromise ||= fetchComparisonAreas("state", null)
    .then((states) => states.flatMap((state) => state.rings))
    .catch(() => {
      stateRingsPromise = null;
      return [];
    });
  return stateRingsPromise;
}

export function attachNearest(items, references) {
  return items.map((item) => {
    let best = null;
    for (const reference of references) {
      const distance = item.paths?.length
        ? pointToPathsMeters(reference.point, item.paths)
        : haversineMeters(item.point, reference.point);
      if (!best || distance < best.distanceM) best = { name: reference.name || "unnamed", point: reference.point, distanceM: distance };
    }
    return { ...item, nearest: best };
  });
}

export function distanceFrom(item, point) {
  return item.paths?.length ? pointToPathsMeters(point, item.paths) : haversineMeters(item.point, point);
}

export function boundsForItems(items, paddingMeters = 0) {
  const points = items.map((item) => item.point).filter(Boolean);
  if (!points.length) return null;
  return expandBounds(boundsOf(points), paddingMeters);
}

// ---------------------------------------------------------------------------
// Place resolution (FR5-04): admin areas, OSM places, landmarks, Gazetteer.
// ---------------------------------------------------------------------------
const ADMIN_LEVELS = {
  admin_level4: { level: "state", rank: 1, offset: "0.001" },
  admin_level5: { level: "district", rank: 2, offset: "0.0005" },
  admin_level6: { level: "district", rank: 2, offset: "0.0005" },
  admin_level7: { level: "local_area", rank: 3, offset: "0.0005" },
  admin_level8: { level: "local_area", rank: 3, offset: "0.0005" },
  admin_level10: { level: "local_area", rank: 4, offset: "0.0005" },
};
const PLACE_RANK = { national_capital: 0, city: 1, town: 2, suburb: 3, village: 4, hamlet: 5, locality: 6, island: 6 };
const POINT_FALLBACK_RADIUS = { national_capital: 15000, city: 12000, town: 6000, suburb: 3000, village: 3000, landmark: 2000, gazetteer: 3000 };

export function canonicalPlaceText(text) {
  const cleaned = String(text || "")
    .replace(/\b(state|negeri(?!\s+sembilan)|district|daerah|area|city|town|region|federal territory|wilayah persekutuan)\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  return STATE_ALIASES[cleaned.toLowerCase()] || cleaned;
}

function levelHint(text) {
  if (/\b(state|negeri)\b/i.test(text)) return "state";
  if (/\b(district|daerah)\b/i.test(text)) return "district";
  if (/\b(city|town|bandar)\b/i.test(text)) return "city";
  return "";
}

// The service extent includes Brunei (its districts and mukims share the admin
// layer, and its towns appear in the OSM places/POI layers). Filter them out.
let bruneiRingsPromise = null;
function getBruneiRings() {
  bruneiRingsPromise ||= postQuery(OSM_URL, LAYERS.admin, {
    where: `fclass = 'admin_level4' AND name IN (${NON_MALAYSIAN_AREAS.map((name) => `'${name}'`).join(",")})`,
    outFields: "name",
    returnGeometry: "true",
    maxAllowableOffset: "0.002",
  })
    .then((json) => (json.features || []).flatMap((feature) => feature.geometry?.rings || []))
    .catch(() => {
      bruneiRingsPromise = null;
      return [];
    });
  return bruneiRingsPromise;
}

export async function isOutsideMalaysia(point) {
  const rings = await getBruneiRings();
  return Boolean(point && rings.length && pointInRings(point, rings));
}

async function findAdminAreas(name) {
  const json = await postQuery(OSM_URL, LAYERS.admin, {
    where: `UPPER(name) = '${sqlText(name.toUpperCase())}' AND fclass IN ('admin_level4','admin_level5','admin_level6','admin_level7','admin_level8','admin_level10')`,
    outFields: "name,fclass,osm_id",
    returnGeometry: "true",
    maxAllowableOffset: "0.01",
  });
  const areas = [];
  for (const feature of json.features || []) {
    const attributes = feature.attributes;
    if (NON_MALAYSIAN_AREAS.includes(attributes.name)) continue;
    if (await isOutsideMalaysia(ringsLabelPoint(feature.geometry?.rings))) continue;
    areas.push({ ...attributes, ...ADMIN_LEVELS[attributes.fclass] });
  }
  return areas.sort((a, b) => a.rank - b.rank);
}

export async function getAdminGeometry(osmId, fclass) {
  const json = await postQuery(OSM_URL, LAYERS.admin, {
    where: `osm_id = '${sqlText(osmId)}'`,
    outFields: "name,fclass",
    returnGeometry: "true",
    maxAllowableOffset: ADMIN_LEVELS[fclass]?.offset || "0.001",
  });
  return json.features?.[0]?.geometry?.rings || null;
}

async function findNamedPoints(name, { like = false } = {}) {
  const upper = sqlText(name.toUpperCase());
  const clause = (field) => (like ? `UPPER(${field}) LIKE '${upper}%'` : `UPPER(${field}) = '${upper}'`);
  const [places, pois, poiAreas, transport, gazetteer, protectedAreas, waterways, natural] = await Promise.allSettled([
    postQuery(OSM_URL, LAYERS.places, { where: clause("name"), outFields: "name,fclass,population", returnGeometry: "true" }),
    postQuery(OSM_URL, LAYERS.pois, { where: clause("name"), outFields: "name,fclass", returnGeometry: "true" }),
    postQuery(OSM_URL, LAYERS.pois_area, { where: clause("name"), outFields: "name,fclass", returnGeometry: "true", maxAllowableOffset: "0.0005" }),
    postQuery(OSM_URL, LAYERS.transport, { where: clause("name"), outFields: "name,fclass", returnGeometry: "true" }),
    postQuery(GAZETTEER_URL, 0, { where: clause("NAME"), outFields: "NAME,TYPE,DISTRICT,STATE,LATITUDE,LONGITUDE,SOURCE,PDF_PAGE", returnGeometry: "false" }),
    postQuery(OSM_URL, LAYERS.protected_areas, {
      where: like ? `UPPER(name) LIKE '${upper}%'` : `UPPER(name) = '${upper}' OR UPPER(name) LIKE '${upper} NATIONAL PARK%'`,
      outFields: "name,fclass",
      returnGeometry: "true",
      maxAllowableOffset: "0.002",
    }),
    postQuery(OSM_URL, LAYERS.waterways, { where: `(${clause("name")}) AND fclass IN ('river','canal')`, outFields: "name,fclass", returnGeometry: "true", maxAllowableOffset: "0.0005" }),
    postQuery(OSM_URL, LAYERS.natural, { where: `(${clause("name")}) AND fclass IN ('peak','volcano','cave_entrance','beach')`, outFields: "name,fclass", returnGeometry: "true" }),
  ]);
  const value = (result) => (result.status === "fulfilled" ? result.value.features || [] : []);
  const settled = [places, pois, poiAreas, transport, gazetteer, protectedAreas, waterways, natural];
  const failures = settled.filter((result) => result.status === "rejected");
  if (failures.length === settled.length) throw failures[0].reason;

  const candidates = [];
  for (const feature of value(places)) {
    const { name, fclass, population } = feature.attributes;
    candidates.push({ name, fclass, population, kind: fclass, rank: PLACE_RANK[fclass] ?? 6, point: [feature.geometry.x, feature.geometry.y], source: "AFED OSM places" });
  }
  for (const feature of [...value(pois), ...value(transport)]) {
    const { name, fclass } = feature.attributes;
    candidates.push({ name, fclass, kind: "landmark", rank: 7, point: [feature.geometry.x, feature.geometry.y], source: "AFED OSM points of interest" });
  }
  for (const feature of value(poiAreas)) {
    const { name, fclass } = feature.attributes;
    const point = ringsLabelPoint(feature.geometry?.rings);
    if (point) candidates.push({ name, fclass, kind: "landmark", rank: 7, point, source: "AFED OSM points of interest" });
  }
  // A named river is many OSM segments: group them and anchor on the whole line.
  const riverSegments = new Map();
  for (const feature of value(waterways)) {
    const name = feature.attributes.name;
    const group = riverSegments.get(name) || { name, fclass: feature.attributes.fclass, paths: [] };
    group.paths.push(...(feature.geometry?.paths || []));
    riverSegments.set(name, group);
  }
  for (const group of riverSegments.values()) {
    const point = pathsAnchor(group.paths);
    if (point) candidates.push({ ...group, kind: "river", rank: 3.5, point, lengthM: pathsLengthMeters(group.paths), source: "AFED OSM waterways" });
  }
  for (const feature of value(natural)) {
    const { name, fclass } = feature.attributes;
    candidates.push({ name, fclass, kind: fclass === "peak" || fclass === "volcano" ? "peak" : fclass, rank: 5.5, point: [feature.geometry.x, feature.geometry.y], source: "AFED OSM natural features" });
  }
  for (const feature of value(protectedAreas)) {
    const point = ringsLabelPoint(feature.geometry?.rings);
    if (point) candidates.push({ name: feature.attributes.name, fclass: feature.attributes.fclass, kind: "protected_area", rank: 1.5, point, rings: feature.geometry.rings, source: "AFED OSM protected areas" });
  }
  for (const feature of value(gazetteer)) {
    const attributes = feature.attributes;
    if (!Number.isFinite(attributes.LONGITUDE)) continue;
    candidates.push({
      name: attributes.NAME,
      fclass: attributes.TYPE,
      kind: "gazetteer",
      rank: /bandar/i.test(attributes.TYPE) ? 2.5 : 8,
      point: [attributes.LONGITUDE, attributes.LATITUDE],
      gazetteer: {
        type: attributes.TYPE,
        district: attributes.DISTRICT,
        state: attributes.STATE,
        source: attributes.SOURCE,
        page: attributes.PDF_PAGE,
      },
      source: "Malaysia Gazetteer 2022",
    });
  }
  return candidates.sort((a, b) => a.rank - b.rank || (b.population || 0) - (a.population || 0));
}

// Which state / district contains a point (for the place hierarchy).
export async function containingAdminAreas(point) {
  const json = await postQuery(OSM_URL, LAYERS.admin, {
    where: "fclass IN ('admin_level4','admin_level5','admin_level6')",
    outFields: "name,fclass",
    returnGeometry: "false",
    ...geometryParams({ type: "point", point }),
  });
  const areas = (json.features || []).map((feature) => feature.attributes).filter((a) => !NON_MALAYSIAN_AREAS.includes(a.name));
  return {
    state: cleanName(areas.find((area) => area.fclass === "admin_level4")?.name),
    district: cleanName(areas.find((area) => area.fclass !== "admin_level4")?.name),
  };
}

// Resolve free text such as "Pahang", "Kuantan district", "KLCC" into a place.
export async function resolvePlace(text) {
  const hint = levelHint(text);
  const name = canonicalPlaceText(text);
  if (!name) return null;
  // Neighbouring countries appear in the OSM extract but are outside the atlas.
  if (NON_MALAYSIAN_PLACES.test(name)) return null;
  if (/^malaysia$/i.test(name)) {
    return { name: "Malaysia", level: "country", point: [101.9758, 4.2105], bounds: MALAYSIA_BOUNDS, source: "Country extent", candidates: [] };
  }

  const approximate = APPROXIMATE_AREAS[name.toLowerCase()];
  const malaysianOnly = async (candidates) => {
    const keep = await Promise.all(candidates.map(async (candidate) => !(await isOutsideMalaysia(candidate.point))));
    return candidates.filter((_, index) => keep[index]);
  };
  const [adminAreas, exactPoints] = await Promise.all([findAdminAreas(name), findNamedPoints(name).then(malaysianOnly)]);
  let points = exactPoints;
  if (!adminAreas.length && !points.length && name.length >= 4) points = await malaysianOnly(await findNamedPoints(name, { like: true }));
  if (!adminAreas.length && !points.length && !approximate) return null;

  let admin = adminAreas[0];
  if (hint === "state") admin = adminAreas.find((area) => area.level === "state") || admin;
  if (hint === "district") admin = adminAreas.find((area) => area.level === "district") || admin;
  const settlement = points.some((p) => ["city", "town", "national_capital"].includes(p.kind));
  // A same-named town is a better answer than a small local administrative area.
  if (settlement && (hint === "city" || admin?.level === "local_area")) admin = null;

  let rings = null;
  if (admin) rings = await getAdminGeometry(admin.osm_id, admin.fclass);
  // Named protected areas (e.g. Taman Negara) behave like areas: boundary + containment.
  const namedArea = !admin && points[0]?.rings ? points[0] : null;
  if (namedArea) rings = namedArea.rings;
  if (!rings && approximate) rings = approximate.rings;
  // With a boundary, only trust a same-named settlement inside it (e.g. the
  // Gazetteer also has a "Pulau Pinang" in Johor); otherwise use the area's
  // own label point.
  const bestPoint = namedArea
    ? namedArea
    : rings
      ? points.find((candidate) => candidate.kind in PLACE_RANK && pointInRings(candidate.point, rings))
      : points[0];

  const point = bestPoint?.point || (rings ? ringsLabelPoint(rings) : null);
  const paths = !admin && bestPoint?.paths ? bestPoint.paths : null;
  if (!point) return null;
  const level = admin?.level || (approximate ? "state" : bestPoint?.kind);
  return {
    name: admin?.name || approximate?.name || bestPoint.name,
    level,
    adminClass: admin?.fclass,
    rings,
    paths,
    lengthM: paths ? bestPoint.lengthM : undefined,
    approximateBoundary: Boolean(approximate && !admin),
    point,
    pointSource: bestPoint ? `${bestPoint.name} (${bestPoint.fclass || bestPoint.kind}, ${bestPoint.source})` : "area label point",
    fallbackRadius: POINT_FALLBACK_RADIUS[bestPoint?.kind] || 5000,
    gazetteer: (bestPoint?.gazetteer
      ? bestPoint
      : points.find((candidate) => candidate.gazetteer && bestPoint && haversineMeters(candidate.point, bestPoint.point) < 3000))?.gazetteer,
    source: admin ? "AFED OSM administrative areas" : approximate ? "Approximate state envelope" : bestPoint.source,
    candidates: points.slice(0, 5).map((candidate) => ({ name: candidate.name, type: candidate.fclass || candidate.kind, source: candidate.source })),
  };
}
