import { useModelVersion } from "../features/mlops/useModelVersion";
import "./ModelBadge.css";

export function ModelBadge() {
  const { data, isLoading, isError, error } = useModelVersion();

  if (isLoading) {
    return <span className="model-badge model-badge--muted">Registry…</span>;
  }
  if (isError || !data) {
    const msg = error instanceof Error ? error.message : "Registry unavailable";
    return (
      <span className="model-badge model-badge--muted" title={msg + ". Registry status only; the calculation model is recorded with each result."}>
        Registry unavailable
      </span>
    );
  }

  if (data.status && data.status !== "registered") {
    const [label, detail] = {
      not_registered: ["Not set", "The configured model has not been registered."],
      alias_missing: ["No alias", "No version is assigned to the configured alias."],
      offline: ["Offline", "Registry lookups are disabled."],
    }[data.status];
    return (
      <span className="model-badge model-badge--muted"
        title={detail + " This optional v2 registry is separate from project evaluation. See each result for its calculation model."}>
        <span>V2 registry · {label}</span>
      </span>
    );
  }

  // A value the server did not send is shown as "unknown", never as a default
  // alias or a placeholder version (audit F077).
  const alias = data.alias || "unknown";
  const hasVersion = Boolean(data.version);
  const versionText = hasVersion ? "v" + data.version.slice(0, 8) : "unknown";
  const tip =
    data.name + (hasVersion ? " v" + data.version : " version unknown") + " @" + alias + ". Registry identity only; see the evaluation for its calculation model.";

  return (
    <span className={"model-badge model-badge--" + alias} title={tip}>
      <span>Registry</span>
      <span className="model-badge__at">@</span>
      <span>{alias}</span>
      <span className="model-badge__dot">·</span>
      <span>{versionText}</span>
    </span>
  );
}
