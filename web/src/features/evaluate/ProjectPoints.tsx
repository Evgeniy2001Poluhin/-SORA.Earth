import { economicLimit, projectPoints } from "./scoreContributions";
import "./projectPoints.css";

export function ProjectPoints({ row }: { row: Parameters<typeof projectPoints>[0] }) {
  const detail = projectPoints(row);
  if (!detail) return null;
  return (
    <details className="project-points">
      <summary>How the score adds up</summary>
      <p>Duration factor ×{detail.factor}. The points below are approximate. Rounding can make their sum differ from the total.</p>
      <ul>
        {detail.items.map(({ name, weight, points }) =>
          <li key={name}><span>{name} · {weight}%</span><strong>{points} pts</strong></li>
        )}
      </ul>
      <p>{economicLimit}</p>
    </details>
  );
}
