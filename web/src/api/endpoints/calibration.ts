import { IncompleteResponseError, postCalculation } from "../client";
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
  discrepancy:(b:ExplainLocalRequest)=>isMock?delay(DISC):postCalculation<DiscrepancyResponse>("/calibration/discrepancy", b),
  uncertainty:(b:ExplainLocalRequest)=>isMock?delay(UNC):postCalculation<UncertaintyResponse>("/predict/uncertainty", b),
};
export interface CalibrationDataset{probs:number[];labels:number[];n_bins?:number}
export interface BrierResult{brier:number;ece:number;n_samples:number;n_bins:number}
export interface ReliabilityResult{n_samples:number;n_bins:number;base_rate:number;brier:number;ece:number;curve:{bin_lower:number[];bin_upper:number[];mean_predicted:(number|null)[];mean_observed:(number|null)[];count:number[]};murphy:{reliability:number;resolution:number;uncertainty:number}}
const mockBrier=(d:CalibrationDataset):BrierResult=>({brier:0.163,ece:0.153,n_samples:d.probs.length||80,n_bins:d.n_bins||10});
const mockReliability=(d:CalibrationDataset):ReliabilityResult=>({
  n_samples:d.probs.length||80,n_bins:10,base_rate:0.234,brier:0.163,ece:0.153,
  curve:{bin_lower:[0,.1,.2,.3,.4,.5,.6,.7,.8,.9],bin_upper:[.1,.2,.3,.4,.5,.6,.7,.8,.9,1],
    mean_predicted:[.05,.14,.24,.34,.44,.54,.64,.75,.88,.95],
    mean_observed:[.25,.14,.16,.57,null,.66,.74,.78,1,1],
    count:[6,8,10,9,0,11,12,8,9,7]},
  murphy:{reliability:0.032,resolution:0.099,uncertainty:0.234}});

function fraction(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

function matchesDataset(summary: BrierResult, dataset: CalibrationDataset) {
  return summary?.n_samples === dataset.probs.length && summary.n_samples > 0
    && summary.n_samples === dataset.labels.length
    && summary.n_bins === (dataset.n_bins ?? 10) && Number.isInteger(summary.n_bins)
    && summary.n_bins >= 2 && summary.n_bins <= 50
    && fraction(summary.brier) && fraction(summary.ece);
}

function completeDiagram(result: ReliabilityResult) {
  const { curve, murphy, n_bins: bins } = result;
  if (!fraction(result.base_rate) || !fraction(murphy?.reliability)
    || !fraction(murphy.resolution) || !fraction(murphy.uncertainty) || !curve) return false;

  const { bin_lower, bin_upper, count, mean_predicted, mean_observed } = curve;
  if (![bin_lower, bin_upper, count, mean_predicted, mean_observed]
    .every(column => Array.isArray(column) && column.length === bins)) return false;

  let total = 0;
  // The API rounds equal-width boundaries and bin means to four decimal places.
  const rounding = 0.00005 + Number.EPSILON;
  for (let i = 0; i < bins; i++) {
    const low = bin_lower[i], high = bin_upper[i];
    const predicted = mean_predicted[i], observed = mean_observed[i];
    if (!fraction(low) || !fraction(high) || Math.abs(low - i / bins) > rounding
      || Math.abs(high - (i + 1) / bins) > rounding) return false;
    if (!Number.isSafeInteger(count[i]) || count[i] < 0) return false;
    total += count[i];
    if (count[i] === 0) {
      if (predicted !== null || observed !== null) return false;
    } else if (!fraction(predicted) || !fraction(observed) || predicted < low || predicted > high) {
      return false;
    }
  }
  return total === result.n_samples;
}

export const calibrationQualityApi = {
  async brier(dataset: CalibrationDataset) {
    if (isMock) return delay(mockBrier(dataset));
    const result = await postCalculation<BrierResult>("/calibration/brier", dataset);
    if (!matchesDataset(result, dataset)) throw new IncompleteResponseError("Invalid Brier summary");
    return result;
  },
  async reliability(dataset: CalibrationDataset) {
    if (isMock) return delay(mockReliability(dataset));
    const result = await postCalculation<ReliabilityResult>("/calibration/reliability", dataset);
    if (!matchesDataset(result, dataset) || !completeDiagram(result)) {
      throw new IncompleteResponseError("Invalid reliability diagram");
    }
    return result;
  },
};
