import { isEsgScore } from "@/lib/format";
import { isUtcTimestamp } from "@/lib/formatSavedAt";

export type Input = {
  source: string;
  indicator: string;
  value: number | null;
  unit: string | null;
  temporal_kind: string | null;
  period_start: string | null;
  period_end: string | null;
  delivered_at: string | null;
  source_revision: string | null;
  missing: boolean;
};

/** GET /api/v1/map/russia/{code} answers with a region, or an error envelope. */
export type RegionDetailData = {
  region: {
    code: string;
    name: string;
    capital?: string;
    district?: string;
    lat?: number;
    lon?: number;
    population?: number;
  };
  esg: { score: number; e_score: number; s_score: number; g_score: number } | null;
  confidence: number | null;
  sources_used: string[];
  sources_missing: string[];
  model_version: string | null;
  computed_at: string | null;
  score_kind?: string | null;
  score_vintage?: string | null;
  stale_since?: string | null;
  /** null when the server could not read the inputs -- not the same as none. */
  inputs: Input[] | null;
};

// Mirrors REQUIRED_METRICS and the units of the two regional ingesters.
// Legacy snapshots used translated units or no unit on a 0–100 index.
const indicators = {
  esg_index_baseline: { label: "Базовый ESG-индекс", units: ["0-100", null] },
  unemployment_rate: { label: "Уровень безработицы", units: ["%"] },
  avg_income_rub: { label: "Средний доход", units: ["RUB", "₽"] },
  life_expectancy: { label: "Ожидаемая продолжительность жизни", units: ["years", "лет"] },
  budget_transparency: { label: "Прозрачность бюджета", units: ["0-100", null] },
  digital_gov_index: { label: "Индекс цифрового госуправления", units: ["0-100", null] },
} satisfies Record<string, {label: string; units: (string | null)[]}>;

export function indicatorLabel(input: Input) {
  return indicators[input.indicator as keyof typeof indicators].label;
}

function text(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function sources(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(s => text(s) && s === s.trim()) &&
    new Set(value).size === value.length;
}

// SQLAlchemy may serialize an explicit offset. Validate the calendar day
// before converting to UTC, since Date.parse alone can roll into March.
function instant(value: unknown): value is string {
  return typeof value === "string" &&
    isUtcTimestamp(value.replace(/[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00)$/, "Z")) &&
    Number.isFinite(Date.parse(value));
}

function validInput(item: Input) {
  if (!item || !text(item.indicator) || !Object.hasOwn(indicators, item.indicator) ||
      typeof item.missing !== "boolean" || (item.delivered_at != null && !instant(item.delivered_at)) ||
      (item.source_revision != null && !text(item.source_revision))) return false;
  const baseline = item.indicator === "esg_index_baseline";
  if (item.source !== (baseline ? "sber_veb_baseline" : "rosstat")) return false;
  if (item.missing) return item.value === null;
  const spec = indicators[item.indicator as keyof typeof indicators];
  if (!Number.isFinite(item.value) || !spec.units.some(unit => unit === item.unit)) return false;
  if (baseline) return item.temporal_kind === "not_applicable" && item.period_start == null && item.period_end == null;
  return item.temporal_kind === "period" && instant(item.period_start) && instant(item.period_end) &&
    Date.parse(item.period_start) <= Date.parse(item.period_end);
}

export function validRegionDetail(data: RegionDetailData, code: string): boolean {
  const region = data?.region;
  if (!region || region.code !== code || !text(region.name) ||
      (region.capital != null && !text(region.capital)) || (region.district != null && !text(region.district)) ||
      (region.population != null && (!Number.isSafeInteger(region.population) || region.population < 0))) return false;
  if (!sources(data.sources_used) || !sources(data.sources_missing) ||
      data.sources_used.some(s => data.sources_missing.includes(s)) ||
      (data.computed_at != null && !instant(data.computed_at)) ||
      (data.stale_since != null && !instant(data.stale_since)) ||
      (data.model_version != null && !text(data.model_version)) ||
      (data.score_vintage != null && !text(data.score_vintage))) return false;
  const score = data.esg;
  if (score !== null && (!score || data.score_kind !== "structural" ||
      ![score.score, score.e_score, score.s_score, score.g_score].every(isEsgScore))) return false;
  // A read failure is explicit null. Even a region without observations
  // otherwise has one row per required indicator, marked missing.
  const inputs = data.inputs;
  return inputs === null || (Array.isArray(inputs) && inputs.length === Object.keys(indicators).length &&
    inputs.every(validInput) && new Set(inputs.map(i => i.indicator)).size === inputs.length);
}
