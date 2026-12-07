#!/usr/bin/env bash
# Builds the "all of Eretz Israel" offline map files and lays them out in $OUT:
#   maps/base.pmtiles.NNN    OpenStreetMap vector basemap (Protomaps daily build, ODbL), cut to tools/offline/eretz-israel.geojson
#   maps/trails.pmtiles.NNN  marked hiking / bike trails (OSM route relations from Geofabrik, ODbL), coloured by trail marking
#   maps/manifest.json       sizes and parts, read by the app before it offers the download
#   fonts/, sprites/         label glyphs (OpenMapTiles Noto Sans, OFL) and POI icons (Protomaps basemaps-assets)
# Files are split into parts under 50 MB so they can be served from a git branch.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
OUT="${OUT:-$PWD/out}"
WORK="${WORK:-$PWD/work}"
PART=45m
mkdir -p "$OUT/maps" "$OUT/fonts" "$OUT/sprites" "$WORK"
cd "$WORK"

# --- tools
if ! command -v pmtiles >/dev/null; then
  gh release download -R protomaps/go-pmtiles -p '*Linux_x86_64.tar.gz' -O pmtiles.tgz --clobber
  tar xzf pmtiles.tgz pmtiles && sudo mv pmtiles /usr/local/bin/
fi
sudo apt-get -qq update && sudo apt-get -qq install -y osmium-tool gdal-bin jq >/dev/null
if ! command -v tippecanoe >/dev/null; then
  sudo apt-get -qq install -y tippecanoe >/dev/null 2>&1 || {
    git clone -q --depth 1 https://github.com/felt/tippecanoe.git && make -s -C tippecanoe -j"$(nproc)" && sudo make -s -C tippecanoe install; }
fi

# --- 1. OSM vector basemap (Protomaps). Extract from the latest daily build, as their docs recommend.
KEY=$(curl -fsSL https://build-metadata.protomaps.dev/builds.json | jq -r 'map(.key) | sort | last')
echo "Protomaps build: $KEY"
pmtiles extract "https://build.protomaps.com/$KEY" base.pmtiles --region="$HERE/eretz-israel.geojson" --download-threads=8
pmtiles show base.pmtiles | head -30

# --- 2. Marked trails (OSM route relations), from the Geofabrik extract.
for u in https://download.geofabrik.de/asia/israel-and-palestine-latest.osm.pbf \
         https://download.openstreetmap.fr/extracts/asia/israel_and_palestine-latest.osm.pbf \
         https://download.openstreetmap.fr/extracts/asia/israel-latest.osm.pbf; do
  curl -fsSL --retry 3 --retry-delay 10 -o il.osm.pbf "$u" && { echo "OSM extract: $u"; break; } || rm -f il.osm.pbf
done
[ -s il.osm.pbf ] || { echo 'no OSM extract reachable'; exit 1; }
osmium tags-filter il.osm.pbf r/route=hiking,foot,bicycle,mtb -o routes.osm.pbf --overwrite
OSM_CONFIG_FILE="$HERE/osmconf.ini" ogr2ogr -f GeoJSONSeq routes.geojsonl routes.osm.pbf multilinestrings
python3 -I "$HERE/trails.py" routes.geojsonl trails.geojsonl
tippecanoe -q -o trails.pmtiles --force -l trails -Z7 -z14 --drop-smallest-as-needed --no-tile-size-limit \
  --attribution='© OpenStreetMap contributors' trails.geojsonl
pmtiles show trails.pmtiles | head -20

# --- 3. Split into parts and write the manifest.
manifest='{}'
for name in base trails; do
  size=$(stat -c %s "$name.pmtiles")
  split -b "$PART" -d -a 3 "$name.pmtiles" "$OUT/maps/$name.pmtiles."
  parts=$(cd "$OUT/maps" && ls "$name.pmtiles."* | jq -R . | jq -s .)
  psizes=$(cd "$OUT/maps" && for f in "$name.pmtiles."*; do stat -c %s "$f"; done | jq -s .)
  manifest=$(jq --arg n "$name" --argjson s "$size" --argjson p "$parts" --argjson ps "$psizes" \
    '.[$n] = {size: $s, parts: $p, partSizes: $ps}' <<<"$manifest")
done
OSMDATE=$(osmium fileinfo -g header.option.osmosis_replication_timestamp il.osm.pbf 2>/dev/null || true)
jq --arg b "$KEY" --arg t "$(date -u +%FT%TZ)" --arg o "$OSMDATE" \
  '{built: $t, protomaps: $b, osm: $o, files: .}' <<<"$manifest" > "$OUT/maps/manifest.json"
cat "$OUT/maps/manifest.json"

# --- 4. Glyphs (Hebrew, Latin, Arabic ranges) and sprites.
gh release download v2.0 -R openmaptiles/fonts -p 'v2.0.zip' -O fonts.zip --clobber
unzip -q -o fonts.zip -d fonts
RANGES="0-255 256-511 512-767 768-1023 1280-1535 1536-1791 7680-7935 7936-8191 8192-8447 8448-8703 64256-64511 64512-64767 64768-65023 65024-65279"
copy_font() { # <source fontstack> <name the style asks for>
  mkdir -p "$OUT/fonts/$2"
  for r in $RANGES; do [ -f "fonts/$1/$r.pbf" ] && cp "fonts/$1/$r.pbf" "$OUT/fonts/$2/"; done; }
copy_font "Noto Sans Regular" "Noto Sans Regular"
copy_font "Noto Sans Bold" "Noto Sans Medium"
copy_font "Noto Sans Italic" "Noto Sans Italic"
ls -la "$OUT/fonts/Noto Sans Regular"
git clone -q --depth 1 https://github.com/protomaps/basemaps-assets.git
cp basemaps-assets/sprites/v4/light.json basemaps-assets/sprites/v4/light.png \
   basemaps-assets/sprites/v4/light@2x.json basemaps-assets/sprites/v4/light@2x.png "$OUT/sprites/"
cat > "$OUT/README.md" <<'MD'
# offline-maps (built by .github/workflows/offline-maps.yml, force-pushed, no history)
Map data © OpenStreetMap contributors (ODbL), basemap by Protomaps (ODbL produced work). Fonts: Noto Sans (SIL OFL) via OpenMapTiles. Icons: Protomaps basemaps-assets.
MD
