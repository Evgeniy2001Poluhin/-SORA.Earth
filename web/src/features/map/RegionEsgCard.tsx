/**
 * The ESG block of a region's card.
 *
 * Extracted from `RussiaMapModal` so it can be asserted on directly: the map is
 * react-leaflet, and selecting a region in jsdom means clicking a layer rather
 * than an element, which left this block — the part that makes claims about a
 * number — untestable. `RussiaMapModal.tsx` had no tests at all.
 */
import { Link } from "react-router-dom";
import type { MapMode } from "./RussiaMap";
import { ScoreKindNote, StaleNote } from "./ProvenanceNotes";
import { esgColor } from "./regionScale";
import { sourcesUsedCount, regionSourceName, regionTimestamp } from "./regionProvenance";

export type RegionEsgBreakdown = {
  e_score?: number | null;
  s_score?: number | null;
  g_score?: number | null;
};

export type RegionEsgCardProps = {
  score: number;
  breakdown?: RegionEsgBreakdown | null;
  /** The source names the score stands on. Its count is shown; no denominator is. */
  sourcesUsed?: string[] | null;
  /** The aggregator's own `SCORE_KIND`, carried with the score. */
  scoreKind?: string | null;
  /** The reference period of the data behind it, from the rosstat snapshot. */
  scoreVintage?: string | null;
  /** When the stored score changed -- not when its inputs were measured. */
  updatedAt?: string | null;
  /** When the region's score stopped being confirmed by fresh data. */
  staleSince?: string | null;
  /** Region code for the link to the detail page. */
  code?: string | null;
  regionMode?: MapMode;
};

function Row({ k, v, color }: { k: string; v: string; color?: string }) {
  return (
    <div style={{ display: "flex", justifyContent: "space-between", padding: "6px 0", borderBottom: "1px solid #1a1d20" }}>
      <span style={{ opacity: 0.6 }}>{k}</span>
      <span style={{ display: "flex", alignItems: "center", gap: 6 }}>
        {color && <span style={{ width: 8, height: 8, borderRadius: "50%", background: color }} />}
        {v}
      </span>
    </div>
  );
}

export default function RegionEsgCard({
  score, breakdown, sourcesUsed, scoreKind, scoreVintage, updatedAt, staleSince, code, regionMode,
}: RegionEsgCardProps) {
  const sourceCount = sourcesUsedCount(sourcesUsed);
  return (
    <div style={{ marginTop: 10, paddingTop: 10, borderTop: "1px solid #1a1d20" }}>
      <div style={{ fontSize: 12, color: "var(--text)", marginBottom: 6, textTransform: "uppercase", letterSpacing: 0.5 }}>
        Индекс ESG
      </div>

      <ScoreKindNote scoreKind={scoreKind} scoreVintage={scoreVintage} />
      <StaleNote staleSince={staleSince} />

      <Row k="Итог" v={Number(score).toFixed(1)} color={esgColor(score)} />
      {breakdown && (
        <>
          <Row k="E · Экология" v={Number(breakdown.e_score).toFixed(1)} color={esgColor(breakdown.e_score ?? undefined)} />
          <Row k="S · Общество" v={Number(breakdown.s_score).toFixed(1)} color={esgColor(breakdown.s_score ?? undefined)} />
          <Row k="G · Управление" v={Number(breakdown.g_score).toFixed(1)} color={esgColor(breakdown.g_score ?? undefined)} />
        </>
      )}

      {sourceCount != null && (
        <Row k="Источников использовано" v={String(sourceCount)} />
      )}

      {sourcesUsed?.length ? (
        <ul className="ru-sources">
          {sourcesUsed.map(source => <li key={source}>{regionSourceName(source)}</li>)}
        </ul>
      ) : <p className="ru-note">Источники оценки не указаны.</p>}

      {updatedAt && (
        <div style={{ marginTop: 4, fontSize: 12, color: "var(--muted)" }}>
          Изменение оценки · {regionTimestamp(updatedAt)}
        </div>
      )}

      {code && (
        <div style={{ marginTop: 8 }}>
          <Link to={`/region/${code}`} state={{ regionMode }} style={{ fontSize: 14, color: "var(--planet)", display: "inline-flex", paddingBlock: 8 }}>
            Подробнее →
          </Link>
        </div>
      )}
    </div>
  );
}
