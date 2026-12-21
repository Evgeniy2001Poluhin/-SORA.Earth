import { ScatterChart, Scatter, XAxis, YAxis, ZAxis, CartesianGrid, Tooltip, ReferenceLine, ResponsiveContainer } from "recharts";
import type { ReliabilityResult } from "@/api/endpoints/calibration";

interface Props {
  data: ReliabilityResult | null;
}

export function ReliabilityChart({ data }: Props) {
  // #236: `{}` is truthy, so this guard passed an empty 200 to
  // `curve.bin_lower.map` and crashed the calibration panel. A reliability
  // diagram is its curve; without one, the "run analysis" state is correct.
  if (!data || !Array.isArray(data.curve?.bin_lower)) {
    return <div className="rel-empty">Choose a shift to see the diagram.</div>;
  }
  const { curve } = data;
  const points = curve.bin_lower.map((_, i) => ({
    x: curve.mean_predicted[i],
    y: curve.mean_observed[i],
    count: curve.count[i],
  })).filter(p => p.x !== null && p.y !== null);

  return (
    <div className="rel-chart-wrap">
      <ResponsiveContainer width="100%" height={360} minWidth={1} minHeight={1}>
        <ScatterChart margin={{ top: 12, right: 14, bottom: 32, left: 4 }}>
          <CartesianGrid strokeDasharray="3 3" />
          <XAxis name="Predicted" dataKey="x" type="number" domain={[0, 1]} tickCount={6}
                 label={{ value: "Predicted probability", position: "bottom", offset: 8 }} />
          <YAxis width={48} name="Observed" dataKey="y" type="number" domain={[0, 1]} tickCount={6}
                 label={{ value: "Observed frequency", angle: -90, position: "insideLeft", style: { textAnchor: "middle" } }} />
          <ZAxis dataKey="count" name="Samples" range={[40, 135]} />
          <Tooltip contentStyle={{ backgroundColor: "var(--bg-2)", borderColor: "var(--line-2)" }} itemStyle={{ color: "var(--text)" }} formatter={(v, name) => (typeof v === "number" && name !== "Samples" ? v.toFixed(3) : String(v))} />
          <ReferenceLine
            ifOverflow="extendDomain"
            stroke="#888"
            strokeDasharray="4 4"
            segment={[{ x: 0, y: 0 }, { x: 1, y: 1 }]}
          />
          <Scatter data={points} isAnimationActive={false} fill="var(--planet)" shape="circle" />
        </ScatterChart>
      </ResponsiveContainer>
      <p className="rel-caption">Larger dots represent more samples in a bin. On the dashed line, the observed frequency equals the average prediction. Above it, events occurred more often than predicted.</p>
    </div>
  );
}
