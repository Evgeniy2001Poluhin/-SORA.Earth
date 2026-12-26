/**
 * The Tooltip's inner content for a region marker on RussiaMap.
 *
 * Extracted so it can be tested without the map — react-leaflet's `Tooltip`
 * renders as a layer, not an element, and clicking a region means finding and
 * clicking that layer, which left the tooltip's content claims untestable.
 * RussiaMap.tsx had no tests at all.
 */
import type { EnrichedRussianRegion } from "@/data/russia_regions";
import { esgColor } from "./regionScale";
import { staleShortText } from "./regionProvenance";

interface RegionTooltipBodyProps {
  region: EnrichedRussianRegion;
}

export default function RegionTooltipBody({ region: r }: RegionTooltipBodyProps) {
  const staleText = staleShortText(r.staleSince);
  return (
    <>
      <strong>{r.capital}</strong>
      {r.capital !== r.name && <div style={{ fontSize: 12 }}>{r.name}</div>}
      <div style={{ fontSize: 12, opacity: 0.9 }}>
        {r.district} · {(r.population / 1e6).toLocaleString("ru-RU", { maximumFractionDigits: 2 })} млн
        {r.esgScore != null ? ` · ESG ${r.esgScore}` : " · ESG · Нет балла"}
      </div>
      {r.esgBreakdown && (
        <div style={{ fontSize: 12, marginTop: 2, display: "flex", gap: 6 }}>
          <span style={{ borderBottom: `2px solid ${esgColor(r.esgBreakdown.e_score)}` }}>E{r.esgBreakdown.e_score.toFixed(1)}</span>
          <span style={{ borderBottom: `2px solid ${esgColor(r.esgBreakdown.s_score)}` }}>S{r.esgBreakdown.s_score.toFixed(1)}</span>
          <span style={{ borderBottom: `2px solid ${esgColor(r.esgBreakdown.g_score)}` }}>G{r.esgBreakdown.g_score.toFixed(1)}</span>
        </div>
      )}
      {staleText && (
        <div style={{ fontSize: 12, marginTop: 4, color: "#ffafa8" }}>
          {staleText}
        </div>
      )}
    </>
  );
}
