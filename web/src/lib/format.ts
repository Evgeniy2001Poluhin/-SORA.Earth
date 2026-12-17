export const fmtNum = (n:number,d=1) => n.toLocaleString("en-US",{maximumFractionDigits:d});
export const fmtMoney = (n:number) => "$" + n.toLocaleString("en-US");
export const clamp = (n:number,min=0,max=100) => Math.max(min, Math.min(max,n));

export function isEsgScore(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100;
}

export function recordedScore(value: unknown): string {
  if (value == null) return "—";
  return isEsgScore(value) ? value.toFixed(1) : "Invalid score";
}
