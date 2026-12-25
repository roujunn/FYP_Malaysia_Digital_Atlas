// Module 9: Interactive Map Visualization, built on ArcGIS Maps SDK for
// JavaScript 4.34 (the same SDK and version as the Smart Cartography
// Atlas Sandbox). Thematic layers (Module 6) come from the AFED ArcGIS
// MapServers and are rendered server-side as dynamic map image sublayers.
import { useEffect, useMemo, useRef, useState } from "react";
import EsriMap from "@arcgis/core/Map";
import EsriMapView from "@arcgis/core/views/MapView";
import MapImageLayer from "@arcgis/core/layers/MapImageLayer";
import GraphicsLayer from "@arcgis/core/layers/GraphicsLayer";
import FeatureLayer from "@arcgis/core/layers/FeatureLayer";
import TileLayer from "@arcgis/core/layers/TileLayer";
import OpenStreetMapLayer from "@arcgis/core/layers/OpenStreetMapLayer";
import Basemap from "@arcgis/core/Basemap";
import Graphic from "@arcgis/core/Graphic";
import Multipoint from "@arcgis/core/geometry/Multipoint";
import Point from "@arcgis/core/geometry/Point";
import Extent from "@arcgis/core/geometry/Extent";
import Circle from "@arcgis/core/geometry/Circle";
import * as reactiveUtils from "@arcgis/core/core/reactiveUtils";
import Home from "@arcgis/core/widgets/Home";
import ScaleBar from "@arcgis/core/widgets/ScaleBar";
import Legend from "@arcgis/core/widgets/Legend";
import Expand from "@arcgis/core/widgets/Expand";
import BasemapGallery from "@arcgis/core/widgets/BasemapGallery";
import LocalBasemapsSource from "@arcgis/core/widgets/BasemapGallery/support/LocalBasemapsSource";
import "@arcgis/core/assets/esri/themes/light/main.css";
import { getFallbackView } from "../data/mapLayerConfig";
import { fetchAtlasDetails } from "../data/atlasDetailsPopup";
import osmSymbols from "../data/osmSymbols.json";
import {
  GAZETTEER_SERVICE_URL,
  OSM_SERVICE_URL,
  sortForDrawing,
} from "../data/thematicLayers";

// ---------- basemaps (public, no-token Esri/OSM endpoints, as in the Atlas Sandbox) ----------
const ESRI_TILES = "https://services.arcgisonline.com/ArcGIS/rest/services/";
const BASEMAP_DEFS = [
  { id: "topographic", title: "Topographic", base: ["World_Topo_Map"] },
  { id: "osm", title: "OpenStreetMap", osm: true },
  { id: "light-gray", title: "Light gray", base: ["Canvas/World_Light_Gray_Base"], reference: ["Canvas/World_Light_Gray_Reference"] },
  { id: "dark-gray", title: "Dark gray", base: ["Canvas/World_Dark_Gray_Base"], reference: ["Canvas/World_Dark_Gray_Reference"] },
  { id: "streets", title: "Streets", base: ["World_Street_Map"] },
  { id: "imagery", title: "World imagery", base: ["World_Imagery"] },
  { id: "hybrid", title: "Imagery + labels", base: ["World_Imagery"], reference: ["Reference/World_Boundaries_and_Places"] },
  // Terrain and Oceans tiles stop at lower zoom levels; they blur at city scale.
  { id: "terrain", title: "Terrain + labels (regional)", base: ["World_Terrain_Base"], reference: ["Reference/World_Reference_Overlay"] },
  { id: "oceans", title: "Oceans", base: ["Ocean/World_Ocean_Base"], reference: ["Ocean/World_Ocean_Reference"] },
];

function createBasemap(id) {
  const def = BASEMAP_DEFS.find((item) => item.id === id) || BASEMAP_DEFS[0];
  const tile = (service) => new TileLayer({ url: `${ESRI_TILES}${service}/MapServer` });
  return new Basemap({
    id: def.id,
    title: def.title,
    thumbnailUrl: `/basemaps/${def.id}.svg`,
    baseLayers: def.osm ? [new OpenStreetMapLayer()] : def.base.map(tile),
    referenceLayers: (def.reference || []).map(tile),
  });
}

function basemapIdFor(selectedMapType, theme) {
  if (theme === "dark") return "dark-gray";
  if (selectedMapType === "socioeconomic" || selectedMapType === "political") return "light-gray";
  return "topographic";
}

// ---------- result markers ----------
function parseCoordinate(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === "string" && !value.trim()) return null;
  const coordinate = Number(value);
  return Number.isFinite(coordinate) ? coordinate : null;
}

// Returns [lon, lat] when the marker lies inside the Malaysia envelope.
function markerLonLat(marker) {
  if (!marker || marker.hasCoordinates === false) return null;
  const lat = parseCoordinate(marker.latitude);
  const lon = parseCoordinate(marker.longitude);
  if (lat === null || lon === null) return null;
  if (lon < 99 || lon > 120 || lat < 0 || lat > 8) return null;
  return [lon, lat];
}

function normalizedLabel(value) {
  return String(value || "").trim().toLowerCase();
}

function findMarkerByFocus(markers, sceneFocus) {
  const target = normalizedLabel(sceneFocus);
  if (!target) return null;
  return markers.find(
    (marker) => normalizedLabel(marker.label) === target || normalizedLabel(marker.name) === target,
  );
}

// FR9-02: result markers use the OpenStreetMap Carto icon that the
// collaborator's Smart Cartography matcher selected for the feature's AFED
// fclass (scripts/build-symbol-map.mjs). Types without an unambiguous match
// keep the plain dot.
function markerSymbol(marker) {
  const key = String(marker.fclass || marker.type || "").trim().toLowerCase().replace(/\s+/g, "_");
  const entry = osmSymbols.symbols[key];
  return entry ? { ...entry, url: new URL(`${import.meta.env.BASE_URL}${entry.file}`, window.location.origin).href } : null;
}

function iconSymbol(icon, size) {
  return { type: "picture-marker", url: icon.url, width: `${size}px`, height: `${size}px` };
}

function markerGraphics(markers, { activeFocus, selectedLabel }) {
  const graphics = [];
  markers.forEach((marker, index) => {
    const lonLat = markerLonLat(marker);
    if (!lonLat) return;
    const label = String(marker.label || marker.name || "Map result");
    const isActive = activeFocus && normalizedLabel(label) === normalizedLabel(activeFocus);
    const isSelected = selectedLabel && selectedLabel === marker.label;
    const highlight = isActive || isSelected;
    const geometry = { type: "point", longitude: lonLat[0], latitude: lonLat[1] };
    const attributes = { markerIndex: index };
    const icon = markerSymbol(marker);

    // Query results sit above the thematic layers: a soft halo plus a ringed core
    // keeps them distinguishable from the thematic point symbols.
    graphics.push(
      new Graphic({
        geometry,
        attributes,
        symbol: {
          type: "simple-marker",
          style: "circle",
          size: highlight ? 34 : 28,
          color: highlight ? [249, 115, 22, 0.28] : [37, 99, 235, 0.22],
          outline: { color: highlight ? [249, 115, 22, 0.9] : [37, 99, 235, 0.85], width: 1.5 },
        },
      }),
      new Graphic({
        geometry,
        attributes,
        symbol: icon
          ? {
            // white disc behind the dark OSM Carto glyph so it reads on any basemap
            type: "simple-marker",
            style: "circle",
            size: highlight ? 24 : 20,
            color: "#ffffff",
            outline: { color: highlight ? "#f97316" : "#2563eb", width: 2 },
          }
          : {
            type: "simple-marker",
            style: "circle",
            size: highlight ? 16 : 13,
            color: highlight ? "#f97316" : "#2563eb",
            outline: { color: "#ffffff", width: 2.5 },
          },
      }),
      ...(icon ? [new Graphic({ geometry, attributes, symbol: iconSymbol(icon, highlight ? 16 : 14) })] : []),
    );
    // Many results: label only the first ones (results arrive ranked) plus the
    // highlighted marker, so labels do not pile up. All markers stay clickable.
    if (index < MAX_LABELS || highlight) {
      graphics.push(
        new Graphic({
          geometry,
          attributes,
          symbol: {
            type: "text",
            text: label.length > 34 ? `${label.slice(0, 33)}…` : label,
            color: highlight ? "#9a3412" : "#1e3a8a",
            haloColor: "#ffffff",
            haloSize: 2.5,
            xoffset: 0,
            yoffset: 17,
            font: { size: 11, weight: "bold", family: "Arial" },
          },
        }),
      );
    }
  });
  return graphics;
}
const MAX_LABELS = 10;

function relationGraphics(graph, markers) {
  return graph
    .map((edge) => {
      const start = markerLonLat(findMarkerByFocus(markers, edge[0]));
      const end = markerLonLat(findMarkerByFocus(markers, edge[2]));
      if (!start || !end) return null;
      return new Graphic({
        geometry: { type: "polyline", paths: [[start, end]], spatialReference: { wkid: 4326 } },
        attributes: { relation: `${edge[0]} / ${edge[1]} / ${edge[2]} (relationship, not a route)` },
        symbol: { type: "simple-line", color: "#7c3aed", width: 2.5, style: "dash" },
      });
    })
    .filter(Boolean);
}

// ---------- query overlays: area boundary, river line, search radius ----------
function overlayGraphics(config) {
  if (!config) return [];
  const graphics = [];
  if (config.highlightArea?.rings?.length) {
    graphics.push(
      new Graphic({
        geometry: { type: "polygon", rings: config.highlightArea.rings, spatialReference: { wkid: 4326 } },
        attributes: { overlay: "area" },
        symbol: {
          type: "simple-fill",
          color: [249, 115, 22, 0.06],
          outline: {
            type: "simple-line",
            color: [234, 88, 12, 0.95],
            width: 2.5,
            style: config.highlightArea.approximate ? "dash" : "solid",
          },
        },
      }),
    );
  }
  if (config.highlightLine?.paths?.length) {
    graphics.push(
      new Graphic({
        geometry: { type: "polyline", paths: config.highlightLine.paths, spatialReference: { wkid: 4326 } },
        attributes: { overlay: "line" },
        symbol: { type: "simple-line", color: [249, 115, 22, 0.9], width: 4.5, cap: "round", join: "round" },
      }),
    );
  }
  // Several areas: compared districts/states, or the two connected areas.
  const tones = {
    warning: { fill: [220, 38, 38, 0.16], line: [185, 28, 28, 0.95] },
    positive: { fill: [22, 163, 74, 0.16], line: [21, 128, 61, 0.95] },
    primary: { fill: [249, 115, 22, 0.08], line: [234, 88, 12, 0.95] },
    secondary: { fill: [37, 99, 235, 0.08], line: [29, 78, 216, 0.95] },
    muted: { fill: [100, 116, 139, 0.05], line: [100, 116, 139, 0.8] },
    // Outline only, so a choropleth underneath stays readable.
    outline: { fill: [0, 0, 0, 0], line: [17, 24, 39, 0.95] },
  };
  for (const area of config.highlightAreas || []) {
    if (!area?.rings?.length) continue;
    const tone = tones[area.tone] || tones.primary;
    graphics.push(
      new Graphic({
        geometry: { type: "polygon", rings: area.rings, spatialReference: { wkid: 4326 } },
        attributes: { overlay: "area", name: area.name },
        symbol: {
          type: "simple-fill",
          color: tone.fill,
          outline: { type: "simple-line", color: tone.line, width: 2, style: area.approximate || area.tone === "muted" ? "dash" : "solid" },
        },
      }),
    );
  }
  for (const line of config.highlightLines || []) {
    if (!line?.paths?.length) continue;
    graphics.push(
      new Graphic({
        geometry: { type: "polyline", paths: line.paths, spatialReference: { wkid: 4326 } },
        attributes: { overlay: "line", name: line.name },
        symbol: { type: "simple-line", color: [124, 58, 237, 0.95], width: 5, cap: "round", join: "round" },
      }),
    );
  }
  if (config.searchRadius?.center && config.searchRadius.radiusM) {
    const [longitude, latitude] = config.searchRadius.center;
    graphics.push(
      new Graphic({
        geometry: new Circle({
          center: { type: "point", longitude, latitude },
          radius: config.searchRadius.radiusM,
          radiusUnit: "meters",
          geodesic: true,
          numberOfPoints: 120,
        }),
        attributes: { overlay: "radius" },
        symbol: {
          type: "simple-fill",
          color: [37, 99, 235, 0.05],
          outline: { type: "simple-line", color: [37, 99, 235, 0.85], width: 2, style: "dash" },
        },
      }),
      new Graphic({
        geometry: { type: "point", longitude, latitude },
        attributes: { overlay: "center" },
        symbol: { type: "simple-marker", style: "x", size: 12, outline: { color: [37, 99, 235, 1], width: 2.5 } },
      }),
    );
  }
  return graphics;
}

function configExtent(config) {
  const bounds = config?.extent;
  if (!Array.isArray(bounds) || bounds.length !== 4 || !bounds.every(Number.isFinite)) return null;
  const [xmin, ymin, xmax, ymax] = bounds;
  if (xmax - xmin < 1e-6 && ymax - ymin < 1e-6) return null;
  return new Extent({ xmin, ymin, xmax, ymax, spatialReference: { wkid: 4326 } }).expand(1.12);
}

// ---------- thematic layers ----------
const LABEL_PLACEMENT = { point: "above-center", polyline: "center-along", polygon: "always-horizontal" };

// Socio-economic indicator layers: polygons + DOSM attributes from the atlas
// API, loaded once per level and drawn as a client-side FeatureLayer.
const AREA_PROFILE_FIELDS = [
  ["ObjectID", "oid"], ["name", "string"], ["state", "string"], ["level", "string"],
  ["population", "double"], ["population_year", "integer"], ["density", "double"], ["area_km2", "double"],
  ["income_median", "double"], ["income_mean", "double"], ["poverty_rate", "double"], ["gini", "double"],
  ["income_year", "integer"], ["source", "string"],
].map(([name, type]) => ({ name, type }));
const areaProfileRequests = new Map();
function loadAreaProfiles(level) {
  if (!areaProfileRequests.has(level)) {
    const request = fetch(`/api/area-profiles?level=${level}`).then(async (response) => {
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error || `Area profiles failed (${response.status})`);
      return body.features || [];
    });
    request.catch(() => areaProfileRequests.delete(level));
    areaProfileRequests.set(level, request);
  }
  return areaProfileRequests.get(level);
}

function createAreaIndicatorLayer(entry, onError) {
  const layer = new FeatureLayer({
    id: `thematic-${entry.key}`,
    title: entry.title,
    source: [],
    fields: AREA_PROFILE_FIELDS,
    objectIdField: "ObjectID",
    geometryType: "polygon",
    spatialReference: { wkid: 4326 },
    renderer: entry.renderer,
    popupTemplate: entry.popup,
    opacity: 0.85,
  });
  layer.when(async () => {
    try {
      const features = await loadAreaProfiles(entry.level);
      if (layer.destroyed) return;
      await layer.applyEdits({
        addFeatures: features.map((feature) => new Graphic({
          geometry: { type: "polygon", rings: feature.rings, spatialReference: { wkid: 4326 } },
          attributes: feature.attributes,
        })),
      });
    } catch (error) {
      if (!layer.destroyed) onError?.(error);
    }
  });
  return layer;
}

function createThematicLayer(entry, onError) {
  if (entry.service === "atlas-profiles") return createAreaIndicatorLayer(entry, onError);
  return new MapImageLayer({
    id: `thematic-${entry.key}`,
    title: entry.title,
    url: entry.service === "gazetteer" ? GAZETTEER_SERVICE_URL : OSM_SERVICE_URL,
    imageFormat: "png32",
    sublayers: [
      {
        id: entry.layerId,
        title: entry.title,
        visible: true,
        definitionExpression: entry.where,
        renderer: entry.renderer,
        labelingInfo: entry.labels?.map((label) => ({
          labelPlacement: LABEL_PLACEMENT[entry.geometry],
          ...label,
        })),
        labelsVisible: Boolean(entry.labels?.length),
        minScale: entry.minScale || 0,
        popupTemplate: entry.popup,
      },
    ],
  });
}

// A clicked feature on a map layer, shaped like a query result so it opens in
// the same result card (the map shows one kind of details box only).
// Numbers follow the layer's own field format; years and IDs get no
// thousands separator ("2026", not "2,026").
function formatFieldValue(value, fieldLabel, info) {
  if (typeof value !== "number") return String(value);
  const name = `${fieldLabel} ${info?.fieldName || ""}`;
  if (/year|\bid\b|_id|code/i.test(name)) return String(value);
  const places = info?.format?.places;
  return value.toLocaleString(undefined, {
    useGrouping: info?.format?.digitSeparator !== false,
    maximumFractionDigits: Number.isInteger(places) ? places : 2,
  });
}

function cardFromLayerFeature(graphic, source) {
  const attributes = graphic.attributes || {};
  const layer = source;
  const template = source?.popupTemplate;
  const contents = Array.isArray(template?.content) ? template.content : [];
  const fieldInfos = [...contents.flatMap((content) => (content?.type === "fields" ? content.fieldInfos || [] : [])), ...(template?.fieldInfos || [])];
  const title = typeof template?.title === "string"
    ? template.title.replace(/\{(\w+)\}/g, (_, field) => attributes[field] ?? "").trim()
    : "";
  // "Place: Banting" -> "Banting"; the layer name is shown as the type.
  const label = title.replace(/^[^:]{1,30}:\s*/, "").replace(/:\s*$/, "") || attributes.name || attributes.NAME || "Map feature";
  const fields = fieldInfos
    .map((info) => [info.label || info.fieldName, attributes[info.fieldName], info])
    .filter(([fieldLabel, value]) => value !== null && value !== undefined && value !== "" && !(fieldLabel === "Name" && label.endsWith(String(value))))
    .map(([fieldLabel, value, info]) => [fieldLabel, formatFieldValue(value, fieldLabel, info)]);
  return {
    label,
    type: layer?.title || "Map layer",
    description: "Selected on the map.",
    fields,
    osmId: attributes.osm_id,
    layerFeature: true,
  };
}

// Finds the feature under a click on the visible map layers: points first
// (a place), then lines (a road or river), then areas (a district or state).
const GEOMETRY_RANK = { point: 0, multipoint: 0, polyline: 1, polygon: 2 };
async function queryLayerFeature(view, mapPoint) {
  const tolerance = Math.max(view.resolution * 8, 1);
  const visibleAtScale = (item) => item.visible !== false && (!item.minScale || view.scale <= item.minScale) && (!item.maxScale || view.scale >= item.maxScale);
  const sources = [];
  for (const layer of view.map.layers.toArray().reverse()) {
    if (!layer.visible || !layer.id?.startsWith("thematic-")) continue;
    if (layer.sublayers) layer.sublayers.forEach((sublayer) => { if (visibleAtScale(sublayer) && sublayer.popupTemplate) sources.push(sublayer); });
    else if (layer.popupTemplate && visibleAtScale(layer)) sources.push(layer);
  }
  const results = await Promise.all(sources.map(async (source) => {
    try {
      const query = source.createQuery();
      Object.assign(query, { geometry: mapPoint, distance: tolerance, units: "meters", spatialRelationship: "intersects", outFields: ["*"], returnGeometry: false });
      const { features } = await source.queryFeatures(query);
      const graphic = features?.[0];
      if (!graphic) return null;
      const geometryType = source.geometryType || (source.sourceJSON?.geometryType || "").replace("esriGeometry", "").toLowerCase();
      return { graphic, source, rank: GEOMETRY_RANK[geometryType] ?? 3 };
    } catch {
      return null;
    }
  }));
  return results.filter(Boolean).sort((a, b) => a.rank - b.rank)[0] || null;
}

// UC-23 alternative flow: many results are grouped into clusters that show
// how many results they hold. Clicking a cluster zooms into it; individual
// results stay clickable. Clustering stops once zoomed in past 1:20,000.
const CLUSTER_THRESHOLD = 10;
const CLUSTER_MAX_SCALE = 20000;
const MARKER_PICK_PX = 12;
const CLUSTER_PICK_PX = 35;
function createClusterLayer() {
  return new FeatureLayer({
    id: "query-results-clustered",
    legendEnabled: false,
    title: "Query results",
    listMode: "hide",
    source: [],
    fields: [
      { name: "ObjectID", type: "oid" },
      { name: "markerIndex", type: "integer" },
      { name: "label", type: "string" },
      { name: "symbolUrl", type: "string" },
    ],
    objectIdField: "ObjectID",
    // Without this, a click on a result only returns ObjectID and the
    // result card cannot tell which result was clicked.
    outFields: ["*"],
    geometryType: "point",
    spatialReference: { wkid: 4326 },
    popupEnabled: false,
    renderer: {
      type: "simple",
      symbol: { type: "simple-marker", style: "circle", size: 13, color: "#2563eb", outline: { color: "#ffffff", width: 2.5 } },
    },
    labelingInfo: [{
      labelExpressionInfo: { expression: "Left($feature.label, 34)" },
      labelPlacement: "above-center",
      minScale: 300000,
      symbol: { type: "text", color: "#1e3a8a", haloColor: "#ffffff", haloSize: 2.5, font: { size: 11, weight: "bold", family: "Arial" } },
    }],
    featureReduction: {
      type: "cluster",
      clusterRadius: "70px",
      clusterMinSize: "26px",
      clusterMaxSize: "52px",
      maxScale: CLUSTER_MAX_SCALE,
      symbol: { type: "simple-marker", style: "circle", color: [37, 99, 235, 0.85], outline: { color: [255, 255, 255, 0.95], width: 2.5 } },
      labelingInfo: [{
        deconflictionStrategy: "none",
        labelExpressionInfo: { expression: "Text($feature.cluster_count, '#,###')" },
        labelPlacement: "center-center",
        symbol: { type: "text", color: "#ffffff", font: { size: 12, weight: "bold", family: "Arial" } },
      }],
    },
  });
}

function MapView({
  markers = [],
  selectedMapType = "administrative",
  activeLayerKeys = [],
  mapConfiguration,
  activeGuideStep = -1,
  activeScene,
  focus = "Malaysia",
  theme = "light",
  selectedMarker,
  onMarkerClick,
  mapRevision,
  isTourRunning,
  onMapReady,
  onSceneReady,
  onLayerError,
  graph = [],
}) {
  const containerRef = useRef(null);
  const viewRef = useRef(null);
  const markersLayerRef = useRef(null);
  const clusterLayerRef = useRef(null);
  const [clusterEnabled, setClusterEnabled] = useState(() => {
    try {
      return localStorage.getItem("atlas-cluster-markers") !== "off";
    } catch {
      return true;
    }
  });
  const relationLayerRef = useRef(null);
  const overlayLayerRef = useRef(null);
  const thematicRef = useRef(new Map());
  const cameraAbortRef = useRef(null);
  const callbacksRef = useRef({});
  const markersRef = useRef(markers);
  const [scale, setScale] = useState(null);
  const [viewReady, setViewReady] = useState(false);
  const [userBasemap, setUserBasemap] = useState(null);
  const programmaticBasemapRef = useRef("topographic");

  useEffect(() => {
    callbacksRef.current = { onMarkerClick, onMapReady, onSceneReady, onLayerError };
    markersRef.current = markers;
  });

  // Create the map and view once.
  useEffect(() => {
    const fallback = getFallbackView("Malaysia");
    const markersLayer = new GraphicsLayer({ id: "query-results", title: "Query results", listMode: "hide" });
    const relationLayer = new GraphicsLayer({ id: "relations", title: "Relationships", listMode: "hide" });
    const overlayLayer = new GraphicsLayer({ id: "query-overlays", title: "Query area", listMode: "hide" });
    const clusterLayer = createClusterLayer();
    const map = new EsriMap({ basemap: createBasemap("topographic"), layers: [overlayLayer, relationLayer, clusterLayer, markersLayer] });
    const view = new EsriMapView({
      container: containerRef.current,
      map,
      center: [fallback.center[1], fallback.center[0]],
      zoom: fallback.zoom,
      constraints: { snapToZoom: false, minZoom: 4, rotationEnabled: false },
      // The details box always opens in the same place (bottom right) instead of
      // jumping above or below the clicked feature.
      popup: {
        dockEnabled: true,
        dockOptions: { buttonEnabled: false, breakpoint: false, position: "bottom-right" },
        defaultPopupTemplateEnabled: false,
      },
      ui: { components: ["zoom", "attribution"] },
    });

    view.ui.add(new Home({ view }), "top-left");
    view.ui.add(new ScaleBar({ view, unit: "metric", style: "line" }), "bottom-left");
    view.ui.add(
      new Expand({
        view,
        content: new Legend({ view }),
        expandTooltip: "Legend",
        expandIcon: "legend",
        group: "map-tools",
      }),
      "top-right",
    );
    const gallery = new BasemapGallery({
      view,
      source: new LocalBasemapsSource({ basemaps: BASEMAP_DEFS.map((def) => createBasemap(def.id)) }),
    });
    view.ui.add(
      new Expand({ view, content: gallery, expandTooltip: "Basemap gallery", expandIcon: "basemap", group: "map-tools" }),
      "top-right",
    );

    const scaleHandle = reactiveUtils.watch(
      () => view.scale,
      (value) => setScale(value),
      { initial: true },
    );
    // Remember a basemap the user picked in the gallery so theme changes do not override it.
    const basemapHandle = reactiveUtils.watch(
      () => view.map.basemap?.id,
      (id) => {
        if (id && id !== programmaticBasemapRef.current) setUserBasemap(id);
      },
    );

    // The map shows one details box only (the result card): stop the
    // built-in popup from opening; its data is shown in the card instead.
    const popupBlockHandle = view.on("click", (event) => event.stopPropagation());
    const clickHandle = view.on("immediate-click", async (event) => {
      // The plain results layer answers hitTest; the clustered layer is
      // looked up by screen distance instead, because hitTest on a
      // clustered FeatureLayer can stay pending and the click then does nothing.
      let marker = null;
      const response = await view.hitTest(event, { include: [markersLayer] }).catch(() => ({ results: [] }));
      const hit = response.results.find((result) => Number.isInteger(result.graphic?.attributes?.markerIndex));
      if (hit) marker = markersRef.current[hit.graphic.attributes.markerIndex];
      if (!marker && clusterLayer.visible) {
        const nearby = markersRef.current
          .map((item) => {
            const lonLat = markerLonLat(item);
            const screen = lonLat && view.toScreen(new Point({ longitude: lonLat[0], latitude: lonLat[1] }));
            return screen ? { item, distance: Math.hypot(screen.x - event.x, screen.y - event.y) } : null;
          })
          .filter((entry) => entry && entry.distance <= CLUSTER_PICK_PX)
          .sort((a, b) => a.distance - b.distance);
        // Zoomed out, results this close are always drawn as one cluster.
        const clustered = view.scale > CLUSTER_MAX_SCALE && nearby.length > 1;
        if (clustered) {
          // A numbered cluster: zoom in so its results separate.
          view.goTo({ target: event.mapPoint, zoom: Math.min(view.zoom + 2, 18) }, { duration: 600 }).catch(() => {});
          return;
        }
        if (nearby[0] && nearby[0].distance <= (nearby.length > 1 ? MARKER_PICK_PX : CLUSTER_PICK_PX)) marker = nearby[0].item;
      }
      if (marker) {
        callbacksRef.current.onMarkerClick?.(marker);
        return;
      }
      // Not a query result: show the clicked layer feature in the same card.
      // Clicking empty map space clears the selected result (UC-24).
      let card = null;
      try {
        const hitFeature = await queryLayerFeature(view, event.mapPoint);
        if (hitFeature) {
          card = cardFromLayerFeature(hitFeature.graphic, hitFeature.source);
          card.details = await fetchAtlasDetails(card.osmId).catch(() => null);
          for (const [field, fieldLabel] of [["district", "District"], ["state", "State"]]) {
            const value = card.details?.[field];
            if (value && !card.fields.some(([existing]) => existing === fieldLabel)) card.fields.push([fieldLabel, value]);
          }
        }
      } catch {
        card = null;
      }
      callbacksRef.current.onMarkerClick?.(card);
    });

    viewRef.current = view;
    // Development builds only: lets the automated render-timing test inspect the view.
    if (import.meta.env.DEV) window.__atlasView = view;
    markersLayerRef.current = markersLayer;
    clusterLayerRef.current = clusterLayer;
    relationLayerRef.current = relationLayer;
    overlayLayerRef.current = overlayLayer;
    const thematicLayers = thematicRef.current;
    view.when(() => setViewReady(true));

    return () => {
      cameraAbortRef.current?.abort();
      scaleHandle.remove();
      basemapHandle.remove();
      clickHandle.remove();
      popupBlockHandle.remove();
      thematicLayers.clear();
      view.destroy();
      viewRef.current = null;
    };
  }, []);

  // Basemap follows theme and map type unless the user picked one in the gallery.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const id = userBasemap || basemapIdFor(selectedMapType, theme);
    if (view.map.basemap?.id === id) return;
    programmaticBasemapRef.current = id;
    view.map.basemap = createBasemap(id);
  }, [selectedMapType, theme, userBasemap]);

  // Sync thematic layers: add new, remove inactive, keep drawing order.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const map = view.map;
    const existing = thematicRef.current;
    const wanted = sortForDrawing(activeLayerKeys);
    const wantedKeys = new Set(wanted.map((entry) => entry.key));

    for (const [key, layer] of existing) {
      if (!wantedKeys.has(key)) {
        map.remove(layer);
        layer.destroy();
        existing.delete(key);
      }
    }
    wanted.forEach((entry, index) => {
      let layer = existing.get(entry.key);
      if (!layer) {
        layer = createThematicLayer(entry, (error) => callbacksRef.current.onLayerError?.(entry, error));
        layer.load().catch((error) => {
          if (error?.name !== "AbortError") {
            callbacksRef.current.onLayerError?.(entry, error);
          }
        });
        existing.set(entry.key, layer);
        map.add(layer, index);
      } else {
        map.reorder(layer, index);
      }
      // keep query overlays, relations and markers above every thematic layer
    });
  }, [activeLayerKeys]);

  // Query area / line / radius overlays (FR8-03).
  useEffect(() => {
    const layer = overlayLayerRef.current;
    if (!layer) return;
    layer.removeAll();
    layer.addMany(overlayGraphics(mapConfiguration));
  }, [mapConfiguration]);

  // Query result markers.
  const activeFocus = activeGuideStep >= 0 ? activeScene?.focus : null;
  const coordinateCount = markers.filter((marker) => markerLonLat(marker)).length;
  const usesOsmSymbols = markers.some((marker) => markerSymbol(marker));
  // Not during the guided tour: each stop must stay visible and highlighted.
  const clustering = clusterEnabled && !isTourRunning && coordinateCount > CLUSTER_THRESHOLD;
  useEffect(() => {
    const layer = markersLayerRef.current;
    if (!layer) return;
    layer.removeAll();
    // While clustering, this layer only shows the selected / active result.
    const shown = clustering
      ? markers.filter((marker) => marker.label === selectedMarker?.label ||
        (activeFocus && normalizedLabel(marker.label) === normalizedLabel(activeFocus)))
      : markers;
    const graphics = markerGraphics(markers, { activeFocus, selectedLabel: selectedMarker?.label })
      .filter((graphic) => shown.includes(markers[graphic.attributes.markerIndex]));
    layer.addMany(graphics);
  }, [markers, activeFocus, selectedMarker, clustering]);

  useEffect(() => {
    const layer = clusterLayerRef.current;
    if (!layer) return undefined;
    let cancelled = false;
    layer.visible = clustering;
    (async () => {
      await layer.load();
      const { features } = await layer.queryFeatures({ where: "1=1", outFields: ["ObjectID"] });
      if (cancelled) return;
      const addFeatures = clustering
        ? markers.flatMap((marker, index) => {
          const lonLat = markerLonLat(marker);
          return lonLat
            ? [new Graphic({ geometry: { type: "point", longitude: lonLat[0], latitude: lonLat[1] }, attributes: { markerIndex: index, label: String(marker.label || marker.name || "Map result"), symbolUrl: markerSymbol(marker)?.url || "" } })]
            : [];
        })
        : [];
      // Unclustered results show their OSM Carto icon, others the plain dot.
      const urls = [...new Set(addFeatures.map((graphic) => graphic.attributes.symbolUrl).filter(Boolean))];
      layer.renderer = {
        type: "unique-value",
        field: "symbolUrl",
        defaultSymbol: { type: "simple-marker", style: "circle", size: 13, color: "#2563eb", outline: { color: "#ffffff", width: 2.5 } },
        uniqueValueInfos: urls.map((url) => ({ value: url, symbol: { type: "picture-marker", url, width: "18px", height: "18px" } })),
      };
      await layer.applyEdits({ deleteFeatures: features, addFeatures });
    })().catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [markers, clustering]);

  const toggleClustering = () => {
    setClusterEnabled((value) => {
      try {
        localStorage.setItem("atlas-cluster-markers", value ? "off" : "on");
      } catch {
        // storage unavailable: keep the choice for this session only
      }
      return !value;
    });
  };

  // Cinematic relationship connections (only between coordinate-bearing endpoints).
  const showRelations = ["animate_relation", "show_relation"].includes(activeScene?.mapAction);
  useEffect(() => {
    const layer = relationLayerRef.current;
    if (!layer) return;
    layer.removeAll();
    if (showRelations) layer.addMany(relationGraphics(graph, markers));
  }, [graph, markers, showRelations]);

  // Stop camera animation when the tour is stopped.
  useEffect(() => {
    if (!isTourRunning && activeGuideStep >= 0) cameraAbortRef.current?.abort();
  }, [isTourRunning, activeGuideStep]);

  const coordinateMarkers = useMemo(
    () => markers.map(markerLonLat).filter(Boolean),
    [markers],
  );

  // Camera: fly to focus / fit results, then report readiness (FR9-03, FR10-04).
  useEffect(() => {
    const view = viewRef.current;
    if (!view || !viewReady) return undefined;
    cameraAbortRef.current?.abort();
    const controller = new AbortController();
    cameraAbortRef.current = controller;

    let finished = false;
    const ready = () => {
      if (finished || controller.signal.aborted) return;
      finished = true;
      callbacksRef.current.onMapReady?.(mapRevision);
      callbacksRef.current.onSceneReady?.(activeGuideStep);
    };
    // Some camera changes are no-ops and settle immediately.
    const timer = setTimeout(ready, activeScene?.mapAction === "highlight" ? 2600 : 1600);
    const go = (target, duration = 1000) =>
      view
        .goTo(target, { duration, easing: "in-out-cubic", signal: controller.signal })
        .then(ready)
        .catch((error) => {
          if (error?.name !== "AbortError") ready();
        });

    const action = activeScene?.mapAction;
    if (action === "overview") {
      // Cinematic opening: pull back to the whole country before flying in.
      const malaysia = getFallbackView("Malaysia");
      go({ center: [malaysia.center[1], malaysia.center[0]], zoom: malaysia.zoom }, 1800);
    } else if (!["hold", "narrate_context", "switch_layer"].includes(action)) {
      const fallback = getFallbackView(focus);
      const focusedMarker = findMarkerByFocus(markers, activeScene?.focus);
      const focused = markerLonLat(focusedMarker);

      const plannedExtent = configExtent(mapConfiguration);
      // Area-level camera (whole boundary / river / search circle) unless a scene
      // asks to highlight one result.
      const isOverview = !focused || !["highlight", "label", "animate_relation", "show_relation"].includes(action);
      if (plannedExtent && isOverview) {
        go(plannedExtent, 1100);
      } else if (!coordinateMarkers.length) {
        go({ center: [fallback.center[1], fallback.center[0]], zoom: fallback.zoom });
      } else if (focused && ["highlight", "label", "animate_relation", "show_relation"].includes(action)) {
        // Tour stops fly in to street level so the place itself is readable;
        // the slower flight keeps the move cinematic.
        go({ center: focused, zoom: action === "highlight" ? 17 : 13 }, action === "highlight" ? 2200 : 1200);
      } else if (focused && coordinateMarkers.length === 1) {
        go({ center: focused, zoom: 12 });
      } else if (coordinateMarkers.length === 1) {
        go({ center: coordinateMarkers[0], zoom: 12 });
      } else {
        const extent = new Multipoint({ points: coordinateMarkers, spatialReference: { wkid: 4326 } }).extent.expand(1.25);
        view
          .goTo(extent, { duration: 1000, easing: "in-out-cubic", signal: controller.signal })
          .then(() => (view.zoom > 13 ? go({ zoom: 13 }, 400) : ready()))
          .catch((error) => {
            if (error?.name !== "AbortError") ready();
          });
      }
    }

    return () => {
      finished = true;
      clearTimeout(timer);
      controller.abort();
    };
  }, [activeGuideStep, activeScene, coordinateMarkers, focus, mapConfiguration, mapRevision, markers, viewReady]);

  return (
    <div className="arcgis-map-shell">
      <div ref={containerRef} className="arcgis-map-view" />
      {usesOsmSymbols && (
        <div className="symbol-attribution" title={osmSymbols.source}>
          Symbols: OpenStreetMap Carto (CC0) via Smart Cartography
        </div>
      )}
      {coordinateCount > CLUSTER_THRESHOLD && (
        <button
          type="button"
          className="cluster-toggle"
          aria-pressed={clusterEnabled}
          onClick={toggleClustering}
          title="Group nearby results into numbered clusters"
        >
          Cluster results: {clusterEnabled ? "On" : "Off"}
        </button>
      )}
      {scale && (
        <div className="arcgis-scale-caption" title="Current map scale (view scale, not a printed scale)">
          1:{Math.round(scale).toLocaleString()}
        </div>
      )}
    </div>
  );
}

export default MapView;
