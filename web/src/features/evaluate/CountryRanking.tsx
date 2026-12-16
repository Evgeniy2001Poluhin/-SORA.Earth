import { useMemo } from "react";
import type { EvaluateRankingEntry, EvaluateRankingResponse } from "@/api/types";

/** A ranking entry that actually carries a score. */
type ScoredRow = EvaluateRankingEntry & { total_score: number };

const isScored = (r: EvaluateRankingEntry | null): r is ScoredRow =>
  typeof r?.country === "string" && r.country.trim() !== "" && Number.isFinite(r.total_score);

type Props = {
  data: EvaluateRankingResponse | undefined;
  status: "idle" | "pending" | "error" | "success";
  currentCountry: string;
  onPickCountry: (c: string) => void;
  onRetry?: () => void;
};

export default function CountryRanking(props: Props) {
  const { data, status, currentCountry, onPickCountry, onRetry } = props;
  // /evaluate/ranking emits {country, error} for countries that failed to score;
  // those rows have no total_score to render.
  const rows = useMemo(() => Array.isArray(data?.ranking) ? data.ranking.filter(isScored) : [], [data]);
  const maxScore = useMemo(() => {
    let m = 100;
    for (const r of rows) if (r.total_score > m) m = r.total_score;
    return m;
  }, [rows]);

  // No count while loading. The number was typed into this string, so it read
  // 27 whatever the server was about to score. The server's own `count` arrives
  // with the response, not before it.
  if (status === "pending") {
    return <div className="cr-empty" role="status">Scoring countries...</div>;
  }
  if (status === "idle") {
    return <div className="cr-empty">Run an evaluation first to see country ranking.</div>;
  }
  if (status === "error" || rows.length === 0) {
    return (
      <div className="cr-empty">
        <p role="alert">{status === "error" ? "Country ranking is unavailable." : "No country scores were returned."}</p>
        {onRetry && <button type="button" className="ev-tab" onClick={onRetry}>Retry country ranking</button>}
      </div>
    );
  }

  return (
    <div className="cr">
      <div className="cr-head">
        <span>COUNTRY</span>
        <span>SCORE</span>
        <span>RISK</span>
      </div>
      {rows.slice(0, 15).map((r, i) => {
        const pct = (r.total_score / maxScore) * 100;
        const me = r.country === currentCountry;
        const risk = typeof r.risk_level === "string" ? r.risk_level : "";
        const riskClass = "cr-risk " + risk.toLowerCase();
        const title = "env " + r.environment_score + " soc " + r.social_score + " eco " + r.economic_score;
        return (
          <button
            key={r.country}
            className={"cr-row" + (me ? " me" : "")}
            onClick={() => onPickCountry(r.country)}
            title={title}
          >
            <span className="cr-rank">{i + 1}</span>
            <span className="cr-name">{r.country}</span>
            <span className="cr-track">
              <span className="cr-fill" style={{ width: pct + "%" }} />
            </span>
            <span className="cr-score">{r.total_score.toFixed(1)}</span>
            <span className={riskClass}>{risk}</span>
          </button>
        );
      })}
    </div>
  );
}
