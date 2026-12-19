export const fallbackCenters = {
  Johor: { center: [1.9344, 103.3587], zoom: 8 },
  "Johor Bahru": { center: [1.4927, 103.7414], zoom: 12 },
  "Kuala Lumpur": { center: [3.139, 101.6869], zoom: 12 },
  Malaysia: { center: [4.2105, 101.9758], zoom: 6 },
  Muar: { center: [2.0442, 102.5689], zoom: 12 },
  "Petaling Jaya": { center: [3.1073, 101.6067], zoom: 12 },
  Selangor: { center: [3.0738, 101.5183], zoom: 9 },
};

export const baseLayers = {
  dark: {
    url: "https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png",
    attribution:
      '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors &copy; <a href="https://carto.com/attributions">CARTO</a>',
  },
  physical: {
    url: "https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png",
    attribution:
      'Map data: &copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>, style: &copy; <a href="https://opentopomap.org">OpenTopoMap</a>',
  },
  standard: {
    url: "https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png",
    attribution:
      '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
  },
};

export function getFallbackView(focus) {
  return fallbackCenters[focus] || fallbackCenters.Malaysia;
}

export function getBaseLayer(selectedMapType, theme) {
  if (theme === "dark") return baseLayers.dark;
  if (selectedMapType === "physical") return baseLayers.physical;
  return baseLayers.standard;
}
