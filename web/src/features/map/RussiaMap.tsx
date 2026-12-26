import { MapContainer, TileLayer, CircleMarker, GeoJSON, Pane, useMap, AttributionControl } from "react-leaflet";
import { Path, type LatLngBoundsExpression, type Layer, type PathOptions } from "leaflet";
import type { Feature, FeatureCollection, Geometry } from "geojson";
import { useEffect, useState, useMemo } from "react";
import "leaflet/dist/leaflet.css";
import "./map.css";
import { ResizeMap } from "./ResizeMap";
import { useBasemap } from "./useBasemap";
import { TILE_URL, TILE_ATTRIBUTION, TILE_MAX_NATIVE_ZOOM } from "./tiles";
import { esgColor } from "./regionScale";
import { FD_COLORS, type RussianRegion, type EnrichedRussianRegion } from "@/data/russia_regions";
import RegionTooltipBody from "./RegionTooltipBody";

/** /geo/russia.geo.json keys each polygon by the same region code as RUSSIA_REGIONS. */
type RegionFeature = Feature<Geometry, { code: string }>;

const B: LatLngBoundsExpression = [[41, 19], [82, 185]];
const radByPop = (p: number) => 4 + Math.min(8, Math.log10(Math.max(p, 1000)) - 3);
const radByEsg = (s?: number) => s == null ? 5 : Math.max(4, 4 + (s - 40) / 15);

function FitOnMount() {
  const map = useMap();
  useEffect(() => { map.fitBounds(B); }, [map]);
  return null;
}

const FD_FILL: Record<string, string> = {
  "ЦФО": "#7493C7", "СЗФО": "#6BC7C7", "ЮФО": "#74C7A9", "СКФО": "#C7B363",
  "ПФО": "#C7A05E", "УФО": "#C77979", "СФО": "#9782C7", "ДФО": "#C77DAD",
};

export type MapMode = "population" | "esg";

interface Props {
  height?: number | string;
  mode: MapMode;
  onSelect: (r: RussianRegion) => void;
  visible: EnrichedRussianRegion[];
  selectedCode?: string;
}

export default function RussiaMap({ height = 560, mode, onSelect, visible, selectedCode }: Props) {
  const { ref: tileRef, eventHandlers: tileEvents, notice } = useBasemap("ru");
  const [geo, setGeo] = useState<FeatureCollection<Geometry, { code: string }> | null>(null);
  useEffect(() => {
    fetch("/geo/russia.geo.json").then(r => r.json()).then(setGeo).catch(() => setGeo(null));
  }, []);

  const byCode = useMemo(() => new Map(visible.map(r => [r.code, r])), [visible]);
  const [hover, setHover] = useState<{ code: string; below: boolean } | null>(null);
  const preview = hover && byCode.get(hover.code);
  // Leaflet binds polygon hover and click handlers once per layer. Rebind
  // when the visible set or the colour after a data retry changes.
  const layerKey = mode + visible.map(r => r.code + (mode === "esg" ? esgColor(r.esgScore) : "")).join(",");

  const geoStyle = (feat?: RegionFeature): PathOptions => {
    const r = feat && byCode.get(feat.properties.code);
    const fill = !r ? "#5A6068" : mode === "esg" ? esgColor(r.esgScore) : FD_FILL[r.district];
    return { fillColor: fill, color: "rgba(255,255,255,0.22)", weight: 0.75,
             fillOpacity: r ? 0.18 : 0.03, opacity: r ? 0.5 : 0.08 };
  };

  const onEachFeature = (feat: RegionFeature, layer: Layer) => {
    const r = byCode.get(feat.properties.code);
    // Only Path layers carry setStyle; GeoJSON polygons always are, but narrow
    // rather than assert so a non-path layer cannot throw at runtime.
    if (!r || !(layer instanceof Path)) return;
    layer.on({
      mouseover: () => layer.setStyle({ weight: 1.5, color: "#fff", fillOpacity: 0.32 }),
      mouseout:  () => layer.setStyle(geoStyle(feat)),
      click:     () => onSelect(r),
    });
  };

  return (
    <div className="map-wrap" style={{ height, position: "relative" }}>
      {/* Keep the preview in the canvas, away from zoom controls and credits.
          A Leaflet tooltip centred on the dot clips along either edge. */}
      {hover && preview && (
        <div role="tooltip" className="esg-tooltip ru-preview" style={hover.below ? { bottom: 22 } : { top: 10 }}>
          <RegionTooltipBody region={preview} />
        </div>
      )}
      {/* `maxBounds` and no `noWrap`, deliberately and not by oversight.
          B reaches longitude 185 because Chukotka is east of the antimeridian,
          and Leaflet serves that strip from the wrapped copy of the world --
          `noWrap` would leave the far east as empty grey. Bounding the view
          instead keeps the map from wandering into repeated copies, which is
          the behaviour being fixed, without cutting off Russian territory.
          The default `attributionControl` is left off the MapContainer and
          `<AttributionControl prefix={false}>` is rendered instead: OSM's
          own tile usage policy only requires crediting OpenStreetMap (the
          `TileLayer`'s `attribution` below) — "Leaflet"'s own credit is
          that library's default `prefix`, not anything OSM requires, and
          `prefix={false}` is Leaflet's documented way to drop it. */}
      <MapContainer
        bounds={B}
        minZoom={3}
        maxZoom={10}
        scrollWheelZoom
        attributionControl={false}
        maxBounds={B}
        maxBoundsViscosity={1.0}
        style={{ height: "100%", width: "100%", background: "var(--bg-1)" }}
      >
        <AttributionControl prefix={false} />
        <FitOnMount />
        <ResizeMap focus={visible.length === 1 ? visible[0] : visible.find(r => r.code === selectedCode)} />
        <TileLayer
          ref={tileRef}
          eventHandlers={tileEvents}
          url={TILE_URL}
          attribution={TILE_ATTRIBUTION}
          maxNativeZoom={TILE_MAX_NATIVE_ZOOM}
        />
        {/* Late polygon loads and filter changes must never cover point targets. */}
        <Pane name="region-boundaries" style={{ zIndex: 350 }}>
          {geo && <GeoJSON key={layerKey} data={geo} style={geoStyle} onEachFeature={onEachFeature} />}
        </Pane>
        {visible.map(r => {
          const missing = mode === "esg" && r.esgScore == null;
          const fill = mode === "esg" ? esgColor(r.esgScore) : FD_COLORS[r.district];
          const radius = mode === "esg" ? radByEsg(r.esgScore) : radByPop(r.population);
          return (
            <CircleMarker
              key={`${r.code}-${mode}-${selectedCode === r.code}`}
              pane={selectedCode === r.code ? "markerPane" : "overlayPane"}
              center={[r.lat, r.lon]}
              radius={radius}
              pathOptions={{
                fillColor: fill, color: "#fff", weight: selectedCode === r.code ? 3 : 1.25,
                fillOpacity: missing ? 0.4 : 0.9, dashArray: missing ? "3 3" : undefined,
              }}
              eventHandlers={{
                mouseover: ({ containerPoint }) => setHover({ code: r.code, below: containerPoint.y < 120 }),
                mouseout: () => setHover(null),
                click: () => { setHover(null); onSelect(r); },
              }}
            />
          );
        })}
      </MapContainer>
      {notice}
    </div>
  );
}
