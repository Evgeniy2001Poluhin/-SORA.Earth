/**
 * BrierReliabilityPanel on the production path (F031, F032).
 *
 * The panel builds its own dataset in the browser and posts it to
 * /calibration/reliability. What it shows is a demonstration of how the
 * formulas behave, not a measurement of the deployed model, so these tests
 * pin three things: the title and disclaimer say so, the disclaimer sits
 * directly under the title, and a scenario sends the same dataset every time
 * it is pressed (the disclaimer calls that dataset fixed).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("@/api/mock", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/mock")>();
  return { ...actual, isMock: false };
});

import { BrierReliabilityPanel } from "./BrierReliabilityPanel";
import { isMock } from "@/api/mock";
import { calibrationQualityApi } from "@/api/endpoints/calibration";
import { deferred, jsonResponse, renderWithQuery, routeFetch, stubChartLayout } from "@/test/utils";
import { callsOf, stubJson } from "@/test/http";

const TITLE = "Synthetic demonstration: how Brier and ECE work";
const DISCLAIMER =
  "These numbers come from a fixed illustrative dataset, not from the deployed model's predictions or any real outcomes.";

const RELIABILITY = {
  n_samples: 80, n_bins: 10, base_rate: 0.5, brier: 0.2125, ece: 0.05,
  curve: {
    bin_lower: Array.from({ length: 10 }, (_, i) => i / 10),
    bin_upper: Array.from({ length: 10 }, (_, i) => (i + 1) / 10),
    mean_predicted: [null, null, 0.25, null, null, null, null, 0.75, null, null],
    mean_observed: [null, null, 0.3, null, null, null, null, 0.7, null, null],
    count: [0, 0, 40, 0, 0, 0, 0, 40, 0, 0],
  },
  murphy: { reliability: 0.0025, resolution: 0.04, uncertainty: 0.25 },
};

describe("the guard on these tests", () => {
  it("really is in production mode", () => {
    expect(isMock).toBe(false);
  });
});

describe("BrierReliabilityPanel on the production path", () => {
  beforeEach(() => {
    stubChartLayout();
  });

  it("is titled as a synthetic demonstration, and the old title is gone", () => {
    const { container } = renderWithQuery(<BrierReliabilityPanel />);

    expect(screen.getByRole("heading", { name: TITLE })).toBeInTheDocument();
    expect(screen.getByText(DISCLAIMER)).toBeInTheDocument();
    // "Calibration quality" read as a claim about the deployed model.
    expect(container.textContent ?? "").not.toContain("Calibration quality");
  });

  it("puts the disclaimer directly under the title", () => {
    renderWithQuery(<BrierReliabilityPanel />);

    const heading = screen.getByRole("heading", { name: TITLE });
    expect(heading.nextElementSibling).toHaveTextContent(DISCLAIMER);
  });

  it("clears the previous scenario while waiting and after an error, then recovers", async () => {
    const next = deferred<Response>();
    let calls = 0;
    const stub = routeFetch([["POST", "/api/v1/calibration/reliability",
      () => ++calls === 2 ? next.promise : jsonResponse(RELIABILITY)]]);
    const { container } = renderWithQuery(<BrierReliabilityPanel />);
    await userEvent.click(screen.getByRole("button", { name: "Moderate" }));
    expect(await screen.findByText(RELIABILITY.brier.toFixed(3))).toBeVisible();
    const biased = screen.getByRole("button", { name: "Biased" });
    await userEvent.click(biased);
    const stale = container.querySelector(".kpi-row, .rel-chart-wrap");
    next.resolve(jsonResponse({ detail: "PRIVATE" }, 503));
    await waitFor(() => expect(biased).toBeEnabled());
    expect(stale).toBeNull();
    expect(container.querySelector(".kpi-row, .rel-chart-wrap")).toBeNull();
    expect(screen.getByRole("alert")).toHaveTextContent("Synthetic analysis unavailable");
    expect(container.textContent).not.toContain("PRIVATE");
    await userEvent.click(biased);
    expect(await screen.findByText(RELIABILITY.brier.toFixed(3))).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(callsOf(stub)).toHaveLength(3);
  });

  it.each([202, 206, 200])("keeps a partial synthetic result off the screen (HTTP %i)", async status => {
    const response = jsonResponse(RELIABILITY, status);
    if (status === 200) response.headers.set("Content-Range", "bytes 0-50/180");
    routeFetch([["POST", "/api/v1/calibration/reliability", () => response]]);
    const { container } = renderWithQuery(<BrierReliabilityPanel />);
    const button = screen.getByRole("button", { name: "Perfect" });
    await userEvent.click(button);
    await waitFor(() => expect(button).toBeEnabled());
    expect(container.querySelector(".kpi-row, .rel-chart-wrap")).toBeNull();
    expect(screen.getByRole("alert")).toBeVisible();
  });

  it.each([
    ["no summary", {}],
    ["wrong sample", { ...RELIABILITY, n_samples: 79 }],
    ["wrong bins", { ...RELIABILITY, n_bins: 8 }],
    ["invalid score", { ...RELIABILITY, brier: 1.1 }],
    ["invalid decomposition", { ...RELIABILITY, murphy: null }],
    ["empty counts", { ...RELIABILITY, curve: { ...RELIABILITY.curve, count: [] } }],
    ["missing mean", { ...RELIABILITY, curve: { ...RELIABILITY.curve, mean_observed: Array(10).fill(null) } }],
    ["misplaced bin", { ...RELIABILITY, curve: { ...RELIABILITY.curve, bin_upper: Array(10).fill(1) } }],
  ])("rejects malformed demo data without rendering a partial chart (%s)", async (_, data) => {
    stubJson(data);
    await expect(calibrationQualityApi.reliability({ probs: Array(80).fill(0.5), labels: Array(80).fill(0), n_bins: 10 })).rejects.toThrow();
  });

  it.each([202, 206, 200])("refuses partial Brier data (HTTP %i)", async status => {
    const response = jsonResponse({ brier: 0.25, ece: 0.5, n_samples: 1, n_bins: 10 }, status);
    if (status === 200) response.headers.set("Content-Range", "bytes 0-5/30");
    routeFetch([["POST", "/api/v1/calibration/brier", () => response]]);
    await expect(calibrationQualityApi.brier({ probs: [0.5], labels: [1] })).rejects.toThrow();
  });

  it("sends the same synthetic dataset every time a scenario is pressed", async () => {
    const user = userEvent.setup();
    const stub = stubJson(RELIABILITY);
    renderWithQuery(<BrierReliabilityPanel />);
    const moderate = screen.getByRole("button", { name: "Moderate" });

    await user.click(moderate);
    await waitFor(() => expect(moderate).toBeEnabled());
    await user.click(moderate);
    await waitFor(() => expect(callsOf(stub)).toHaveLength(2));

    const [first, second] = callsOf(stub);
    expect(first.body).toEqual(second.body);
    expect((first.body as { probs: unknown[] }).probs).toHaveLength(80);
  });
});
