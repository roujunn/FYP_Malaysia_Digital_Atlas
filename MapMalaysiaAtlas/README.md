# Malaysia Digital Atlas Frontend

React + Vite interface for the Malaysia Digital Atlas chat and map dashboard.

## Run the app

Start the chat API server:

```powershell
cd C:\FYP\Project_Data\frontend\MapMalaysiaAtlas\server
npm.cmd start
```

Start the Vite frontend in another terminal:

```powershell
cd C:\FYP\Project_Data\frontend\MapMalaysiaAtlas
npm.cmd run dev -- --host 127.0.0.1
```

Open:

```text
http://127.0.0.1:5173
```

An internet connection is required: the map uses ArcGIS Maps SDK for JavaScript 4.34, Esri basemaps and the AFED ArcGIS services.

## Data flow

- **Feature searches and place names** (all of Malaysia) come from the collaborator's AFED ArcGIS services: the OSM MapServer and the Malaysia Gazetteer 2022. The server plans a multi-step workflow for each question (`server/planner.js`, `server/afed.js`).
- **Knowledge-graph relationships**, district profiles and accommodation ratings come from Neo4j, or from the Malaysia Digital Atlas exports when Neo4j is not running:

```text
C:\FYP\Project_Data\malaysia-digital-atlas\data\exports
```

- **Thematic map layers** are drawn by the AFED server from `src/data/thematicLayers.js`.

Set `AFED_ENABLED=false` in `server/.env` to run with local data only. See [docs/modules-5-to-12-status.md](docs/modules-5-to-12-status.md) for the requirement-by-requirement status.

Useful API checks:

```text
http://localhost:5000/api/health
POST http://localhost:5000/api/sessions
POST http://localhost:5000/api/chat
```
