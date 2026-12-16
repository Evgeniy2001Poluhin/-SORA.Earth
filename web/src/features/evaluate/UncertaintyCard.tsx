import { useQuery } from "@tanstack/react-query";
import { calibrationApi } from "@/api/endpoints/calibration";
import { SUCCESS_PROBABILITY_NOTE } from "./successProbabilityNote";
import "./uncertainty.css";

interface Props {
  payload: {
    budget_usd?: number;
    co2_reduction_tons_per_year?: number;
    social_impact_score?: number;
    project_duration_months?: number;
  };
}

const CONF_COLOR: Record<string, string> = {
  high:   "#2FE0A6",
  medium: "#F5C84B",
  low:    "#EF4444",
};

export function UncertaintyCard({ payload }: Props) {
  const body = {
    budget: Number(payload.budget_usd ?? 0),
    co2_reduction: Number(payload.co2_reduction_tons_per_year ?? 0),
    social_impact: Number(payload.social_impact_score ?? 0),
    duration_months: Number(payload.project_duration_months ?? 1),
  };

  const enabled = Number.isFinite(body.budget) && body.budget > 0;
  const q = useQuery({
    queryKey: ["uncertainty", body],
    queryFn: () => calibrationApi.uncertainty(body),
    enabled,
  });
  if (!enabled) return null;

  const mean = q.data?.prediction?.mean;
  const nTrees = q.data?.tree_distribution?.n_trees;
  const votesFor = q.data?.tree_distribution?.votes_for;
  // A unanimous vote against success can legitimately return zero.
  const usable = typeof mean === "number" && Number.isFinite(mean) && mean >= 0 && mean <= 1 &&
    typeof nTrees === "number" && Number.isInteger(nTrees) && nTrees > 0 &&
    typeof votesFor === "number" && Number.isInteger(votesFor) && votesFor >= 0 && votesFor <= nTrees;
  const confidence = q.data?.confidence;
  const showAgreement = confidence === "high" || confidence === "medium" || confidence === "low";
  const loading = q.isPending || q.isFetching;
  const showVotes = !loading && !q.isError && usable;

  return (
    <section className="uncertainty-card" aria-label="RandomForest tree vote">
      <div className="uncertainty-head">
        <div className="eyebrow">Tree vote (RandomForest) · unvalidated</div>
        {showVotes && showAgreement && (
          <span className="uc-badge" style={{ background: CONF_COLOR[confidence] + "22", color: CONF_COLOR[confidence], borderColor: CONF_COLOR[confidence] }}>
            {confidence.toUpperCase()} TREE AGREEMENT
          </span>
        )}
      </div>

      {loading ? (
        <p className="muted" role="status">Loading tree vote…</p>
      ) : showVotes ? (
        <div style={{ padding: "16px 0", fontSize: "14px" }}>
          <div title={SUCCESS_PROBABILITY_NOTE} style={{ fontSize: "28px", fontWeight: "600", color: "var(--text)", marginBottom: "8px" }}>
            {(mean * 100).toFixed(1)}%
          </div>
          <div className="muted">Mean probability across trees</div>
          <div style={{ color: "var(--muted)" }}>
            {votesFor} of {nTrees} trees vote for success
          </div>
        </div>
      ) : (
        <>
          <p className="muted" role="alert">{q.isError ? "Tree vote is unavailable." : "No usable tree votes were returned."}</p>
          <button type="button" className="ev-tab" onClick={() => void q.refetch()}>Retry tree vote</button>
        </>
      )}
    </section>
  );
}
