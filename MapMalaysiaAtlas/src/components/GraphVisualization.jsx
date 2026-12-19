import { useEffect, useMemo, useRef, useState } from "react";
import cytoscape from "cytoscape";
import {
  Eye,
  GitBranch,
  Maximize2,
  Network,
  RefreshCw,
  Search,
  Sparkles,
} from "lucide-react";

const categoryLabels = {
  place: "Asked place",
  hotel: "Accommodation",
  attraction: "Attraction",
  transport: "Transport",
  facility: "Facility",
  administrative: "Administrative",
  physical: "Physical",
  road: "Road",
  tourism: "Tourism",
  attribute: "Attribute",
  entity: "Other",
};

const categoryColors = {
  place: "#f59e0b",
  hotel: "#f43f5e",
  attraction: "#8b5cf6",
  transport: "#14b8a6",
  facility: "#6366f1",
  administrative: "#0ea5e9",
  physical: "#10b981",
  road: "#94a3b8",
  tourism: "#f43f5e",
  attribute: "#8b5cf6",
  entity: "#2563eb",
};

// Node colour from the entity type the server reports (knowledge-graph type or
// the searched feature kind); older saved answers fall back to the name guess.
function categoryFromType(type = "") {
  const lower = type.toLowerCase();
  if (!lower) return null;
  if (lower === "queryplace") return "place";
  if (/accommodation|hotel|hostel|guest|resort|chalet|motel/.test(lower)) return "hotel";
  if (/attraction|tourist|museum|heritage|park/.test(lower)) return "attraction";
  if (/transport|station|stop|terminal|airport|ferry|rail/.test(lower)) return "transport";
  if (/^(state|district|division|mukim|country|citytown|locality|administrative)$|district|state/.test(lower)) return "administrative";
  if (/river|natural|island|peak|mountain|beach|waterway|lake|forest/.test(lower)) return "physical";
  if (/street|road|highway|railway line/.test(lower)) return "road";
  if (/facility|placeofworship|worship|hospital|clinic|school|police|mosque|temple|church|landmark/.test(lower)) return "facility";
  return "entity";
}

function normalizeGraph(edges = [], nodeTypes = {}) {
  const nodeMap = new Map();
  const relationCounts = new Map();

  edges.forEach(([source, relation, target]) => {
    [source, target].filter(Boolean).forEach((name) => {
      if (!nodeMap.has(name)) {
        nodeMap.set(name, {
          data: {
            id: name,
            label: name,
            category: categoryFromType(nodeTypes[name]) || inferNodeCategory(name),
          },
        });
      }
    });

    if (relation) {
      relationCounts.set(relation, (relationCounts.get(relation) || 0) + 1);
    }
  });

  const relationships = edges
    .filter(([source, relation, target]) => source && relation && target)
    .map(([source, relation, target], index) => ({
      data: {
        id: `edge-${index}-${source}-${relation}-${target}`,
        source,
        target,
        label: relation,
        category: inferRelationCategory(relation),
      },
    }));

  return {
    nodes: [...nodeMap.values()],
    edges: relationships,
    relationTypes: [...relationCounts.keys()].sort(),
    categories: [
      ...new Set([...nodeMap.values()].map((node) => node.data.category)),
    ],
  };
}

function inferNodeCategory(name = "") {
  const lower = name.toLowerCase();
  if (lower.includes("sungai") || lower.includes("river")) return "physical";
  if (lower.includes("hotel") || lower.includes("resort")) return "tourism";
  if (lower.includes("rating")) return "attribute";
  if (
    lower.includes("johor") ||
    lower.includes("selangor") ||
    lower.includes("district") ||
    lower.includes("malaysia")
  ) {
    return "administrative";
  }
  return "entity";
}

function inferRelationCategory(relation = "") {
  const lower = relation.toLowerCase();
  if (lower.includes("near")) return "spatial";
  if (lower.includes("located") || lower.includes("district") || lower.includes("state")) {
    return "administrative";
  }
  if (lower.includes("rating") || lower.includes("type")) return "attribute";
  return "relationship";
}

function getRelatedEdges(selectedNodeId, edges) {
  if (!selectedNodeId) return edges;

  return edges.filter(
    (edge) =>
      edge.data.source === selectedNodeId || edge.data.target === selectedNodeId,
  );
}

function GraphVisualization({ graph, extra = [], nodeTypes = {}, compact = false }) {
  const containerRef = useRef(null);
  const cyRef = useRef(null);
  // Default: only relationships about the question; "Show more" adds the
  // results' other knowledge-graph links.
  const [showMore, setShowMore] = useState(false);
  const [selectedNodeId, setSelectedNodeId] = useState("");
  const [selectedRelation, setSelectedRelation] = useState("all");
  const [searchTerm, setSearchTerm] = useState("");
  const [isDarkTheme, setIsDarkTheme] = useState(() =>
    typeof document === "undefined"
      ? false
      : Boolean(document.querySelector(".app")?.classList.contains("dark")),
  );
  const extraCount = Array.isArray(extra) ? extra.length : 0;
  const { nodes, edges, relationTypes, categories } = useMemo(
    () => normalizeGraph(
      showMore && Array.isArray(extra) ? [...(graph || []), ...extra] : graph || [],
      nodeTypes || {},
    ),
    [graph, extra, nodeTypes, showMore],
  );

  const visibleEdges = useMemo(() => {
    const relationFiltered =
      selectedRelation === "all"
        ? edges
        : edges.filter((edge) => edge.data.label === selectedRelation);

    if (!searchTerm.trim()) return relationFiltered;

    const lowerSearch = searchTerm.toLowerCase();
    return relationFiltered.filter(
      (edge) =>
        edge.data.source.toLowerCase().includes(lowerSearch) ||
        edge.data.target.toLowerCase().includes(lowerSearch) ||
        edge.data.label.toLowerCase().includes(lowerSearch),
    );
  }, [edges, searchTerm, selectedRelation]);

  const visibleNodeIds = useMemo(() => {
    const ids = new Set();
    visibleEdges.forEach((edge) => {
      ids.add(edge.data.source);
      ids.add(edge.data.target);
    });
    return ids;
  }, [visibleEdges]);

  const visibleNodes = useMemo(() => {
    if (!visibleEdges.length && nodes.length) return nodes;
    return nodes.filter((node) => visibleNodeIds.has(node.data.id));
  }, [nodes, visibleEdges, visibleNodeIds]);

  const relatedEdges = getRelatedEdges(selectedNodeId, visibleEdges);

  useEffect(() => {
    const appElement = document.querySelector(".app");
    if (!appElement) return undefined;

    const observer = new MutationObserver(() => {
      setIsDarkTheme(appElement.classList.contains("dark"));
    });
    observer.observe(appElement, {
      attributes: true,
      attributeFilter: ["class"],
    });

    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!containerRef.current || compact) return undefined;

    cyRef.current?.destroy();
    const labelColor = isDarkTheme ? "#e5eef7" : "#102033";
    const labelBackground = isDarkTheme ? "#111827" : "#ffffff";
    const edgeLabelColor = isDarkTheme ? "#dbeafe" : "#1e293b";
    const cy = cytoscape({
      container: containerRef.current,
      elements: [...visibleNodes, ...visibleEdges],
      wheelSensitivity: 0.25,
      minZoom: 0.35,
      maxZoom: 2.4,
      style: [
        {
          selector: "node",
          style: {
            "background-color": "#2563eb",
            "background-gradient-direction": "to-bottom-right",
            "background-gradient-stop-colors": "#60a5fa #2563eb",
            "background-gradient-stop-positions": "0 100",
            "border-color": "#ffffff",
            "border-width": 2,
            color: labelColor,
            content: "data(label)",
            "font-size": 8,
            "font-weight": 800,
            height: 74,
            "label-max-width": 82,
            "label-text-wrap": "wrap",
            "overlay-opacity": 0,
            "text-background-color": labelBackground,
            "text-background-opacity": 0,
            "text-background-padding": 0,
            "text-halign": "center",
            "text-valign": "center",
            "text-margin-y": 0,
            width: 74,
          },
        },
        {
          selector: 'node[category = "administrative"]',
          style: {
            "background-color": "#0ea5e9",
            "background-gradient-stop-colors": "#67e8f9 #0ea5e9",
          },
        },
        {
          selector: 'node[category = "physical"]',
          style: {
            "background-color": "#10b981",
            "background-gradient-stop-colors": "#86efac #10b981",
          },
        },
        {
          selector: 'node[category = "tourism"]',
          style: {
            "background-color": "#f43f5e",
            "background-gradient-stop-colors": "#fda4af #f43f5e",
          },
        },
        ...["place", "hotel", "attraction", "transport", "facility", "road"].map((category) => ({
          selector: `node[category = "${category}"]`,
          style: {
            "background-color": categoryColors[category],
            "background-gradient-stop-colors": `${categoryColors[category]} ${categoryColors[category]}`,
            ...(category === "place" ? { height: 92, width: 92, "border-width": 4, "border-color": "#fde68a" } : {}),
          },
        })),
        {
          selector: 'node[category = "attribute"]',
          style: {
            "background-color": "#8b5cf6",
            "background-gradient-stop-colors": "#c4b5fd #8b5cf6",
            shape: "diamond",
          },
        },
        {
          selector: "edge",
          style: {
            "curve-style": "unbundled-bezier",
            "control-point-distance": 24,
            "control-point-weight": 0.5,
            "font-size": 7,
            "line-color": "#94a3b8",
            "target-arrow-color": "#94a3b8",
            "target-arrow-shape": "triangle",
            "text-background-color": labelBackground,
            "text-background-opacity": 0.9,
            "text-background-padding": 3,
            color: edgeLabelColor,
            label: "data(label)",
            "text-rotation": "autorotate",
            opacity: 0.78,
            width: 2.2,
          },
        },
        {
          selector: 'edge[category = "spatial"]',
          style: {
            "line-color": "#10b981",
            "target-arrow-color": "#10b981",
          },
        },
        {
          selector: 'edge[category = "administrative"]',
          style: {
            "line-color": "#0ea5e9",
            "target-arrow-color": "#0ea5e9",
          },
        },
        {
          selector: 'edge[category = "attribute"]',
          style: {
            "line-color": "#8b5cf6",
            "target-arrow-color": "#8b5cf6",
          },
        },
        {
          selector: ".faded",
          style: { opacity: 0.1 },
        },
        {
          selector: ".focused",
          style: {
            "border-color": "#fbbf24",
            "border-width": 4,
            opacity: 1,
          },
        },
        {
          selector: ".related",
          style: {
            "line-color": "#fbbf24",
            "target-arrow-color": "#fbbf24",
            opacity: 1,
            width: 3.5,
          },
        },
      ],
      layout: {
        name: "cose",
        animate: false,
        componentSpacing: 110,
        fit: true,
        idealEdgeLength: 145,
        nodeOverlap: 38,
        padding: 58,
        randomize: false,
      },
    });

    cy.on("tap", "node", (event) => {
      const nodeId = event.target.id();
      setSelectedNodeId((current) => (current === nodeId ? "" : nodeId));
    });

    cy.on("tap", (event) => {
      if (event.target === cy) setSelectedNodeId("");
    });

    cyRef.current = cy;

    return () => {
      cy.destroy();
      cyRef.current = null;
    };
  }, [compact, isDarkTheme, visibleEdges, visibleNodes]);

  useEffect(() => {
    const cy = cyRef.current;
    if (!cy || compact) return;

    cy.elements().removeClass("faded focused related");

    if (!selectedNodeId) return;

    const selected = cy.getElementById(selectedNodeId);
    const neighborhood = selected.closedNeighborhood();
    cy.elements().not(neighborhood).addClass("faded");
    selected.addClass("focused");
    selected.connectedEdges().addClass("related");
  }, [compact, selectedNodeId, visibleEdges]);

  function resetLayout() {
    const cy = cyRef.current;
    if (!cy) return;
    cy.layout({
      name: "cose",
      animate: true,
      animationDuration: 320,
      componentSpacing: 110,
      fit: true,
      idealEdgeLength: 145,
      nodeOverlap: 38,
      padding: 58,
      randomize: true,
    }).run();
  }

  function fitGraph() {
    cyRef.current?.fit(undefined, 34);
  }

  if (compact) {
    return (
      <div className="kg-mini-summary-card">
        <div className="kg-mini-stats">
          <div>
            <span>Nodes</span>
            <strong>{nodes.length}</strong>
          </div>
          <div>
            <span>Relationships</span>
            <strong>{edges.length}</strong>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="kg-visual-card">
      <div className="kg-visual-header">
        <div>
          <span className="section-kicker">
            <GitBranch size={14} /> Graph visualization
          </span>
          <h3>Knowledge graph relationships</h3>
        </div>
        <div className="kg-header-metrics">
          <span>
            <b>{visibleNodes.length}</b> nodes
          </span>
          <span>
            <b>{visibleEdges.length}</b> links
          </span>
        </div>
      </div>

      <div className={`kg-toolbar${extraCount > 0 ? " has-more" : ""}`}>
        <label className="kg-search">
          <Search size={15} />
          <input
            type="search"
            value={searchTerm}
            onChange={(event) => setSearchTerm(event.target.value)}
            placeholder="Search entity or relationship"
          />
        </label>
        <select
          value={selectedRelation}
          onChange={(event) => setSelectedRelation(event.target.value)}
        >
          <option value="all">All relationships</option>
          {relationTypes.map((relation) => (
            <option key={relation} value={relation}>
              {relation}
            </option>
          ))}
        </select>
        {extraCount > 0 && (
          <button
            type="button"
            className="kg-more-toggle"
            onClick={() => setShowMore((value) => !value)}
            title="Other knowledge-graph relationships of the results"
            aria-pressed={showMore}
          >
            {showMore ? "Show less" : `Show more relationships (${extraCount})`}
          </button>
        )}
        <button type="button" onClick={fitGraph} title="Fit graph">
          <Maximize2 size={15} />
        </button>
        <button type="button" onClick={resetLayout} title="Re-run layout">
          <RefreshCw size={15} />
        </button>
      </div>

      <div className="kg-legend">
        {categories.map((category) => (
          <span key={category}>
            <i style={{ background: categoryColors[category] }} />
            {categoryLabels[category] || category}
          </span>
        ))}
      </div>

      <div className="kg-visual-body">
        <div className="kg-canvas" aria-label="Knowledge graph visualization">
          <div ref={containerRef} className="kg-cytoscape-canvas" />
          {!visibleEdges.length && (
            <div className="kg-empty-state">
              <Network size={24} />
              <span>No relationships match the current filter.</span>
            </div>
          )}
        </div>

        <div className="kg-side-panel">
          <div className="kg-side-title">
            {selectedNodeId ? <Sparkles size={15} /> : <Eye size={15} />}
            {selectedNodeId || "Visible relationships"}
          </div>
          <div className="kg-side-list">
            {(selectedNodeId ? relatedEdges : visibleEdges).map((edge) => (
              <div className="kg-side-edge" key={`side-${edge.data.id}`}>
                <b>{edge.data.source}</b>
                <span>{edge.data.label}</span>
                <b>{edge.data.target}</b>
              </div>
            ))}
          </div>
          <p className="kg-help-text">
            Click a node to focus its direct relationships. Use the filter and
            search box to inspect only the part of the graph needed for the
            current answer.
          </p>
        </div>
      </div>
    </div>
  );
}

export default GraphVisualization;
