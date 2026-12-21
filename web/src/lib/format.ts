export const fmtNum = (n:number,d=1) => n.toLocaleString("en-US",{maximumFractionDigits:d});
// Scores are rounded for comparison. Project inputs must round-trip to the
// number that was saved, including partial dollars and sub-tonne reductions.
const projectDisplay = new Intl.NumberFormat("en-US", { maximumSignificantDigits: 17 });
export function formatProjectInput(value: unknown): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  if (value === 0) return "0";
  return Math.abs(value) < 1e-6 ? String(value) : projectDisplay.format(value);
}
export const fmtMoney = (n: number) => Number.isFinite(n) ? "$" + formatProjectInput(n) : "—";
export const clamp = (n:number,min=0,max=100) => Math.max(min, Math.min(max,n));

export function isEsgScore(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100;
}

export function recordedScore(value: unknown): string {
  if (value == null) return "—";
  return isEsgScore(value) ? value.toFixed(1) : "Invalid score";
}

export function modelShare(value: unknown): string {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) return "unknown";
  // A positive weight means participation. Reserve 0% and 100% for exact endpoints.
  if (value > 0 && value < 0.0001) return "<0.01%";
  if (value < 1 && value > 0.9999) return ">99.99%";
  return `${Number((value * 100).toFixed(2))}%`;
}
