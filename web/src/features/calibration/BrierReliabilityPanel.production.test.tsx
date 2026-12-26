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
import { screen, waitFor, within } from "@testing-library/react";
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

// Independent outputs from app/calibration_metrics.py for the fixed 80 draws.
const MID = {
  ...RELIABILITY, brier: 0.157303, ece: 0.110654,
  curve: {
    ...RELIABILITY.curve, count: [8, 9, 9, 5, 10, 7, 7, 9, 8, 8],
    mean_predicted: [.0583, .1572, .2554, .3459, .4409, .5303, .6428, .7551, .8508, .9307],
    mean_observed: [.125, .2222, 0, .6, .4, .4286, .8571, .6667, .875, 1],
  },
  murphy: { uncertainty: .25, reliability: .018844, resolution: .106537 },
};
const WIDE = {
  ...MID, base_rate: .525, brier: .185443, ece: .11066,
  curve: { ...MID.curve, mean_observed: [.25, .2222, .2222, .6, .4, .4286, .7143, .5556, 1, 1] },
  murphy: { uncertainty: .249375, reliability: .017055, resolution: .079676 },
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

  it("does not claim a perfect result or select an example before calculation", () => {
    renderWithQuery(<BrierReliabilityPanel />);
    expect(screen.queryByText("Perfect")).toBeNull();
    expect(screen.getAllByRole("button", { pressed: false })).toHaveLength(3);
    expect(screen.getByText(/80 simulated outcomes/)).toBeVisible();
  });

  it.each([
    ["stale scenario", WIDE],
    ["base rate", { ...MID, base_rate: 0.6 }],
    ["uncertainty", { ...MID, murphy: { ...MID.murphy, uncertainty: 0.5 } }],
    ["Brier", { ...MID, brier: 0.18 }],
    ["ECE", { ...MID, ece: 0.1 }],
    ["mean", { ...MID, curve: { ...MID.curve, mean_observed: [0, ...MID.curve.mean_observed.slice(1)] } }],
    ["resolution", { ...MID, murphy: { ...MID.murphy, resolution: 0.01 } }],
  ])("rejects a plausible but inconsistent 80-sample result (%s)", async (_, response) => {
    stubJson(response);
    const { container } = renderWithQuery(<BrierReliabilityPanel />);
    await userEvent.click(screen.getAllByRole("button")[1]);
    await waitFor(() => expect(screen.getAllByRole("button")[1]).toBeEnabled());
    expect(container.querySelector(".kpi-row, .rel-chart-wrap")).toBeNull();
    expect(screen.getByRole("alert")).toBeVisible();
    expect(screen.queryByRole("button", { pressed: true })).toBeNull();
  });

  it("clears the previous scenario while waiting and after an error, then recovers", async () => {
    const next = deferred<Response>();
    let calls = 0;
    const stub = routeFetch([["POST", "/api/v1/calibration/reliability",
      () => ++calls === 2 ? next.promise : jsonResponse(calls === 1 ? MID : WIDE)]]);
    const { container } = renderWithQuery(<BrierReliabilityPanel />);
    await userEvent.click(screen.getByRole("button", { name: "±15 pp" }));
    expect(await screen.findByText(MID.brier.toFixed(3))).toBeVisible();
    expect(screen.getByRole("button", { pressed: true })).toHaveTextContent("±15 pp");
    const biased = screen.getByRole("button", { name: "±35 pp" });
    await userEvent.click(biased);
    expect(screen.queryByRole("button", { pressed: true })).toBeNull();
    expect(screen.getAllByRole("button").every(b => b.hasAttribute("disabled"))).toBe(true);
    const stale = container.querySelector(".kpi-row, .rel-chart-wrap");
    next.resolve(jsonResponse({ detail: "PRIVATE" }, 503));
    await waitFor(() => expect(biased).toBeEnabled());
    expect(stale).toBeNull();
    expect(screen.queryByRole("button", { pressed: true })).toBeNull();
    expect(container.querySelector(".kpi-row, .rel-chart-wrap")).toBeNull();
    expect(screen.getByRole("alert")).toHaveTextContent("Synthetic analysis unavailable");
    expect(container.textContent).not.toContain("PRIVATE");
    await userEvent.click(biased);
    expect(await screen.findByText(WIDE.brier.toFixed(3))).toBeVisible();
    expect(screen.getByRole("button", { pressed: true })).toHaveTextContent("±35 pp");
    expect(screen.getByText("Uncertainty").parentElement).toHaveTextContent("0.249");
    expect(screen.getByText("Uncertainty").parentElement).toHaveTextContent("p × (1 − p)");
    expect(screen.getByText(/52.5%/)).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(callsOf(stub)).toHaveLength(3);
  });

  it.each([202, 206, 200])("keeps a partial synthetic result off the screen (HTTP %i)", async status => {
    const response = jsonResponse(RELIABILITY, status);
    if (status === 200) response.headers.set("Content-Range", "bytes 0-50/180");
    routeFetch([["POST", "/api/v1/calibration/reliability", () => response]]);
    const { container } = renderWithQuery(<BrierReliabilityPanel />);
    const button = screen.getByRole("button", { name: "No shift" });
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
    await expect(calibrationQualityApi.reliability({
      probs: [...Array(40).fill(0.25), ...Array(40).fill(0.75)],
      labels: [...Array(12).fill(1), ...Array(28).fill(0), ...Array(28).fill(1), ...Array(12).fill(0)], n_bins: 10,
    })).rejects.toThrow();
  });

  it("accepts a consistent sparse diagram including empty bins", async () => {
    stubJson(RELIABILITY);
    await expect(calibrationQualityApi.reliability({
      probs: [...Array(40).fill(0.25), ...Array(40).fill(0.75)],
      labels: [...Array(12).fill(1), ...Array(28).fill(0), ...Array(28).fill(1), ...Array(12).fill(0)], n_bins: 10,
    })).resolves.toEqual(RELIABILITY);
  });

  it.each([
    [0.25, 0.5, true],
    [0.26, 0.5, false],
    [0.25, 0.4, false],
  ])("checks Brier %s and ECE %s against the observations", async (brier, ece, valid) => {
    const summary = { brier, ece, n_samples: 1, n_bins: 10 };
    stubJson(summary);
    const request = calibrationQualityApi.brier({ probs: [0.5], labels: [1] });
    if (valid) await expect(request).resolves.toEqual(summary);
    else await expect(request).rejects.toThrow();
  });

  it.each([202, 206, 200])("refuses partial Brier data (HTTP %i)", async status => {
    const response = jsonResponse({ brier: 0.25, ece: 0.5, n_samples: 1, n_bins: 10 }, status);
    if (status === 200) response.headers.set("Content-Range", "bytes 0-5/30");
    routeFetch([["POST", "/api/v1/calibration/brier", () => response]]);
    await expect(calibrationQualityApi.brier({ probs: [0.5], labels: [1] })).rejects.toThrow();
  });

  it("sends the same synthetic dataset every time a scenario is pressed", async () => {
    const user = userEvent.setup();
    const stub = stubJson(MID);
    renderWithQuery(<BrierReliabilityPanel />);
    const moderate = screen.getByRole("button", { name: "±15 pp" });

    await user.click(moderate);
    await waitFor(() => expect(moderate).toBeEnabled());
    await user.click(moderate);
    await waitFor(() => expect(callsOf(stub)).toHaveLength(2));

    const [first, second] = callsOf(stub);
    expect(first.body).toEqual(second.body);
    expect((first.body as { probs: unknown[] }).probs).toHaveLength(80);
  });
});

it("accepts the exact boundary in its right-hand bin and rejects a shifted result", async () => {
  const request = {probs:[.29, .3, .31], labels:[0,1,1], n_bins:10};
  const summary = {brier:.350067, ece:.56, n_samples:3, n_bins:10};
  const result = {
    ...summary, base_rate:.666667,
    curve: {
      ...RELIABILITY.curve, count:[0,0,1,2,0,0,0,0,0,0],
      mean_predicted:[null,null,.29,.305,null,null,null,null,null,null],
      mean_observed:[null,null,0,1,null,null,null,null,null,null],
    },
    murphy: {reliability:.35005, resolution:.222222, uncertainty:.222222},
  };
  stubJson(result);
  await expect(calibrationQualityApi.reliability(request)).resolves.toEqual(result);
  stubJson(summary);
  await expect(calibrationQualityApi.brier(request)).resolves.toEqual(summary);
  stubJson({...summary, ece:.366667});
  await expect(calibrationQualityApi.brier(request)).rejects.toThrow();
});

it("exposes shift, counts and six-decimal scores without hovering", async () => {
  stubChartLayout();
  let calls = 0;
  routeFetch([["POST", "/api/v1/calibration/reliability", () =>
    ++calls === 1 ? jsonResponse(MID) : calls === 2 ? jsonResponse(WIDE) : jsonResponse({}, 503)]]);
  const user = userEvent.setup();
  renderWithQuery(<BrierReliabilityPanel />);
  for (const [label, exact, observed] of [["±15 pp", "0.110654", "0.00%"], ["±35 pp", "0.110660", "22.22%"]]) {
    await user.click(screen.getByRole("button", {name:label}));
    const toggle = await screen.findByText("View results by probability range");
    // jsdom does not dispatch the native summary activation for Enter.
    // The browser check exercises Enter/Space on this same disclosure.
    toggle.focus();
    expect(toggle).toHaveFocus();
    expect(toggle.closest("details")).not.toHaveAttribute("open");
    await user.click(toggle);
    expect(toggle.closest("details")).toHaveAttribute("open");
    const table = screen.getByRole("table", {name:/Synthetic example/});
    expect(table).toHaveTextContent(label);
    expect(screen.getByText(exact)).toBeVisible();
    const rows = within(table).getAllByRole("row").slice(1);
    expect(rows).toHaveLength(10);
    expect(rows[2]).toHaveTextContent("9 cases");
    expect(rows[2]).toHaveTextContent("25.54%");
    expect(rows[2]).toHaveTextContent(observed);
  }
  await user.click(screen.getByRole("button", {name:"No shift"}));
  await screen.findByRole("alert");
  expect(screen.queryByRole("table", {hidden:true})).toBeNull();
  expect(screen.queryByText("0.110660")).toBeNull();
  expect(calls).toBe(3);
});
