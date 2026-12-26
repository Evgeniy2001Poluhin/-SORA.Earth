import { useSearchParams } from "react-router-dom";

export const HORIZONS = [14, 30, 60, 90, 180] as const;
export const MODELS = ["ensemble", "prophet", "lstm", "linear"] as const;
export const METRICS = [
  { value: "score", label: "ESG Score" },
  { value: "prob", label: "Success Prob · unvalidated" },
  { value: "co2_reduction", label: "CO₂ Reduction" },
] as const;

// Replace this screen's entry when changing the chart. The link to the
// comparison pushes a new one, so Back returns to the exact original chart.
export function useForecastSelection(screen: "single" | "compare") {
  const [params, setParams] = useSearchParams();
  const horizon = HORIZONS.find(h => String(h) === params.get("horizon")) ?? 30;
  const metric = METRICS.find(m => m.value === params.get("metric"))?.value ?? "score";
  const model = MODELS.find(m => m === params.get("model")) ?? "ensemble";
  const showBands = params.get("bands") !== "off";

  function update(change: Partial<{
    horizon: typeof HORIZONS[number];
    metric: typeof METRICS[number]["value"];
    model: typeof MODELS[number];
    showBands: boolean;
  }>) {
    const next = new URLSearchParams({
      metric: change.metric ?? metric,
      horizon: String(change.horizon ?? horizon),
    });
    if (screen === "single") next.set("model", change.model ?? model);
    if (screen === "compare" && !(change.showBands ?? showBands)) next.set("bands", "off");
    setParams(next, {replace: true, preventScrollReset: true});
  }
  return {screen, horizon, metric, model, showBands, update};
}
