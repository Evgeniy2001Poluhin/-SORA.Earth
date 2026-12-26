/**
 * MonteCarlo against the production path (#218).
 *
 * The mock-mode file next to this one asserts that the canned histogram is
 * shaped the way the component's bar sizing needs. This one asserts the
 * branch that runs on the deployed site, and that a failed simulation is
 * reported as a failure rather than as a distribution.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen } from "@testing-library/react";

vi.mock("@/api/mock", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/mock")>();
  return { ...actual, isMock: false };
});

import MonteCarlo from "./MonteCarlo";
import { evaluateApi } from "@/api/endpoints/evaluate";
import { isMock } from "@/api/mock";
import { renderWithQuery, stubChartLayout } from "@/test/utils";
import { callsOf, scoreLikeNumbersIn, stubJson, stubStatus, stubTransportError } from "@/test/http";

const REQUEST = {
  project_name: "Solar Farm",
  country: "Sweden",
  budget_usd: 150000,
  co2_reduction_tons_per_year: 340,
  social_impact_score: 9,
  project_duration_months: 18,
};

/** A distribution no mock would produce: n=7, and percentiles nothing like
 *  the canned run's. A test that passes on this and on the mock is not
 *  distinguishing them. */
const SERVER_RUN = {
  n: 7,
  mean: 13.5,
  stdev: 1.25,
  min: 11,
  max: 16,
  // Every value distinct, so an assertion names one field rather than
  // matching whichever of several happens to share a rendering.
  p10: 11.5,
  p50: 14.7,
  p90: 15.9,
  histogram: { edges: [11, 12, 13, 14, 15, 16], counts: [1, 1, 2, 2, 1] },
};

describe("the guard on these tests", () => {
  it("really is in production mode", () => {
    expect(isMock).toBe(false);
  });
});

describe("MonteCarlo on the production path", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    stubChartLayout();
  });

  it("asks the monte-carlo endpoint rather than simulating locally", async () => {
    const fetchStub = stubJson(SERVER_RUN);

    await evaluateApi.monteCarlo(REQUEST);

    const [call] = callsOf(fetchStub);
    expect(call.url).toBe("/api/v1/evaluate/monte-carlo");
    expect(call.method).toBe("POST");
  });

  it("returns the server's distribution, unaltered", async () => {
    stubJson(SERVER_RUN);

    const data = await evaluateApi.monteCarlo(REQUEST);

    expect(data).toEqual(SERVER_RUN);
    // Seven draws identify this server response even below the usual minimum.
    expect(data.n).toBe(7);
  });

  it("renders the server's numbers", async () => {
    stubJson(SERVER_RUN);
    const data = await evaluateApi.monteCarlo(REQUEST);

    renderWithQuery(<MonteCarlo data={data} loading={false} onRun={vi.fn()} />);

    expect(screen.queryByText(/Synthetic demo distribution/)).toBeNull();
    expect(screen.getByText("7")).toBeInTheDocument();       // n
    expect(screen.getByText("13.5")).toBeInTheDocument();    // mean
    expect(screen.getByText("1.25")).toBeInTheDocument();    // stdev
    expect(screen.getByText("14.7")).toBeInTheDocument();    // p50
  });

  it("names the P10–P90 band as input sensitivity, not a confidence band", () => {
    // F034. The band is percentiles of the score under perturbed inputs, so
    // the legend says that and states it is not a forecast interval.
    const { container } = renderWithQuery(
      <MonteCarlo data={SERVER_RUN} loading={false} onRun={vi.fn()} />,
    );

    expect(screen.getByText(/P10–P90 input-sensitivity band/)).toBeInTheDocument();
    expect(
      screen.getByText("How the score moves when inputs are perturbed, not a forecast interval."),
    ).toBeInTheDocument();
    expect(container.textContent ?? "").not.toContain("confidence band");
  });

  it("a 500 rejects instead of returning a distribution", async () => {
    stubStatus(500);
    await expect(evaluateApi.monteCarlo(REQUEST)).rejects.toThrow(/500/);
  });

  it("a dropped connection rejects instead of returning a distribution", async () => {
    stubTransportError();
    await expect(evaluateApi.monteCarlo(REQUEST)).rejects.toThrow();
  });

  it("the rejection carries no number a caller could render", async () => {
    stubStatus(502);

    const error = await evaluateApi.monteCarlo(REQUEST).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(Error);
    expect(scoreLikeNumbersIn({ ...(error as Error) })).toEqual([]);
  });

  it("an empty answer stays empty rather than being filled in", async () => {
    stubJson({});

    const data = await evaluateApi.monteCarlo(REQUEST);

    expect(data).toEqual({});
    expect(scoreLikeNumbersIn(data)).toEqual([]);
  });

  // The test above checks the transport and stops there. It passed while the
  // component crashed on exactly that value, which is the gap #236 is about:
  // asserting what the client returns is not asserting what the page does
  // with it. These render it.

  it("reports the unusable response rather than crashing on that same {}", () => {
    // MonteCarlo draws inside EvaluatePage, so this was a third way the page
    // blanked on an empty 200 -- `data.histogram.counts` on the Monte Carlo
    // tab, surviving the fixes to the result and explain paths.
    const { container } = renderWithQuery(
      <MonteCarlo data={{} as never} loading={false} onRun={() => {}} />,
    );

    expect(container.querySelector(".mc-empty")).not.toBeNull();
    expect(screen.getByRole("alert")).toHaveTextContent("No usable simulation distribution was returned.");
  });

  it("reports the unusable histogram when its stats are absent", () => {
    const { container } = renderWithQuery(
      <MonteCarlo
        data={{ histogram: { counts: [1, 2], edges: [0, 1, 2] } } as never}
        loading={false}
        onRun={() => {}}
      />,
    );

    expect(container.querySelector(".mc-empty")).not.toBeNull();
    expect(container.textContent ?? "").not.toContain("NaN");
  });

  it.each([
    { ...SERVER_RUN, p90: undefined },
    { ...SERVER_RUN, mean: 10.999 },
    { ...SERVER_RUN, mean: 16.001 },
    { ...SERVER_RUN, min: -0.01, histogram: { edges: [-1, 16], counts: [7] } },
    { ...SERVER_RUN, max: 100.01, histogram: { edges: [11, 101], counts: [7] } },
    { ...SERVER_RUN, histogram: { edges: [12, 16], counts: [7] } },
    { ...SERVER_RUN, histogram: { edges: [11, 15], counts: [7] } },
    { ...SERVER_RUN, histogram: { ...SERVER_RUN.histogram, counts: [1, 1, 1, 1, 1] } },
    { ...SERVER_RUN, histogram: { ...SERVER_RUN.histogram, edges: [11, 12] } },
    { ...SERVER_RUN, requested: 10, failed: 1 },
    { ...SERVER_RUN, status: "ok", requested: 7, failed: 0, reason_code: "partial_sample" },
    { ...SERVER_RUN, status: "ok", requested: 10, failed: 3, reason_code: null },
    { ...SERVER_RUN, status: "unavailable" },
  ])("reports an unusable distribution instead of drawing it %#", (data) => {
    renderWithQuery(<MonteCarlo data={data as never} loading={false} onRun={vi.fn()} />);

    expect(screen.getByRole("alert")).toHaveTextContent("No usable simulation distribution was returned.");
    expect(screen.queryByText("MEAN")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Run 100" })).toBeEnabled();
  });

  it.each([0, 100])("keeps a constant score of %i even with the API's minimum bin width", score => {
    const data = {
      requested: 100, failed: 0, n: 100, mean: score, stdev: 0, min: score, max: score,
      p10: score, p50: score, p90: score, histogram: {
        edges: Array.from({ length: 21 }, (_, i) => score + i / 100),
        counts: [100, ...Array(19).fill(0)],
      },
    };
    const { container } = renderWithQuery(<MonteCarlo data={data} loading={false} onRun={vi.fn()} />);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("MEAN").parentElement).toHaveTextContent(score.toFixed(1));
    const bars = container.querySelectorAll(".mc-bar");
    expect(bars).toHaveLength(1);
    expect(bars[0]).toHaveStyle({ height: "100%" });
    expect(bars[0]).toHaveClass("in");
    expect(bars[0]).toHaveAccessibleName(`ESG score ${score.toFixed(2)} · 100 simulations`);
    expect(container.querySelector(".mc-axis")).toHaveTextContent(`All 100 simulations scored ${score.toFixed(2)}`);
  });

  it("uses the actual score intervals and includes both tails of the P10–P90 band", () => {
    const { container } = renderWithQuery(
      <MonteCarlo data={{ ...SERVER_RUN, p10: 11.9, p90: 15.1 }} loading={false} onRun={vi.fn()} />,
    );
    const bars = container.querySelectorAll(".mc-bar");
    expect(bars).toHaveLength(5);
    expect(bars[0]).toHaveAttribute("title", "11.00 ≤ ESG score < 12.00 · 1 simulation");
    expect(bars[2]).toHaveAccessibleName("13.00 ≤ ESG score < 14.00 · 2 simulations");
    expect(bars[4]).toHaveAttribute("title", "15.00 ≤ ESG score ≤ 16.00 · 1 simulation");
    expect(container.querySelectorAll(".mc-bar.in")).toHaveLength(5);
    expect(container.querySelector(".mc-axis")).not.toHaveTextContent("14.7");
  });

  it("includes the shared boundary only in the interval starting at that score", () => {
    const { container } = renderWithQuery(
      <MonteCarlo data={{ ...SERVER_RUN, p10: 12, p50: 13, p90: 14 }} loading={false} onRun={vi.fn()} />,
    );
    const flags = Array.from(container.querySelectorAll(".mc-bar"), bar => bar.classList.contains("in"));
    expect(flags).toEqual([false, true, true, true, false]);
    const rows = container.querySelectorAll(".mc-intervals li");
    expect(rows).toHaveLength(flags.length);
    rows.forEach((row, i) => {
      const bar = container.querySelectorAll(".mc-bar")[i];
      const position = flags[i] ? "Overlaps P10–P90" : "Outside P10–P90";
      expect(bar).toHaveAttribute("aria-description", position);
      expect(row).toHaveTextContent(bar.getAttribute("aria-label")!);
      expect(row).toHaveTextContent(position);
    });
  });

  it("keeps a real maximum at an internal edge and drops empty API padding", () => {
    const data = {
      n: 3, min: 99.98, max: 100, p10: 99.98, p50: 99.99, p90: 100, mean: 99.99, stdev: 0.01,
      histogram: { edges: [99.98, 99.99, 100, 100.01, 100.02], counts: [1, 1, 1, 0] },
    };
    const { container } = renderWithQuery(<MonteCarlo data={data} loading={false} onRun={vi.fn()} />);
    const bars = container.querySelectorAll(".mc-bar");
    expect(bars).toHaveLength(3);
    expect(bars[2]).toHaveAccessibleName("ESG score 100.00 · 1 simulation");
    expect(bars[2]).toHaveClass("in");
    expect(container.querySelectorAll(".mc-intervals li")).toHaveLength(3);
    expect(container.querySelector(".mc-axis")).toHaveTextContent("99.98");
  });

  it.each([[0, 2, 2, 2, 1], [1, 1, 2, 3, 0]])("rejects histogram counts that exclude a reported extreme %#", (...counts) => {
    const data = { ...SERVER_RUN, histogram: { ...SERVER_RUN.histogram, counts } };
    renderWithQuery(<MonteCarlo data={data} loading={false} onRun={vi.fn()} />);
    expect(screen.getByRole("alert")).toHaveTextContent("No usable simulation distribution was returned.");
    expect(screen.queryByText("MEAN")).not.toBeInTheDocument();
  });

  it("checks legacy and current results against the selected run size", () => {
    const { rerender } = renderWithQuery(
      <MonteCarlo data={SERVER_RUN} expectedRuns={7} loading={false} onRun={vi.fn()} />,
    );
    expect(screen.getByText("13.5")).toBeVisible();
    rerender(<MonteCarlo data={SERVER_RUN} expectedRuns={100} loading={false} onRun={vi.fn()} />);
    expect(screen.getByRole("alert")).toHaveTextContent("No usable simulation distribution");
    expect(screen.queryByText("MEAN")).toBeNull();
    const partial = { ...SERVER_RUN, requested: 100, failed: 93 };
    rerender(<MonteCarlo data={partial} expectedRuns={100} loading={false} onRun={vi.fn()} />);
    expect(screen.getByText("7 / 100")).toBeVisible();
    rerender(<MonteCarlo data={partial} expectedRuns={500} loading={false} onRun={vi.fn()} />);
    expect(screen.queryByText("MEAN")).toBeNull();
  });

  it("shows n out of requested when part of the sample failed", () => {
    // `n` counted successful runs while reading as the number asked for, so a
    // mean over 50 of 1000 samples looked like a mean over 50 of 50.
    const { container } = renderWithQuery(
      <MonteCarlo
        data={{
          status: "ok", requested: 1000, n: 50, failed: 950, reason_code: "partial_sample",
          mean: 61.25, stdev: 4.75, p10: 55.5, p50: 61.5, p90: 67.25, min: 48.5, max: 74.5,
          histogram: { counts: [8, 34, 8], edges: [48, 57, 66, 75] },
        }}
        loading={false}
        onRun={() => {}}
      />,
    );

    expect(container.textContent ?? "").toContain("50 / 1000");
  });

  it("shows n alone when every simulation succeeded", () => {
    const { container } = renderWithQuery(
      <MonteCarlo
        data={{
          status: "ok", requested: 500, n: 500, failed: 0, reason_code: null,
          mean: 61.25, stdev: 4.75, p10: 55.5, p50: 61.5, p90: 67.25, min: 48.5, max: 74.5,
          histogram: { counts: [80, 340, 80], edges: [48, 57, 66, 75] },
        }}
        loading={false}
        onRun={() => {}}
      />,
    );

    expect(screen.getByText("500", { exact: true })).toBeInTheDocument();
    expect(container.textContent ?? "").not.toContain("500 / 500");
  });

  it("says the simulation failed rather than looking un-run", () => {
    // A 503 rejects, so `data` is absent -- the same state as "not run yet".
    // Without the flag the panel invited the user to press Run again on a
    // request that had just failed.
    const { container } = renderWithQuery(
      <MonteCarlo data={undefined} loading={false} failure="no_scores" onRun={() => {}} />,
    );

    expect(container.textContent ?? "").toContain("Simulation failed");
    expect(container.textContent ?? "").not.toContain("Click \"Run\"");
  });

  it("hides stale results during a new request and an unconfirmed response", () => {
    const { rerender } = renderWithQuery(
      <MonteCarlo data={SERVER_RUN} loading onRun={vi.fn()} />,
    );
    expect(screen.queryByText("MEAN")).toBeNull();
    rerender(<MonteCarlo data={SERVER_RUN} loading={false} failure="unconfirmed" onRun={vi.fn()} />);
    expect(screen.getByRole("alert")).toHaveTextContent("Simulation results could not be confirmed.");
    expect(screen.queryByText("MEAN")).toBeNull();
  });

  it("still invites a first run when nothing has been attempted", () => {
    const { container } = renderWithQuery(
      <MonteCarlo data={undefined} loading={false} onRun={() => {}} />,
    );

    expect(container.textContent ?? "").toContain("Click");
    expect(container.textContent ?? "").not.toContain("Simulation failed");
  });

  it("still draws a complete simulation the server did return", () => {
    const { container } = renderWithQuery(
      <MonteCarlo
        data={{
          n: 500, mean: 61.25, stdev: 4.75, p10: 55.5, p50: 61.5, p90: 67.25,
          min: 48.5, max: 74.5,
          histogram: { counts: [80, 340, 80], edges: [48, 57, 66, 75] },
        } as never}
        loading={false}
        onRun={() => {}}
      />,
    );

    expect(container.querySelector(".mc-empty")).toBeNull();
    expect(container.textContent ?? "").toContain("61.3");
  });
});
