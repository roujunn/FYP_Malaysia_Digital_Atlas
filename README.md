# Malaysia Digital Atlas

A conversational map atlas of Malaysia. You ask a question in plain language, for example *"hospitals near LRT stations in Kuala Lumpur"* or *"which state has the highest poverty rate?"*. The system plans a spatial query, gets the matching features, and shows the answer on an interactive map. A chat explanation and a knowledge-graph view come with it.

Final Year Project, Universiti Malaya.

## Features

- **Natural-language queries.** An LLM interpreter (Claude, with OpenAI as an option) turns each question into a structured plan. The plan can include place lookup, category search, buffer/proximity queries, aggregation and ranking.
- **Interactive map.** Built with ArcGIS Maps SDK for JavaScript. It has several basemaps, thematic layers, OSM-style point symbols, and detail popups.
- **Knowledge graph.** Relationships between places, districts and states come from Neo4j and are drawn with Cytoscape.
- **Chat sessions.** Past conversations are saved, so you can rename, reopen or delete them.
- **Feedback and corrections.** You can rate answers and submit corrections. A token-protected admin view is used to review them.
- **MCP-ready tool layer.** The atlas tools are also available as callable endpoints (`/api/mcp-ready/*`).

## Tech stack

| Layer    | Technology |
|----------|------------|
| Frontend | React 19, Vite, ArcGIS Maps SDK for JS 4.34, Cytoscape, Framer Motion, Lucide icons |
| Backend  | Node.js, Express 5, Anthropic SDK / OpenAI SDK, Neo4j driver |
| Data     | ArcGIS REST map services (OSM and Malaysia Gazetteer 2022), Neo4j knowledge graph, or the CSV exports bundled in `data/` |

## Project structure

```
MapMalaysiaAtlas/
├── src/                  # React frontend
│   ├── components/       # ChatPanel, MapView, MapWorkspace, GraphVisualization, ...
│   ├── data/             # Layer config, thematic layers, symbol map
│   ├── styles/
│   ├── api.js            # Client for the backend API
│   └── App.jsx
├── data/
│   ├── exports/          # Entities, relationships, district profiles, ratings (CSV)
│   └── processed/        # Kuala Lumpur tourism & rivers GeoJSON
├── public/               # Basemap thumbnails and OSM symbol SVGs
├── scripts/              # build-symbol-map.mjs
├── server/               # Express backend
│   ├── index.js          # API routes
│   ├── llm-interpreter.js# Question → structured query (LLM)
│   ├── planner.js        # Multi-step query planning
│   ├── afed.js           # ArcGIS REST service client
│   ├── knowledge-graph.js# Neo4j / CSV relationship lookup
│   ├── geo.js            # Spatial helpers
│   ├── corrections.js    # Feedback & correction store
│   ├── session-store.js  # Chat session persistence
│   └── *.test.js         # Unit tests (node:test)
└── vite.config.js        # Proxies /api → http://localhost:5000
```

## Getting started

### Prerequisites

- Node.js 20 or later
- An Anthropic API key, or an OpenAI API key
- Internet access, because the basemaps and feature services are loaded online
- Optional: Neo4j 5 running at `bolt://localhost:7687`. If Neo4j isn't running, the backend reads the bundled CSV exports in `MapMalaysiaAtlas/data/` instead.

### 1. Install

```bash
cd MapMalaysiaAtlas
npm install
cd server
npm install
```

### 2. Configure the backend

Create `MapMalaysiaAtlas/server/.env`:

```env
PORT=5000

# LLM interpreter
LLM_PROVIDER=anthropic          # or: openai
ANTHROPIC_API_KEY=your-key-here
ANTHROPIC_MODEL=claude-haiku-5-5
# OPENAI_API_KEY=your-key-here

# Admin review page for feedback/corrections
ADMIN_REVIEW_TOKEN=choose-a-secret

# Optional
NEO4J_URI=bolt://localhost:7687
NEO4J_USER=neo4j
NEO4J_PASSWORD=your-password
AFED_ENABLED=true               # false = use local data only
```

> `.env` is git-ignored. Never commit your API keys.

### 3. Run

Start the backend:

```bash
cd MapMalaysiaAtlas/server
npm start            # or: npm run dev  (auto-reload)
```

Start the frontend in a second terminal:

```bash
cd MapMalaysiaAtlas
npm run dev
```

Open **http://localhost:5173**.

## API overview

| Method | Endpoint | Purpose |
|--------|----------|---------|
| POST   | `/api/chat` | Ask a question and get an answer with map features and graph data |
| GET    | `/api/health` | Check backend, LLM and data-source status |
| GET    | `/api/area-profiles` | Get district and state profiles |
| GET    | `/api/places/osm/:osmId` | Get details for one place |
| GET/POST/PATCH/DELETE | `/api/sessions[/:id]` | List, create, rename and delete chat sessions |
| GET    | `/api/mcp-ready/tools` | List the available atlas tools |
| POST   | `/api/mcp-ready/call` | Call an atlas tool directly |

## Testing

```bash
cd MapMalaysiaAtlas/server
npm test
```

The `server/` folder also has evaluation scripts that need the backend to be running:

- `benchmark.mjs` measures query accuracy and latency.
- `validation-check.mjs` and `integration-check.mjs` check end to end that answers are correct.
- `ui-check.mjs` and `render-timing.mjs` run UI checks and measure map rendering in a headless browser.

## Data sources

- OpenStreetMap features for Malaysia, served through ArcGIS MapServer. © OpenStreetMap contributors (ODbL).
- Malaysia Gazetteer 2022 place names.
- Map symbols adapted from the OpenStreetMap Carto style.

## Author

[@roujunn](https://github.com/roujunn), Universiti Malaya (Final Year Project)
