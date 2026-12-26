/**
 * UncertaintyCard against the production path (#218).
 *
 * Unlike CountryRanking and MonteCarlo, this component fetches for itself, so
 * the failure half of the contract can be asserted on the rendered page and
 * not only on the endpoint: a failing API must leave nothing on screen that
 * reads as a measured interval.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, screen, waitFor } from "@testing-library/react";
import { onlineManager } from "@tanstack/react-query";
import { createAppQueryClient } from "@/app/queryClient";
import userEvent from "@testing-library/user-event";

vi.mock("@/api/mock", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/mock")>();
  return { ...actual, isMock: false };
});

import { UncertaintyCard } from "./UncertaintyCard";
import { calibrationApi } from "@/api/endpoints/calibration";
import { isMock } from "@/api/mock";
import { deferred, jsonResponse, renderWithQuery, routeFetch } from "@/test/utils";
import { callsOf, scoreLikeNumbersIn, stubJson, stubStatus, stubTransportError } from "@/test/http";

const PAYLOAD = {
  budget_usd: 150000,
  co2_reduction_tons_per_year: 120,
  social_impact_score: 8,
  project_duration_months: 24,
};

/** Distinct from the canned UNC constant in calibration.ts: 0.5/0.6/0.7
 *  rather than 0.672/0.720/0.774, so canned data answering instead of this
 *  is visible in the assertion rather than plausible. */
const SERVER_UNCERTAINTY = {
  probability: 60,
  prediction: { mean: 0.6, median: 0.6, lower_90: 0.5, upper_90: 0.7 },
  tree_distribution: { std: 0.12, n_trees: 33, min: 0.45, max: 0.75, p5: 0.5, p95: 0.7, votes_for: 20 },
  confidence: "medium",
  uncertainty: { method: "RF tree variance", mean: 60, std: 12, ci_90: [50, 70], n_trees: 33 },
  reliability: "medium",
};

describe("the guard on these tests", () => {
  it("really is in production mode", () => {
    expect(isMock).toBe(false);
  });
});

describe("UncertaintyCard on the production path", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    [{ ...PAYLOAD, co2_reduction_tons_per_year: undefined }],
    [{ ...PAYLOAD, social_impact_score: undefined }],
    [{ ...PAYLOAD, project_duration_months: undefined }],
    [{ ...PAYLOAD, co2_reduction_tons_per_year: Number.NaN }],
    [{ ...PAYLOAD, social_impact_score: Number.POSITIVE_INFINITY }],
    [{ ...PAYLOAD, project_duration_months: 0 }],
    [{ ...PAYLOAD, project_duration_months: 1.5 }],
    [{ ...PAYLOAD, budget_usd: 999 }],
    [{ ...PAYLOAD, co2_reduction_tons_per_year: 10001 }],
    [{ ...PAYLOAD, social_impact_score: 11 }],
    [{ ...PAYLOAD, budget_usd: Number.NaN }],
  ])("does not request or offer retry for invalid inputs %j", (payload) => {
    const fetchStub = stubJson(SERVER_UNCERTAINTY);
    renderWithQuery(<UncertaintyCard payload={payload} />);

    expect(callsOf(fetchStub)).toHaveLength(0);
    expect(screen.queryByRole("button", { name: "Retry tree vote" })).not.toBeInTheDocument();
    expect(screen.queryByText(/trees vote positive/)).not.toBeInTheDocument();
  });

  it("preserves valid zero and fractional inputs", async () => {
    const fetchStub = stubJson(SERVER_UNCERTAINTY);
    renderWithQuery(<UncertaintyCard payload={{ ...PAYLOAD, budget_usd: 150000.5, co2_reduction_tons_per_year: 0, social_impact_score: 0 }} />);

    await waitFor(() => expect(callsOf(fetchStub)).toHaveLength(1));
    expect(callsOf(fetchStub)[0].body).toMatchObject({ budget: 150000.5, co2_reduction: 0, social_impact: 0, duration_months: 24 });
  });

  it("clears old votes and prevents retry when inputs become invalid", async () => {
    const fetchStub = stubJson(SERVER_UNCERTAINTY);
    const { rerender } = renderWithQuery(<UncertaintyCard payload={PAYLOAD} />);
    expect(await screen.findByText("20 of 33 trees vote positive (score ≥ 50%)")).toBeInTheDocument();

    rerender(<UncertaintyCard payload={{ ...PAYLOAD, co2_reduction_tons_per_year: undefined }} />);
    expect(screen.getByRole("status")).toHaveTextContent(/check the project inputs/i);
    expect(screen.queryByText("20 of 33 trees vote positive (score ≥ 50%)")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry tree vote" })).not.toBeInTheDocument();
    expect(callsOf(fetchStub)).toHaveLength(1);
  });

  it("asks the uncertainty endpoint rather than answering from canned data", async () => {
    const fetchStub = stubJson(SERVER_UNCERTAINTY);

    await calibrationApi.uncertainty({
      budget: 150000, co2_reduction: 120, social_impact: 8, duration_months: 24,
    });

    const [call] = callsOf(fetchStub);
    expect(call.url).toBe("/api/v1/predict/uncertainty");
    expect(call.method).toBe("POST");
  });

  it("renders the server's tree vote, not the canned one", async () => {
    stubJson(SERVER_UNCERTAINTY);

    const { container } = renderWithQuery(<UncertaintyCard payload={PAYLOAD} />);

    await waitFor(() => expect(screen.getByText("20 of 33 trees vote positive (score ≥ 50%)")).toBeInTheDocument(), { timeout: 3000 });
    expect(screen.getByText("60.0%")).toBeInTheDocument();
    // The badge reads the spread of the tree votes, not a confidence level (F033).
    expect(screen.getByText("MEDIUM TREE AGREEMENT")).toBeInTheDocument();
    expect(container.textContent ?? "").not.toMatch(/CONFIDENCE/);
  });

  it("a 500 rejects instead of returning an interval", async () => {
    stubStatus(500);
    await expect(
      calibrationApi.uncertainty({ budget: 1, co2_reduction: 1, social_impact: 1, duration_months: 1 }),
    ).rejects.toThrow(/500/);
  });

  it("a dropped connection rejects instead of returning an interval", async () => {
    stubTransportError();
    await expect(
      calibrationApi.uncertainty({ budget: 1, co2_reduction: 1, social_impact: 1, duration_months: 1 }),
    ).rejects.toThrow();
  });

  it("the rejection carries no number a caller could render", async () => {
    stubStatus(503);

    const error = await calibrationApi
      .uncertainty({ budget: 1, co2_reduction: 1, social_impact: 1, duration_months: 1 })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(Error);
    expect(scoreLikeNumbersIn({ ...(error as Error) })).toEqual([]);
  });

  it.each([
    {},
    { prediction: { mean: 0.6 }, tree_distribution: { n_trees: 33 } },
    { prediction: { mean: 0.6 }, tree_distribution: { n_trees: 33, votes_for: 34 } },
    { prediction: { mean: 0 }, tree_distribution: { n_trees: 10, votes_for: 1 } },
    { prediction: { mean: 0.99 }, tree_distribution: { n_trees: 10, votes_for: 8 } },
    { prediction: { mean: 0.6 }, tree_distribution: { n_trees: 10, votes_for: 8, min: 0.51, max: 0.75 } },
    { prediction: { mean: 0.4 }, tree_distribution: { n_trees: 10, votes_for: 1, min: 0.1, max: 0.49 } },
    { prediction: { mean: 0.6 }, tree_distribution: { n_trees: 10, votes_for: 8, min: 0, max: 0.55 } },
    { prediction: { mean: 0.6 }, tree_distribution: { n_trees: 1e17, votes_for: 1e17 } },
  ])("labels unusable votes in a successful response %j", async (payload) => {
    stubJson(payload);
    const { container } = renderWithQuery(<UncertaintyCard payload={PAYLOAD} />);

    expect(await screen.findByRole("alert")).toHaveTextContent("No usable tree votes were returned.");
    expect(screen.getByRole("button", { name: "Retry tree vote" })).toBeVisible();
    expect(container.textContent ?? "").not.toMatch(/\d+\.\d%|trees vote positive/);
  });

  it.each([
    [0.25, 2, 1, 0, 1],
    [0.75, 2, 1, 0, 1],
    [0.65, 1, 1, 0.6, 0.7],
    [0.7, 4, 4, 0.7, 0.8],
    [0.2, 4, 0, 0.1, 0.2],
    [0.5, 1, 0, undefined, undefined],
  ] as const)("rejects an impossible tree mean and accepts corrected votes (%#)", async (mean, n, votes, min, max) => {
    let calls = 0;
    routeFetch([["POST", "/api/v1/predict/uncertainty", () => jsonResponse(++calls === 1 ? {
      prediction: { mean }, tree_distribution: { n_trees: n, votes_for: votes, min, max, std: 0 },
      confidence: "high",
    } : {
      prediction: { mean: 0.5 },
      tree_distribution: { n_trees: 2, votes_for: 1, min: 0, max: 1, std: 0.5 },
      confidence: "low",
    })]]);
    renderWithQuery(<UncertaintyCard payload={PAYLOAD} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("No usable tree votes");
    expect(screen.queryByText("Mean probability across trees")).toBeNull();
    expect(screen.queryByText(/TREE AGREEMENT/)).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Retry tree vote" }));
    expect(await screen.findByText("50.0%")).toBeVisible();
    expect(screen.getByText("LOW TREE AGREEMENT")).toBeVisible();
    expect(calls).toBe(2);
  });

  it.each([
    [0, 1, 0, "high"],
    [0.49, 0.51, 0.35, "low"],
  ] as const)("omits an impossible spread badge but retains the mean (%#)", async (min, max, std, confidence) => {
    stubJson({
      prediction: { mean: 0.5 }, tree_distribution: { n_trees: 2, votes_for: 1, min, max, std }, confidence,
    });
    renderWithQuery(<UncertaintyCard payload={PAYLOAD} />);
    expect(await screen.findByText("50.0%")).toBeVisible();
    expect(screen.queryByText(/TREE AGREEMENT/)).toBeNull();
  });

  it.each([
    [0.5, 0.5, 0.5], [0.1, 0.2, 0.3], [0.7], [0.05, 0.15, 0.5, 0.7], [0, 1],
  ].map(scores => ({ scores })))("accepts votes reconstructed from a possible forest $scores", async ({ scores }) => {
    const n = scores.length;
    const yes = scores.filter(value => value >= 0.5).length;
    const mean = scores.reduce((sum, value) => sum + value, 0) / n;
    const std = Math.sqrt(scores.reduce((sum, value) => sum + (value - mean) ** 2, 0) / n);
    stubJson({
      prediction: { mean }, tree_distribution: { n_trees: n, votes_for: yes, min: Math.min(...scores), max: Math.max(...scores), std },
      confidence: std < 0.1 ? "high" : std < 0.2 ? "medium" : "low",
    });
    renderWithQuery(<UncertaintyCard payload={PAYLOAD} />);
    expect(await screen.findByText("Mean probability across trees")).toBeVisible();
    expect(screen.getByText(/TREE AGREEMENT/)).toBeVisible();
  });

  it("counts a tree at the threshold as a yes and hides contradictory agreement", async () => {
    stubJson({
      prediction: { mean: 0.5 },
      tree_distribution: { n_trees: 4, votes_for: 4, min: 0.5, max: 0.5, std: 0 },
      confidence: "low",
    });
    renderWithQuery(<UncertaintyCard payload={PAYLOAD} />);
    expect(await screen.findByText("4 of 4 trees vote positive (score ≥ 50%)")).toBeVisible();
    expect(screen.queryByText(/TREE AGREEMENT/)).not.toBeInTheDocument();
  });

  it.each([201, 202, 206, 200])("requires a complete tree vote before showing HTTP %i data", async status => {
    let calls = 0;
    const stub = routeFetch([["POST", "/api/v1/predict/uncertainty", () => {
      if (++calls > 1) return jsonResponse(SERVER_UNCERTAINTY);
      const response = jsonResponse(SERVER_UNCERTAINTY, status);
      if (status === 200) response.headers.set("Content-Range", "bytes 0-12/80");
      return response;
    }]]);
    renderWithQuery(<UncertaintyCard payload={PAYLOAD} />);
    await waitFor(() => expect(screen.queryByText("Loading tree vote…")).not.toBeInTheDocument());
    expect(screen.queryByText(/of 33 trees vote/)).not.toBeInTheDocument();
    expect(screen.queryByText(/TREE AGREEMENT/)).not.toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("Tree vote is unavailable.");
    expect(callsOf(stub)).toHaveLength(1);
    await userEvent.click(screen.getByRole("button", { name: "Retry tree vote" }));
    expect(await screen.findByText("20 of 33 trees vote positive (score ≥ 50%)")).toBeVisible();
    expect(callsOf(stub)).toHaveLength(2);
  });

  it("does not queue an offline tree calculation for reconnect", async () => {
    const fetch = stubJson(SERVER_UNCERTAINTY);
    try {
      onlineManager.setOnline(false);
      renderWithQuery(<UncertaintyCard payload={PAYLOAD} />, { queryClient: createAppQueryClient() });
      expect(await screen.findByRole("alert")).toHaveTextContent("Offline. Tree vote was not requested.");
      await userEvent.click(screen.getByRole("button", { name: "Retry tree vote" }));
      expect(await screen.findByRole("alert")).toHaveTextContent("Reconnect");
    } finally {
      await act(async () => { onlineManager.setOnline(true); });
    }
    expect(fetch).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Retry tree vote" }));
    expect(await screen.findByText("60.0%")).toBeVisible();
    expect(callsOf(fetch).map(c => c.body)).toEqual([
      { budget: 150000, co2_reduction: 120, social_impact: 8, duration_months: 24 },
    ]);
  });

  it("cancels the in-flight vote and drops project inputs when leaving the tab", async () => {
    const held = deferred<Response>();
    let signal: AbortSignal | undefined;
    routeFetch([["POST", "/api/v1/predict/uncertainty", ({ init }) => {
      signal = init.signal ?? undefined;
      return held.promise;
    }]]);
    const queryClient = createAppQueryClient();
    const { unmount } = renderWithQuery(<UncertaintyCard payload={PAYLOAD} />, { queryClient });
    try {
      await waitFor(() => expect(signal?.aborted).toBe(false));
      unmount();
      expect(signal?.aborted).toBe(true);
      await waitFor(() => expect(queryClient.getQueryCache().findAll({ queryKey: ["uncertainty"] })).toHaveLength(0));
    } finally {
      held.resolve(jsonResponse(SERVER_UNCERTAINTY));
      queryClient.clear();
    }
  });

  it.each(["headers", "body"])("bounds stalled %s and ignores a late vote after manual recovery", async stage => {
    vi.useFakeTimers();
    const headers = deferred<Response>();
    const json = deferred<unknown>();
    let pendingSignal: AbortSignal | undefined;
    let attempts = 0;
    const fetchStub = routeFetch([["POST", "/api/v1/predict/uncertainty", ({ init }) => {
      if (++attempts > 1) return jsonResponse(SERVER_UNCERTAINTY);
      pendingSignal = init.signal ?? undefined;
      if (stage === "headers") return headers.promise;
      const response = jsonResponse({});
      vi.spyOn(response, "json").mockReturnValue(json.promise);
      return response;
    }]]);
    const queryClient = createAppQueryClient();
    const { unmount } = renderWithQuery(<UncertaintyCard payload={PAYLOAD} />, { queryClient });
    const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    try {
      await advance(9_999);
      expect(screen.getByRole("status")).toHaveTextContent("Loading tree vote");
      expect(pendingSignal?.aborted).toBe(false);
      await advance(51);
      expect(pendingSignal?.aborted).toBe(true);
      expect(screen.getByRole("alert")).toHaveTextContent("Tree vote timed out");
      await advance(30_000);
      expect(attempts).toBe(1);
      act(() => screen.getByRole("button", { name: "Retry tree vote" }).click());
      await advance(50);
      expect(screen.getByText("60.0%")).toBeInTheDocument();
      const lateVote = { ...SERVER_UNCERTAINTY, prediction: { mean: 0.55 } };
      headers.resolve(jsonResponse(lateVote));
      json.resolve(lateVote);
      await advance(10_050);
      expect(screen.getByText("60.0%")).toBeInTheDocument();
      expect(screen.queryByRole("alert")).toBeNull();
      const requests = callsOf(fetchStub);
      expect(requests).toHaveLength(2);
      expect(requests[1].body).toEqual(requests[0].body);
    } finally {
      unmount();
      queryClient.clear();
      vi.useRealTimers();
    }
  });

  it("labels a failed request and retries the same model inputs", async () => {
    let calls = 0;
    const fetchStub = routeFetch([
      ["POST", "/api/v1/predict/uncertainty", () => ++calls === 1 ? jsonResponse({}, 503) : jsonResponse(SERVER_UNCERTAINTY)],
    ]);
    renderWithQuery(<UncertaintyCard payload={PAYLOAD} />, { queryClient: createAppQueryClient() });

    expect(screen.getByRole("status")).toHaveTextContent("Loading tree vote");
    expect(await screen.findByRole("alert")).toHaveTextContent("Tree vote is unavailable.");
    expect(screen.queryByText("60.0%")).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Retry tree vote" }));
    expect(await screen.findByText("20 of 33 trees vote positive (score ≥ 50%)")).toBeInTheDocument();
    expect(screen.getByText("Mean probability across trees")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    const requests = callsOf(fetchStub);
    expect(requests).toHaveLength(2);
    expect(requests[0].body).toMatchObject({ budget: 150000, duration_months: 24 });
    expect(requests[1].body).toEqual(requests[0].body);
  });

  it.each([
    { identity: "active:other", probability: 60, message: "Tree vote used a different model from this evaluation." },
    { identity: "seed:assessment", probability: 78, message: "The forest probability differs from this evaluation." },
  ])("holds back the votes when the model or the forest probability differs", async ({ identity, probability, message }) => {
    stubJson({ ...SERVER_UNCERTAINTY, model_identity: identity, probability });
    renderWithQuery(
      <UncertaintyCard payload={PAYLOAD} evaluation={{ model_identity: "seed:assessment", success_probability: 60 }} />,
    );

    expect(await screen.findByRole("alert")).toHaveTextContent(message);
    expect(screen.queryByText("Mean probability across trees")).not.toBeInTheDocument();
  });

  it("shows a verified model and keeps the tree mean separate from the compared prediction", async () => {
    const identity = "seed:assessment";
    stubJson({ ...SERVER_UNCERTAINTY, model_identity: identity, prediction: { ...SERVER_UNCERTAINTY.prediction, mean: 0.62 } });
    renderWithQuery(
      <UncertaintyCard payload={PAYLOAD} evaluation={{ model_identity: identity, success_probability: 60 }} />,
    );

    expect(await screen.findByText("Model used for this tree vote: Bundled seed model: seed:assessment")).toBeInTheDocument();
    expect(screen.getByText("62.0%")).toBeInTheDocument();
  });

  it("requests fresh votes for an identical input after a new evaluation", async () => {
    const identity = "seed:assessment";
    let attempts = 0;
    const fetchStub = routeFetch([
      ["POST", "/api/v1/predict/uncertainty", () => jsonResponse({
        ...SERVER_UNCERTAINTY, model_identity: ++attempts === 1 ? "active:other" : identity,
      })],
    ]);
    const evaluation = { model_identity: identity, success_probability: 60 };
    const { rerender } = renderWithQuery(<UncertaintyCard payload={PAYLOAD} evaluation={evaluation} revision={1} />);
    await waitFor(() => expect(callsOf(fetchStub)).toHaveLength(1));

    rerender(<UncertaintyCard payload={PAYLOAD} evaluation={evaluation} revision={2} />);
    await waitFor(() => expect(callsOf(fetchStub)).toHaveLength(2));
    expect(callsOf(fetchStub)[1].body).toEqual(callsOf(fetchStub)[0].body);
  });

  it("does not request tree votes for a formula-based estimate", () => {
    const fetchStub = stubJson(SERVER_UNCERTAINTY);
    renderWithQuery(
      <UncertaintyCard payload={PAYLOAD} evaluation={{ model_identity: "formula:macro", success_probability: 60 }} />,
    );
    expect(screen.getByText("Tree vote is unavailable for formula-based probability.")).toBeInTheDocument();
    expect(callsOf(fetchStub)).toHaveLength(0);
  });

  it("does not render the old UI elements (5-95%, median, bar)", async () => {
    stubJson(SERVER_UNCERTAINTY);

    const { container } = renderWithQuery(<UncertaintyCard payload={PAYLOAD} />);

    await waitFor(() => expect(screen.getByText("60.0%")).toBeInTheDocument(), { timeout: 3000 });

    // The old UI is gone.
    expect(screen.queryByText("5-95%")).not.toBeInTheDocument();
    expect(screen.queryByText(/median/)).not.toBeInTheDocument();
    expect(container.querySelector(".uc-bar")).toBeNull();
  });

  it.each([
    [0, "0.0%"], [1, "100.0%"],
    [0.0004, "0.04%"], [0.9996, "99.96%"],
    [0.00001, "<0.01%"], [0.99999, ">99.99%"],
    [0.0001, "0.01%"], [0.9999, "99.99%"], [0.2725, "27.25%"],
  ] as const)("distinguishes a tree mean of %s from an endpoint", async (mean, expected) => {
    const votes = mean >= 0.5 ? 10 : 0;
    stubJson({
      prediction: { mean },
      tree_distribution: { n_trees: 10, votes_for: votes, min: mean, max: mean, std: 0 },
      confidence: "high",
    });
    renderWithQuery(<UncertaintyCard payload={PAYLOAD} />);
    expect(await screen.findByText("Mean probability across trees")).toBeVisible();
    expect(screen.getByText(expected, { exact: true })).toBeVisible();
    expect(screen.getByText(`${votes} of 10 trees vote positive (score ≥ 50%)`)).toBeVisible();
  });

  it("a unanimous 'no' (mean=0, votes_for=0) still renders the card", async () => {
    // When all trees vote against success, mean is exactly 0. The previous
    // guard `!q.data?.prediction?.mean` treated 0 as falsy and the card
    // disappeared. A unanimous vote is still a real answer and must be shown.
    const unanimousNo = {
      ...SERVER_UNCERTAINTY,
      prediction: { mean: 0, median: 0, lower_90: 0, upper_90: 0 },
      tree_distribution: { std: 0, min: 0, max: 0, p5: 0, p95: 0, n_trees: 33, votes_for: 0 },
    };
    stubJson(unanimousNo);

    renderWithQuery(<UncertaintyCard payload={PAYLOAD} />);

    await waitFor(() => expect(screen.getByText("0.0%")).toBeInTheDocument(), { timeout: 3000 });
    expect(screen.getByText(`0 of ${unanimousNo.tree_distribution.n_trees} trees vote positive (score ≥ 50%)`)).toBeInTheDocument();
  });
});
