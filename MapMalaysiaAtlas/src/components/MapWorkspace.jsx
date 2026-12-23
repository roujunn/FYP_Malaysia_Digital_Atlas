import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import {
  Brain,
  Building2,
  Camera,
  ChevronRight,
  Crosshair,
  Film,
  GitBranch,
  Info,
  Landmark,
  Mountain,
  Play,
  RotateCcw,
  Route,
  Square,
  Users,
  Volume2,
} from "lucide-react";
import GraphVisualization from "./GraphVisualization";
import ThematicLayerPanel from "./ThematicLayerPanel";
import { defaultLayersFor } from "../data/thematicLayers";
import MapView from "./MapView";
import { mapTypeDefinitions } from "../data/mockAtlasData";

const mapIcons = {
  administrative: Landmark,
  political: Building2,
  transport: Route,
  physical: Mountain,
  tourism: Camera,
  socioeconomic: Users,
};

const mapColors = {
  administrative: "blue",
  political: "purple",
  transport: "amber",
  physical: "emerald",
  tourism: "rose",
  socioeconomic: "teal",
};

function getCategoryLabel(type = "Other") {
  const lower = type.toLowerCase();
  if (
    lower.includes("hospital") ||
    lower.includes("health") ||
    lower.includes("facility")
  )
    return "Hospitals & Facilities";
  if (
    lower.includes("tour") ||
    lower.includes("attraction") ||
    lower.includes("cultural") ||
    lower.includes("food") ||
    lower.includes("scenic") ||
    lower.includes("heritage")
  )
    return "Tourist Attractions";
  if (
    lower.includes("transport") ||
    lower.includes("road") ||
    lower.includes("rail") ||
    lower.includes("route") ||
    lower.includes("highway")
  )
    return "Transport & Routes";
  if (
    lower.includes("district") ||
    lower.includes("state") ||
    lower.includes("taman") ||
    lower.includes("kampung") ||
    lower.includes("boundary") ||
    lower.includes("city")
  )
    return "Administrative Areas";
  if (
    lower.includes("amenity") ||
    lower.includes("education") ||
    lower.includes("church") ||
    lower.includes("religious") ||
    lower.includes("market")
  )
    return "Amenities & Services";
  return "Other Results";
}

function groupSpatialResults(results = []) {
  return results.reduce((groups, item) => {
    const label = getCategoryLabel(item.type);
    if (!groups[label]) groups[label] = [];
    groups[label].push(item);
    return groups;
  }, {});
}

function formatDisplaySource(source) {
  const text = String(source || "").toLowerCase();
  if (
    !text ||
    text.includes("csv") ||
    text.includes("exports") ||
    text.includes("data/")
  ) {
    return "Atlas data";
  }

  return source;
}

// FR9-04: knowledge-graph enrichment shown on the marker card.
const DETAIL_FIELDS = [
  ["area", "Area"],
  ["rating", "Rating", (value, details) => `${value} / 5${details.user_ratings_total ? ` (${Number(details.user_ratings_total).toLocaleString()} reviews)` : ""}`],
  ["stars", "Stars", (value) => `${value}-star`],
  ["rooms", "Rooms"],
  ["opening_hours", "Opening hours"],
  ["fee", "Entrance fee", (value) => (value === "no" ? "Free" : value === "yes" ? "Paid" : value)],
  ["elevation_m", "Elevation", (value) => `about ${Math.round(Number(value)).toLocaleString()} m`],
  ["heritage", "Heritage", (value, details) => details.heritage_site || value],
  ["description", "About"],
  ["phone", "Phone"],
  // Only http(s) links are clickable; anything else is shown as text.
  ["website", "Website", (value) => (/^https?:\/\//i.test(value)
    ? <a href={value} target="_blank" rel="noreferrer noopener">{value.replace(/^https?:\/\/(www\.)?/i, "").replace(/\/$/, "")}</a>
    : value)],
];

function MarkerDetails({ details }) {
  if (!details) return null;
  const rows = DETAIL_FIELDS.filter(([field]) => details[field]);
  if (!rows.length) return null;
  const sources = [...new Set([details.details_source, details.rating_source, details.elevation_source].filter(Boolean))];
  return (
    <>
      <dl className="marker-details">
        {rows.map(([field, label, format]) => (
          <Fragment key={field}>
            <dt>{label}</dt>
            <dd>{format ? format(details[field], details) : details[field]}</dd>
          </Fragment>
        ))}
      </dl>
      {sources.length > 0 && <small className="marker-details-source">Source: {sources.join("; ")}</small>}
    </>
  );
}

function playSpeech(text, setNarrationError, setIsNarrating, callbacks = {}) {
  setNarrationError("");

  if (!window.speechSynthesis) {
    setNarrationError("Text-to-speech is not supported in this browser.");
    callbacks.onUnsupported?.();
    return;
  }

  window.speechSynthesis.cancel();

  const utterance = new SpeechSynthesisUtterance(
    text || "No guided narration is available.",
  );
  utterance.onend = () => {
    setIsNarrating(false);
    callbacks.onEnd?.();
  };
  utterance.onerror = (event) => {
    if (event.error === "canceled" || event.error === "interrupted") return;
    setIsNarrating(false);
    setNarrationError("Voice narration could not be played.");
    callbacks.onError?.();
  };

  setIsNarrating(true);
  window.speechSynthesis.speak(utterance);
  return () => {
    utterance.onend = null;
    utterance.onerror = null;
    window.speechSynthesis.cancel();
  };
}

function stopSpeech(setIsNarrating, setVoiceNarrationEnabled) {
  if (window.speechSynthesis) window.speechSynthesis.cancel();
  setIsNarrating(false);
  setVoiceNarrationEnabled(false);
}

function buildAIUnderstanding(result, selectedDefinition) {
  const analysis = result.spatialAnalysis || {};
  const workflowSteps =
    result.workflow?.operations?.map(
      (operation) =>
        `${operation.label}${operation.status && operation.status !== "completed" ? ` [${operation.status}]` : ""}: ${operation.detail}`,
    ) || result.steps || [];
  const center = analysis.center || result.focus || "Selected area";
  const entityNames = [
    center,
    ...(result.mapMarkers || []).slice(0, 3).map((marker) => marker.label),
  ]
    .filter(Boolean)
    .filter(
      (value, index, array) =>
        array.findIndex(
          (item) => item.toLowerCase() === value.toLowerCase(),
        ) === index,
    );

  return {
    intent:
      result.workflow?.intent ||
      result.interpretation?.intent ||
      analysis.queryType ||
      "General geographical query",
    entities: entityNames,
    mapType: selectedDefinition?.label || "Selected Map",
    workflow: workflowSteps,
  };
}

function MapWorkspace({
  result,
  selectedMapType,
  setSelectedMapType,
  activeGuideStep = -1,
  setActiveGuideStep,
  theme = "light",
  mapRevision,
  onMapReady,
  layerOverride,
  setLayerOverride,
  onNotify,
}) {
  const [showSideTools, setShowSideTools] = useState(true);
  const [selectedMarker, setSelectedMarker] = useState(null);
  const [showAllSpatial, setShowAllSpatial] = useState(false);
  const [showFullGraph, setShowFullGraph] = useState(false);
  const [isNarrating, setIsNarrating] = useState(false);
  const [voiceNarrationEnabled, setVoiceNarrationEnabled] = useState(false);
  const [narrationError, setNarrationError] = useState("");
  const [readyScene, setReadyScene] = useState(-2);
  const [isTourRunning, setIsTourRunning] = useState(false);

  // Module 6: the active thematic layers default to the selected map type's
  // layers; a user combination is kept until the map type changes again.
  const isCustomLayers = layerOverride?.mapType === selectedMapType;
  const activeLayerKeys = useMemo(
    () => (isCustomLayers ? layerOverride.keys : defaultLayersFor(selectedMapType)),
    [isCustomLayers, layerOverride, selectedMapType],
  );
  const changeLayers = (keys) => setLayerOverride?.({ mapType: selectedMapType, keys });
  const resetLayers = () => setLayerOverride?.(null);
  const reportLayerError = useCallback(
    (entry, error) => onNotify?.(`Layer "${entry.title}" could not load: ${error?.message || "service unavailable"}.`, "error"),
    [onNotify],
  );

  const selectedDefinition = useMemo(
    () =>
      mapTypeDefinitions[selectedMapType] || mapTypeDefinitions.administrative,
    [selectedMapType],
  );

  const groupedSpatialResults = groupSpatialResults(
    result.spatialAnalysis?.results || [],
  );
  const aiUnderstanding = buildAIUnderstanding(result, selectedDefinition);
  const mapMarkers = result.mapMarkers || [];
  const cinematicScenes =
    result.cinematic?.scenes?.map((scene) => scene.narration) || [];
  const cinematicTitles =
    result.cinematic?.scenes?.map((scene) => scene.title) || [];
  const activeScene =
    activeGuideStep >= 0 ? result.cinematic?.scenes?.[activeGuideStep] : null;
  const cinematicSteps = cinematicScenes.length
    ? cinematicScenes
    : aiUnderstanding.workflow.length
      ? aiUnderstanding.workflow
    : ["Read the generated answer.", "Highlight relevant map results."];

  const maxStep = Math.max(cinematicSteps.length - 1, 0);
  const nodeCount = new Set(
    (result.graph || []).flatMap((edge) => [edge[0], edge[2]]),
  ).size;
  const currentNarrative =
    activeGuideStep >= 0
      ? cinematicSteps[activeGuideStep] || result.userFriendlyAnswer
      : cinematicSteps[0] || result.userFriendlyAnswer;

  useEffect(() => {
    const timer = setTimeout(() => {
      setIsTourRunning(false);
      stopSpeech(setIsNarrating, setVoiceNarrationEnabled);
    }, 0);

    return () => {
      clearTimeout(timer);
      stopSpeech(setIsNarrating, setVoiceNarrationEnabled);
    };
  }, [result.query]);

  useEffect(() => {
    if (
      readyScene !== activeGuideStep ||
      !isTourRunning ||
      voiceNarrationEnabled ||
      activeGuideStep < 0
    )
      return undefined;

    const timer = setTimeout(() => {
      if (activeGuideStep >= maxStep) {
        setIsTourRunning(false);
        return;
      }
      setActiveGuideStep?.((prev) => Math.min((prev < 0 ? 0 : prev) + 1, maxStep));
    }, Math.max(2800, currentNarrative.split(/\s+/).length * 300));

    return () => clearTimeout(timer);
  }, [
    activeGuideStep,
    readyScene,
    currentNarrative,
    isTourRunning,
    maxStep,
    setActiveGuideStep,
    voiceNarrationEnabled,
  ]);

  useEffect(() => {
    if (!isTourRunning || !voiceNarrationEnabled || readyScene !== activeGuideStep || activeGuideStep < 0) return undefined;

    let cancelSpeech;
    const timer = setTimeout(() => {
      cancelSpeech = playSpeech(currentNarrative, setNarrationError, setIsNarrating, {
        onEnd: () => {
          if (!isTourRunning) return;
          if (activeGuideStep >= maxStep) {
            setIsTourRunning(false);
            setVoiceNarrationEnabled(false);
            return;
          }
          setActiveGuideStep?.((prev) =>
            Math.min((prev < 0 ? 0 : prev) + 1, maxStep),
          );
        },
        onUnsupported: () => setIsTourRunning(false),
        onError: () => setIsTourRunning(false),
      });
    }, 0);
    return () => {
      clearTimeout(timer);
      cancelSpeech?.();
    };
  }, [
    activeGuideStep, readyScene, currentNarrative, isTourRunning,
    maxStep, setActiveGuideStep, voiceNarrationEnabled,
  ]);

  useEffect(() => {
    if (activeScene?.mapAction !== "switch_layer") return;
    const layer = activeScene.mapType || result.recommendedMapType;
    if (mapTypeDefinitions[layer]) setSelectedMapType(layer);
  }, [activeScene, result.recommendedMapType, setSelectedMapType]);

  // FR10: at each tour stop, show that result's detail card.
  const stopFocus = activeScene?.mapAction === "highlight"
    ? String(activeScene.focus || "").trim().toLowerCase()
    : "";
  const tourStopMarker = stopFocus
    ? mapMarkers.find((marker) =>
      [marker.label, marker.name].some((value) => String(value || "").trim().toLowerCase() === stopFocus))
    : null;
  const shownMarker = tourStopMarker || selectedMarker;

  function startTour() {
    setActiveGuideStep?.(0);
    setIsTourRunning(true);
  }

  function stopTour() {
    setIsTourRunning(false);
    stopNarration();
  }

  function resetTour() {
    setIsTourRunning(false);
    setVoiceNarrationEnabled(false);
    setActiveGuideStep?.(-1);
    stopNarration();
  }

  function startVoiceNarration() {
    setVoiceNarrationEnabled(true);
    setIsTourRunning(true);
    if (activeGuideStep < 0 || activeGuideStep >= maxStep) {
      setActiveGuideStep?.(0);
    }
  }

  function stopNarration() {
    stopSpeech(setIsNarrating, setVoiceNarrationEnabled);
  }

  return (
    <section className="atlas-workspace final-balanced-workspace">
      <div className="map-type-topbar">
        {Object.entries(mapTypeDefinitions).map(([key, item]) => {
          const Icon = mapIcons[key] || Landmark;
          return (
            <button
              key={key}
              className={`atlas-map-tab ${selectedMapType === key ? "active" : ""} ${mapColors[key]}`}
              onClick={() => setSelectedMapType(key)}
              type="button"
            >
              <Icon size={18} />
              <span>
                <b>{item.label}</b>
                <small>{item.short}</small>
              </span>
            </button>
          );
        })}
      </div>

      <div className={`map-definition-banner ${mapColors[selectedMapType]}`}>
        <Info size={15} />
        <p>
          <b>{selectedDefinition.label}:</b> {selectedDefinition.description}
        </p>
      </div>

      <div
        className={`atlas-main-area final-main-area ${showSideTools ? "with-tools" : "tools-hidden"}`}
      >
        <div className="left-insights-column">
          <aside
            className={`explore-tools-panel final-left-tools ${showSideTools ? "open" : "closed"}`}
          >
            {showSideTools ? (
              <>
                <div className="explore-panel-header">
                  <div>
                    <span>Analysis Controls</span>
                    <strong>{result.focus}</strong>
                  </div>
                  <button type="button" onClick={() => setShowSideTools(false)}>
                    ×
                  </button>
                </div>

                <ThematicLayerPanel
                  selectedMapType={selectedMapType}
                  activeLayerKeys={activeLayerKeys}
                  onChange={changeLayers}
                  onReset={resetLayers}
                  isCustom={isCustomLayers}
                />

                {result.spatialAnalysis && (
                  <div className="side-card left-widget spatial-left-widget">
                    <div className="side-card-title">
                      <Crosshair size={15} />
                      <h3>Spatial Analysis</h3>
                    </div>
                    <dl>
                      <div>
                        <dt>Type</dt>
                        <dd>{result.spatialAnalysis.queryType}</dd>
                      </div>
                      <div>
                        <dt>Center</dt>
                        <dd>{result.spatialAnalysis.center}</dd>
                      </div>
                      <div>
                        <dt>Rule</dt>
                        <dd>{result.spatialAnalysis.rule || result.spatialAnalysis.radius}</dd>
                      </div>
                      <div>
                        <dt>Results</dt>
                        <dd>
                          {(result.spatialAnalysis.resultCount ?? result.spatialAnalysis.results.length).toLocaleString()} places
                          {result.spatialAnalysis.resultCount > result.spatialAnalysis.results.length
                            ? ` (${result.spatialAnalysis.results.length} listed)`
                            : ""}
                        </dd>
                      </div>
                    </dl>
                    <p>{result.spatialAnalysis.explanation}</p>
                    <div className="left-category-list">
                      {Object.entries(groupedSpatialResults).map(
                        ([category, items]) => (
                          <button
                            type="button"
                            key={category}
                            onClick={() => setShowAllSpatial(true)}
                          >
                            <span>{category}</span>
                            <b>{items.length}</b>
                          </button>
                        ),
                      )}
                    </div>
                    <button
                      className="wide-light-button"
                      type="button"
                      onClick={() => setShowAllSpatial(true)}
                    >
                      View all spatial results
                    </button>
                  </div>
                )}

                <div className="side-card left-widget ai-query-widget">
                  <div className="side-card-title">
                    <Brain size={15} />
                    <h3>How AI understands the query</h3>
                  </div>
                  <dl>
                    <div>
                      <dt>Intent</dt>
                      <dd>{aiUnderstanding.intent}</dd>
                    </div>
                    <div>
                      <dt>Entities</dt>
                      <dd>{aiUnderstanding.entities.join(", ")}</dd>
                    </div>
                    <div>
                      <dt>Map</dt>
                      <dd>{aiUnderstanding.mapType}</dd>
                    </div>
                  </dl>
                  <ol className="left-ai-steps">
                    {aiUnderstanding.workflow.map((step, index) => (
                      <li key={`${step}-${index}`}>{step}</li>
                    ))}
                  </ol>
                </div>

                <div className="side-card left-widget cinematic-widget">
                  <div className="side-card-title">
                    <Film size={15} />
                    <h3>Cinematic AI</h3>
                  </div>
                  <p>
                    Narrates, animates, and guides the user through the answer
                    as a story-driven map experience.
                  </p>
                  <p role="status">{isTourRunning ? "Playing" : "Stopped"} · {activeGuideStep < 0 ? "Ready" : `Scene ${activeGuideStep + 1} of ${cinematicSteps.length}`}</p>
                  <div className="compact-cinematic-actions">
                    <button type="button" disabled={!result.query} onClick={startTour}>
                      <Play size={12} /> Start
                    </button>
                    <button type="button" onClick={stopTour}>
                      <Square size={11} /> Stop
                    </button>
                    <button type="button" onClick={resetTour}>
                      <RotateCcw size={12} /> Reset
                    </button>
                  </div>
                  <div className="cinematic-voice-actions">
                    <button
                      type="button"
                      disabled={!result.query}
                      onClick={startVoiceNarration}
                      className={
                        voiceNarrationEnabled || isNarrating
                          ? "active-tool-button"
                          : ""
                      }
                    >
                      <Volume2 size={12} /> Start Voice
                    </button>
                    <button
                      type="button"
                      onClick={stopNarration}
                      className="danger-button"
                    >
                      <Square size={11} /> Stop Voice
                    </button>
                  </div>
                  {narrationError && (
                    <p className="cinematic-warning">{narrationError}</p>
                  )}
                  <div className="cinematic-step-box">
                    {cinematicSteps.map((step, index) => (
                      <button
                        key={`${cinematicTitles[index] || step}-${index}`}
                        type="button"
                        className={
                          activeGuideStep === index
                            ? "active"
                            : activeGuideStep > index
                              ? "done"
                              : ""
                        }
                        onClick={() => { stopTour(); setActiveGuideStep?.(index); }}
                      >
                        <span>{index + 1}</span>
                        <p>
                          <b>{cinematicTitles[index] || `Scene ${index + 1}`}</b>
                          <small>{step}</small>
                        </p>
                      </button>
                    ))}
                  </div>
                </div>
              </>
            ) : (
              <button
                className="open-tools-fab"
                type="button"
                onClick={() => setShowSideTools(true)}
              >
                <ChevronRight size={18} />
              </button>
            )}
          </aside>

          <div className="atlas-bottom-insights final-graph-bottom">
            <article className="bottom-card graph-only-card">
              <div className="bottom-card-heading">
                <div>
                  <h3>
                    <GitBranch size={15} /> Knowledge Graph Visualization
                  </h3>
                  <p>
                    {nodeCount} entities · {(result.graph || []).length}{" "}
                    relationships from the current query
                  </p>
                </div>
                <button
                  className="text-action"
                  type="button"
                  onClick={() => setShowFullGraph(true)}
                >
                  View full graph
                </button>
              </div>
              <GraphVisualization graph={result.graph} compact />
            </article>
          </div>
        </div>

        <div
          className={`atlas-map-canvas final-map-canvas ${mapColors[selectedMapType]}`}
        >
          <MapView
            isTourRunning={isTourRunning}
            mapRevision={mapRevision}
            onMapReady={onMapReady}
            onSceneReady={setReadyScene}
            graph={result.graph}
            markers={mapMarkers}
            selectedMapType={selectedMapType}
            activeLayerKeys={activeLayerKeys}
            mapConfiguration={result.mapConfiguration}
            onLayerError={reportLayerError}
            activeGuideStep={activeGuideStep}
            activeScene={activeScene}
            focus={result.focus}
            theme={theme}
            selectedMarker={shownMarker}
            onMarkerClick={setSelectedMarker}
          />
          <div className="map-bg" />
          <div className="map-gradient" />
          {shownMarker && (
            <div className="marker-detail-card">
              <div>
                <strong>{shownMarker.label}</strong>
                <button type="button" onClick={() => setSelectedMarker(null)}>
                  ×
                </button>
              </div>
              <p>
                {shownMarker.description ||
                  "Relevant location highlighted by the atlas."}
              </p>
              <span>{shownMarker.type || "Map result"}</span>
              {shownMarker.distance && (
                <small>{shownMarker.distance}</small>
              )}
              {shownMarker.fields?.length > 0 && (
                <dl className="marker-details">
                  {shownMarker.fields.map(([fieldLabel, value]) => (
                    <Fragment key={fieldLabel}>
                      <dt>{fieldLabel}</dt>
                      <dd>{value}</dd>
                    </Fragment>
                  ))}
                </dl>
              )}
              <MarkerDetails details={shownMarker.details} />
            </div>
          )}
        </div>
      </div>

      {showAllSpatial && (
        <div
          className="modal-backdrop"
          onClick={() => setShowAllSpatial(false)}
        >
          <div
            className="spatial-modal"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="modal-header">
              <div>
                <h3>All Spatial Query Results</h3>
                <p>
                  {result.spatialAnalysis?.queryType} ·{" "}
                  {result.spatialAnalysis?.radius} of{" "}
                  {result.spatialAnalysis?.center}
                </p>
              </div>
              <button type="button" onClick={() => setShowAllSpatial(false)}>
                ×
              </button>
            </div>
            <div className="spatial-modal-grid">
              {(result.spatialAnalysis?.results || []).map((place, index) => (
                <div className="spatial-detail-card" key={place.name}>
                  <span>{index + 1}</span>
                  <div>
                    <h4>{place.name}</h4>
                    <p>
                      {place.type} · {place.distance}
                    </p>
                    <small>{place.note || "Relevant spatial result."}</small>
                    <dl>
                      <div>
                        <dt>Opening hours</dt>
                        <dd>
                          {place.openingHours ||
                            (place.type?.toLowerCase().includes("food") ||
                            place.name?.toLowerCase().includes("food")
                              ? "10:00 AM - 10:00 PM"
                              : "-")}
                        </dd>
                      </div>
                      <div>
                        <dt>Source</dt>
                        <dd>{formatDisplaySource(place.source)}</dd>
                      </div>
                    </dl>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {showFullGraph && (
        <div className="modal-backdrop" onClick={() => setShowFullGraph(false)}>
          <div
            className="spatial-modal graph-modal"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="modal-header">
              <div>
                <h3>Full Knowledge Graph</h3>
                <p>
                  {nodeCount} entities · {(result.graph || []).length}{" "}
                  relationships
                </p>
              </div>
              <button type="button" onClick={() => setShowFullGraph(false)}>
                ×
              </button>
            </div>
            <GraphVisualization graph={result.graph} extra={result.graphExtra} nodeTypes={result.graphNodeTypes} />
          </div>
        </div>
      )}
    </section>
  );
}

export default MapWorkspace;
