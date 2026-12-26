import { api, postCalculation } from "../client";
import type { DriftBaselineStatus, DriftBaselineFitResponse, DriftSimulateResponse } from "../types";
import { isMock } from "../mock";
export type MlflowDriftEvent={run_id:string;start_time:string;experiment_id?:string;"metrics.drift_score"?:number;"metrics.drifted_features_count"?:number;"metrics.n_samples_ref"?:number;"metrics.n_samples_cur"?:number;"tags.baseline_id"?:string;"params.drifted_features"?:string;};
/** GET /api/v1/model/drift/mlflow-history, migrated in the #241 follow-up.
 *
 *  An empty list here is a real answer -- MLflow replied and holds no drift
 *  events -- unlike the KS report, where empty meant nothing was measured. A
 *  tracking server that cannot be reached now answers 503 and arrives as a
 *  rejection, so it can no longer be drawn as "0 events". */
export type MlflowHistoryResp={status:"ok";events:MlflowDriftEvent[];count:number;reason_code:string|null};
export type KsFeatureStat={ks_stat:number;p_value:number;drift:boolean};
/** GET /api/v1/model/drift, migrated to a declared contract in #239.
 *
 *  Discriminated on `status`, because the verdict and the feature table only
 *  mean anything together with it. `drift_detected` is `null` whenever nothing
 *  was measured -- it used to be `false`, which reads as "looked and found
 *  none". `status` was previously typed as a bare `string` and never read by
 *  anyone, which is how the mock came to say "OK" while the server said "ok". */
type ModelDriftBase={window:number;observations:number;features:Record<string,KsFeatureStat>;reason_code:string|null};
export type ModelDriftKsResp =
  | (ModelDriftBase & {status:"ok"; drift_detected:boolean})
  | (ModelDriftBase & {status:"no_log"|"insufficient_data"; drift_detected:null});
const delay=<T,>(v:T,ms=300)=>new Promise<T>(r=>setTimeout(()=>r(v),ms));
const STATUS:DriftBaselineStatus={exists:true,n_samples:734,feature_count:7,fitted_at:"2026-05-07T08:00:00Z"};
const KS:ModelDriftKsResp={status:"ok",drift_detected:true,window:200,observations:200,reason_code:null,features:{
  budget:{ks_stat:0.7616,p_value:0,drift:true},co2_reduction:{ks_stat:0.4768,p_value:0,drift:true},
  social_impact:{ks_stat:0.7439,p_value:0,drift:true},duration_months:{ks_stat:0.3842,p_value:0,drift:true}}};
const MLFLOW:MlflowHistoryResp={status:"ok",reason_code:null,count:30,events:Array.from({length:30},(_,i)=>({
  run_id:"r"+Math.random().toString(16).slice(2,10),
  start_time:new Date(Date.now()-i*3600000).toISOString(),
  "metrics.drift_score":i===1?0.5:1,"metrics.drifted_features_count":4,
  "metrics.n_samples_ref":734,"metrics.n_samples_cur":200,
  "tags.baseline_id":"model_drift_endpoint","params.drifted_features":"budget,co2_reduction,social_impact,duration_months"}))};
export const driftBaselineApi={
  status:()=>isMock?delay(STATUS):api<DriftBaselineStatus>("/mlops/drift/baseline"),
  /** The server chooses the file. `csv_path` used to be sent here and obeyed:
   *  an unauthenticated caller named any path on the server and got back its
   *  row count and per-column statistics (GHSA-2xr2-4767-23gm). The parameter
   *  is gone from the handler and no longer sent. */
  fit:()=>isMock?delay<DriftBaselineFitResponse>({status:"fitted",n_samples:734,features:["budget","co2_reduction","social_impact","duration_months"]}):postCalculation<DriftBaselineFitResponse>("/mlops/drift/baseline/fit", undefined),
  remove:()=>isMock?delay({status:"removed"}):api<{status:string}>("/mlops/drift/baseline",{method:"DELETE"}),
  simulate:(mode:"stable"|"drift"|"custom",n=50,shift?:number)=>{
    if(isMock)return delay<DriftSimulateResponse>({status:"simulated",mode,shift_sigma:shift??(mode==="drift"?2:0),shifts:{},observations:n,reason_code:null});
    const q=new URLSearchParams({mode,n:String(n)});if(shift!==undefined)q.set("shift",String(shift));
    return api<DriftSimulateResponse>(`/mlops/drift/simulate?${q}`,{method:"POST"});
  },
  mlflowHistory:()=>isMock?delay(MLFLOW):api<MlflowHistoryResp>("/model/drift/mlflow-history"),
  ksReport:()=>isMock?delay(KS):api<ModelDriftKsResp>("/model/drift"),
};
