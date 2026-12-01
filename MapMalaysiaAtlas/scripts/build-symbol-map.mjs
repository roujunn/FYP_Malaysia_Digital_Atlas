// Builds src/data/osmSymbols.json and public/symbols/ from the collaborator's
// Smart Cartography Symbol Intelligence repository (read-only).
//
// For every Geofabrik class (the AFED OSM `fclass` values) the class's source
// tags are passed to the repository's own matcher (`matchSymbols`). Only an
// unambiguous match with a downloaded asset is used; everything else keeps the
// default result marker. Rerun after the repository's assets are re-synced:
//   node scripts/build-symbol-map.mjs
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = resolve(
  process.env.SYMBOL_REPOSITORY ||
    join(appRoot, "../../Smart_Cartography_Symbol_Intelligence/Smart_Cartography_Symbol_Repository"),
);
const readJson = (path) => JSON.parse(readFileSync(join(repoRoot, path), "utf8"));
const { matchSymbols } = await import(pathToFileURL(join(repoRoot, "src/symbol-intelligence.mjs")).href);

const repository = readJson("data/symbol_repository.resolved.json");
const crosswalk = readJson("data/geofabrik_crosswalk.json");
const assetsById = new Map(repository.assets.map((asset) => [asset.id, asset]));

// "amenity=place_of_worship + religion=muslim", "amenity=parking and parking=multi-storey"
function parseTags(text) {
  const tags = {};
  for (const part of String(text).split(/\s+(?:\+|and)\s+/)) {
    const match = part.trim().match(/^([a-z_:]+)=([A-Za-z0-9_\-:.]+)$/);
    if (!match) return null; // anything more complex is left to manual review
    tags[match[1]] = match[2];
  }
  return Object.keys(tags).length ? tags : null;
}

const outDir = join(appRoot, "public/symbols");
rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

const symbols = {};
const skipped = {};
for (const geofabrikClass of crosswalk.classes) {
  const { fclass, layer, source_tags_text: tagText } = geofabrikClass;
  if (symbols[fclass]) continue;
  const tags = parseTags(tagText);
  if (!tags) {
    skipped[fclass] = "complex source tags";
    continue;
  }
  const result = matchSymbols(repository, tags, { element_type: "node" });
  if (!result.selected) {
    skipped[fclass] = result.selection_status;
    continue;
  }
  const symbol = repository.symbols.find((item) => item.id === result.selected);
  const asset = assetsById.get(symbol.asset_ids?.[0]);
  if (!asset || asset.download_status !== "downloaded") {
    skipped[fclass] = "asset not downloaded";
    continue;
  }
  const file = asset.local_path.split("/").pop();
  copyFileSync(join(repoRoot, asset.local_path), join(outDir, file));
  symbols[fclass] = {
    symbolId: symbol.id,
    description: symbol.description,
    file: `symbols/${file}`,
    tags,
    layer,
    sha256: asset.content_sha256,
    license: asset.license?.id || "not individually checked",
  };
}

const output = {
  source: "Smart Cartography Symbol Intelligence repository (OpenStreetMap Carto/Symbols, revision 3077058)",
  repositoryId: repository.repository_id,
  generatedBy: "scripts/build-symbol-map.mjs",
  matcher: "matchSymbols() from the repository, Geofabrik class tags as input",
  symbols,
  skipped,
};
writeFileSync(join(appRoot, "src/data/osmSymbols.json"), `${JSON.stringify(output, null, 2)}\n`);
console.log(`${Object.keys(symbols).length} fclass values matched, ${Object.keys(skipped).length} skipped`);
