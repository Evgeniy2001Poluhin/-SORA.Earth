import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("@/api/mock", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/mock")>();
  return { ...actual, isMock: false };
});

import { CalibrationPage } from "./CalibrationPage";
import { isMock } from "@/api/mock";
import { deferred, jsonResponse, routeFetch, renderWithQuery, stubChartLayout } from "@/test/utils";
import { callsOf } from "@/test/http";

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
  copied_from: {},
};

const COMPARE_URL = "/api/v1/calibration/discrepancy";

async function successfulComparison() {
  await userEvent.click(screen.getByRole("button", { name: "$100,000" }));
  await screen.findByText("71.8%");
}

function expectComparisonCleared(container: HTMLElement) {
  expect(screen.queryByText("71.8%")).toBeNull();
  expect(container.querySelector(".chart-wrap")).toBeNull();
  expect(container.querySelector(".rec-banner")).toBeNull();
  expect(screen.getByRole("alert")).toHaveTextContent("Comparison unavailable");
}

describe("CalibrationPage renewal after an unavailable comparison", () => {
  beforeEach(() => stubChartLayout());

  it("really is in production mode", () => {
    expect(isMock).toBe(false);
  });

  it.each([
    ["HTTP 503", () => new Response("unavailable", { status: 503 })],
    ["copied unavailable response", () => jsonResponse({
      ...DISCREPANCY,
      recommendation: "comparison_unavailable",
      copied_from: { calibrated_v2: "stacking_v2" },
    })],
  ])("clears the previous comparison after %s", async (_label, failure) => {
    let attempt = 0;
    const stub = routeFetch([["POST", COMPARE_URL, () => ++attempt === 1
      ? jsonResponse(DISCREPANCY)
      : failure()]]);
    const { container } = renderWithQuery(<CalibrationPage />);

    await successfulComparison();
    expect(container.querySelector(".chart-wrap")).not.toBeNull();
    expect(container.querySelector(".rec-banner")).not.toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "$500,000" }));
    await waitFor(() => expect(callsOf(stub)).toHaveLength(2));
    await waitFor(() => expectComparisonCleared(container));
  });

  it("restores a comparison after a failure, then clears it again on a later failure", async () => {
    let attempt = 0;
    const stub = routeFetch([["POST", COMPARE_URL, () => {
      attempt += 1;
      if (attempt === 2) return new Response("unavailable", { status: 503 });
      if (attempt === 1 || attempt === 3) return jsonResponse(DISCREPANCY);
      return jsonResponse({ ...DISCREPANCY, recommendation: "comparison_unavailable", copied_from: { rf_v1: "stacking_v2" } });
    }]]);
    const { container } = renderWithQuery(<CalibrationPage />);

    await successfulComparison();
    await userEvent.click(screen.getByRole("button", { name: "$5,000" }));
    await waitFor(() => expect(callsOf(stub)).toHaveLength(2));
    await waitFor(() => expectComparisonCleared(container));

    await userEvent.click(screen.getByRole("button", { name: "$100,000" }));
    expect(await screen.findByText("71.8%")).toBeInTheDocument();
    expect(container.querySelector(".chart-wrap")).not.toBeNull();
    expect(container.querySelector(".rec-banner")).not.toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "$500,000" }));
    await waitFor(() => expect(callsOf(stub)).toHaveLength(4));
    await waitFor(() => expectComparisonCleared(container));
  });

  it("shows only the last preset when the first preset resolves late", async () => {
    const first = deferred<Response>();
    const second = deferred<Response>();
    let attempt = 0;
    const stub = routeFetch([["POST", COMPARE_URL, () => ++attempt === 1 ? first.promise : second.promise]]);
    const { container, queryClient } = renderWithQuery(<CalibrationPage />);
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: "$5,000" }));
    await waitFor(() => expect(callsOf(stub)).toHaveLength(1));
    await user.click(screen.getByRole("button", { name: "$500,000" }));
    await waitFor(() => expect(callsOf(stub)).toHaveLength(2));

    await act(async () => { second.resolve(jsonResponse(DISCREPANCY)); });
    expect(await screen.findByText("71.8%")).toBeInTheDocument();
    await act(async () => { first.resolve(jsonResponse({
      ...DISCREPANCY,
      models: {
        rf_v1: { proba: 0.612, weight: 0.34 },
        stacking_v2: { proba: 0.623, weight: 0.33 },
        calibrated_v2: { proba: 0.62, weight: 0.33, near_deterministic: false },
      },
      consensus: { weighted_proba: 0.6183, method: "weighted_avg" },
    })); });

    await waitFor(() => expect(queryClient.isMutating()).toBe(0));
    expect(screen.getByText("71.8%")).toBeInTheDocument();
    expect(screen.queryByText("61.8%")).toBeNull();
    expect(container.querySelectorAll(".chart-wrap")).toHaveLength(1);
    expect(container.querySelectorAll(".rec-banner")).toHaveLength(1);
  });
});
