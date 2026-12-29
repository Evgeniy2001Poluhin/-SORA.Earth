import { repeatedNames, type CalculationProvenance, type ProvenanceValue } from "@/api/endpoints/history";

const labels = new Map([
  ["co2_per_capita", "CO₂ per person"],
  ["renewable_share", "Renewable electricity"],
  ["hdi", "Human Development Index"],
  ["gdp_per_capita", "GDP per person"],
]);

function text(x: unknown) {
  return typeof x === "string" ? x.trim() : "";
}

// Use only the calculation snapshot. The current country catalogue may have changed.
export function projectReferences(snapshot?: CalculationProvenance | null) {
  if (snapshot?.schema_version !== 1 || snapshot.methodology?.id !== "sora-esg-project-v1"
      || snapshot.methodology.calculation_kind !== "project_formula_with_experimental_model") return null;
  const items = Array.isArray(snapshot.calculation_values) ? snapshot.calculation_values : [];
  const repeated = repeatedNames(items);
  const notes: string[] = [];
  if (snapshot.location?.benchmark_country === "Global Average") {
    notes.push("Global Average fallback. Country source labels cannot verify these global values.");
  }
  if ([...repeated].some(key => labels.has(key))) {
    notes.push("Repeated benchmark entries. Check each recorded value before comparing.");
  }
  const rows = new Map<ProvenanceValue, { label: string; reading: string; origin: string; reference: string }>();
  let electricity = false, range = false;
  for (const item of items) {
    const key = text(item?.name);
    const label = labels.get(key);
    if (!label) continue;
    const reading = typeof item.value === "number" && Number.isFinite(item.value)
      ? [item.value, text(item.unit) || "unit unknown"].join(" ") : "Value unavailable";
    const period = Number.isInteger(item.period) ? String(item.period) : text(item.period);
    const origin = [text(item.source) || "Source unknown", period || "Period unknown"].join(" · ");
    const series = text(item.series), date = text(item.retrieved_at);
    const reference = [series ? "Series " + series : "Series unknown", date ? "Retrieved " + date : "Retrieval date unknown"].join(" · ");
    rows.set(item, { label, reading, origin, reference });
    if (key === "renewable_share" && item.unit === "% electricity output") {
      electricity = true;
      if (period === "2011-2021" && series === "EG.ELC.RNEW.ZS") range = true;
    }
  }
  if (electricity) notes.push("This score uses electricity output. The country map uses total final energy consumption.");
  if (range) notes.push("2011-2021 is a comparison window only (country year unspecified). The original source of this value is unverified.");
  return { rows, notes };
}

export function recordedMultiplier(item: ProvenanceValue) {
  if (item.source !== "SORA.Earth methodology" || item.status !== "known") return null;
  const { value } = item;
  if (item.name === "duration_factor" && item.unit === "multiplier"
      && typeof value === "number" && [1, .95, .9].includes(value)) {
    return { label: "Duration multiplier", reading: "×" + value };
  }
  if (item.name !== "regional_factors" || item.unit != null || !value || typeof value !== "object"
      || Array.isArray(value) || !("env_mult" in value && "soc_mult" in value && "eco_mult" in value)) return null;
  const factors = [value.env_mult, value.soc_mult, value.eco_mult];
  if (!factors.every(n => typeof n === "number" && n > 0 && Number.isFinite(n))) return null;
  const reading = factors.map((n, i) => ["Environment", "Social", "Economic"][i] + " ×" + n).join(" · ");
  return { label: "Regional multipliers", reading };
}
