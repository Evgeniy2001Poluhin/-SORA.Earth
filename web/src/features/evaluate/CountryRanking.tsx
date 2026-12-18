import { useMemo } from "react";
import { isEsgScore, recordedScore } from "@/lib/format";
import type { EvaluateRankingEntry, EvaluateRankingResponse } from "@/api/types";

/** A ranking entry that actually carries a score. */
type ScoredRow = EvaluateRankingEntry & { total_score: number };

const MAX_VISIBLE_COUNTRIES = 15;

const isScored = (r: EvaluateRankingEntry | null): r is ScoredRow =>
  typeof r?.country === "string" && r.country.trim() !== "" && r.error == null && isEsgScore(r.total_score);

// Every attempted country gets a row, including those without a score.
// Check the entire response before filtering errors or selecting the top 15.
function rankingIssue(data: EvaluateRankingResponse | undefined, entries: EvaluateRankingEntry[]) {
  if (data?.count !== undefined && data.count !== entries.length) {
    return "Country count does not match the returned results.";
  }
  const countries = new Set<string>();
  for (const entry of entries) {
    if (typeof entry?.country !== "string") continue;
    const name = entry.country.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
    if (!name) continue;
    if (countries.has(name)) return "The ranking lists a country more than once.";
    countries.add(name);
  }
  return null;
}

type Props = {
  data: EvaluateRankingResponse | undefined;
  status: "idle" | "pending" | "error" | "success";
  currentCountry: string;
  onPickCountry: (c: string) => void;
  onRetry?: () => void;
};

export default function CountryRanking(props: Props) {
  const { data, status, currentCountry, onPickCountry, onRetry } = props;
  const { rows, attempted, issue } = useMemo(() => {
    const entries = Array.isArray(data?.ranking) ? data.ranking : [];
    const issue = rankingIssue(data, entries);
    return { rows: issue ? [] : entries.filter(isScored), attempted: entries.length, issue };
  }, [data]);
  const coverage = `${rows.length} of ${attempted} countries scored.`;

  if (status === "pending") {
    return <div className="cr-empty" role="status">Scoring countries...</div>;
  }
  if (status === "idle") {
    return <div className="cr-empty">Run an evaluation first to see country ranking.</div>;
  }
  if (status === "error" || rows.length === 0) {
    const problem = status === "error" ? "Country ranking is unavailable." : issue;
    return (
      <div className="cr-empty">
        <p role="alert">
          {problem ?? "No country scores were returned."}
          {!problem && attempted > 0 && ` ${coverage}`}
        </p>
        {onRetry && <button type="button" className="ev-tab" onClick={onRetry}>Retry country ranking</button>}
      </div>
    );
  }

  return (
    <div className="cr">
      <p className="cr-summary muted">
        {coverage}{rows.length > MAX_VISIBLE_COUNTRIES && ` Showing the top ${MAX_VISIBLE_COUNTRIES}.`}
      </p>
      <div className="cr-head">
        <span>COUNTRY</span>
        <span>SCORE</span>
        <span>RISK</span>
      </div>
      {rows.slice(0, MAX_VISIBLE_COUNTRIES).map((r, i) => {
        const me = r.country === currentCountry;
        const risk = typeof r.risk_level === "string" ? r.risk_level : "";
        const riskClass = "cr-risk " + risk.toLowerCase();
        const title = [
          `Environment ${recordedScore(r.environment_score)}`,
          `Social ${recordedScore(r.social_score)}`,
          `Economic ${recordedScore(r.economic_score)}`,
        ].join(" · ");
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
              <span className="cr-fill" style={{ width: r.total_score + "%" }} />
            </span>
            <span className="cr-score">{r.total_score.toFixed(1)}</span>
            <span className={riskClass}>{risk}</span>
          </button>
        );
      })}
    </div>
  );
}
