// Retain the sign of a small effect, and reserve 0.000 for a genuine zero.
const detailed = new Intl.NumberFormat("en-US", { minimumFractionDigits: 3, maximumFractionDigits: 6, useGrouping: false });

export function probabilityText(value: number, other: number) {
  if (value > 0 && value < 0.000001) return "<0.000001";
  if (value < 1 && value > 0.999999) return ">0.999999";
  const close = other !== value && other.toFixed(3) === value.toFixed(3);
  return close || value < 0.001 || value > 0.999 ? detailed.format(value) : value.toFixed(3);
}

export function effectText(value: number) {
  if (value === 0) return "0.000";
  const magnitude = Math.abs(value);
  const number = magnitude < 0.000001 ? magnitude.toExponential(1)
    : magnitude < 0.001 ? detailed.format(magnitude) : magnitude.toFixed(3);
  return (value > 0 ? "+" : "-") + number;
}
