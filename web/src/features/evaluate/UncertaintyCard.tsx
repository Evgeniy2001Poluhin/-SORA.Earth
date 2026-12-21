import { onlineManager, skipToken, useQuery } from "@tanstack/react-query";
import { OfflineCalculationError } from "@/app/queryClient";
import { ReadTimeoutError } from "@/api/client";
import { calibrationApi } from "@/api/endpoints/calibration";
import type { EvaluateResponse, UncertaintyResponse } from "@/api/types";
import { calculationModelText, compareModelPrediction } from "./calculationModel";
import { SUCCESS_PROBABILITY_NOTE } from "./successProbabilityNote";
import { PROJECT_NUMBERS, projectNumberError } from "@/lib/projectNumbers";
import { modelShare } from "@/lib/format";
import "./uncertainty.css";

interface Props {
  evaluation?: Pick<EvaluateResponse, "model_identity" | "success_probability">;
  revision?: number;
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

function usableVotes(mean: unknown, trees?: UncertaintyResponse["tree_distribution"]): mean is number {
  if (!trees || typeof mean !== "number" || !Number.isFinite(mean) || mean < 0 || mean > 1) return false;
  const { n_trees: count, votes_for: yes, min, max } = trees;
  if (!Number.isSafeInteger(count) || count <= 0 ||
      !Number.isSafeInteger(yes) || yes < 0 || yes > count) return false;

  // Older responses omit both extremes. When available, they also tell us
  // if every tree (or no tree) reached the inclusive 0.5 voting threshold.
  const hasRange = min !== undefined || max !== undefined;
  if (hasRange && (!Number.isFinite(min) || !Number.isFinite(max) || min < 0 || max > 1 || min > max ||
      (min >= 0.5) !== (yes === count) || (max >= 0.5) !== (yes > 0))) return false;

  // A vote is not a probability. Reserve one tree at each reported
  // extreme, then bound the remaining scores by their voting groups.
  if (count === 1) return yes === Number(mean >= 0.5) && (!hasRange || (min === mean && max === mean));
  if (yes === 0 && mean >= 0.5) return false;
  const fixed = hasRange ? min + max : 0;
  const remainingYes = hasRange ? yes - Number(min >= 0.5) - Number(max >= 0.5) : yes;
  const remainingNo = count - (hasRange ? 2 : 0) - remainingYes;
  const low = hasRange ? min : 0;
  const high = hasRange ? max : 1;
  const least = fixed + remainingYes * Math.max(low, 0.5) + remainingNo * low;
  const most = fixed + remainingYes * high + remainingNo * Math.min(high, 0.5);
  return mean >= least / count - 1e-12 && mean <= most / count + 1e-12;
}

function plausibleSpread(mean: number, trees: UncertaintyResponse["tree_distribution"]) {
  const { std, min = 0, max = 1, n_trees: count } = trees;
  if (!Number.isFinite(std) || std < 0 || std > 0.5) return false;
  if (count === 1) return std === 0;
  // The API reports population standard deviation. At least the two
  // observed extremes contribute, and every score lies in [min, max].
  const lower = trees.min === undefined ? 0 : ((mean - min) ** 2 + (max - mean) ** 2) / count;
  const upper = (max - mean) * (mean - min);
  return std ** 2 >= lower - 1e-12 && std ** 2 <= upper + 1e-12;
}

export function UncertaintyCard({ payload, evaluation, revision }: Props) {
  const { budget_usd, co2_reduction_tons_per_year, social_impact_score, project_duration_months } = payload;
  // Historical records use the full API social scale, including zero.
  const hasValidInputs =
    budget_usd !== undefined && !projectNumberError("budget_usd", budget_usd) &&
    co2_reduction_tons_per_year !== undefined && !projectNumberError("co2_reduction_tons_per_year", co2_reduction_tons_per_year) &&
    social_impact_score !== undefined && Number.isFinite(social_impact_score) &&
    social_impact_score >= 0 && social_impact_score <= PROJECT_NUMBERS.social_impact_score.max &&
    project_duration_months !== undefined && !projectNumberError("project_duration_months", project_duration_months);
  const body = hasValidInputs ? {
    budget: budget_usd,
    co2_reduction: co2_reduction_tons_per_year,
    social_impact: social_impact_score,
    duration_months: project_duration_months,
  } : undefined;
  const isFormulaEstimate = evaluation?.model_identity === "formula:macro";
  const q = useQuery({
    queryKey: ["uncertainty", body, revision, evaluation?.model_identity, evaluation?.success_probability],
    // This POST belongs to the displayed assessment. Never queue its
    // inputs for a later reconnect or retry a failed calculation silently.
    queryFn: body && !isFormulaEstimate ? ({ signal }) => {
      if (!onlineManager.isOnline()) throw new OfflineCalculationError();
      return calibrationApi.uncertainty(body, signal);
    } : skipToken,
    networkMode: "always",
    refetchOnReconnect: false,
    refetchOnWindowFocus: false,
    retry: false,
    gcTime: 0,
    refetchOnMount: "always",
  });
  if (budget_usd === undefined || !Number.isFinite(budget_usd) || budget_usd <= 0) return null;
  if (!body && !isFormulaEstimate) {
    return <p className="muted" role="status">Tree vote is unavailable. Check the project inputs.</p>;
  }

  const mean = q.data?.prediction?.mean;
  const trees = q.data?.tree_distribution;
  const usable = usableVotes(mean, trees);
  const confidence = q.data?.confidence;
  const showAgreement = usable && trees && plausibleSpread(mean, trees) &&
    confidence === (trees.std < 0.1 ? "high" : trees.std < 0.2 ? "medium" : "low");
  const loading = q.isPending || q.isFetching;
  const match = compareModelPrediction(evaluation, q.data);
  const mismatch = usable && (match === "model_mismatch" || match === "prediction_mismatch");
  const showVotes = !isFormulaEstimate && !loading && !q.isError && usable && !mismatch;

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

      {isFormulaEstimate ? (
        <p className="muted">Tree vote is unavailable for formula-based probability.</p>
      ) : loading ? (
        <p className="muted" role="status">Loading tree vote…</p>
      ) : !q.isError && mismatch ? (
        <p className="muted" role="alert">
          {match === "model_mismatch" ? "Tree vote used a different model from this evaluation." : "The forest probability differs from this evaluation."} Run a new evaluation to see its tree vote.
        </p>
      ) : showVotes ? (
        <div style={{ padding: "16px 0", fontSize: "14px" }}>
          <p className="muted">{match === "match"
            ? "Model used for this tree vote: " + calculationModelText(q.data?.model_identity)
            : "Model match to this evaluation could not be verified."}</p>
          <div title={SUCCESS_PROBABILITY_NOTE} style={{ fontSize: "28px", fontWeight: "600", color: "var(--text)", marginBottom: "8px" }}>
            {modelShare(mean, 1)}
          </div>
          <div className="muted">Mean probability across trees</div>
          <div style={{ color: "var(--muted)" }}>
            {trees?.votes_for} of {trees?.n_trees} trees vote positive (score ≥ 50%)
          </div>
          <p className="uc-explanation">
            The model estimates a label based on administrative status and closing date.
            Agreement among trees does not establish project success.
          </p>
        </div>
      ) : (
        <>
          <p className="muted" role="alert">{q.error instanceof OfflineCalculationError
            ? "Offline. Tree vote was not requested. Reconnect and retry."
            : q.error instanceof ReadTimeoutError ? "Tree vote timed out after 10 seconds. Retry when ready."
            : q.isError ? "Tree vote is unavailable." : "No usable tree votes were returned."}</p>
          <button type="button" className="wi-retry" onClick={() => void q.refetch()}>Retry tree vote</button>
        </>
      )}
    </section>
  );
}
