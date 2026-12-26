import { useQuery } from "@tanstack/react-query";
import { adminApi } from "@/api/endpoints/admin";
import type { ModelSnapshot } from "@/api/types";
import { fraction, sameSnapshot, textValue } from "./measurements";

export function FeatureImportancePanel({ snapshot }: { snapshot?: ModelSnapshot }) {
  const q = useQuery({
    queryKey: ["feature-importance", snapshot?.model_version, snapshot?.fell_back],
    queryFn: adminApi.featureImportance, retry: false,
  });
  if (q.isLoading) return <p className="muted">Loading feature importance...</p>;

  const list = q.data?.features;
  // API values are rounded individually to four decimals.
  if (q.isError || !sameSnapshot(snapshot, q.data) || !Array.isArray(list) || !list.length ||
      list.some(f => !f || !textValue(f.name) || fraction(f.importance) == null) ||
      new Set(list.map(f => f.name)).size !== list.length ||
      Math.abs(list.reduce((sum, f) => sum + f.importance, 0) - 1) > list.length * 0.00005 + Number.EPSILON) {
    return <div className="mlops-note" role="alert">
      <strong>Feature importance unavailable</strong>
      <p>Check that the ranking belongs to the displayed model.</p>
      <button type="button" className="preset-btn" disabled={q.isFetching} onClick={() => void q.refetch()}>Retry ranking</button>
    </div>;
  }
  const data = [...list].sort((a, b) => b.importance - a.importance);
  return (
    <div>
      <div className="eyebrow">Feature importance · {data.length}</div>
      <p className="mlops-caption">Relative importance across the model. Individual projects can have different drivers.</p>
      <ol className="mlops-ranks">
        {data.map(({name, importance}) => (
          <li key={name}>
            <span title={name}>{name.replaceAll("_", " ").replace(/co2/g, "CO₂").replace(/^./, c => c.toUpperCase())}</span>
            <strong className="tabular">{(importance * 100).toFixed(2)}%</strong>
            <span className="mlops-track" aria-hidden="true"><span style={{width: importance * 100 + "%"}} /></span>
          </li>
        ))}
      </ol>
    </div>
  );
}
