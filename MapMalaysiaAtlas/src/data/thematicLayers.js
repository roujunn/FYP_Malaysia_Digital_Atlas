// Module 6: Thematic Mapping Knowledge System.
//
// Each entry is rendered by the ArcGIS server as a dynamic MapImageLayer
// sublayer (the AFED services report supportsDynamicLayers = true but do NOT
// support pagination, so client-side FeatureLayers would be capped at 2,000
// features per request). Every `where` value below uses fclass/TYPE values
// observed in the live services; layer IDs were read from the service catalog.

import { createAtlasDetailsContent } from "./atlasDetailsPopup.js";

export const OSM_SERVICE_URL =
  "https://gis.afedholdings.com/server/rest/services/OSM/MapServer";
export const GAZETTEER_SERVICE_URL =
  "https://gis.afedholdings.com/server/rest/services/raja/Malaysia_Gazetteer_2022/MapServer";

// Live layer IDs of the AFED OSM MapServer (GET /MapServer?f=json).
export const OSM_LAYERS = {
  transport: 1,
  traffic: 2,
  pois: 3,
  pofw: 4,
  places: 5,
  natural: 6,
  waterways: 7,
  roads: 8,
  railways: 9,
  buildings_area: 10,
  water_area: 11,
  transport_area: 12,
  traffic_area: 13,
  protected_areas_area: 14,
  pois_area: 15,
  pofw_area: 16,
  places_area: 17,
  natural_area: 18,
  landuse_area: 19,
  adminareas_area: 20,
};

// ---------- symbol helpers (ArcGIS JS autocast objects) ----------
const fill = (color, outlineColor, outlineWidth = 0.75, style = "solid") => ({
  type: "simple-fill",
  style,
  color,
  outline: { type: "simple-line", color: outlineColor, width: outlineWidth },
});
const line = (color, width = 1.5, style = "solid") => ({
  type: "simple-line",
  color,
  width,
  style,
});
const point = (color, size = 7, style = "circle", outline = "#ffffff") => ({
  type: "simple-marker",
  style,
  color,
  size,
  outline: { color: outline, width: 1 },
});

const simple = (symbol, label) => ({ type: "simple", symbol, label });

const hexRgb = (hex) => [1, 3, 5].map((start) => parseInt(hex.slice(start, start + 2), 16));

// Choropleth of a district indicator served by the atlas API (/api/area-profiles).
// The last class is open-ended ("9,000 and above").
function areaIndicatorLayer({ key, title, field, unit, breaks, colors, format, defaultOn }) {
  return {
    key,
    title,
    categories: ["socioeconomic"],
    service: "atlas-profiles",
    level: "district",
    geometry: "polygon",
    field,
    defaultOn,
    renderer: {
      type: "class-breaks",
      field,
      legendOptions: { title: `${title} (${unit})` },
      defaultSymbol: fill([200, 200, 200, 0.35], "#9ca3af", 0.4, "backward-diagonal"),
      defaultLabel: "No data",
      classBreakInfos: breaks.map(([min, max], index) => ({
        minValue: min,
        maxValue: max,
        label: index === breaks.length - 1 ? `${format(min, max).split("–")[0]} and above` : format(min, max),
        symbol: fill([...hexRgb(colors[index]), 0.75], "#ffffff", 0.5),
      })),
    },
    popup: {
      title: "{name}, {state}",
      content: [
        {
          type: "fields",
          fieldInfos: [
            { fieldName: "population", label: "Population", format: { digitSeparator: true, places: 0 } },
            { fieldName: "population_year", label: "Population year" },
            { fieldName: "density", label: "People per km²", format: { digitSeparator: true, places: 1 } },
            { fieldName: "income_median", label: "Median household income (RM/month)", format: { digitSeparator: true, places: 0 } },
            { fieldName: "income_mean", label: "Mean household income (RM/month)", format: { digitSeparator: true, places: 0 } },
            { fieldName: "poverty_rate", label: "Poverty rate (%)" },
            { fieldName: "gini", label: "Gini coefficient" },
            { fieldName: "income_year", label: "Income survey year" },
            { fieldName: "source", label: "Source" },
          ],
        },
      ],
    },
  };
}

// Build a unique-value renderer from { classLabel: { symbol, values[] } }.
// uniqueValueGroups gives one legend row per class instead of one per value.
function grouped(field, groups) {
  return {
    type: "unique-value",
    field,
    uniqueValueGroups: [
      {
        classes: Object.entries(groups).map(([label, { symbol, values }]) => ({
          label,
          symbol,
          values: values.map((value) => ({ value })),
        })),
      },
    ],
  };
}

const inList = (values) => `fclass IN (${values.map((v) => `'${v}'`).join(", ")})`;
const allValues = (groups) => Object.values(groups).flatMap((g) => g.values);

const nameLabel = (color, { minScale = 0, field = "name", size = 9, weight = "normal" } = {}) => ({
  labelExpression: `[${field}]`,
  minScale,
  symbol: {
    type: "text",
    color,
    haloColor: "#ffffff",
    haloSize: 1.25,
    font: { family: "Arial", size, weight },
  },
});

const osmPopup = (title) => ({
  title: `${title}: {name}`,
  // Atlas details (type, area, hours, website...) first; raw OSM fields last.
  content: [
    createAtlasDetailsContent(),
    {
      type: "fields",
      fieldInfos: [
        { fieldName: "name", label: "Name" },
        { fieldName: "fclass", label: "OSM class" },
        { fieldName: "osm_id", label: "OSM ID" },
      ],
    },
  ],
});

const gazetteerPopup = {
  title: "{NAME}",
  content: [
    {
      type: "fields",
      fieldInfos: [
        { fieldName: "TYPE", label: "Gazetteer type" },
        { fieldName: "DISTRICT", label: "District" },
        { fieldName: "STATE", label: "State" },
        { fieldName: "LATITUDE", label: "Latitude" },
        { fieldName: "LONGITUDE", label: "Longitude" },
        { fieldName: "SOURCE", label: "Source document" },
      ],
    },
  ],
};

// ---------- reusable value groups ----------
const MAJOR_ROADS = {
  Motorway: { symbol: line("#e8590c", 3), values: ["motorway", "motorway_link"] },
  Trunk: { symbol: line("#f08c00", 2.5), values: ["trunk", "trunk_link"] },
  Primary: { symbol: line("#f59f00", 2), values: ["primary", "primary_link"] },
};
const MINOR_ROADS = {
  Secondary: { symbol: line("#fab005", 1.5), values: ["secondary", "secondary_link"] },
  Tertiary: { symbol: line("#adb5bd", 1.25), values: ["tertiary", "tertiary_link"] },
};
const LOCAL_ROADS = {
  "Local road": {
    symbol: line("#ced4da", 0.75),
    values: ["residential", "unclassified", "service", "living_street", "pedestrian", "track", "road"],
  },
};
const RAIL = {
  "Mainline rail": { symbol: line("#495057", 2, "dash"), values: ["rail", "narrow_gauge"] },
  "Urban rail (LRT/MRT/Monorail)": {
    symbol: line("#7048e8", 2.25),
    values: ["subway", "light_rail", "monorail", "tram", "funicular"],
  },
};
const TRANSPORT_HUBS = {
  Airport: { symbol: point("#1c7ed6", 11, "square"), values: ["airport", "airfield"] },
  "Rail station": { symbol: point("#7048e8", 8, "circle"), values: ["railway_station", "railway_halt"] },
  "Bus station": { symbol: point("#2f9e44", 8, "diamond"), values: ["bus_station"] },
  "Ferry terminal": { symbol: point("#1098ad", 9, "triangle"), values: ["ferry_terminal"] },
};
const WATERWAYS = {
  River: { symbol: line("#1c7ed6", 1.75), values: ["river"] },
  Canal: { symbol: line("#339af0", 1.25), values: ["canal"] },
};
const STREAMS = {
  "Stream / drain": { symbol: line("#74c0fc", 0.75), values: ["stream", "drain"] },
};
const NATURAL_POINTS = {
  Peak: { symbol: point("#862e9c", 9, "triangle"), values: ["peak", "volcano"] },
  "Cave entrance": { symbol: point("#5c3d2e", 7, "square"), values: ["cave_entrance"] },
  "Beach / cliff / spring": { symbol: point("#e67700", 7, "circle"), values: ["beach", "cliff", "spring"] },
};
const LANDCOVER = {
  Forest: { symbol: fill([47, 158, 68, 0.35], [47, 158, 68, 0.6], 0.5), values: ["forest"] },
  "Scrub / heath": { symbol: fill([130, 201, 30, 0.3], [130, 201, 30, 0.5], 0.5), values: ["scrub", "heath"] },
  "Grass / meadow": { symbol: fill([192, 235, 117, 0.3], [148, 216, 45, 0.5], 0.5), values: ["grass", "meadow"] },
};
const TOURISM_POINTS = {
  Attraction: { symbol: point("#e64980", 9, "diamond"), values: ["attraction", "theme_park", "zoo"] },
  "Museum / heritage": {
    symbol: point("#ae3ec9", 8, "square"),
    values: ["museum", "monument", "memorial", "castle", "ruins", "archaeological", "fort", "wayside_shrine"],
  },
  "Viewpoint / nature spot": { symbol: point("#0ca678", 8, "triangle"), values: ["viewpoint", "picnic_site", "camp_site"] },
  "Visitor information": { symbol: point("#1971c2", 7, "circle"), values: ["tourist_info"] },
  "Arts / theatre": { symbol: point("#f76707", 7, "circle"), values: ["arts_centre", "theatre", "artwork"] },
};
const ACCOMMODATION = {
  Accommodation: {
    symbol: point("#5f3dc4", 7, "square"),
    values: ["hotel", "hostel", "guesthouse", "motel", "chalet", "caravan_site", "alpine_hut"],
  },
};
const TOURISM_AREAS = {
  "Attraction area": {
    symbol: fill([230, 73, 128, 0.25], [230, 73, 128, 0.8], 1),
    values: ["attraction", "theme_park", "zoo", "museum", "castle", "monument"],
  },
  "Park / golf / campsite": {
    symbol: fill([12, 166, 120, 0.2], [12, 166, 120, 0.7], 0.75),
    values: ["park", "golf_course", "camp_site"],
  },
};
const FOOD = {
  "Food & drink": {
    symbol: point("#f59f00", 6, "circle"),
    values: ["restaurant", "cafe", "fast_food", "food_court", "pub", "bar", "bakery"],
  },
};
const SOCIAL_SERVICES = {
  Education: { symbol: point("#1971c2", 8, "square"), values: ["school", "college", "university", "kindergarten", "library"] },
  Health: { symbol: point("#e03131", 8, "cross", "#e03131"), values: ["hospital", "clinic", "doctors", "dentist", "pharmacy", "nursing_home"] },
  "Commerce & finance": {
    symbol: point("#f08c00", 7, "diamond"),
    values: ["bank", "atm", "marketplace", "mall", "supermarket", "department_store"],
  },
  "Community & public safety": {
    symbol: point("#2f9e44", 7, "circle"),
    values: ["community_centre", "police", "fire_station", "post_office", "town_hall"],
  },
};
const SOCIAL_AREAS = {
  "Education area": { symbol: fill([25, 113, 194, 0.25], [25, 113, 194, 0.8], 0.75), values: ["school", "college", "university", "kindergarten"] },
  "Health area": { symbol: fill([224, 49, 49, 0.25], [224, 49, 49, 0.8], 0.75), values: ["hospital", "clinic"] },
  "Commercial area": { symbol: fill([240, 140, 0, 0.25], [240, 140, 0, 0.8], 0.75), values: ["mall", "marketplace", "supermarket", "department_store"] },
};
const LANDUSE = {
  Residential: { symbol: fill([255, 212, 59, 0.25], [250, 176, 5, 0.4], 0.25), values: ["residential"] },
  "Commercial / retail": { symbol: fill([255, 135, 135, 0.3], [250, 82, 82, 0.4], 0.25), values: ["commercial", "retail"] },
  Industrial: { symbol: fill([177, 151, 252, 0.3], [132, 94, 247, 0.45], 0.25), values: ["industrial", "quarry"] },
  "Agriculture / orchard": { symbol: fill([169, 227, 75, 0.3], [116, 184, 22, 0.4], 0.25), values: ["farmland", "orchard", "farmyard", "allotments"] },
};
const WORSHIP_FIELD_GROUPS = {
  Mosque: { symbol: point("#2b8a3e", 7, "circle"), values: ["muslim", "muslim_sunni", "muslim_shia"] },
  Church: {
    symbol: point("#1864ab", 7, "circle"),
    values: [
      "christian", "christian_catholic", "christian_methodist", "christian_evangelical",
      "christian_lutheran", "christian_anglican", "christian_protestant", "christian_orthodox", "christian_baptist",
    ],
  },
  "Buddhist / Taoist temple": { symbol: point("#e8590c", 7, "circle"), values: ["buddhist", "taoist"] },
  "Hindu temple": { symbol: point("#c2255c", 7, "circle"), values: ["hindu"] },
  Gurdwara: { symbol: point("#f59f00", 7, "circle"), values: ["sikh"] },
};
const CIVIC = {
  "Government & civic": {
    symbol: point("#7048e8", 8, "square"),
    values: ["town_hall", "courthouse", "embassy", "consulate", "public_building", "prison", "police", "fire_station"],
  },
};
const MAJOR_PLACES = {
  "National capital": { symbol: point("#c92a2a", 12, "diamond"), values: ["national_capital"] },
  City: { symbol: point("#212529", 9, "circle"), values: ["city"] },
  Town: { symbol: point("#495057", 6, "circle"), values: ["town"] },
};
const LOCAL_PLACES = {
  "Village / suburb": { symbol: point("#868e96", 4, "circle"), values: ["village", "suburb", "hamlet", "locality"] },
};

// ---------- the catalogue ----------
// geometry decides drawing order: polygons below lines below points.
export const THEMATIC_LAYERS = [
  // ===== Administrative =====
  {
    key: "adm-states",
    title: "State boundaries",
    categories: ["administrative", "political"],
    service: "osm",
    layerId: OSM_LAYERS.adminareas_area,
    geometry: "polygon",
    where: "fclass = 'admin_level4'",
    renderer: simple(fill([0, 0, 0, 0], "#1c3faa", 2), "State (admin level 4)"),
    labels: [nameLabel("#1c3faa", { size: 11, weight: "bold" })],
    popup: osmPopup("State"),
  },
  {
    key: "adm-districts",
    title: "District boundaries",
    categories: ["administrative"],
    service: "osm",
    layerId: OSM_LAYERS.adminareas_area,
    geometry: "polygon",
    where: inList(["admin_level5", "admin_level6"]),
    renderer: simple(fill([0, 0, 0, 0], "#4c6ef5", 1.25, "solid"), "District (admin level 5-6)"),
    labels: [nameLabel("#364fc7", { minScale: 1500000 })],
    minScale: 6000000,
    popup: osmPopup("District"),
  },
  {
    key: "adm-mukim",
    title: "Mukim / local areas",
    categories: ["administrative"],
    service: "osm",
    layerId: OSM_LAYERS.adminareas_area,
    geometry: "polygon",
    where: inList(["admin_level7", "admin_level8", "admin_level10", "admin_level11"]),
    renderer: simple(
      { ...fill([0, 0, 0, 0], "#91a7ff", 0.75), outline: { type: "simple-line", color: "#91a7ff", width: 0.75, style: "dash" } },
      "Mukim / local area (admin level 7-11)",
    ),
    labels: [nameLabel("#5c7cfa", { minScale: 300000, size: 8 })],
    minScale: 1500000,
    defaultOn: false,
    popup: osmPopup("Local area"),
  },
  {
    key: "places-major",
    title: "Cities & towns",
    categories: ["administrative", "political", "transport", "tourism", "socioeconomic"],
    service: "osm",
    layerId: OSM_LAYERS.places,
    geometry: "point",
    where: inList(allValues(MAJOR_PLACES)),
    renderer: grouped("fclass", MAJOR_PLACES),
    labels: [nameLabel("#212529", { size: 10, weight: "bold" })],
    popup: osmPopup("Place"),
  },
  {
    key: "places-local",
    title: "Villages & suburbs",
    categories: ["administrative"],
    service: "osm",
    layerId: OSM_LAYERS.places,
    geometry: "point",
    where: inList(allValues(LOCAL_PLACES)),
    renderer: grouped("fclass", LOCAL_PLACES),
    labels: [nameLabel("#495057", { size: 8 })],
    minScale: 400000,
    popup: osmPopup("Place"),
  },
  {
    key: "gazetteer",
    title: "Malaysia Gazetteer 2022 (official names)",
    categories: ["administrative"],
    service: "gazetteer",
    layerId: 0,
    geometry: "point",
    where: "1=1",
    renderer: simple(point("#0b7285", 5, "circle"), "Gazetteer place name"),
    labels: [nameLabel("#0b7285", { field: "NAME", size: 8, minScale: 60000 })],
    minScale: 200000,
    defaultOn: false,
    popup: gazetteerPopup,
  },

  // ===== Political / governance =====
  {
    key: "pol-civic",
    title: "Government & civic buildings",
    categories: ["political"],
    service: "osm",
    layerId: OSM_LAYERS.pois,
    geometry: "point",
    where: inList(allValues(CIVIC)),
    renderer: grouped("fclass", CIVIC),
    labels: [nameLabel("#5f3dc4", { minScale: 150000, size: 8 })],
    minScale: 1500000,
    popup: osmPopup("Civic"),
  },
  {
    key: "pol-gazetteer-gov",
    title: "Government premises (Gazetteer)",
    categories: ["political"],
    service: "gazetteer",
    layerId: 0,
    geometry: "point",
    where: "TYPE LIKE '%Kerajaan%'",
    renderer: simple(point("#9c36b5", 6, "diamond"), "Government premises (Bangunan Kerajaan)"),
    labels: [nameLabel("#862e9c", { field: "NAME", size: 8, minScale: 100000 })],
    minScale: 1500000,
    popup: gazetteerPopup,
  },

  // ===== Transportation =====
  {
    key: "roads-major",
    title: "Highways & primary roads",
    categories: ["transport"],
    service: "osm",
    layerId: OSM_LAYERS.roads,
    geometry: "polyline",
    where: inList(allValues(MAJOR_ROADS)),
    renderer: grouped("fclass", MAJOR_ROADS),
    labels: [{ ...nameLabel("#a14e00", { minScale: 150000, size: 8 }), labelPlacement: "center-along" }],
    popup: osmPopup("Road"),
  },
  {
    key: "roads-secondary",
    title: "Secondary & tertiary roads",
    categories: ["transport"],
    service: "osm",
    layerId: OSM_LAYERS.roads,
    geometry: "polyline",
    where: inList(allValues(MINOR_ROADS)),
    renderer: grouped("fclass", MINOR_ROADS),
    minScale: 1000000,
    popup: osmPopup("Road"),
  },
  {
    key: "roads-local",
    title: "Local & residential roads",
    categories: ["transport"],
    service: "osm",
    layerId: OSM_LAYERS.roads,
    geometry: "polyline",
    where: inList(allValues(LOCAL_ROADS)),
    renderer: grouped("fclass", LOCAL_ROADS),
    minScale: 100000,
    popup: osmPopup("Road"),
  },
  {
    key: "railways",
    title: "Railways & urban rail",
    categories: ["transport"],
    service: "osm",
    layerId: OSM_LAYERS.railways,
    geometry: "polyline",
    where: inList(allValues(RAIL)),
    renderer: grouped("fclass", RAIL),
    popup: osmPopup("Railway"),
  },
  {
    key: "transport-hubs",
    title: "Airports, stations & terminals",
    categories: ["transport", "tourism"],
    service: "osm",
    layerId: OSM_LAYERS.transport,
    geometry: "point",
    where: inList(allValues(TRANSPORT_HUBS)),
    renderer: grouped("fclass", TRANSPORT_HUBS),
    labels: [nameLabel("#1864ab", { minScale: 100000, size: 8 })],
    popup: osmPopup("Transport"),
  },
  {
    key: "transport-areas",
    title: "Airport & station areas",
    categories: ["transport"],
    service: "osm",
    layerId: OSM_LAYERS.transport_area,
    geometry: "polygon",
    where: inList(["airport", "airfield", "apron", "railway_station", "bus_station", "ferry_terminal"]),
    renderer: simple(fill([28, 126, 214, 0.2], [28, 126, 214, 0.7], 0.75), "Transport facility area"),
    minScale: 1500000,
    popup: osmPopup("Transport area"),
  },
  {
    key: "bus-stops",
    title: "Bus stops",
    categories: ["transport"],
    service: "osm",
    layerId: OSM_LAYERS.transport,
    geometry: "point",
    where: "fclass = 'bus_stop'",
    renderer: simple(point("#40c057", 4, "circle"), "Bus stop"),
    minScale: 50000,
    defaultOn: false,
    popup: osmPopup("Bus stop"),
  },

  // ===== Physical =====
  {
    key: "landcover",
    title: "Forest & natural land cover",
    categories: ["physical"],
    service: "osm",
    layerId: OSM_LAYERS.landuse_area,
    geometry: "polygon",
    where: inList(allValues(LANDCOVER)),
    renderer: grouped("fclass", LANDCOVER),
    popup: osmPopup("Land cover"),
  },
  {
    key: "protected-areas",
    title: "National parks & reserves",
    categories: ["physical", "tourism"],
    service: "osm",
    layerId: OSM_LAYERS.protected_areas_area,
    geometry: "polygon",
    where: "1=1",
    renderer: simple(fill([43, 138, 62, 0.25], "#2b8a3e", 1.25, "backward-diagonal"), "Protected area"),
    labels: [nameLabel("#2b8a3e", { minScale: 2000000, size: 8 })],
    popup: osmPopup("Protected area"),
  },
  {
    key: "water-areas",
    title: "Lakes, reservoirs & wetlands",
    categories: ["physical"],
    service: "osm",
    layerId: OSM_LAYERS.water_area,
    geometry: "polygon",
    where: "1=1",
    renderer: simple(fill([116, 192, 252, 0.6], [28, 126, 214, 0.6], 0.5), "Water body"),
    labels: [nameLabel("#1864ab", { minScale: 250000, size: 8 })],
    popup: osmPopup("Water"),
  },
  {
    key: "waterways",
    title: "Rivers & canals",
    categories: ["physical"],
    service: "osm",
    layerId: OSM_LAYERS.waterways,
    geometry: "polyline",
    where: inList(allValues(WATERWAYS)),
    renderer: grouped("fclass", WATERWAYS),
    labels: [{ ...nameLabel("#1864ab", { minScale: 500000, size: 8 }), labelPlacement: "center-along" }],
    popup: osmPopup("Waterway"),
  },
  {
    key: "streams",
    title: "Streams & drains",
    categories: ["physical"],
    service: "osm",
    layerId: OSM_LAYERS.waterways,
    geometry: "polyline",
    where: inList(allValues(STREAMS)),
    renderer: grouped("fclass", STREAMS),
    minScale: 500000,
    popup: osmPopup("Waterway"),
  },
  {
    key: "natural-points",
    title: "Peaks, caves & beaches",
    categories: ["physical", "tourism"],
    service: "osm",
    layerId: OSM_LAYERS.natural,
    geometry: "point",
    where: inList(allValues(NATURAL_POINTS)),
    renderer: grouped("fclass", NATURAL_POINTS),
    labels: [nameLabel("#5f3dc4", { minScale: 500000, size: 8 })],
    minScale: 3000000,
    popup: osmPopup("Natural feature"),
  },

  // ===== Tourism =====
  {
    key: "tourism-areas",
    title: "Attraction & park areas",
    categories: ["tourism"],
    service: "osm",
    layerId: OSM_LAYERS.pois_area,
    geometry: "polygon",
    where: inList(allValues(TOURISM_AREAS)),
    renderer: grouped("fclass", TOURISM_AREAS),
    minScale: 1500000,
    popup: osmPopup("Tourism area"),
  },
  {
    key: "tourism-pois",
    title: "Attractions, museums & heritage",
    categories: ["tourism"],
    service: "osm",
    layerId: OSM_LAYERS.pois,
    geometry: "point",
    where: inList(allValues(TOURISM_POINTS)),
    renderer: grouped("fclass", TOURISM_POINTS),
    labels: [nameLabel("#a61e4d", { minScale: 60000, size: 8 })],
    popup: osmPopup("Tourism"),
  },
  {
    key: "accommodation",
    title: "Hotels & accommodation",
    categories: ["tourism"],
    service: "osm",
    layerId: OSM_LAYERS.pois,
    geometry: "point",
    where: inList(allValues(ACCOMMODATION)),
    renderer: grouped("fclass", ACCOMMODATION),
    labels: [nameLabel("#5f3dc4", { minScale: 50000, size: 8 })],
    minScale: 500000,
    defaultOn: false,
    popup: osmPopup("Accommodation"),
  },
  {
    key: "food",
    title: "Food & drink",
    categories: ["tourism", "socioeconomic"],
    service: "osm",
    layerId: OSM_LAYERS.pois,
    geometry: "point",
    where: inList(allValues(FOOD)),
    renderer: grouped("fclass", FOOD),
    labels: [nameLabel("#a14e00", { minScale: 25000, size: 8 })],
    minScale: 150000,
    defaultOn: false,
    popup: osmPopup("Food & drink"),
  },

  // ===== Socio-economic =====
  // District indicators (DOSM population, household income and poverty, from
  // district_profiles.csv) joined to AFED district boundaries by the atlas API.
  areaIndicatorLayer({
    key: "district-income",
    title: "Median household income by district (DOSM)",
    field: "income_median",
    unit: "RM / month",
    breaks: [[0, 4000], [4000, 5500], [5500, 7000], [7000, 9000], [9000, 100000]],
    colors: ["#f1eef6", "#bdc9e1", "#74a9cf", "#2b8cbe", "#045a8d"],
    format: (min, max) => `RM ${min.toLocaleString()}–${max.toLocaleString()}`,
  }),
  areaIndicatorLayer({
    key: "district-poverty",
    title: "Poverty rate by district (DOSM)",
    field: "poverty_rate",
    unit: "%",
    breaks: [[0, 2], [2, 5], [5, 10], [10, 20], [20, 100]],
    colors: ["#fef0d9", "#fdcc8a", "#fc8d59", "#e34a33", "#b30000"],
    format: (min, max) => `${min}–${max}%`,
    defaultOn: false,
  }),
  areaIndicatorLayer({
    key: "district-density",
    title: "Population density by district (DOSM)",
    field: "density",
    unit: "people / km²",
    breaks: [[0, 100], [100, 300], [300, 1000], [1000, 3000], [3000, 1000000]],
    colors: ["#ffffcc", "#c2e699", "#78c679", "#31a354", "#006837"],
    format: (min, max) => `${min.toLocaleString()}–${max.toLocaleString()} people/km²`,
    defaultOn: false,
  }),
  {
    key: "landuse",
    title: "Land use (residential, commercial, industrial, agriculture)",
    categories: ["socioeconomic"],
    service: "osm",
    layerId: OSM_LAYERS.landuse_area,
    geometry: "polygon",
    where: inList(allValues(LANDUSE)),
    renderer: grouped("fclass", LANDUSE),
    popup: osmPopup("Land use"),
  },
  {
    key: "social-areas",
    title: "School, hospital & mall grounds",
    categories: ["socioeconomic"],
    service: "osm",
    layerId: OSM_LAYERS.pois_area,
    geometry: "polygon",
    where: inList(allValues(SOCIAL_AREAS)),
    renderer: grouped("fclass", SOCIAL_AREAS),
    minScale: 1000000,
    popup: osmPopup("Facility area"),
  },
  {
    key: "social-services",
    title: "Schools, health, commerce & community",
    categories: ["socioeconomic"],
    service: "osm",
    layerId: OSM_LAYERS.pois,
    geometry: "point",
    where: inList(allValues(SOCIAL_SERVICES)),
    renderer: grouped("fclass", SOCIAL_SERVICES),
    labels: [nameLabel("#343a40", { minScale: 50000, size: 8 })],
    minScale: 1500000,
    popup: osmPopup("Facility"),
  },
  {
    key: "worship",
    title: "Places of worship",
    categories: ["socioeconomic"],
    service: "osm",
    layerId: OSM_LAYERS.pofw,
    geometry: "point",
    where: inList(allValues(WORSHIP_FIELD_GROUPS)),
    renderer: grouped("fclass", WORSHIP_FIELD_GROUPS),
    labels: [nameLabel("#343a40", { minScale: 50000, size: 8 })],
    minScale: 1000000,
    defaultOn: false,
    popup: osmPopup("Place of worship"),
  },
];

export const THEMATIC_LAYER_INDEX = Object.fromEntries(
  THEMATIC_LAYERS.map((layer) => [layer.key, layer]),
);

// Notes shown to the user when a category's source data is limited.
export const CATEGORY_DATA_NOTES = {
  political:
    "The connected AFED services do not publish parliament (P) or state assembly (DUN) constituency boundaries. This view uses state boundaries, civic buildings and government premises from the Gazetteer.",
};

// Layers that are on by default in every category they belong to. Other
// layers are on by default only in their primary (first) category.
const SHARED_DEFAULTS = new Set(["adm-states", "places-major", "protected-areas", "transport-hubs"]);

export function defaultLayersFor(category) {
  return THEMATIC_LAYERS.filter(
    (layer) =>
      layer.defaultOn !== false &&
      layer.categories.includes(category) &&
      (layer.categories[0] === category || SHARED_DEFAULTS.has(layer.key)),
  ).map((layer) => layer.key);
}

export function layersForCategory(category) {
  return THEMATIC_LAYERS.filter((layer) => layer.categories.includes(category));
}

const GEOMETRY_ORDER = { polygon: 0, polyline: 1, point: 2 };
export function sortForDrawing(keys) {
  return [...keys]
    .map((key) => THEMATIC_LAYER_INDEX[key])
    .filter(Boolean)
    .sort((a, b) => GEOMETRY_ORDER[a.geometry] - GEOMETRY_ORDER[b.geometry]);
}
