import { describe, expect, it, vi } from "vitest";
import { screen } from "@testing-library/react";

// Mock mode for this file, said here rather than inherited (#218). These assert the shape of the canned Monte Carlo payload, which is a
// real contract between the fixture and the component's bar sizing.
// The production-mode counterpart is MonteCarlo.production.test.tsx.
vi.mock("@/api/mock", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/mock")>();
  return { ...actual, isMock: true };
});

import * as demo from "@/api/mock";
import MonteCarlo from "./MonteCarlo";
import { evaluateApi } from "@/api/endpoints/evaluate";
import { renderWithQuery, stubChartLayout } from "@/test/utils";

const REQUEST = {
  project_name: "Solar Farm",
  country: "Sweden",
  budget_usd: 150000,
  co2_reduction_tons_per_year: 120,
  social_impact_score: 8,
  project_duration_months: 24,
};

describe("MonteCarlo in mock mode", () => {
  it("renders the stats the mock API actually returns", async () => {
    stubChartLayout();
    const data = await evaluateApi.monteCarlo(REQUEST);

    renderWithQuery(<MonteCarlo data={data} loading={false} onRun={vi.fn()} />);

    // These labels are driven by data.stdev / p10 / p90, the fields the mock
    // previously did not provide.
    expect(screen.getByText(/Synthetic demo distribution/)).toBeVisible();
    expect(data.n).toBe(500);
    expect(screen.getByText("STDEV")).toBeInTheDocument();
    expect(screen.getByText("P10")).toBeInTheDocument();
    expect(screen.getByText("P90")).toBeInTheDocument();
  });

  it("returns a histogram the component can size bars from", async () => {
    const data = await evaluateApi.monteCarlo(REQUEST);

    expect(data.histogram.counts.length).toBeGreaterThan(0);
    expect(data.histogram.edges.length).toBe(data.histogram.counts.length + 1);
    expect(data.histogram.counts.reduce((a, b) => a + b, 0)).toBe(data.n);
    expect(data.p10).toBeLessThanOrEqual(data.p50);
    expect(data.p50).toBeLessThanOrEqual(data.p90);
  });

  it("uses the requested sample count and derives summaries from its deterministic samples", async () => {
    const small = await evaluateApi.monteCarlo({ ...REQUEST, n: 100 });
    const larger = await evaluateApi.monteCarlo({ ...REQUEST, n: 500 });

    expect(small.requested).toBe(100);
    expect(small.n).toBe(100);
    expect(larger.requested).toBe(500);
    expect(larger.n).toBe(500);
    expect(small).toEqual(await evaluateApi.monteCarlo({ ...REQUEST, n: 100 }));
    for (const data of [small, larger]) {
      expect(data.histogram.counts.reduce((sum, count) => sum + count, 0)).toBe(data.n);
      expect(data.stdev).toBeGreaterThanOrEqual(0);
      expect(data.histogram.edges).toHaveLength(21);
    }
  });

  it("reports the stats of the bounded sample when the demo score is 100", async () => {
    // 121 evenly spaced draws from 94 through 106 (step 0.1), capped at 100.
    const result = { ...demo.mockEvaluate(REQUEST), total_score: 100 };
    const score = vi.spyOn(demo, "mockEvaluate").mockReturnValueOnce(result);
    try {
      const data = await evaluateApi.monteCarlo({ ...REQUEST, n: 121 });
      expect(data).toMatchObject({
        n: 121, min: 94, max: 100, p10: 95.2, p50: 100, p90: 100,
        mean: 98.49, stdev: 1.95,
      });
      expect(data.histogram.counts).toEqual([...Array(19).fill(3), 64]);
    } finally {
      score.mockRestore();
    }
  });

  it("clamps integer sample requests to the service bounds", async () => {
    expect((await evaluateApi.monteCarlo({ ...REQUEST, n: 1 })).n).toBe(50);
    expect((await evaluateApi.monteCarlo({ ...REQUEST, n: 6000 })).n).toBe(5000);
  });

  it("shows the loading state without data", () => {
    stubChartLayout();
    renderWithQuery(<MonteCarlo data={undefined} loading={true} onRun={vi.fn()} />);
    expect(document.body.textContent).not.toBe("");
  });
});
