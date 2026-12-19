import { Layers, RotateCcw } from "lucide-react";
import { mapTypeDefinitions } from "../data/mockAtlasData";
import {
  CATEGORY_DATA_NOTES,
  THEMATIC_LAYERS,
  THEMATIC_LAYER_INDEX,
  layersForCategory,
} from "../data/thematicLayers";

// Module 6: filter by thematic category (FR6-03) and combine layers from
// several categories on one map (FR6-04).
function ThematicLayerPanel({ selectedMapType, activeLayerKeys, onChange, onReset, isCustom }) {
  const active = new Set(activeLayerKeys);
  const categoryLayers = layersForCategory(selectedMapType);
  const categoryKeys = new Set(categoryLayers.map((layer) => layer.key));
  const borrowed = activeLayerKeys
    .filter((key) => !categoryKeys.has(key))
    .map((key) => THEMATIC_LAYER_INDEX[key])
    .filter(Boolean);
  const addable = THEMATIC_LAYERS.filter((layer) => !active.has(layer.key) && !categoryKeys.has(layer.key));
  const note = CATEGORY_DATA_NOTES[selectedMapType];

  function toggle(key) {
    onChange(active.has(key) ? activeLayerKeys.filter((item) => item !== key) : [...activeLayerKeys, key]);
  }

  return (
    <div className="side-card left-widget thematic-layer-widget">
      <div className="side-card-title">
        <Layers size={15} />
        <h3>Thematic layers</h3>
        {isCustom && (
          <button type="button" className="text-action thematic-reset" onClick={onReset} title="Restore this theme's default layers">
            <RotateCcw size={12} /> Reset
          </button>
        )}
      </div>
      <p className="thematic-source">Live from AFED OSM &amp; Malaysia Gazetteer 2022 services</p>

      <ul className="thematic-layer-list">
        {categoryLayers.map((layer) => (
          <li key={layer.key}>
            <label>
              <input type="checkbox" checked={active.has(layer.key)} onChange={() => toggle(layer.key)} />
              <span>{layer.title}</span>
              {layer.minScale ? <small title="Drawn only when zoomed in past this scale">≥ 1:{layer.minScale.toLocaleString()}</small> : null}
            </label>
          </li>
        ))}
      </ul>

      {borrowed.length > 0 && (
        <>
          <span className="thematic-subheading">Combined from other themes</span>
          <ul className="thematic-layer-list">
            {borrowed.map((layer) => (
              <li key={layer.key}>
                <label>
                  <input type="checkbox" checked onChange={() => toggle(layer.key)} />
                  <span>{layer.title}</span>
                  <small>{mapTypeDefinitions[layer.categories[0]]?.simpleName}</small>
                </label>
              </li>
            ))}
          </ul>
        </>
      )}

      {addable.length > 0 && (
        <select
          className="thematic-add-select"
          value=""
          aria-label="Combine a layer from another theme"
          onChange={(event) => event.target.value && toggle(event.target.value)}
        >
          <option value="">+ Combine a layer from another theme…</option>
          {Object.entries(mapTypeDefinitions)
            .filter(([key]) => key !== selectedMapType)
            .map(([key, definition]) => {
              const options = addable.filter((layer) => layer.categories[0] === key);
              if (!options.length) return null;
              return (
                <optgroup key={key} label={definition.label}>
                  {options.map((layer) => (
                    <option key={layer.key} value={layer.key}>
                      {layer.title}
                    </option>
                  ))}
                </optgroup>
              );
            })}
        </select>
      )}

      {note && <p className="thematic-note">{note}</p>}
    </div>
  );
}

export default ThematicLayerPanel;
