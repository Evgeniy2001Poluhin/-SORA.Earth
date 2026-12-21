import { useCallback, useMemo, useRef, useState } from "react";
import type { LeafletEventHandlerFnMap, TileLayer } from "leaflet";

// A tile failure is independent of the ESG response. A successful neighbour
// cannot repair a missing tile, and a tile outside the layer no longer counts.
export function useBasemap(language: "en" | "ru") {
  const tiles = useRef<TileLayer | null>(null);
  const failures = useRef(new Set<HTMLImageElement>());
  const [unavailable, setUnavailable] = useState(false);
  const [retrying, setRetrying] = useState(false);
  // react-leaflet replays null → same layer on every render. Only a
  // different instance owns a fresh set of tiles.
  const previous = useRef<TileLayer | null>(null);
  const ref = useCallback((layer: TileLayer | null) => {
    tiles.current = layer;
    if (layer && previous.current !== layer) {
      previous.current = layer;
      failures.current.clear();
      setUnavailable(false);
      setRetrying(false);
    }
  }, []);

  const eventHandlers = useMemo<LeafletEventHandlerFnMap>(() => {
    function clear({ tile }: { tile: HTMLImageElement }) {
      if (failures.current.delete(tile) && !failures.current.size) setUnavailable(false);
    }
    return {
      tileerror({ tile, target }) {
        if (target !== tiles.current || !tile.isConnected) return;
        failures.current.add(tile);
        setUnavailable(true);
      },
      tileunload: clear,
      tileload: clear,
      load() { setRetrying(false); },
    };
  }, []);

  const ru = language === "ru";
  return {
    ref, eventHandlers,
    notice: (unavailable || retrying) && (
      <div className="basemap-notice" lang={language}>
        <span role="status">{retrying
          ? (ru ? "Загрузка фона…" : "Loading background…")
          : (ru ? "Фон карты загружен не полностью." : "Map background could not fully load.")}</span>
        <button type="button" className="basemap-retry" disabled={retrying} onClick={(event) => {
          if (!tiles.current || retrying) return;
          // Keep the keyboard in this map when the retry button disappears.
          event.currentTarget.closest(".map-wrap")?.querySelector<HTMLElement>(".leaflet-container")?.focus({ preventScroll: true });
          setRetrying(true);
          tiles.current.redraw();
        }}>
          {ru ? "Повторить загрузку фона" : "Retry background"}
        </button>
      </div>
    ),
  };
}
