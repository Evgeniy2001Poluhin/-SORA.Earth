import { useMap } from "react-leaflet";
import { useEffect } from "react";

// Opening the inspector changes the map size without resizing the window.
export function ResizeMap({focus}: {focus?: {lat:number;lon:number}}) {
  const map = useMap();
  const lat = focus?.lat, lon = focus?.lon;
  useEffect(() => {
    if (lat === undefined || lon === undefined) return;
    map.invalidateSize({animate:false});
    map.panInside([lat,lon], {padding:[42,42], animate:false});
  }, [map, lat, lon]);
  useEffect(() => {
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => map.invalidateSize({ animate: false }));
    observer.observe(map.getContainer());
    return () => observer.disconnect();
  }, [map]);
  return null;
}
