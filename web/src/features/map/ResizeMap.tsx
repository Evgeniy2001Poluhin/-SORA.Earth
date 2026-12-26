import { useMap } from "react-leaflet";
import { useEffect } from "react";

// Opening the inspector changes the map size without resizing the window.
export function ResizeMap({focus}: {focus?: {lat:number;lon:number}}) {
  const map = useMap();
  const lat = focus?.lat, lon = focus?.lon;
  // Leaflet focuses the map on mousedown and restores only window scroll.
  // Inside a scrolling panel that can move the marker away before mouseup.
  useEffect(() => {
    const box = map.getContainer();
    function focusMarker(event: MouseEvent) {
      if (event.button !== 0 || !(event.target instanceof Element) ||
          !event.target.closest(".leaflet-interactive")) return;
      if (document.activeElement !== box) box.focus({ preventScroll: true });
    }
    box.addEventListener("mousedown", focusMarker, true);
    return () => box.removeEventListener("mousedown", focusMarker, true);
  }, [map]);

  useEffect(() => {
    // The search result can already have focus when the inspector opens.
    // Re-check the marker against the new size even for identical coordinates.
    function fitSelection() {
      map.invalidateSize({ animate: false });
      if (lat !== undefined && lon !== undefined) {
        map.panInside([lat, lon], { padding: [54, 42], animate: false });
      }
    }
    fitSelection();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(fitSelection);
    observer.observe(map.getContainer());
    return () => observer.disconnect();
  }, [map, lat, lon]);
  return null;
}
