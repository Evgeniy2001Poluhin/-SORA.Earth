export const fmtNum = (n:number,d=1) => n.toLocaleString("en-US",{maximumFractionDigits:d});
// Project inputs include partial dollars and sub-tonne reductions.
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

// Pad shorter values for tables, but do not round a saved number across
// a decision threshold (e.g. 69.99 into 70) or turn 99.99% into 100%.
export function formatRecordedNumber(value: number, minDigits: 0 | 1 | 2): string {
  const padded = value.toFixed(minDigits);
  return Number(padded) === value ? padded : String(value);
}

export function recordedScore(value: unknown, minDigits: 0 | 1 = 1): string {
  if (value == null) return "—";
  return isEsgScore(value) ? formatRecordedNumber(value, minDigits) : "Invalid score";
}

export function modelShare(value: unknown, minDigits: 0 | 1 = 0): string {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) return "unknown";
  // Both model weights and mean tree scores reserve 0% and 100% for exact endpoints.
  if (value > 0 && value < 0.0001) return "<0.01%";
  if (value < 1 && value > 0.9999) return ">99.99%";
  return formatRecordedNumber(Number((value * 100).toFixed(2)), minDigits) + "%";
}
