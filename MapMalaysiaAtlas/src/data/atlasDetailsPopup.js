// FR9-04: extra details for a feature clicked on an AFED OSM map layer.
// The AFED layers only carry name, OSM class and OSM id, so this popup section
// asks the atlas API for the knowledge-graph record with the same OSM id.

import CustomContent from "@arcgis/core/popup/content/CustomContent";

const FIELDS = [
  ["type", "Type", (value) => value.replace(/_/g, " ")],
  ["district", "District"],
  ["state", "State"],
  ["area", "Area"],
  ["rating", "Rating", (value, d) => `${value} / 5${d.user_ratings_total ? ` (${Number(d.user_ratings_total).toLocaleString()} reviews)` : ""}`],
  ["stars", "Stars", (value) => `${value}-star`],
  ["rooms", "Rooms"],
  ["opening_hours", "Opening hours"],
  ["fee", "Entrance fee", (value) => (value === "no" ? "Free" : value === "yes" ? "Paid" : value)],
  ["elevation_m", "Elevation", (value) => `about ${Math.round(Number(value)).toLocaleString()} m`],
  ["heritage", "Heritage", (value, d) => d.heritage_site || value],
  ["description", "About"],
  ["phone", "Phone"],
  ["website", "Website"],
];

const cache = new Map();

function lookup(osmId) {
  const id = String(osmId);
  if (!cache.has(id)) {
    cache.set(
      id,
      fetch(`/api/places/osm/${encodeURIComponent(id)}`)
        .then((response) => (response.ok ? response.json() : { found: false }))
        .catch(() => {
          cache.delete(id); // retry next time if the API was down
          return { found: false, offline: true };
        }),
    );
  }
  return cache.get(id);
}

function row(label, value) {
  const tr = document.createElement("tr");
  const th = document.createElement("th");
  th.className = "esri-feature-fields__field-header";
  th.textContent = label;
  const td = document.createElement("td");
  td.className = "esri-feature-fields__field-data";
  if (value instanceof Node) td.append(value);
  else td.textContent = value;
  tr.append(th, td);
  return tr;
}

function note(text) {
  const p = document.createElement("p");
  p.style.cssText = "margin:8px 0 0;font-size:12px;opacity:.7";
  p.textContent = text;
  return p;
}

async function createDetails({ graphic }) {
  const osmId = graphic?.attributes?.osm_id;
  const container = document.createElement("div");
  if (!osmId) return container;

  const result = await lookup(osmId);
  if (!result.found) {
    container.append(note(result.offline
      ? "Extra details are unavailable (atlas API not reachable)."
      : "No extra details are recorded for this place."));
    return container;
  }

  const values = { type: result.type, district: result.district, state: result.state, ...result.details };
  const table = document.createElement("table");
  table.className = "esri-widget__table";
  const body = document.createElement("tbody");
  for (const [field, label, format] of FIELDS) {
    const value = values[field];
    if (!value || !String(value).trim()) continue;
    if (field === "website" && /^https?:\/\//i.test(value)) {
      const link = document.createElement("a");
      link.href = value;
      link.target = "_blank";
      link.rel = "noreferrer noopener";
      link.textContent = value.replace(/^https?:\/\/(www\.)?/i, "").replace(/\/$/, "");
      body.append(row(label, link));
    } else {
      body.append(row(label, format ? format(String(value), values) : String(value)));
    }
  }
  if (!body.children.length) {
    container.append(note("No extra details are recorded for this place."));
    return container;
  }
  table.append(body);
  container.append(table);

  const sources = [...new Set([values.details_source, values.rating_source, values.elevation_source].filter(Boolean))];
  if (sources.length) container.append(note(`Source: ${sources.join("; ")}`));
  return container;
}

// Popup content element. CustomContent cannot be autocast from a plain object,
// so it must be constructed.
export const createAtlasDetailsContent = () =>
  new CustomContent({
    outFields: ["osm_id"],
    creator: createDetails,
  });

// The same knowledge-graph record, for the map's result card.
export async function fetchAtlasDetails(osmId) {
  if (!osmId) return null;
  const result = await lookup(osmId);
  return result.found ? { type: result.type, district: result.district, state: result.state, ...result.details } : null;
}
