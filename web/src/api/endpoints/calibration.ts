import { IncompleteResponseError, postCalculation, withReadDeadline } from "../client";
import type { DiscrepancyResponse, UncertaintyResponse, ExplainLocalRequest } from "../types";
import { isMock } from "../mock";
const delay=<T,>(v:T,ms=300)=>new Promise<T>(r=>setTimeout(()=>r(v),ms));
const DISC:DiscrepancyResponse={
  models:{rf_v1:{proba:0.712,weight:0.34},stacking_v2:{proba:0.723,weight:0.33},calibrated_v2:{proba:0.720,weight:0.33,near_deterministic:false}},
  consensus:{weighted_proba:0.7183,method:"weighted_avg"},
  divergence:{max_spread:0.011,std:0.0046,max_pair:["stacking_v2","rf_v1"]},
  tree_uncertainty:{std:0.031,ci_90:[0.672,0.774],n_trees:100},
  recommendation:"consensus"};
const UNC:UncertaintyResponse={
  probability:72.3,
  prediction:{mean:0.723,median:0.720,lower_90:0.672,upper_90:0.774},
  tree_distribution:{std:0.031,n_trees:100,min:0.610,max:0.845,p5:0.672,p95:0.774,votes_for:100},
  confidence:"high",
  uncertainty:{method:"RF tree variance",mean:72.3,std:3.1,ci_90:[67.2,77.4],n_trees:100},
  reliability:"high"};
export const calibrationApi={
  discrepancy:(b:ExplainLocalRequest & { category: string; region: string })=>isMock?delay(DISC):postCalculation<DiscrepancyResponse>("/calibration/discrepancy", b),
  uncertainty:(b:ExplainLocalRequest, signal?:AbortSignal)=>isMock?delay(UNC):withReadDeadline(
    signal, "Tree vote timed out", request => postCalculation<UncertaintyResponse>("/predict/uncertainty", b, request),
  ),
};
export interface CalibrationDataset{probs:number[];labels:number[];n_bins?:number}
export interface BrierResult{brier:number;ece:number;n_samples:number;n_bins:number}
export interface ReliabilityResult{n_samples:number;n_bins:number;base_rate:number;brier:number;ece:number;curve:{bin_lower:number[];bin_upper:number[];mean_predicted:(number|null)[];mean_observed:(number|null)[];count:number[]};murphy:{reliability:number;resolution:number;uncertainty:number}}
// Local examples use the same inputs as the panel. Validate server results against
// those inputs too, since every example has the same sample and bin counts.
function sampleStats({ probs, labels, n_bins: bins = 10 }: CalibrationDataset) {
  const size = probs.length;
  if (!size || labels.length !== size || !Number.isInteger(bins) || bins < 2 || bins > 50) {
    throw new IncompleteResponseError("Invalid calibration dataset");
  }
  const groups = Array.from({ length: bins }, () => ({ n: 0, predicted: 0, observed: 0 }));
  let positives = 0, squaredError = 0;
  // Match bisect_right on the server's unrounded interior boundaries.
  // Division by a bin width can put 0.3 to the left of the 30% boundary.
  const edges = Array.from({ length: bins - 1 }, (_, i) => (i + 1) / bins);
  for (let i = 0; i < size; i++) {
    const p = probs[i], y = labels[i];
    if (!fraction(p) || (y !== 0 && y !== 1)) throw new IncompleteResponseError("Invalid observation");
    const next = edges.findIndex(edge => p < edge);
    const bin = groups[next === -1 ? bins - 1 : next];
    bin.n++;
    bin.predicted += p;
    bin.observed += y;
    squaredError += (p - y) ** 2;
    positives += y;
  }
  return { size, groups, rate: positives / size, brier: squaredError / size };
}

type SampleStats = ReturnType<typeof sampleStats>;
type Curve = ReliabilityResult["curve"];

// app/calibration_metrics.py uses the reported four-decimal means for the
// binned metrics, but unrounded predictions for Brier.
function binnedStats({ size, groups, rate }: SampleStats, curve: Curve) {
  let ece = 0, reliability = 0, resolution = 0;
  for (const [i, group] of groups.entries()) {
    if (!group.n) continue;
    const weight = group.n / size;
    const predicted = curve.mean_predicted[i]!, observed = curve.mean_observed[i]!;
    ece += weight * Math.abs(predicted - observed);
    reliability += weight * (predicted - observed) ** 2;
    resolution += weight * (observed - rate) ** 2;
  }
  return { ece, murphy: { reliability, resolution, uncertainty: rate * (1 - rate) } };
}

function localReliability(stats: SampleStats): ReliabilityResult {
  const { groups, size, brier, rate } = stats;
  const round = (v: number) => Number(v.toFixed(4));
  const curve = {
    bin_lower: groups.map((_, i) => round(i / groups.length)),
    bin_upper: groups.map((_, i) => round((i + 1) / groups.length)),
    count: groups.map(g => g.n),
    mean_predicted: groups.map(g => g.n ? round(g.predicted / g.n) : null),
    mean_observed: groups.map(g => g.n ? round(g.observed / g.n) : null),
  };
  return { n_samples: size, n_bins: groups.length, base_rate: rate, brier, curve, ...binnedStats(stats, curve) };
}

function fraction(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

const matches = (actual: number, expected: number, tolerance = 0.0000005) =>
  fraction(actual) && Math.abs(actual - expected) <= tolerance + 1e-12;

function matchesDataset(summary: BrierResult, stats: SampleStats) {
  return summary?.n_samples === stats.size && summary.n_bins === stats.groups.length
    && matches(summary.brier, stats.brier) && fraction(summary.ece);
}

function completeDiagram(result: ReliabilityResult, stats: SampleStats) {
  const { curve, murphy, n_bins: bins } = result;
  if (!matches(result.base_rate, stats.rate) || !murphy || !curve) return false;

  const { bin_lower, bin_upper, count, mean_predicted, mean_observed } = curve;
  if (![bin_lower, bin_upper, count, mean_predicted, mean_observed]
    .every(column => Array.isArray(column) && column.length === bins)) return false;

  // The API rounds equal-width boundaries and bin means to four decimal places.
  const rounding = 0.00005 + Number.EPSILON;
  for (let i = 0; i < bins; i++) {
    const low = bin_lower[i], high = bin_upper[i];
    const predicted = mean_predicted[i], observed = mean_observed[i];
    if (!fraction(low) || !fraction(high) || Math.abs(low - i / bins) > rounding
      || Math.abs(high - (i + 1) / bins) > rounding) return false;
    const group = stats.groups[i];
    if (count[i] !== group.n) return false;
    if (group.n === 0) {
      if (predicted !== null || observed !== null) return false;
    } else if (predicted === null || observed === null || predicted < low || predicted > high
      || !matches(predicted, group.predicted / group.n, rounding)
      || !matches(observed, group.observed / group.n, rounding)) {
      return false;
    }
  }
  const expected = binnedStats(stats, curve);
  return matches(result.ece, expected.ece) && matches(murphy.reliability, expected.murphy.reliability)
    && matches(murphy.resolution, expected.murphy.resolution)
    && matches(murphy.uncertainty, expected.murphy.uncertainty);
}

export const calibrationQualityApi = {
  async brier(dataset: CalibrationDataset) {
    const stats = sampleStats(dataset);
    if (isMock) {
      const { brier, ece, n_bins, n_samples } = localReliability(stats);
      return delay({ brier, ece, n_bins, n_samples });
    }
    const result = await postCalculation<BrierResult>("/calibration/brier", dataset);
    // This endpoint omits the curve. Allow both bin means to round at a tie.
    if (!matchesDataset(result, stats) || !matches(result.ece, localReliability(stats).ece, 0.0002005)) {
      throw new IncompleteResponseError("Invalid Brier summary");
    }
    return result;
  },
  async reliability(dataset: CalibrationDataset) {
    const stats = sampleStats(dataset);
    if (isMock) return delay(localReliability(stats));
    const result = await postCalculation<ReliabilityResult>("/calibration/reliability", dataset);
    if (!matchesDataset(result, stats) || !completeDiagram(result, stats)) {
      throw new IncompleteResponseError("Invalid reliability diagram");
    }
    return result;
  },
};
