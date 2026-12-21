// The same lower bounds drive the key, polygon fills and point colours.
export const regionBands = [
  { start: 0, color: "#E4504A" },
  { start: 50, color: "#E4954A" },
  { start: 60, color: "#E4C04A" },
  { start: 70, color: "#7BC678" },
  { start: 80, color: "#2FE0A6" },
] as const;

export const noRegionScore = "#808890";

export function esgColor(score?: number) {
  if (score == null || !Number.isFinite(score) || score > 100) return noRegionScore;
  for (let i = regionBands.length - 1; i >= 0; i--) {
    if (score >= regionBands[i].start) return regionBands[i].color;
  }
  return noRegionScore;
}
