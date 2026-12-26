/**
 * CalibrationPage on the production path (F028 to F030).
 *
 * The page shows the three models' success probabilities beside their
 * consensus. Those are the same model probabilities the Evaluate page labels
 * unvalidated, and the tree interval is a spread of tree votes, not an
 * interval for the outcome. These tests read the rendered page, so the labels
 * are asserted where a reader sees them.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { onlineManager } from "@tanstack/react-query";
import userEvent from "@testing-library/user-event";

vi.mock("@/api/mock", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/mock")>();
  return { ...actual, isMock: false };
});

import { CalibrationPage } from "./CalibrationPage";
import { isMock } from "@/api/mock";
import { SUCCESS_PROBABILITY_NOTE } from "../evaluate/successProbabilityNote";
import { deferred, jsonResponse, routeFetch, renderWithQuery, stubChartLayout } from "@/test/utils";
import { callsOf, stubJson } from "@/test/http";

const DISCREPANCY = {
  models: {
    rf_v1: { proba: 0.712, weight: 0.34 },
    stacking_v2: { proba: 0.723, weight: 0.33 },
    calibrated_v2: { proba: 0.72, weight: 0.33, near_deterministic: false },
  },
  consensus: { weighted_proba: 0.7183, method: "weighted_avg" },
  divergence: { max_spread: 0.011, std: 0.0046, max_pair: ["stacking_v2", "rf_v1"] },
  tree_uncertainty: { std: 0.031, ci_90: [0.672, 0.774], n_trees: 100 },
  recommendation: "consensus",
};

describe("the guard on these tests", () => {
  it("really is in production mode", () => {
    expect(isMock).toBe(false);
  });
});

describe("CalibrationPage on the production path", () => {
  beforeEach(() => {
    stubChartLayout();
  });

  it.each([
    ["Budget USD", "budget", "-1", "1000.25"],
    ["CO2 t/y", "co2_reduction", "-0.01", "0"],
    ["Social (0-10)", "social_impact", "10.1", "0"],
    ["Duration mo.", "duration_months", "601", "24"],
  ])("keeps missing and invalid %s local until corrected", async (label, key, invalid, valid) => {
    const stub = stubJson(DISCREPANCY);
    renderWithQuery(<CalibrationPage />);
    const user = userEvent.setup();
    const input = screen.getByLabelText(label);
    const button = screen.getByRole("button", { name: "Compare models" });
    for (const value of ["", invalid]) {
      fireEvent.change(input, { target: { value } });
      await user.click(button);
      expect(callsOf(stub)).toHaveLength(0);
      expect(input).toBeInvalid();
    }
    fireEvent.change(input, { target: { value: valid } });
    await user.click(button);
    await screen.findByText("71.8%");
    expect(callsOf(stub)).toHaveLength(1);
    expect(callsOf(stub)[0].body).toMatchObject({ [key]: Number(valid) });
  });

  it("discloses the fixed comparison inputs before any request and with the result", async () => {
    const stub = stubJson(DISCREPANCY);
    renderWithQuery(<CalibrationPage />);
    const context = /Solar Energy · Europe.*base and calibrated models/i;
    expect(screen.getByText("Solar Energy · Europe")).toBeVisible();
    expect(screen.getByRole("button", { name: "Compare models" })).toHaveAccessibleDescription(context);
    expect(screen.getByRole("group", { name: "Example projects by budget" })).toHaveAccessibleDescription(context);
    expect(callsOf(stub)).toHaveLength(0);
    await userEvent.click(screen.getByRole("button", { name: "$5,000" }));
    expect(await screen.findByRole("region", { name: "Comparison results" })).toHaveAccessibleDescription(context);
  });

  it("sends the displayed assumptions for every example and custom input", async () => {
    const stub = stubJson(DISCREPANCY);
    renderWithQuery(<CalibrationPage />);
    const user = userEvent.setup();
    for (const budget of [5000, 100000, 500000, 789.5]) {
      const example = Number.isInteger(budget);
      if (!example) fireEvent.change(screen.getByLabelText("Budget USD"), { target: { value: String(budget) } });
      await user.click(screen.getByRole("button", { name: example ? "$" + budget.toLocaleString("en-US") : "Compare models" }));
      await screen.findByText("71.8%");
      expect(callsOf(stub).at(-1)?.body).toMatchObject({ budget, category: "Solar Energy", region: "Europe" });
    }
    expect(callsOf(stub)).toHaveLength(4);
  });

  it("blocks CO2 above 10000 and accepts zero, decimals, and 10000", async () => {
    const stub = stubJson(DISCREPANCY);
    renderWithQuery(<CalibrationPage />);
    const user = userEvent.setup();
    const input = screen.getByLabelText("CO2 t/y");
    const button = screen.getByRole("button", { name: "Compare models" });
    fireEvent.change(input, { target: { value: "10000.25" } });
    await user.click(button);
    expect(callsOf(stub)).toHaveLength(0);
    expect(input).toBeInvalid();
    expect(input).toHaveAccessibleDescription(/0 and 10,000 tonnes/);
    for (const [index, value] of ["0", "0.25", "10000"].entries()) {
      fireEvent.change(input, { target: { value } });
      await user.click(button);
      await waitFor(() => expect(callsOf(stub)).toHaveLength(index + 1));
      expect(callsOf(stub)[index].body).toMatchObject({ co2_reduction: Number(value) });
    }
  });

  it("drops a queued comparison and requires an explicit online request", async () => {
    const stub = stubJson(DISCREPANCY);
    const { queryClient } = renderWithQuery(<CalibrationPage />);
    try {
      onlineManager.setOnline(false);
      await userEvent.click(screen.getByRole("button", { name: "$100,000" }));
    } finally {
      await act(async () => { onlineManager.setOnline(true); });
    }
    await waitFor(() => expect(queryClient.isMutating()).toBe(0));
    expect(callsOf(stub)).toHaveLength(0);
    expect(screen.getByRole("alert")).toHaveTextContent("offline");
    await userEvent.click(screen.getByRole("button", { name: "Compare models" }));
    await screen.findByText("71.8%");
    expect(callsOf(stub)).toHaveLength(1);
  });

  it.each([202, 206, 200])("refuses an unfinished or ranged HTTP %i comparison", async status => {
    const res = jsonResponse(DISCREPANCY, status);
    if (status === 200) res.headers.set("Content-Range", "bytes 0-399/500");
    const stub = routeFetch([["POST", "/api/v1/calibration/discrepancy", () => res]]);
    renderWithQuery(<CalibrationPage />);
    await userEvent.click(screen.getByRole("button", { name: "$100,000" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Comparison unavailable");
    expect(screen.queryByText("71.8%")).toBeNull();
    expect(callsOf(stub)).toHaveLength(1);
  });

  it("does not display a late estimate under an edited budget", async () => {
    const late = deferred<Response>();
    const stub = routeFetch([["POST", "/api/v1/calibration/discrepancy", () => late.promise]]);
    const { queryClient } = renderWithQuery(<CalibrationPage />);
    await userEvent.click(screen.getByRole("button", { name: "$100,000" }));
    await waitFor(() => expect(callsOf(stub)).toHaveLength(1));
    fireEvent.change(screen.getByLabelText("Budget USD"), { target: { value: "42000" } });
    await act(async () => late.resolve(jsonResponse(DISCREPANCY)));
    await waitFor(() => expect(queryClient.isMutating()).toBe(0));
    expect(screen.queryByText("71.8%")).toBeNull();
    expect(callsOf(stub)).toHaveLength(1);
  });

  it.each([
    { reason: "weighted probability", patch: { consensus: { ...DISCREPANCY.consensus, weighted_proba: 0.99 } } },
    { reason: "aggregation method", patch: { consensus: { ...DISCREPANCY.consensus, method: "unknown" } } },
    { reason: "weights", patch: { models: {
      ...DISCREPANCY.models, rf_v1: { ...DISCREPANCY.models.rf_v1, weight: 0.35 },
    } } },
    { reason: "standard deviation", patch: { divergence: { ...DISCREPANCY.divergence, std: 0.006 } } },
  ])("rejects inconsistent $reason even with verified origins", async ({ patch }) => {
    stubJson({ ...DISCREPANCY, ...patch, copied_from: {} });
    const { container } = renderWithQuery(<CalibrationPage />);
    await userEvent.click(screen.getByRole("button", { name: "$100,000" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Comparison unavailable");
    expect(container.querySelector(".rec-banner")).toBeNull();
    expect(screen.queryByText("Weighted estimate")).toBeNull();
  });

  // Independent expected values using the server's four-decimal summaries.
  // Scores just across a boundary have identical rounded spreads.
  it.each([
    [0.67,     0.628, 0.0330, 0.07, "consensus", "LOW SPREAD"],
    [0.670001, 0.628, 0.0330, 0.07, "moderate_disagreement", "MODERATE DISAGREEMENT"],
    [0.75,     0.660, 0.0707, 0.15, "moderate_disagreement", "MODERATE DISAGREEMENT"],
    [0.750001, 0.660, 0.0707, 0.15, "high_disagreement", "HIGH DISAGREEMENT"],
  ])("checks the spread at calibrated_v2 = %s", async (proba, weighted, std, spread, recommendation, label) => {
    stubJson({
      models: {
        rf_v1: { proba: 0.6, weight: 0.2 }, stacking_v2: { proba: 0.6, weight: 0.4 },
        calibrated_v2: { proba, weight: 0.4 },
      },
      consensus: { weighted_proba: weighted, method: "weighted_avg" },
      divergence: { max_spread: spread, std, max_pair: ["calibrated_v2", "rf_v1"] },
      copied_from: {}, recommendation,
    });
    renderWithQuery(<CalibrationPage />);
    await userEvent.click(screen.getByRole("button", { name: "$100,000" }));
    expect(await screen.findByText(String(label))).toBeInTheDocument();
    const points = Number(((Number(proba) - .6) * 100).toFixed(4));
    expect(screen.getByText(new RegExp(points + " percentage points"))).toBeVisible();
    if (Number(proba) > Number(spread) + 0.6 + 1e-8) {
      expect(screen.getByText((Number(proba) * 100).toFixed(4) + "%")).toBeVisible();
    }
  });

  it.each([
    [0.000002, 0.000001, 0, "0.0002%", "0.0001%", "<0.01%"],
    [0.999998, 0.999999, 1, "99.9998%", "99.9999%", ">99.99%"],
    [0.499998, 0.499999, 0.5, "49.9998%", "49.9999%", "≈50.0%"],
    [0.0001, 0.0001, 0.0001, "0.01%", "0.01%", "0.01%"],
    [0.9999, 0.9999, 0.9999, "99.99%", "99.99%", "99.99%"],
    [0.29, 0.29, 0.29, "29.00%", "29.00%", "29.0%"],
    [0, 0, 0, "0.00%", "0.00%", "0.0%"],
    [1, 1, 1, "100.00%", "100.00%", "100.0%"],
  ] as const)("keeps model and summary rounding distinct at %s and %s", async (base, calibrated, weighted, a, b, summary) => {
    stubJson({
      models: {
        rf_v1: { proba: base, weight: 0.2 }, stacking_v2: { proba: base, weight: 0.4 },
        calibrated_v2: { proba: calibrated, weight: 0.4 },
      },
      consensus: { weighted_proba: weighted, method: "weighted_avg" },
      divergence: { max_spread: 0, std: 0 },
      copied_from: {}, recommendation: "consensus",
    });
    const { container } = renderWithQuery(<CalibrationPage />);
    await userEvent.click(screen.getByRole("button", { name: "$100,000" }));
    await screen.findByText("LOW SPREAD");
    expect([...container.querySelectorAll(".calib-value")].map(el => el.textContent)).toEqual([a, a, b]);
    expect(container.querySelector(".calib-figure")?.firstChild?.textContent).toBe(summary);
    expect(screen.getByText("Model standard deviation")).toHaveTextContent(base === calibrated ? "0.00 pp" : "<0.01 pp");
    expect(container.querySelector(".rec-spread")).toHaveTextContent(base === calibrated ? "equal" : "0.0001 percentage points");
  });

  it.each([0, 1])("warns that a calibrated endpoint of %s is not certainty", async proba => {
    stubJson({
      models: {
        rf_v1: { proba: 0.5, weight: 0.2 }, stacking_v2: { proba: 0.5, weight: 0.4 },
        calibrated_v2: { proba, weight: 0.4, near_deterministic: true },
      },
      consensus: { weighted_proba: 0.3 + proba * 0.4, method: "weighted_avg" },
      divergence: { max_spread: 0.5, std: 0.2357 },
      copied_from: {}, recommendation: "high_disagreement",
    });
    renderWithQuery(<CalibrationPage />);
    await userEvent.click(screen.getByRole("button", { name: "$100,000" }));
    expect(await screen.findByText(/does not make the outcome certain/)).toBeVisible();
  });

  it("keeps every model, its weight and the comparison scale visible together", async () => {
    stubJson({ ...DISCREPANCY, copied_from: {} });
    const { container } = renderWithQuery(<CalibrationPage />);
    await userEvent.click(screen.getByRole("button", { name: "$100,000" }));
    expect(await screen.findByText("LOW SPREAD")).toBeVisible();
    const rows = [...container.querySelectorAll(".model-meta-row")];
    expect(rows).toHaveLength(3);
    for (const [index, name, weight] of [[0, "Random forest", "34%"], [1, "Base model", "33%"], [2, "Calibrated model", "33%"]] as const) {
      expect(rows[index]).toHaveTextContent(name);
      expect(rows[index]).toHaveTextContent(weight);
    }
    expect(screen.getByText(/1.1 percentage points/)).toBeVisible();
    expect(screen.queryByText(/does not make the outcome certain/)).not.toBeInTheDocument();
    expect(screen.getByText(/administrative status/i)).toBeVisible();
  });

  it("suppresses impossible tree variation without discarding valid estimates", async () => {
    stubJson({ ...DISCREPANCY, copied_from: {}, tree_uncertainty: { ...DISCREPANCY.tree_uncertainty, std: 0.6 } });
    renderWithQuery(<CalibrationPage />);
    await userEvent.click(screen.getByRole("button", { name: "$100,000" }));
    expect(await screen.findByText("LOW SPREAD")).toBeVisible();
    expect(screen.getByText(/Tree spread unavailable/)).toBeVisible();
    expect(screen.queryByText("60.00%")).toBeNull();
  });

  it("never promises independent validation from a small spread", async () => {
    stubJson({ ...DISCREPANCY, copied_from: {} });
    const { container } = renderWithQuery(<CalibrationPage />);
    await userEvent.click(screen.getByRole("button", { name: "$100,000" }));
    expect(await screen.findByText("LOW SPREAD")).toBeInTheDocument();
    expect(container.textContent).not.toMatch(/consensus = trust|independent models/i);
    expect(screen.getByText(/does not establish forecast accuracy/i)).toBeInTheDocument();
  });

  it.each([
    { recommendation: "comparison_unavailable", copied_from: { calibrated_v2: "stacking_v2" } },
    { recommendation: "consensus", copied_from: { stacking_v2: "rf_v1" } },
    { recommendation: "unknown", copied_from: {} },
  ])("withholds a verdict on copied or unknown results %#", async overrides => {
    stubJson({ ...DISCREPANCY, ...overrides });
    const { container } = renderWithQuery(<CalibrationPage />);
    await userEvent.click(screen.getByRole("button", { name: "$100,000" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Comparison unavailable");
    expect(container.querySelector(".rec-banner")).toBeNull();
    expect(screen.queryByText("71.8%")).toBeNull();
  });

  it("marks legacy origins unverified and keeps other results when the tree spread is absent", async () => {
    stubJson({ ...DISCREPANCY, tree_uncertainty: {} });
    const { container } = renderWithQuery(<CalibrationPage />);
    await userEvent.click(screen.getByRole("button", { name: "$100,000" }));
    expect(await screen.findByText("71.8%")).toHaveTextContent("unvalidated");
    expect(screen.getByText(/model sources unverified/i)).toBeInTheDocument();
    expect(screen.getByText(/tree spread unavailable/i)).toBeInTheDocument();
    expect(container.querySelector(".rec-banner")).toBeNull();
  });

  it("labels the weighted probability unvalidated, with the shared note on the figure", async () => {
    stubJson(DISCREPANCY);
    const user = userEvent.setup();
    renderWithQuery(<CalibrationPage />);

    await user.click(screen.getByRole("button", { name: "$100,000" }));

    const figure = await screen.findByText("71.8%");
    expect(figure).toHaveAttribute("title", SUCCESS_PROBABILITY_NOTE);
    expect(figure).toHaveTextContent("unvalidated");
  });

  it("labels every per-model probability with the same note, and the section unvalidated", async () => {
    stubJson(DISCREPANCY);
    const user = userEvent.setup();
    renderWithQuery(<CalibrationPage />);

    await user.click(screen.getByRole("button", { name: "$100,000" }));

    expect(await screen.findByText("71.20%")).toHaveAttribute("title", SUCCESS_PROBABILITY_NOTE);
    expect(screen.getByText("72.30%")).toHaveAttribute("title", SUCCESS_PROBABILITY_NOTE);
    expect(screen.getByText("72.00%")).toHaveAttribute("title", SUCCESS_PROBABILITY_NOTE);
    expect(screen.getByText(/Per-model probability/)).toHaveTextContent("unvalidated");
  });

  it("calls the tree range a spread, not a confidence interval for the outcome", async () => {
    stubJson(DISCREPANCY);
    const user = userEvent.setup();
    const { container } = renderWithQuery(<CalibrationPage />);

    await user.click(screen.getByRole("button", { name: "$100,000" }));

    expect(await screen.findByText("Tree spread (5–95%)")).toBeInTheDocument();
    expect(screen.getByText("not a confidence interval for the outcome")).toBeInTheDocument();
    expect(container.textContent ?? "").not.toContain("Tree CI 90%");
  });
});
