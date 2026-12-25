// Small WGS84 geometry helpers for Module 8 (Spatial Query & Analysis).
// Coordinates are [longitude, latitude]. Distances are great-circle metres.

const EARTH_RADIUS_M = 6371008.8;
const toRad = (degrees) => (degrees * Math.PI) / 180;

export function haversineMeters([lon1, lat1], [lon2, lat2]) {
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(a)));
}

// Distance from a point to a segment using a local equirectangular projection
// (accurate to well under 1% at the scales used here).
function pointSegmentMeters(point, start, end) {
  const kx = Math.cos(toRad(point[1])) * 111320;
  const ky = 110540;
  const ax = (start[0] - point[0]) * kx;
  const ay = (start[1] - point[1]) * ky;
  const bx = (end[0] - point[0]) * kx;
  const by = (end[1] - point[1]) * ky;
  const dx = bx - ax;
  const dy = by - ay;
  const lengthSquared = dx * dx + dy * dy;
  const t = lengthSquared ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / lengthSquared)) : 0;
  return Math.hypot(ax + t * dx, ay + t * dy);
}

export function pointToPathsMeters(point, paths = []) {
  let best = Infinity;
  for (const path of paths) {
    if (path.length === 1) best = Math.min(best, haversineMeters(point, path[0]));
    for (let i = 1; i < path.length; i += 1) {
      best = Math.min(best, pointSegmentMeters(point, path[i - 1], path[i]));
    }
  }
  return best;
}

export function pathsLengthMeters(paths = []) {
  let total = 0;
  for (const path of paths) {
    for (let i = 1; i < path.length; i += 1) total += haversineMeters(path[i - 1], path[i]);
  }
  return total;
}

// Midpoint vertex of the longest path: a stable label position on a line.
export function pathsAnchor(paths = []) {
  let longest = null;
  let longestLength = -1;
  for (const path of paths) {
    const length = pathsLengthMeters([path]);
    if (length > longestLength) {
      longest = path;
      longestLength = length;
    }
  }
  return longest?.length ? longest[Math.floor(longest.length / 2)] : null;
}

function ringArea(ring) {
  let area = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
    area += (ring[j][0] + ring[i][0]) * (ring[j][1] - ring[i][1]);
  }
  return area / 2;
}

// Approximate polygon area in square metres (planar on a local projection).
export function ringsAreaSqMeters(rings = []) {
  if (!rings.length) return 0;
  const lat = rings[0][0]?.[1] || 0;
  const scale = Math.cos(toRad(lat)) * 111320 * 110540;
  // Esri rings: outer rings clockwise (negative in this formula), holes counter-clockwise.
  return Math.abs(rings.reduce((sum, ring) => sum - ringArea(ring), 0)) * scale;
}

function ringCentroid(ring) {
  let x = 0;
  let y = 0;
  let area = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
    const cross = ring[j][0] * ring[i][1] - ring[i][0] * ring[j][1];
    area += cross;
    x += (ring[j][0] + ring[i][0]) * cross;
    y += (ring[j][1] + ring[i][1]) * cross;
  }
  if (!area) return ring[0];
  return [x / (3 * area), y / (3 * area)];
}

// Centroid of the largest ring, nudged to a vertex if it falls outside
// (e.g. crescent-shaped areas).
export function ringsLabelPoint(rings = []) {
  if (!rings.length) return null;
  const largest = rings.reduce((best, ring) => (Math.abs(ringArea(ring)) > Math.abs(ringArea(best)) ? ring : best));
  const centroid = ringCentroid(largest);
  return pointInRings(centroid, [largest]) ? centroid : largest[0];
}

// Even-odd point-in-polygon across all rings (handles holes and multipart).
export function pointInRings([x, y], rings = []) {
  let inside = false;
  for (const ring of rings) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
      const [xi, yi] = ring[i];
      const [xj, yj] = ring[j];
      if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    }
  }
  return inside;
}

export function boundsOf(points) {
  const bounds = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [x, y] of points) {
    bounds[0] = Math.min(bounds[0], x);
    bounds[1] = Math.min(bounds[1], y);
    bounds[2] = Math.max(bounds[2], x);
    bounds[3] = Math.max(bounds[3], y);
  }
  return bounds;
}

// Expand [xmin, ymin, xmax, ymax] by a distance in metres.
export function expandBounds([xmin, ymin, xmax, ymax], meters) {
  const dLat = meters / 110540;
  const dLon = meters / (111320 * Math.cos(toRad((ymin + ymax) / 2)));
  return [xmin - dLon, ymin - dLat, xmax + dLon, ymax + dLat];
}

export function formatDistance(meters) {
  if (!Number.isFinite(meters)) return "";
  if (meters < 1000) return `${Math.round(meters / 10) * 10} m`;
  return `${(meters / 1000).toFixed(meters < 10000 ? 1 : 0)} km`;
}

export function formatLength(meters) {
  return meters >= 1000 ? `${(meters / 1000).toFixed(meters < 10000 ? 1 : 0)} km` : `${Math.round(meters)} m`;
}

export function formatArea(squareMeters) {
  if (squareMeters >= 1e6) return `${(squareMeters / 1e6).toFixed(squareMeters < 1e7 ? 1 : 0)} km²`;
  if (squareMeters < 1e4) return `${Math.round(squareMeters).toLocaleString()} m²`;
  return `${(squareMeters / 1e4).toFixed(1)} ha`;
}
