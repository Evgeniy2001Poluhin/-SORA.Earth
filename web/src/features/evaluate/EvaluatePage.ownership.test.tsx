/**
 * Calculate, and Calculate and save, against the ownership contract:
 *
 *   POST /evaluate             200, saved=false -- writes nothing
 *   POST /evaluate?save=true   201, saved=true, evaluation_id -- specialist and admin
 *
 * A save is shown as saved only on that whole answer. Everything else -- a
 * wrong status, a body that does not say saved, no id, a dropped connection --
 * is "not confirmed", with no id on screen and nothing sent again.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { onlineManager } from "@tanstack/react-query";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";

vi.mock("@/api/mock", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/mock")>();
  return { ...actual, isMock: false };
});

import { EvaluatePage } from "./EvaluatePage";
import { createAppQueryClient } from "@/app/queryClient";
import { session } from "@/lib/session";
import { isMock } from "@/api/mock";
import { callsOf } from "@/test/http";
import { ADMIN, ANALYST, SPECIALIST_A, deferred, jsonResponse, renderWithQuery, routeFetch, seedSession } from "@/test/utils";
import type { UserInfo } from "@/api/types";

vi.setConfig({ testTimeout: 15_000 });

function flatExplanation() {
  return ["budget", "co2_reduction", "social_impact", "duration_months", "budget_per_month",
    "co2_per_dollar", "efficiency_score", "year", "quarter"].map(feature =>
      ({ feature, value: 0, shap_value: 0, direction: "negative", impact: "low" }));
}

const SCORED = { model_identity: "seed:assessment", total_score: 61.5, environment_score: 55.5, social_score: 70.5, economic_score: 58.5,
  risk_level: "Medium", success_probability: 66.5, recommendations: [], region: "Europe" };
const SAVED = (id: number) => ({ ...SCORED, saved: true, evaluation_id: id });

const SAVE_URL = "/api/v1/evaluate?save=true";
const CALC_URL = "/api/v1/evaluate";

// Unrelated scenarios need a valid catalogue, not a second, accidental error alert.
// Explicit catalogue failures in the map tests below take priority.
const countryRoute = ["GET", "/api/v1/countries", () => jsonResponse({ Sweden:"Europe", Germany:"Europe" })] satisfies Parameters<typeof routeFetch>[0][number];

function serve(save: () => Response | Promise<Response>, extra: Parameters<typeof routeFetch>[0] = []) {
  return routeFetch(
    [
      ["POST", SAVE_URL, save],
      ["POST", CALC_URL, () => jsonResponse({ ...SCORED, saved: false, evaluation_id: null })],
      ...extra,
      countryRoute,
    ],
    () => jsonResponse({}),
  );
}

// Hold either transport stage even after abort, then deliver an old answer
// after the explicit retry. The stalled request must never create a save.
function stalledAnalysis(url: string, stage: string, retry: unknown) {
  const headers = deferred<Response>();
  const json = deferred<unknown>();
  let signal: AbortSignal | undefined;
  let attempts = 0;
  const stub = serve(() => jsonResponse({}), [["POST", url, ({ init }) => {
    if (++attempts > 1) return jsonResponse(retry);
    signal = init.signal ?? undefined;
    if (stage === "headers") return headers.promise;
    const response = jsonResponse({});
    vi.spyOn(response, "json").mockReturnValue(json.promise);
    return response;
  }]]);
  return {
    stub,
    get signal() { return signal; },
    get attempts() { return attempts; },
    release(body: unknown, status = 200) {
      headers.resolve(jsonResponse(body, status));
      json.resolve(body);
    },
  };
}

// The live health probe subscribes to both connectivity transitions.
// Flush its React updates before clicking or inspecting a request.
async function setConnection(online: boolean) {
  await act(async () => { onlineManager.setOnline(online); });
}

const renderAs = (user: UserInfo | null) => {
  if (user) seedSession(user, "tok-" + user.username);
  return renderWithQuery(<MemoryRouter><EvaluatePage /></MemoryRouter>);
};
const saveButton = () => screen.getByRole("button", { name: "Calculate and save" });
const saves = (stub: ReturnType<typeof routeFetch>) => callsOf(stub).filter((c) => c.url === SAVE_URL);

describe("the guard on these tests", () => {
  it("really is in production mode", () => {
    expect(isMock).toBe(false);
  });
});

describe("Calculate computes and saves nothing", () => {
  beforeEach(() => vi.restoreAllMocks());

  it("discards an offline calculation when leaving the page before reconnecting", async () => {
    const stub = serve(() => jsonResponse(SAVED(42), 201));
    const { queryClient, rerender } = renderAs(SPECIALIST_A);
    try {
      await setConnection(false);
      await userEvent.click(screen.getByRole("button", { name: "Calculate" }));
      expect(await screen.findByRole("alert")).toHaveTextContent("Calculation was not sent");
      expect(queryClient.isMutating()).toBe(0);
      rerender(<p>Left evaluation</p>);
    } finally {
      await setConnection(true);
    }
    await waitFor(() => expect(queryClient.isMutating()).toBe(0));
    expect(callsOf(stub).filter(c => c.method === "POST")).toHaveLength(0);
  });

  it("requires a fresh click after an offline calculation and uses the edited inputs", async () => {
    const stub = serve(() => jsonResponse(SAVED(42), 201));
    const { queryClient } = renderAs(SPECIALIST_A);
    const user = userEvent.setup();
    const calculate = () => screen.getByRole("button", { name: "Calculate" });
    try {
      await setConnection(false);
      await user.click(calculate());
      expect(await screen.findByRole("alert")).toHaveTextContent("Calculation was not sent");
    } finally {
      await setConnection(true);
    }
    await waitFor(() => expect(queryClient.isMutating()).toBe(0));
    const posts = () => callsOf(stub).filter(c => c.method === "POST" && c.url.startsWith(CALC_URL));
    expect(posts()).toHaveLength(0);
    const name = screen.getByLabelText("Project name");
    await user.clear(name);
    await user.type(name, "Revised");
    await user.click(calculate());
    expect(await screen.findByText("Medium risk")).toBeVisible();
    expect(posts()).toHaveLength(1);
    expect(posts()[0].url).toBe(CALC_URL);
    expect(posts()[0].body).toMatchObject({ project_name: "Revised" });
  });

  it("sends POST /evaluate without save=true, even for a role that can save", async () => {
    const stub = serve(() => jsonResponse(SAVED(1), 201));
    renderAs(SPECIALIST_A);
    await userEvent.click(screen.getByRole("button", { name: "Calculate" }));
    expect(await screen.findByText("Medium risk")).toBeInTheDocument();

    const posts = callsOf(stub).filter((c) => c.method === "POST" && c.url.startsWith(CALC_URL));
    expect(posts.map((c) => c.url)).toContain(CALC_URL);
    expect(saves(stub)).toHaveLength(0);
    expect(screen.queryByText(/Saved as evaluation/)).not.toBeInTheDocument();
  });
});

describe("only a confirmed calculation can replace the displayed assessment", () => {
  beforeEach(() => vi.restoreAllMocks());

  it.each([
    { status: 202 }, { status: 206 }, { status: 204 }, { status: 201 },
    { status: 503 }, { status: 200, saved: true }, { status: 200, evaluation_id: 91 },
    { status: 200, saved: "false" },
  ])("keeps the previous run and warns before an explicit retry for %j", async ({ status, ...markers }) => {
    let calls = 0;
    const stub = routeFetch([
      ["POST", SAVE_URL, () => jsonResponse(SAVED(42), 201)],
      ["POST", CALC_URL, () => {
        if (++calls === 1) return status === 204 ? new Response(null, { status }) : jsonResponse({
          ...SCORED, total_score: 97, risk_level: "Low", detail: "internal example", ...markers,
        }, status);
        return jsonResponse({ ...SCORED, saved: false, evaluation_id: null });
      }],
    ], () => jsonResponse({}));
    renderAs(SPECIALIST_A);
    const user = userEvent.setup();
    await user.click(saveButton());
    await screen.findByText(/Saved as evaluation #42/);
    await user.click(screen.getByRole("button", { name: "Wind Farm" }));
    const calculate = screen.getByRole("button", { name: "Calculate" });
    await user.click(calculate);
    const warning = await screen.findByText(/Showing the previous assessment/);
    expect(warning).toHaveAttribute("role", "alert");
    expect(warning).not.toHaveTextContent(/internal example|97|91/);
    if (status === 200 || status === 201) expect(warning).toHaveTextContent(/check.*history/i);
    expect(screen.getByRole("heading", { name: "Solar Farm" })).toBeVisible();
    expect(screen.getByText(/Saved as evaluation #42/)).toBeVisible();
    expect(screen.queryByText("Low risk")).toBeNull();
    expect(callsOf(stub).filter(c => c.url === "/api/v1/predict/explain")).toHaveLength(1);
    expect(calls).toBe(1);

    await user.click(calculate);
    expect(await screen.findByRole("heading", { name: "Offshore Wind" })).toBeVisible();
    expect(screen.queryByText(/Showing the previous assessment|Saved as evaluation/)).toBeNull();
    expect(calls).toBe(2);
    expect(saves(stub)).toHaveLength(1);
  });

  it.each(["headers", "body"])("bounds stalled calculation %s without replacing the current result", async stage => {
    vi.useFakeTimers();
    const headers = deferred<Response>();
    const json = deferred<unknown>();
    const inits: RequestInit[] = [];
    const stub = routeFetch([
      countryRoute,
      ["POST", CALC_URL, ({ init }) => {
        if (inits.push(init) !== 2) return jsonResponse(SCORED);
        if (stage === "headers") return headers.promise;
        const response = jsonResponse({});
        vi.spyOn(response, "json").mockReturnValue(json.promise);
        return response;
      }],
    ], () => jsonResponse({}));
    const view = renderAs(SPECIALIST_A);
    const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    const calculate = screen.getByRole("button", { name: "Calculate" });
    try {
      fireEvent.click(calculate);
      await advance(100);
      expect(screen.getByRole("heading", { name: "Solar Farm" })).toBeVisible();
      fireEvent.click(screen.getByRole("button", { name: "Wind Farm" }));
      fireEvent.click(calculate);
      await advance(9_999);
      expect(calculate).toBeDisabled();
      expect(inits[1].signal?.aborted).toBe(false);
      await advance(51);
      expect(calculate).toBeEnabled();
      expect(inits[1].signal?.aborted).toBe(true);
      expect(screen.getByText(/Calculation timed out.*Showing the previous assessment/)).toHaveAttribute("role", "alert");
      expect(screen.getByRole("heading", { name: "Solar Farm" })).toBeVisible();
      expect(screen.getByLabelText("Project name")).toHaveValue("Offshore Wind");
      await advance(20_000);
      expect(inits).toHaveLength(2);
      fireEvent.click(calculate);
      await advance(100);
      const late = { ...SCORED, total_score: 97, risk_level: "Low" };
      headers.resolve(jsonResponse(late));
      json.resolve(late);
      await advance(50);
      expect(screen.getByRole("heading", { name: "Offshore Wind" })).toBeVisible();
      expect(screen.queryByText(/Calculation timed out|Low risk/)).toBeNull();
      expect(callsOf(stub).filter(c => c.url === "/api/v1/predict/explain")).toHaveLength(2);
      expect(inits).toHaveLength(3);
      expect(saves(stub)).toHaveLength(0);
    } finally {
      view.unmount();
      headers.resolve(jsonResponse({}));
      json.resolve({});
      vi.useRealTimers();
    }
  });

  it("explains an initial failure without publishing a result or a server diagnostic", async () => {
    const stub = routeFetch([
      ["POST", CALC_URL, () => jsonResponse({ detail: "private example" }, 503)],
    ], () => jsonResponse({}));
    renderAs(SPECIALIST_A);
    await userEvent.click(screen.getByRole("button", { name: "Calculate" }));
    expect(await screen.findByText(/Calculation not confirmed/)).toHaveAttribute("role", "alert");
    expect(screen.queryByText(/Showing the previous|private example|Print summary/)).toBeNull();
    expect(screen.getByText(/No evaluation yet/i)).toBeVisible();
    expect(callsOf(stub).filter(c => c.method === "POST")).toHaveLength(1);
  });
});

describe("analysis uses the submitted evaluation", () => {
  const SIM_URL = "/api/v1/evaluate/monte-carlo";
  const UNCERTAINTY_URL = "/api/v1/predict/uncertainty";
  const SIMULATION = {
    n: 100, mean: 22.2, stdev: 2, min: 15, max: 30, p10: 17, p50: 22, p90: 28,
    histogram: { edges: [10, 30], counts: [100] },
  };

  beforeEach(() => vi.restoreAllMocks());

  it("saves once without attributing an unrecorded probability to the current model", async () => {
    const stub = serve(() => jsonResponse({ ...SAVED(42), model_identity: undefined }, 201));
    renderAs(SPECIALIST_A);
    const user = userEvent.setup();
    await user.click(saveButton());
    expect(await screen.findByText(/Saved as evaluation #42/)).toBeVisible();
    expect(screen.getByText("Success probability · unvalidated")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "What-If" }));
    expect(screen.getByText(/tree vote is unavailable/i)).toBeVisible();
    expect(callsOf(stub).filter(c => c.url === UNCERTAINTY_URL || c.url === "/api/v1/predict/explain")).toHaveLength(0);
    expect(saves(stub)).toHaveLength(1);
  });

  it.each([
    ["a disputed identity", "seed:other", "confirmed", "seed:verified"],
    ["a snapshot formula", undefined, "not_applicable", null],
  ] as const)("does not request model explanations for %s", async (_, model_identity, status, identity) => {
    const stub = routeFetch([
      ["POST", CALC_URL, () => jsonResponse({ ...SCORED, model_identity, calculation_provenance: { model: { status, identity } } })],
    ], () => jsonResponse({}));
    renderAs(SPECIALIST_A);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Calculate" }));
    expect(await screen.findByText("Medium risk")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "What-If" }));
    expect(callsOf(stub).filter(c => c.url === UNCERTAINTY_URL || c.url === "/api/v1/predict/explain")).toHaveLength(0);
    expect(screen.getByText(/SHAP is unavailable/)).toBeVisible();
    expect(screen.getByText(/tree vote is unavailable/i)).toBeVisible();
  });

  it.each([undefined, null, "40", -0.01, 100.01])("keeps the save but skips both explanations for probability %s", async success_probability => {
    const stub = serve(() => jsonResponse({ ...SAVED(42), success_probability }, 201));
    renderAs(SPECIALIST_A);
    const user = userEvent.setup();
    await user.click(saveButton());
    expect(await screen.findByText(/Saved as evaluation #42/)).toBeVisible();
    expect(screen.getByText("Medium risk")).toBeVisible();
    expect(screen.getByText(success_probability == null ? /probability was not returned/i : /invalid probability/i)).toBeVisible();
    await user.click(screen.getByRole("button", { name: "What-If" }));
    expect(callsOf(stub).filter(c => c.url === UNCERTAINTY_URL || c.url === "/api/v1/predict/explain")).toHaveLength(0);
    expect(screen.getByText(/SHAP is unavailable/)).toBeVisible();
    expect(screen.getByText(/tree vote is unavailable/i)).toBeVisible();
    expect(saves(stub)).toHaveLength(1);
  });

  it.each([0, 100])("requests both explanations for %i%% and clears them for the next incomplete assessment", async success_probability => {
    let attempts = 0;
    const stub = serve(() => jsonResponse(++attempts === 1
      ? { ...SAVED(42), success_probability }
      : { ...SAVED(43), success_probability: undefined }, 201), [
      ["POST", "/api/v1/predict/explain", () => jsonResponse({
        probability: success_probability, model_identity: SCORED.model_identity, base_value: success_probability / 100,
        explanation: flatExplanation(),
      })],
      ["POST", UNCERTAINTY_URL, () => jsonResponse({
        probability: success_probability, model_identity: SCORED.model_identity,
        prediction: { mean: success_probability / 100 },
        tree_distribution: { n_trees: 10, votes_for: success_probability / 10 },
      })],
    ]);
    renderAs(SPECIALIST_A);
    const user = userEvent.setup();
    await user.click(saveButton());
    await screen.findByText(/Saved as evaluation #42/);
    await user.click(screen.getByRole("button", { name: "What-If" }));
    const explanations = () => callsOf(stub).filter(c => c.url === UNCERTAINTY_URL || c.url === "/api/v1/predict/explain");
    await waitFor(() => expect(explanations().map(c => c.url)).toEqual(["/api/v1/predict/explain", UNCERTAINTY_URL]));
    expect(await screen.findByText(/Model used for this explanation/)).toBeVisible();
    expect(await screen.findByText(/of 10 trees vote/)).toBeVisible();
    await user.click(saveButton());
    await screen.findByText(/Saved as evaluation #43/);
    expect(screen.queryByText(/of 10 trees vote/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Model used for this explanation/)).not.toBeInTheDocument();
    expect(explanations()).toHaveLength(2);
    expect(screen.getByText(/SHAP is unavailable/)).toBeVisible();
    expect(screen.getByText(/tree vote is unavailable/i)).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Project" }));
    expect(await screen.findByText(/probability was not returned/i)).toBeVisible();
    expect(saves(stub)).toHaveLength(2);
  });

  it.each([
    ["Monte Carlo", "Run 100", SIM_URL],
    ["Country Ranking", null, "/api/v1/evaluate/ranking"],
    ["Project", "Retry SHAP explanation", "/api/v1/predict/explain"],
  ] as const)("does not replay the offline %s analysis after leaving the evaluation", async (tab, action, endpoint) => {
    const stub = serve(() => jsonResponse(SAVED(42), 201));
    const { queryClient, rerender } = renderAs(SPECIALIST_A);
    const user = userEvent.setup();
    await user.click(saveButton());
    await screen.findByRole("button", { name: "Retry SHAP explanation" });
    const attempts = () => callsOf(stub).filter(c => c.url === endpoint).length;
    const before = attempts();
    try {
      await setConnection(false);
      if (tab !== "Project") await user.click(screen.getByRole("button", { name: tab }));
      if (action) await user.click(screen.getByRole("button", { name: action }));
      const message = tab === "Project" ? /SHAP explanation is unavailable/
        : tab === "Monte Carlo" ? /Simulation results could not be confirmed/
        : /Country ranking is unavailable/;
      expect(await screen.findByText(message)).toBeVisible();
      expect(queryClient.isMutating()).toBe(0);
      expect(attempts()).toBe(before);
      rerender(<p>Left evaluation</p>);
    } finally {
      await setConnection(true);
    }
    await waitFor(() => expect(queryClient.isMutating()).toBe(0));
    expect(attempts()).toBe(before);
    expect(saves(stub)).toHaveLength(1);
  });

  it("uses the last submitted values for Monte Carlo and the tree vote after a draft edit", async () => {
    const stub = serve(() => jsonResponse({}), [
      ["POST", SIM_URL, () => jsonResponse(SIMULATION)],
      ["POST", UNCERTAINTY_URL, () => jsonResponse({})],
    ]);
    renderAs(SPECIALIST_A);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Calculate" }));
    await screen.findByText("Medium risk");
    await user.click(screen.getByRole("button", { name: "Wind Farm" }));

    await user.click(screen.getByRole("button", { name: "Monte Carlo" }));
    await user.click(screen.getByRole("button", { name: "Run 100" }));
    expect(callsOf(stub).find(call => call.url === SIM_URL)?.body).toMatchObject({
      project_name: "Solar Farm", budget_usd: 150000, category: "Solar Energy", country: "Sweden", n: 100,
    });

    await user.click(screen.getByRole("button", { name: "What-If" }));
    await waitFor(() => {
      expect(callsOf(stub).find(call => call.url === UNCERTAINTY_URL)?.body).toMatchObject({
        budget: 150000, co2_reduction: 340, social_impact: 9, duration_months: 18,
      });
    });
  });

  const largerSample = {
    ...SIMULATION, n: 500, histogram: { edges: [10, 30], counts: [500] },
  };
  const partialSample = {
    ...SIMULATION, n: 90, requested: 100, failed: 10, status: "ok", reason_code: "partial_sample",
    histogram: { edges: [10, 30], counts: [90] },
  };

  it.each([
    ["a larger sample", { ...largerSample, status: "ok", requested: 500, failed: 0, reason_code: null }, 200],
    ["a larger legacy sample", largerSample, 200],
    ["a conflicting status", { ...partialSample, status: "unavailable" }, 200],
    ["a conflicting reason", { ...partialSample, reason_code: "no_successful_runs" }, 200],
    ["a pending response", partialSample, 202],
    ["an empty response", null, 204],
  ] as const)("rejects %s and accepts the matching partial sample on manual retry", async (_, body, status) => {
    let calls = 0;
    const stub = serve(() => jsonResponse(SAVED(42), 201), [
      ["POST", SIM_URL, () => {
        if (++calls > 1) return jsonResponse(partialSample);
        return status === 204 ? new Response(null, { status }) : jsonResponse(body, status);
      }],
    ]);
    renderAs(SPECIALIST_A);
    const user = userEvent.setup();
    await user.click(saveButton());
    await screen.findByText(/Saved as evaluation #42/);
    await user.click(screen.getByRole("button", { name: "Monte Carlo" }));
    await user.click(screen.getByRole("button", { name: "Run 100" }));
    expect(await screen.findByText(/No usable simulation distribution|Simulation results could not be confirmed/))
      .toHaveAttribute("role", "alert");
    expect(screen.queryByText("MEAN")).toBeNull();
    expect(screen.queryByRole("group", { name: "Simulations by ESG score" })).toBeNull();
    expect(calls).toBe(1);

    await user.click(screen.getByRole("button", { name: "Run 100" }));
    expect(await screen.findByText("90 / 100")).toBeVisible();
    expect(screen.getByText("22.2")).toBeVisible();
    expect(calls).toBe(2);
    expect(saves(stub)).toHaveLength(1);
  });

  const noScores = {
    status: "unavailable", requested: 100, n: 0, failed: 100, reason_code: "no_successful_runs",
  };

  it.each([
    ["connection lost", () => { throw new TypeError("disconnected"); }],
    ["upstream outage", () => new Response("unavailable", { status: 503 })],
    ["wrong HTTP status", () => jsonResponse(noScores, 500)],
    ["inconsistent counts", () => jsonResponse({ ...noScores, failed: 99 }, 503)],
    ["another request size", () => jsonResponse({ ...noScores, requested: 500, failed: 500 }, 503)],
    ["missing reason", () => jsonResponse({ ...noScores, reason_code: undefined }, 503)],
  ] as const)("does not infer zero scores after %s", async (_, failure) => {
    const stub = serve(() => jsonResponse(SAVED(42), 201), [["POST", SIM_URL, failure]]);
    renderAs(SPECIALIST_A);
    const user = userEvent.setup();
    await user.click(saveButton());
    await screen.findByText(/Saved as evaluation #42/);
    await user.click(screen.getByRole("button", { name: "Monte Carlo" }));
    await user.click(screen.getByRole("button", { name: "Run 100" }));

    expect(await screen.findByText(/Simulation (failed|results)/)).toHaveTextContent("Simulation results could not be confirmed.");
    expect(screen.queryByText(/no run produced a score/i)).toBeNull();
    expect(screen.queryByText("MEAN")).toBeNull();
    expect(screen.getByText(/Saved as evaluation #42/)).toBeVisible();
    expect(callsOf(stub).filter(c => c.url === SIM_URL)).toHaveLength(1);
    expect(saves(stub)).toHaveLength(1);
  });

  it.each(["headers", "body"])("bounds Monte Carlo %s without asserting zero scores or resubmitting", async stage => {
    vi.useFakeTimers();
    const pending = stalledAnalysis(SIM_URL, stage, partialSample);
    const view = renderAs(SPECIALIST_A);
    const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    const button = (name: string) => screen.getByRole("button", { name });
    try {
      fireEvent.click(button("Calculate"));
      await advance(50);
      fireEvent.click(button("Monte Carlo"));
      fireEvent.click(button("Run 100"));
      await advance(9_999);
      expect(pending.signal?.aborted).toBe(false);
      for (const n of [100, 500, 1000, 2000]) expect(button("Run " + n)).toBeDisabled();
      expect(screen.getByText("Running 100 simulations…")).toHaveAttribute("role", "status");
      await advance(51);
      expect(pending.signal?.aborted).toBe(true);
      expect(screen.getByText(/Timed out waiting for 100 simulations/)).toHaveAttribute("role", "alert");
      expect(screen.queryByText(/no run produced a score/i)).toBeNull();
      fireEvent.click(button("Project"));
      fireEvent.click(button("Wind Farm"));
      fireEvent.click(button("Monte Carlo"));
      await setConnection(false);
      await setConnection(true);
      await advance(30_000);
      expect(pending.attempts).toBe(1);
      expect(button("Run 100")).toBeEnabled();
      fireEvent.click(button("Run 100"));
      await advance(50);
      pending.release(noScores, 503);
      await advance(50);
      expect(screen.getByText("90 / 100")).toBeVisible();
      expect(screen.queryByText(/no run produced|Timed out/i)).toBeNull();
      const calls = callsOf(pending.stub).filter(call => call.url === SIM_URL);
      expect(calls).toHaveLength(2);
      expect(calls[0].body).toMatchObject({ country: "Sweden", budget_usd: 150000, n: 100 });
      expect(calls[1].body).toEqual(calls[0].body);
      expect(saves(pending.stub)).toHaveLength(0);
    } finally {
      view.unmount();
      pending.release({});
      onlineManager.setOnline(true);
      vi.useRealTimers();
    }
  });

  it("confirms zero successful simulations only on a matching 503 and recovers on manual retry", async () => {
    let calls = 0;
    const stub = serve(() => jsonResponse(SAVED(42), 201), [
      ["POST", SIM_URL, () => ++calls === 1 ? jsonResponse(noScores, 503) : jsonResponse(SIMULATION)],
    ]);
    renderAs(SPECIALIST_A);
    const user = userEvent.setup();
    await user.click(saveButton());
    await screen.findByText(/Saved as evaluation #42/);
    await user.click(screen.getByRole("button", { name: "Monte Carlo" }));
    await user.click(screen.getByRole("button", { name: "Run 100" }));
    expect(await screen.findByText(/no run produced a score/i)).toHaveAttribute("role", "alert");
    expect(calls).toBe(1);
    await user.click(screen.getByRole("button", { name: "Wind Farm" }));
    await user.click(screen.getByRole("button", { name: "Run 100" }));
    expect(await screen.findByText("22.2")).toBeVisible();
    expect(screen.queryByText(/no run produced a score/i)).toBeNull();
    const attempts = callsOf(stub).filter(c => c.url === SIM_URL);
    expect(attempts).toHaveLength(2);
    expect(attempts[1].body).toEqual(attempts[0].body);
    expect(saves(stub)).toHaveLength(1);
  });

  it("discards a late simulation from the previous calculation", async () => {
    const simulation = deferred<Response>();
    const stub = serve(() => jsonResponse({}), [
      ["POST", SIM_URL, () => simulation.promise],
    ]);
    renderAs(SPECIALIST_A);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Calculate" }));
    await screen.findByText("Medium risk");
    await user.click(screen.getByRole("button", { name: "Monte Carlo" }));
    await user.click(screen.getByRole("button", { name: "Run 100" }));

    await user.click(screen.getByRole("button", { name: "Wind Farm" }));
    await user.click(screen.getByRole("button", { name: "Calculate" }));
    await waitFor(() => {
      expect(callsOf(stub).filter(call => call.url === CALC_URL)).toHaveLength(2);
      expect(screen.getByRole("button", { name: "Calculate" })).toBeEnabled();
    });
    await act(async () => { simulation.resolve(jsonResponse(SIMULATION)); });

    expect(screen.getByRole("button", { name: "Run 100" })).toBeEnabled();
    expect(screen.queryByText("22.2")).not.toBeInTheDocument();
    expect(screen.getByText(/^Click "Run" to simulate/)).toBeInTheDocument();
  });
});

describe("country ranking failures", () => {
  beforeEach(() => vi.restoreAllMocks());

  it.each([202, 206, 204])("waits for a completed ranking after HTTP %i without saving twice", async status => {
    const rank = "/api/v1/evaluate/ranking";
    const ranking = [{ country: "Sweden", total_score: 72 }, { country: "France", total_score: 68 }];
    let attempts = 0;
    const stub = serve(() => jsonResponse(SAVED(42), 201), [
      ["GET", "/api/v1/countries", () => jsonResponse({ Sweden: "Europe", France: "Europe" })],
      ["POST", rank, () => {
        if (++attempts > 1) return jsonResponse({ ranking });
        return status === 204 ? new Response(null, { status }) : jsonResponse({ count: 2, ranking }, status);
      }],
    ]);
    const { container } = renderAs(SPECIALIST_A);
    const user = userEvent.setup();
    await user.click(saveButton());
    await screen.findByText(/Saved as evaluation #42/);
    await user.click(screen.getByRole("button", { name: "Country Ranking" }));
    expect(await screen.findByText("Country ranking is unavailable.")).toHaveAttribute("role", "alert");
    expect(container.querySelector(".cr-row")).toBeNull();
    expect(attempts).toBe(1);

    await user.click(screen.getByRole("button", { name: "Wind Farm" }));
    await user.click(screen.getByRole("button", { name: "Country Ranking" }));
    await user.click(screen.getByRole("button", { name: "Retry country ranking" }));
    expect(await screen.findByText("2 of 2 countries scored.")).toBeVisible();
    expect(Array.from(container.querySelectorAll(".cr-name"), el => el.textContent)).toEqual(["Sweden", "France"]);
    expect(screen.queryByText("Country ranking is unavailable.")).toBeNull();
    const requests = callsOf(stub).filter(c => c.url === rank);
    expect(requests).toHaveLength(2);
    expect(requests[0].body).toMatchObject({ project_name: "Solar Farm", country: "Sweden" });
    expect(requests[1].body).toEqual(requests[0].body);
    expect(callsOf(stub).filter(c => c.url === CALC_URL)).toHaveLength(0);
    expect(saves(stub)).toHaveLength(1);
  });

  it("withholds unverified rows until a complete catalogue is restored without re-running the ranking", async () => {
    let checked = 0;
    const url = "/api/v1/evaluate/ranking";
    const stub = serve(() => jsonResponse(SAVED(7), 201), [
      ["GET", "/api/v1/countries", () => jsonResponse({Sweden:"Europe"}, ++checked === 1 ? 206 : 200)],
      ["POST", url, () => jsonResponse({count: 1, ranking: [{ country:"Sweden", total_score: 72 }]})],
    ]);
    renderAs(SPECIALIST_A);
    const user = userEvent.setup();
    const retry = await screen.findByRole("button", {name:"Retry countries"});
    await user.click(saveButton());
    await screen.findByText(/Saved as evaluation #7/);
    await user.click(screen.getByRole("button", {name:"Country Ranking"}));
    await screen.findByText(/Verify the country list before using the ranking/);
    expect(screen.queryByRole("button", {name:/Sweden.*72\.0/})).toBeNull();
    await user.click(retry);
    await screen.findByRole("button", {name:/Sweden.*72\.0/});
    expect(checked).toBe(2);
    expect(callsOf(stub).filter(c => c.url === url)).toHaveLength(1);
    expect(saves(stub)).toHaveLength(1);
  });

  it("recovers after malformed partial and duplicate rankings using the saved run", async () => {
    const rankingUrl = "/api/v1/evaluate/ranking";
    let attempts = 0;
    const stub = serve(() => jsonResponse(SAVED(42), 201), [
      ["GET", "/api/v1/countries", () => jsonResponse({ Sweden:"Europe", France:"Europe" })],
      ["POST", rankingUrl, () => {
        attempts += 1;
        if (attempts === 1) return jsonResponse({ count: 27, ranking: [
          { country: "Sweden", total_score: 72, risk_level: "Low" },
          { country: "France", total_score: 68, risk_level: "Medium" },
        ] });
        if (attempts === 2) return jsonResponse({ count: 2, ranking: [
          { country: "Sweden", total_score: 72, risk_level: "Low" },
          { country: " sweden ", total_score: 69, risk_level: "Medium" },
        ] });
        return jsonResponse({ count: 2, ranking: [
          { country: "Sweden", total_score: 72, risk_level: "Low" },
          { country: "France", total_score: 68, risk_level: "Medium" },
        ] });
      }],
    ]);
    const { container } = renderAs(SPECIALIST_A);
    const user = userEvent.setup();
    await user.click(saveButton());
    await screen.findByText(/Saved as evaluation #42/);
    await user.click(screen.getByRole("button", { name: "Country Ranking" }));

    expect(await screen.findByText(/Country count does not match/)).toHaveAttribute("role", "alert");
    expect(container.querySelector(".cr-row")).toBeNull();
    expect(attempts).toBe(1);
    await user.click(screen.getByRole("button", { name: "Wind Farm" }));
    const projectName = screen.getByLabelText(/project name/i);
    await user.clear(projectName);
    await user.type(projectName, "Edited after save");
    await user.click(screen.getByRole("button", { name: "Country Ranking" }));
    await user.click(screen.getByRole("button", { name: "Retry country ranking" }));

    expect(await screen.findByText(/country more than once/)).toHaveAttribute("role", "alert");
    expect(attempts).toBe(2);
    expect(container.querySelector(".cr-row")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Retry country ranking" }));
    expect(await screen.findByRole("button", { name: /Sweden.*72\.0/ })).toBeVisible();
    expect(screen.getByRole("button", { name: /France.*68\.0/ })).toBeVisible();
    expect(screen.queryByText(/country count does not match|country more than once/i)).toBeNull();
    expect(screen.queryByRole("button", { name: "Retry country ranking" })).toBeNull();

    const rankings = callsOf(stub).filter(call => call.url === rankingUrl);
    expect(rankings).toHaveLength(3);
    expect(rankings[1].body).toEqual(rankings[0].body);
    expect(rankings[2].body).toEqual(rankings[0].body);
    expect(rankings[0].body).toMatchObject({ project_name: "Solar Farm", country: "Sweden" });
    expect(callsOf(stub).filter(call => call.url === CALC_URL)).toHaveLength(0);
    expect(saves(stub)).toHaveLength(1);
  });

  it.each([
    [{ country: "Sweden", total_score: 72 }],
    [{ country: "Sweden", total_score: 72 }, { country: "Norway", total_score: 60 }],
    [{ country: "Sweden", total_score: 72 }, { country: " france ", error: "No score" }],
  ].map(ranking => ({ ranking })))("checks the returned country set against the loaded catalogue %#", async ({ ranking }) => {
    const countries = "/api/v1/countries";
    const rank = "/api/v1/evaluate/ranking";
    let attempts = 0;
    const stub = serve(() => jsonResponse(SAVED(42), 201), [
      ["GET", countries, () => jsonResponse({ Sweden: "Europe", France: "Europe" })],
      ["POST", rank, () => ++attempts === 1 ? jsonResponse({ count: ranking.length, ranking }) : jsonResponse({
        ranking: [{ country: "Sweden", total_score: 72 }, { country: "France", error: "No score" }],
      })],
    ]);
    const { container } = renderAs(SPECIALIST_A);
    const user = userEvent.setup();
    await user.click(saveButton());
    await screen.findByText(/Saved as evaluation #42/);
    await user.click(screen.getByRole("button", { name: "Country Ranking" }));
    expect(await screen.findByText(/list of supported countries/)).toHaveAttribute("role", "alert");
    expect(container.querySelector(".cr-row")).toBeNull();

    await user.click(screen.getByRole("button", { name: "Retry country ranking" }));
    expect(await screen.findByText("1 of 2 countries scored.")).toBeVisible();
    expect(container.querySelectorAll(".cr-row")).toHaveLength(1);
    expect(screen.queryByText(/list of supported countries/)).toBeNull();
    expect(callsOf(stub).filter(c => c.url === countries)).toHaveLength(1);
    expect(attempts).toBe(2);
    expect(saves(stub)).toHaveLength(1);
  });

  it("retries the same submitted country ranking without repeating or saving the evaluation", async () => {
    const rankingUrl = "/api/v1/evaluate/ranking";
    let attempts = 0;
    const stub = serve(() => jsonResponse({}), [
      ["GET", "/api/v1/countries", () => jsonResponse({ Sweden:"Europe", France:"Europe" })],
      ["POST", rankingUrl, () => {
        attempts += 1;
        if (attempts === 1) return jsonResponse({}, 503);
        if (attempts === 2) return jsonResponse({ ranking: [{ country: "France", error: "No score" }, null] });
        const france = { country: "France", error: "No score" };
        if (attempts === 3) return jsonResponse({ ranking: [france, { country: "Sweden", error: "No score" }] });
        return jsonResponse({ ranking: [france, { country: "Sweden", total_score: 0, risk_level: "Low" }] });
      }],
    ]);
    renderAs(SPECIALIST_A);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Calculate" }));
    await screen.findByText("Medium risk");
    await user.click(screen.getByRole("button", { name: "Wind Farm" }));
    expect(callsOf(stub).filter(call => call.url === rankingUrl)).toHaveLength(0);
    await user.click(screen.getByRole("button", { name: "Country Ranking" }));

    expect(await screen.findByText("Country ranking is unavailable.")).toHaveAttribute("role", "alert");
    await user.click(screen.getByRole("button", { name: "Project" }));
    await user.click(screen.getByRole("button", { name: "Country Ranking" }));
    expect(attempts).toBe(1);
    await user.click(screen.getByRole("button", { name: "Retry country ranking" }));
    expect(await screen.findByText(/does not match the list of supported countries/)).toHaveAttribute("role", "alert");
    await user.click(screen.getByRole("button", { name: "Retry country ranking" }));
    expect(await screen.findByText("No country scores were returned. 0 of 2 countries scored.")).toHaveAttribute("role", "alert");
    expect(screen.queryByRole("button", { name: /France/ })).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Retry country ranking" }));
    expect(await screen.findByRole("button", { name: /Sweden/ })).toHaveTextContent("0.0");
    expect(screen.queryByText(/^No country scores were returned\./)).not.toBeInTheDocument();

    const calls = callsOf(stub);
    const rankings = calls.filter(call => call.url === rankingUrl);
    expect(rankings).toHaveLength(4);
    expect(rankings[0].body).toMatchObject({ project_name: "Solar Farm", budget_usd: 150000, country: "Sweden" });
    expect(rankings[1].body).toEqual(rankings[0].body);
    expect(rankings[2].body).toEqual(rankings[0].body);
    expect(rankings[3].body).toEqual(rankings[0].body);
    expect(calls.filter(call => call.url === CALC_URL)).toHaveLength(1);
    expect(saves(stub)).toHaveLength(0);
  });

  it.each(["headers", "body"])("bounds ranking %s and retries only the last calculation on demand", async stage => {
    vi.useFakeTimers();
    const url = "/api/v1/evaluate/ranking";
    const pending = stalledAnalysis(url, stage, {
      ranking: [{ country: "Germany", total_score: 78 }, { country: "Sweden", error: "No score" }],
    });
    const { stub } = pending;
    const view = renderAs(SPECIALIST_A);
    const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
    try {
      click("Calculate");
      await advance(50);
      click("Country Ranking");
      await advance(9_999);
      expect(screen.getByText("Scoring countries...")).toBeVisible();
      expect(pending.signal?.aborted).toBe(false);
      await advance(51);
      expect(pending.signal?.aborted).toBe(true);
      expect(screen.getByText(/Country ranking timed out/)).toHaveAttribute("role", "alert");
      click("Project");
      click("Wind Farm");
      click("Country Ranking");
      await setConnection(false);
      await setConnection(true);
      await advance(30_000);
      expect(pending.attempts).toBe(1);
      click("Retry country ranking");
      await advance(50);
      expect(screen.getByText("1 of 2 countries scored.")).toBeVisible();
      const late = { ranking: [{ country: "Sweden", total_score: 54 }, { country: "Germany", error: "None" }] };
      pending.release(late);
      await advance(50);
      expect(screen.getByRole("button", { name: /Germany.*78\.0/ })).toBeVisible();
      const ranks = callsOf(stub).filter(c => c.url === url);
      expect(ranks).toHaveLength(2);
      expect(ranks[0].body).toMatchObject({ country: "Sweden", budget_usd: 150000 });
      expect(ranks[1].body).toEqual(ranks[0].body);
      expect(callsOf(stub).filter(c => c.url === CALC_URL)).toHaveLength(1);
      expect(saves(stub)).toHaveLength(0);
    } finally {
      view.unmount();
      pending.release({});
      onlineManager.setOnline(true);
      vi.useRealTimers();
    }
  });

  it("uses the current completed run and ignores a late ranking from the previous one", async () => {
    const rankingUrl = "/api/v1/evaluate/ranking";
    const previous = deferred<Response>();
    let attempts = 0;
    const stub = serve(() => jsonResponse({}), [
      ["POST", rankingUrl, () => ++attempts === 1 ? previous.promise :
        jsonResponse({ ranking: [{ country: "Germany", total_score: 78, risk_level: "Low" }, { country:"Sweden", error:"No score" }] })],
    ]);
    renderAs(SPECIALIST_A);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Calculate" }));
    await screen.findByText("Medium risk");
    await user.click(screen.getByRole("button", { name: "Country Ranking" }));
    expect(await screen.findByText("Scoring countries...")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Wind Farm" }));
    await user.click(screen.getByRole("button", { name: "Calculate" }));
    expect(await screen.findByRole("button", { name: /Germany.*78\.0/ })).toBeInTheDocument();

    await act(async () => { previous.resolve(jsonResponse({
      ranking: [{ country: "Sweden", total_score: 54, risk_level: "Medium" }, { country:"Germany", error:"No score" }],
    })); });
    expect(screen.queryByRole("button", { name: /Sweden.*54\.0/ })).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Project" }));
    await user.click(screen.getByRole("button", { name: "Country Ranking" }));
    expect(screen.getByRole("button", { name: /Germany.*78\.0/ })).toBeInTheDocument();
    const ranks = callsOf(stub).filter(call => call.url === rankingUrl);
    expect(ranks).toHaveLength(2);
    expect(ranks[0].body).toMatchObject({ country: "Sweden", budget_usd: 150000 });
    expect(ranks[1].body).toMatchObject({ country: "Germany", budget_usd: 280000 });
  });
});

describe("SHAP explanation failures", () => {
  beforeEach(() => vi.restoreAllMocks());

  it.each(["missing", "duplicate", "unknown", "sign", "total", "overflow"])(
    "preserves the original score on invalid SHAP data (%s)", async fault => {
      const explanation = flatExplanation();
      if (fault === "missing") explanation.pop();
      if (fault === "duplicate") explanation[1].feature = "budget";
      if (fault === "unknown") explanation[1].feature = "unexpected";
      if (fault === "sign" || fault === "overflow") {
        const shift = fault === "sign" ? 0.1 : 1.2;
        explanation[0].shap_value = shift;
        explanation[0].direction = fault === "sign" ? "negative" : "positive";
        explanation[1].shap_value = -shift;
      }
      if (fault === "total") explanation[0].shap_value = -0.00006;
      const stub = serve(() => jsonResponse({}), [
        ["POST", "/api/v1/predict/explain", () => jsonResponse({
          probability: SCORED.success_probability, model_identity: SCORED.model_identity,
          base_value: SCORED.success_probability / 100, explanation,
        })],
      ]);
      renderAs(SPECIALIST_A);
      await userEvent.click(screen.getByRole("button", { name: "Calculate" }));
      await screen.findByText("Medium risk");
      await waitFor(() => expect(callsOf(stub).filter(c => c.url === "/api/v1/predict/explain")).toHaveLength(1));
      // The panel mounts at opacity zero and fades in after the result.
      await waitFor(() => expect(screen.getByRole("button", { name: "Retry SHAP explanation" })).toBeVisible());
      expect(screen.queryByText(/^f\(x\) =/)).not.toBeInTheDocument();
      expect(screen.getByText("Medium risk")).toBeVisible();
      expect(saves(stub)).toHaveLength(0);
    },
  );

  it("allows the documented rounding of nine contributions and labels scaled values", async () => {
    const explanation = flatExplanation();
    explanation[0].shap_value = 0.125;
    explanation[0].direction = "positive";
    explanation[0].value = -0.321;
    serve(() => jsonResponse({}), [
      ["POST", "/api/v1/predict/explain", () => jsonResponse({
        probability: SCORED.success_probability, model_identity: SCORED.model_identity,
        base_value: 0.540055, explanation,
      })],
    ]);
    renderAs(SPECIALIST_A);
    await userEvent.click(screen.getByRole("button", { name: "Calculate" }));
    await waitFor(() => expect(screen.getByText("f(x) = 66.5%")).toBeVisible());
    expect(screen.getByText("+12.5 pp")).toBeVisible();
    expect(screen.getByText(/scaled model inputs/i)).toBeVisible();
  });

  it.each(["headers", "body"])("bounds SHAP %s and preserves the score on manual retry", async stage => {
    vi.useFakeTimers();
    const url = "/api/v1/predict/explain";
    const answer = {
      probability: SCORED.success_probability, model_identity: SCORED.model_identity,
      base_value: SCORED.success_probability / 100, explanation: flatExplanation(),
    };
    const pending = stalledAnalysis(url, stage, answer);
    const view = renderAs(SPECIALIST_A);
    const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
    try {
      click("Calculate");
      await advance(9_999);
      expect(screen.getByText("Loading SHAP explanation…")).toBeInTheDocument();
      expect(pending.signal?.aborted).toBe(false);
      await advance(51);
      expect(pending.signal?.aborted).toBe(true);
      expect(screen.getByText(/SHAP explanation timed out/)).toHaveAttribute("role", "alert");
      expect(screen.getByText("Medium risk")).toBeInTheDocument();
      click("Monte Carlo");
      click("Wind Farm");
      click("Project");
      await advance(30_000);
      expect(pending.attempts).toBe(1);
      click("Retry SHAP explanation");
      await advance(50);
      pending.release({ ...answer, model_identity: "seed:wrong" });
      await advance(50);
      expect(screen.getByText("f(x) = 66.5%")).toBeInTheDocument();
      expect(screen.queryByText(/different model|timed out/)).toBeNull();
      const calls = callsOf(pending.stub);
      const attempts = calls.filter(c => c.url === url);
      expect(attempts).toHaveLength(2);
      expect(attempts[0].body).toMatchObject({ country: "Sweden", budget_usd: 150000 });
      expect(attempts[1].body).toEqual(attempts[0].body);
      expect(calls.filter(c => c.url === CALC_URL)).toHaveLength(1);
      expect(saves(pending.stub)).toHaveLength(0);
    } finally {
      view.unmount();
      pending.release({});
      vi.useRealTimers();
    }
  });

  it("keeps the result and retries its explanation after a failure or a malformed answer", async () => {
    const explainUrl = "/api/v1/predict/explain";
    const response = {
      probability: SCORED.success_probability, base_value: SCORED.success_probability / 100,
      explanation: flatExplanation(),
    };
    let attempts = 0;
    const stub = serve(() => jsonResponse({}), [
      ["POST", explainUrl, () => {
        attempts += 1;
        if (attempts === 1) return jsonResponse({}, 503);
        if (attempts === 2) return jsonResponse({ ...response, explanation: [null] });
        return jsonResponse(response);
      }],
    ]);
    renderAs(SPECIALIST_A);
    const user = userEvent.setup();
    await user.clear(screen.getByLabelText("Category"));
    await user.click(screen.getByRole("button", { name: "Calculate" }));
    await screen.findByText("Medium risk");

    expect(await screen.findByRole("alert")).toHaveTextContent("SHAP explanation is unavailable.");
    await user.click(screen.getByRole("button", { name: "Wind Farm" }));
    await user.click(screen.getByRole("button", { name: "Retry SHAP explanation" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("No usable SHAP contributions were returned.");
    expect(screen.getByText("Medium risk")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Retry SHAP explanation" }));
    expect(await screen.findByText("f(x) = 66.5%")).toBeInTheDocument();
    expect(screen.getByText("Model match to this evaluation could not be verified.")).toBeInTheDocument();
    expect(screen.getAllByText("0.0 pp")).toHaveLength(9);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    const calls = callsOf(stub);
    const explanations = calls.filter(call => call.url === explainUrl);
    expect(explanations).toHaveLength(3);
    expect(explanations[0].body).toMatchObject({ project_name: "Solar Farm", budget_usd: 150000, category: null });
    expect(explanations[1].body).toEqual(explanations[0].body);
    expect(explanations[2].body).toEqual(explanations[0].body);
    expect(calls.filter(call => call.url === CALC_URL)).toHaveLength(1);
    expect(saves(stub)).toHaveLength(0);
  });
});

describe("the model used for the SHAP explanation", () => {
  beforeEach(() => vi.restoreAllMocks());

  it.each([
    { identity: "active:second", probability: 66.5, message: "SHAP used a different model from this evaluation." },
    { identity: "seed:first", probability: 78, message: "The SHAP prediction differs from this evaluation." },
  ])("holds back the chart when the model or prediction differs", async ({ identity, probability, message }) => {
    routeFetch([
      countryRoute,
      ["POST", CALC_URL, () => jsonResponse({ ...SCORED, model_identity: "seed:first" })],
      ["POST", "/api/v1/predict/explain", () => jsonResponse({
        probability, model_identity: identity, base_value: probability / 100,
        explanation: flatExplanation(),
      })],
    ], () => jsonResponse({}));
    renderAs(SPECIALIST_A);
    await userEvent.click(screen.getByRole("button", { name: "Calculate" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(message);
    expect(screen.getByText("Medium risk")).toBeInTheDocument();
    expect(screen.queryByText(/^f\(x\) =/)).not.toBeInTheDocument();
  });

  it("shows a verified model match when both responses agree", async () => {
    const identity = "seed:first";
    routeFetch([
      ["POST", CALC_URL, () => jsonResponse({ ...SCORED, model_identity: identity })],
      ["POST", "/api/v1/predict/explain", () => jsonResponse({
        probability: SCORED.success_probability, model_identity: identity, base_value: SCORED.success_probability / 100,
        explanation: flatExplanation(),
      })],
    ], () => jsonResponse({}));
    renderAs(SPECIALIST_A);
    await userEvent.click(screen.getByRole("button", { name: "Calculate" }));

    expect(await screen.findByText("Model used for this explanation: Bundled seed model: seed:first")).toBeInTheDocument();
    expect(screen.getByText("f(x) = 66.5%")).toBeInTheDocument();
  });

  it("does not ask SHAP to explain a formula-based probability", async () => {
    const stub = routeFetch([
      ["POST", CALC_URL, () => jsonResponse({ ...SCORED, model_identity: "formula:macro" })],
    ], () => jsonResponse({}));
    renderAs(SPECIALIST_A);
    await userEvent.click(screen.getByRole("button", { name: "Calculate" }));

    expect(await screen.findByText("SHAP is unavailable for formula-based probability.")).toBeInTheDocument();
    expect(callsOf(stub).some(call => call.url === "/api/v1/predict/explain")).toBe(false);
  });
});

describe("keyboard evaluation controls", () => {
  beforeEach(() => vi.restoreAllMocks());

  it("announces the chosen example and result view, and clears the example on edit", async () => {
    serve(() => jsonResponse({}));
    renderAs(SPECIALIST_A);
    const user = userEvent.setup();

    expect(screen.getByRole("button", { name: "Solar Energy", pressed: true })).toBeVisible();
    screen.getByRole("button", { name: "Wind Farm", pressed: false }).focus();
    await user.keyboard("{Enter}");
    expect(screen.getByRole("button", { name: "Wind Farm", pressed: true })).toHaveFocus();
    expect(screen.getByRole("button", { name: "Solar Energy", pressed: false })).toBeVisible();

    await user.type(screen.getByLabelText("Project name"), " custom");
    expect(screen.getByRole("button", { name: "Wind Farm", pressed: false })).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Calculate" }));

    expect(await screen.findByRole("button", { name: "Project", pressed: true })).toBeVisible();
    screen.getByRole("button", { name: "Monte Carlo", pressed: false }).focus();
    await user.keyboard(" ");
    expect(screen.getByRole("button", { name: "Monte Carlo", pressed: true })).toHaveFocus();
    expect(screen.getByRole("button", { name: "Project", pressed: false })).toBeVisible();
  });
});

describe("who is offered a save", () => {
  beforeEach(() => vi.restoreAllMocks());

  it.each([["specialist", SPECIALIST_A], ["admin", ADMIN]])("%s gets the save button", (_r, user) => {
    serve(() => jsonResponse(SAVED(1), 201));
    renderAs(user);
    expect(saveButton()).toBeEnabled();
  });

  it("an analyst gets no save button, and is told why", () => {
    serve(() => jsonResponse(SAVED(1), 201));
    renderAs(ANALYST);
    expect(screen.queryByRole("button", { name: "Calculate and save" })).not.toBeInTheDocument();
    expect(screen.getByText(/Saving is not available for the analyst role/)).toBeInTheDocument();
  });

  it("anonymous gets a sign-in link instead", () => {
    serve(() => jsonResponse(SAVED(1), 201));
    renderAs(null);
    expect(screen.queryByRole("button", { name: "Calculate and save" })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Sign in" })).toHaveAttribute("href", "/login?next=%2Fevaluate");
  });
});

describe("a confirmed save", () => {
  beforeEach(() => vi.restoreAllMocks());

  it("sends ?save=true with the Bearer, no owner fields, and shows the stored answer and its id", async () => {
    const stub = serve(() => jsonResponse(SAVED(42), 201));
    renderAs(SPECIALIST_A);
    await userEvent.click(saveButton());

    expect(await screen.findByText(/Saved as evaluation #42/)).toBeInTheDocument();
    expect(screen.getByText("Medium risk")).toBeInTheDocument();
    const [call] = saves(stub);
    expect(call.headers["Authorization"]).toBe("Bearer tok-spec-a");
    const body = call.body as Record<string, unknown>;
    expect(body).not.toHaveProperty("owner_user_id");
    expect(body).not.toHaveProperty("user_id");
    expect(body).not.toHaveProperty("data_scope");
  });

  it("does not queue an offline evaluation on reconnect and requires a fresh click", async () => {
    const stub = serve(() => jsonResponse(SAVED(42), 201));
    const { queryClient } = renderAs(SPECIALIST_A);
    const user = userEvent.setup();
    const save = saveButton();
    try {
      await setConnection(false);
      await user.click(save);
      expect(await screen.findByRole("alert")).toHaveTextContent("Save was not sent");
      expect(queryClient.isMutating()).toBe(0);
      expect(saves(stub)).toHaveLength(0);
    } finally {
      await setConnection(true);
    }
    await waitFor(() => expect(queryClient.isMutating()).toBe(0));
    expect(saves(stub)).toHaveLength(0);
    expect(await screen.findByRole("alert")).toHaveTextContent("Save was not sent");
    expect(screen.queryByText(/Saved as evaluation/)).not.toBeInTheDocument();
    const name = screen.getByLabelText("Project name");
    await user.clear(name);
    await user.type(name, "Revised after reconnect");
    await user.click(saveButton());
    expect(await screen.findByText(/Saved as evaluation #42/)).toBeVisible();
    expect(saves(stub)).toHaveLength(1);
    expect(saves(stub)[0].body).toMatchObject({ project_name: "Revised after reconnect" });
  });

  it.each(["headers", "body"])("bounds save %s without replay or late confirmation", async stage => {
    vi.useFakeTimers();
    const headers = deferred<Response>();
    const json = deferred<unknown>();
    let signal: AbortSignal | undefined;
    const stub = routeFetch([
      countryRoute,
      ["POST", SAVE_URL, ({ init }) => {
        signal = init.signal ?? undefined;
        if (stage === "headers") return headers.promise;
        const response = jsonResponse({}, 201);
        vi.spyOn(response, "json").mockReturnValue(json.promise);
        return response;
      }],
      ["POST", CALC_URL, () => jsonResponse({ ...SCORED, saved: false, evaluation_id: null })],
    ], () => jsonResponse({}));
    // The test client's zero cache lifetime would discard both inactive lists.
    seedSession(SPECIALIST_A, "local-test");
    const view = renderWithQuery(<MemoryRouter><EvaluatePage /></MemoryRouter>, { queryClient: createAppQueryClient() });
    const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    const name = screen.getByLabelText("Project name");
    try {
      const key = ["history", SPECIALIST_A.user_id, session.epoch(), { limit: 20 }];
      const other = ["history", "another-user", session.epoch(), { limit: 20 }];
      view.queryClient.setQueryData(key, "old list");
      view.queryClient.setQueryData(other, "unrelated");
      fireEvent.click(saveButton());
      fireEvent.change(name, { target: { value: "Edited during save" } });
      await advance(9_999);
      expect(signal?.aborted).toBe(false);
      expect(screen.getByRole("button", { name: "Saving…" })).toBeDisabled();
      expect(view.queryClient.getQueryData(key)).toBe("old list");
      await advance(51);
      expect(signal?.aborted).toBe(true);
      expect(screen.getByRole("alert")).toHaveTextContent(/Save not confirmed.*timed out/i);
      expect(screen.getByRole("link", { name: "View history" })).toHaveAttribute("href", "/history");
      expect(name).toHaveValue("Edited during save");
      expect(saveButton()).toBeEnabled();
      expect(view.queryClient.getQueryData(key)).toBeUndefined();
      expect(view.queryClient.getQueryData(other)).toBe("unrelated");
      await setConnection(false);
      await setConnection(true);
      await advance(30_000);
      expect(saves(stub)).toHaveLength(1);
      expect(saves(stub)[0].body).toMatchObject({ project_name: "Solar Farm" });
      fireEvent.click(screen.getByRole("button", { name: "Calculate" }));
      await advance(50);
      headers.resolve(jsonResponse(SAVED(42), 201));
      json.resolve(SAVED(42));
      await advance(100);
      expect(screen.getByText("Calculated without saving.")).toBeInTheDocument();
      expect(screen.queryByText(/Saved as evaluation|Save not confirmed/)).toBeNull();
      expect(name).toHaveValue("Edited during save");
      expect(saves(stub)).toHaveLength(1);
    } finally {
      view.unmount();
      headers.resolve(jsonResponse({}));
      json.resolve({});
      onlineManager.setOnline(true);
      vi.useRealTimers();
    }
  });

  it("checks recent history without abandoning edits or treating a matching name as a receipt", async () => {
    let count = 0;
    const rows = { items: [{ id: 45, name: "Solar Farm", saved_at_utc: "2026-12-20T13:00:00Z" }], total: 1, limit: 5, offset: 0 };
    const stub = serve(() => jsonResponse({}, 503), [
      ["GET", "/api/v1/history?limit=5&offset=0", () => {
        if (++count === 1) return jsonResponse({ ...rows, total: 2, items: [...rows.items, ...rows.items] });
        if (count === 2) return jsonResponse(rows);
        return jsonResponse({ ...rows, total: 0, items: [] });
      }],
    ]);
    renderAs(SPECIALIST_A);
    await userEvent.click(saveButton());
    await screen.findByText(/Save not confirmed/);
    expect(count).toBe(0);
    fireEvent.change(screen.getByLabelText("Project name"), { target: { value: "Later edit" } });
    const check = () => userEvent.click(screen.getByRole("button", { name: "Check recent history" }));
    await check();
    await screen.findByText(/Could not verify recent history/);
    expect(screen.queryByText(/#45/)).toBeNull();
    await check();
    expect(await screen.findByText(/#45 · Solar Farm/)).toBeVisible();
    expect(screen.getByText(/13:00:00 UTC/)).toBeVisible();
    expect(screen.getByText(/Save not confirmed/)).toBeVisible();
    expect(screen.queryByText(/Saved as evaluation/)).toBeNull();
    await check();
    expect(await screen.findByText(/No records returned/)).toBeVisible();
    expect(screen.queryByText(/#45/)).toBeNull();
    expect(screen.getByLabelText("Project name")).toHaveValue("Later edit");
    expect(saves(stub)).toHaveLength(1);
    expect(count).toBe(3);
  });

  it("does not fetch an administrator's whole-project feed from the specialist recovery control", async () => {
    const stub = serve(() => jsonResponse({}, 503));
    renderAs(ADMIN);
    await userEvent.click(saveButton());
    await screen.findByText(/Save not confirmed/);
    expect(screen.queryByRole("button", { name: "Check recent history" })).toBeNull();
    expect(screen.getByRole("link", { name: "View history" })).toHaveAttribute("href", "/history");
    expect(callsOf(stub).filter(c => c.url.includes("/history"))).toHaveLength(0);
  });

  it("removes a previous confirmation while another save is pending and after refusal", async () => {
    const next = deferred<Response>();
    let submits = 0;
    const stub = serve(() => ++submits === 1 ? jsonResponse(SAVED(42), 201) : next.promise);
    renderAs(SPECIALIST_A);
    await userEvent.click(saveButton());
    await screen.findByText(/Saved as evaluation #42/);
    fireEvent.change(screen.getByLabelText("Project name"), { target: { value: "Draft B" } });
    expect(screen.getByText(/Earlier inputs · Saved as evaluation #42/)).toBeVisible();
    await userEvent.click(saveButton());
    expect(screen.getByRole("button", { name: "Saving…" })).toBeDisabled();
    expect(screen.queryByText(/Saved as evaluation/)).toBeNull();
    await act(async () => next.resolve(jsonResponse({}, 503)));
    expect(await screen.findByText(/Save not confirmed/)).toBeVisible();
    expect(screen.queryByText(/Saved as evaluation/)).toBeNull();
    expect(screen.getByLabelText("Project name")).toHaveValue("Draft B");
    expect(saves(stub)).toHaveLength(2);
  });

  it("marks the last calculation as unsaved until a save is confirmed", async () => {
    const stub = serve(() => jsonResponse(SAVED(42), 201));
    renderAs(SPECIALIST_A);
    await userEvent.click(screen.getByRole("button", { name: "Calculate" }));
    const message = await screen.findByRole("status", { name: "Calculation status" });
    expect(message).toHaveTextContent("Calculated without saving.");
    fireEvent.change(screen.getByLabelText("Project name"), { target: { value: "Draft B" } });
    expect(message).toHaveTextContent("Earlier inputs · Calculated without saving.");
    expect(saves(stub)).toHaveLength(0);
    await userEvent.click(saveButton());
    await screen.findByText(/Saved as evaluation #42/);
    expect(message).not.toBeInTheDocument();
    expect(saves(stub)).toHaveLength(1);
  });

  it("sends one request for a double click", async () => {
    const answer = deferred<Response>();
    const stub = serve(() => answer.promise);
    renderAs(SPECIALIST_A);
    const user = userEvent.setup();
    await user.dblClick(saveButton());
    await waitFor(() => expect(saves(stub)).toHaveLength(1));
    expect(screen.getByRole("button", { name: "Saving…" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Calculate" })).toBeDisabled();

    await act(async () => { answer.resolve(jsonResponse(SAVED(5), 201)); });
    expect(await screen.findByText(/Saved as evaluation #5/)).toBeInTheDocument();
    expect(saves(stub)).toHaveLength(1);
  });

  it("sends one request for two clicks before React re-renders the disabled button", async () => {
    // Both clicks land in one batch, so the button is still enabled for the
    // second: only the in-flight guard stands between them and two records.
    const answer = deferred<Response>();
    const stub = serve(() => answer.promise);
    renderAs(SPECIALIST_A);
    const button = saveButton();
    act(() => {
      button.click();
      button.click();
    });
    await waitFor(() => expect(saves(stub)).toHaveLength(1));

    await act(async () => { answer.resolve(jsonResponse(SAVED(6), 201)); });
    expect(await screen.findByText(/Saved as evaluation #6/)).toBeInTheDocument();
    expect(saves(stub)).toHaveLength(1);
  });

  it("stays saved when the SHAP explanation fails afterwards", async () => {
    const explanation = deferred<Response>();
    const stub = serve(() => jsonResponse(SAVED(42), 201), [
      ["POST", "/api/v1/predict/explain", () => explanation.promise],
    ]);
    renderAs(SPECIALIST_A);
    await userEvent.click(saveButton());

    expect(await screen.findByText(/Saved as evaluation #42/)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText(/Loading SHAP explanation/)).toBeVisible());
    await act(async () => { explanation.resolve(new Response("shap down", { status: 503 })); });
    expect(await screen.findByText("SHAP explanation is unavailable.")).toBeVisible();
    expect(saves(stub)).toHaveLength(1);
    expect(screen.getByText(/Saved as evaluation #42/)).toBeInTheDocument();
    expect(screen.getByText("Medium risk")).toBeInTheDocument();
    expect(screen.queryByText(/Save not confirmed/)).not.toBeInTheDocument();
  });
});

describe("an assessment response without a usable total", () => {
  beforeEach(() => vi.restoreAllMocks());

  it.each([{}, { total_score: -0.01 }, { total_score: 100.001 }])("keeps the previous result on invalid ESG score %j", async answer => {
    let calls = 0;
    const stub = routeFetch([
      ["POST", CALC_URL, () => jsonResponse(++calls === 1 ? SCORED : answer)],
    ], () => jsonResponse({}));
    renderAs(SPECIALIST_A);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Calculate" }));
    expect(await screen.findByRole("heading", { name: "Solar Farm" })).toBeVisible();

    await user.click(screen.getByRole("button", { name: "Wind Farm" }));
    await user.click(screen.getByRole("button", { name: "Calculate" }));

    expect(await screen.findByText("The response did not include a usable ESG score. Showing the previous assessment.")).toHaveAttribute("role", "alert");
    expect(screen.getByRole("heading", { name: "Solar Farm" })).toBeVisible();
    expect(screen.queryByRole("heading", { name: "Offshore Wind" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Print summary" })).toBeEnabled();
    expect(callsOf(stub).filter(call => call.url === "/api/v1/predict/explain")).toHaveLength(1);
    expect(saves(stub)).toHaveLength(0);
  });

  it.each(["unknown", -1, 101])("keeps a confirmed save distinct from an invalid ESG score %s", async total => {
    const stub = serve(() => jsonResponse({ saved: true, evaluation_id: 42, total_score: total }, 201));
    renderAs(SPECIALIST_A);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Calculate" }));
    await screen.findByRole("heading", { name: "Solar Farm" });

    await user.click(screen.getByRole("button", { name: "Wind Farm" }));
    await user.click(saveButton());

    expect(await screen.findByText(/Saved as evaluation #42/)).toBeVisible();
    expect(screen.getByText("The response did not include a usable ESG score. Open the saved evaluation from History.")).toHaveAttribute("role", "alert");
    expect(screen.queryByRole("button", { name: "Print summary" })).not.toBeInTheDocument();
    expect(screen.queryByText(/Save not confirmed/)).not.toBeInTheDocument();
    expect(callsOf(stub).filter(call => call.url === "/api/v1/predict/explain")).toHaveLength(1);
    expect(saves(stub)).toHaveLength(1);
  });
});

describe("a save that is not confirmed is not shown as one", () => {
  beforeEach(() => vi.restoreAllMocks());

  it.each([
    ["a 200, even saying saved", () => jsonResponse(SAVED(42), 200)],
    ["a 201 that does not say saved", () => jsonResponse({ ...SCORED, saved: false, evaluation_id: 42 }, 201)],
    ["a 201 without an id", () => jsonResponse({ ...SCORED, saved: true, evaluation_id: null }, 201)],
    ["a 201 with a non-integer id", () => jsonResponse({ ...SCORED, saved: true, evaluation_id: "42" }, 201)],
    ["a 503", () => new Response("could not be saved", { status: 503 })],
  ])("%s", async (_label, answer) => {
    const stub = serve(answer);
    renderAs(SPECIALIST_A);
    await userEvent.click(saveButton());

    expect(await screen.findByRole("alert")).toHaveTextContent("Save not confirmed. Check your history");
    expect(screen.queryByText(/#42/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Saved as evaluation/)).not.toBeInTheDocument();
    expect(screen.getByText("No evaluation yet")).toBeInTheDocument();
    expect(saves(stub)).toHaveLength(1);
  });

  it("a dropped connection: not confirmed, no id, nothing retried", async () => {
    const stub = serve(() => { throw new TypeError("Failed to fetch"); });
    renderAs(SPECIALIST_A);
    await userEvent.click(saveButton());

    expect(await screen.findByRole("alert")).toHaveTextContent("Save not confirmed. Check your history");
    await new Promise((r) => setTimeout(r, 50));
    expect(saves(stub)).toHaveLength(1);
    expect(screen.queryByText(/Saved as evaluation/)).not.toBeInTheDocument();
  });

  it("a 403 says the role, not a failure to check", async () => {
    serve(() => new Response(JSON.stringify({ detail: "This role cannot save evaluations" }), { status: 403 }));
    renderAs(SPECIALIST_A);
    await userEvent.click(saveButton());
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Saving is not available for your role"));
  });
});


describe("numeric project drafts", () => {
  beforeEach(() => vi.restoreAllMocks());

  it.each([
    ["Budget (USD)", "budget_usd", "1200.5"],
    ["CO₂ Reduction (t/yr)", "co2_reduction_tons_per_year", "0"],
    ["Social Impact (1–10)", "social_impact_score", "8.5"],
    ["Duration (months)", "project_duration_months", "12"],
  ])("keeps a cleared %s empty until explicitly filled", async (label, key, replacement) => {
    const stub = serve(() => jsonResponse(SAVED(42), 201));
    renderAs(SPECIALIST_A);
    const user = userEvent.setup();
    const input = screen.getByLabelText(label);
    const calculate = screen.getByRole("button", { name: "Calculate" });
    await user.clear(input);
    await user.click(calculate);
    await user.click(saveButton());
    expect(callsOf(stub).filter(c => c.method === "POST")).toHaveLength(0);
    expect(input).toHaveValue(null);
    expect(input).toHaveAttribute("aria-invalid", "true");
    expect(input).toHaveAccessibleDescription(/Enter a value/);
    expect(calculate).toBeDisabled();
    expect(saveButton()).toBeDisabled();

    await user.type(input, replacement);
    expect(input).toHaveValue(Number(replacement));
    expect(input).not.toHaveAttribute("aria-invalid", "true");
    await user.click(calculate);
    await screen.findByText("Medium risk");
    await user.click(saveButton());
    await screen.findByText(/Saved as evaluation #42/);
    const requests = callsOf(stub).filter(c => c.url === CALC_URL || c.url === SAVE_URL);
    expect(requests.map(c => c.url)).toEqual([CALC_URL, SAVE_URL]);
    for (const request of requests) expect(request.body).toMatchObject({ [key]: Number(replacement) });
  });

  it.each([
    ["Budget (USD)", "999.99", "1000"],
    ["CO₂ Reduction (t/yr)", "10000.1", "10000"],
    ["Social Impact (1–10)", "0", "1"],
    ["Duration (months)", "1.5", "120"],
  ])("blocks invalid %s before either action and accepts the boundary", async (label, bad, good) => {
    const stub = serve(() => jsonResponse(SAVED(42), 201));
    renderAs(SPECIALIST_A);
    const user = userEvent.setup();
    const input = screen.getByLabelText(label);
    const calculate = screen.getByRole("button", { name: "Calculate" });
    await user.clear(input);
    await user.type(input, bad);
    expect(input).toHaveAttribute("aria-invalid", "true");
    expect(input).toHaveAccessibleDescription(/Enter/);
    expect(calculate).toBeDisabled();
    expect(saveButton()).toBeDisabled();
    await user.clear(input);
    await user.type(input, good);
    expect(input).toBeValid();
    expect(calculate).toBeEnabled();
    expect(saveButton()).toBeEnabled();
    expect(callsOf(stub).filter(c => c.method === "POST")).toHaveLength(0);
  });

  it("distinguishes an empty field from the saved zero until restored or replaced by a preset", async () => {
    const stub = serve(() => jsonResponse(SAVED(42), 201));
    renderAs(SPECIALIST_A);
    const user = userEvent.setup();
    const input = screen.getByLabelText("CO₂ Reduction (t/yr)");
    await user.clear(input);
    await user.type(input, "0");
    await user.click(saveButton());
    await screen.findByText(/Saved as evaluation #42/);
    await user.clear(input);
    expect(screen.getByRole("status", { name: "Draft changes" })).toHaveTextContent("CO₂ reduction");
    expect(saveButton()).toBeDisabled();
    await user.type(input, "0");
    expect(screen.queryByRole("status", { name: "Draft changes" })).toBeNull();
    await user.clear(input);
    await user.click(screen.getByRole("button", { name: "Wind Farm" }));
    expect(input).toHaveValue(620);
    expect(saveButton()).toBeEnabled();
    expect(saves(stub)).toHaveLength(1);
  });
});

describe("draft and displayed input differences", () => {
  beforeEach(() => vi.restoreAllMocks());

  it("labels the earlier save even when the form changed before the response", async () => {
    const reply = deferred<Response>();
    const stub = serve(() => reply.promise);
    renderAs(SPECIALIST_A);
    const user = userEvent.setup();
    await user.click(saveButton());
    await waitFor(() => expect(saves(stub)).toHaveLength(1));
    await user.click(screen.getByRole("button", { name: "Wind Farm" }));
    await act(async () => { reply.resolve(jsonResponse(SAVED(42), 201)); });
    const confirmation = await screen.findByText(/Saved as evaluation #42/);
    expect(confirmation).toHaveTextContent("Earlier inputs");
    expect(screen.getByRole("link", { name: "Open saved evaluation" })).toHaveAttribute("href", "/evaluate?snapshot=42");
    expect(screen.getByRole("heading", { name: "Solar Farm" })).toBeVisible();
    expect(screen.getByLabelText("Project name")).toHaveValue("Offshore Wind");
    const notice = screen.getByRole("status", { name: "Draft changes" });
    expect(notice).toHaveTextContent("project name, country, category, budget, CO₂ reduction, social impact, duration");
    await user.click(screen.getByRole("button", { name: "Monte Carlo" }));
    expect(notice).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Solar Energy" }));
    expect(screen.queryByRole("status", { name: "Draft changes" })).toBeNull();
    expect(confirmation).not.toHaveTextContent("Earlier inputs");
    expect(saves(stub)).toHaveLength(1);
    expect(callsOf(stub).filter(c => c.url === CALC_URL)).toHaveLength(0);
  });

  it("keeps a single field warning through a failed recalculation until a confirmed result", async () => {
    let count = 0;
    const stub = routeFetch([
      ["POST", CALC_URL, () => ++count === 2 ? jsonResponse({}, 422) : jsonResponse({ ...SCORED, saved: false })],
    ], () => jsonResponse({}));
    renderAs(SPECIALIST_A);
    const user = userEvent.setup();
    const calculate = screen.getByRole("button", { name: "Calculate" });
    await user.click(calculate);
    await screen.findByText("Medium risk");
    expect(screen.queryByRole("status", { name: "Draft changes" })).toBeNull();
    await user.type(screen.getByLabelText("Budget (USD)"), "0");
    const notice = screen.getByRole("status", { name: "Draft changes" });
    expect(notice).toHaveTextContent("Calculate again to apply changes to budget.");
    expect(notice).toHaveTextContent("print summary");
    expect(count).toBe(1);
    await user.click(calculate);
    expect(await screen.findByText(/Showing the previous assessment/)).toBeVisible();
    expect(notice).toBeVisible();
    await user.click(calculate);
    await waitFor(() => expect(screen.queryByRole("status", { name: "Draft changes" })).toBeNull());
    expect(screen.getByText("Medium risk")).toBeVisible();
    expect(count).toBe(3);
    expect(saves(stub)).toHaveLength(0);
  });
});

describe("printing a completed assessment", () => {
  const printedHtml = (mockWindow: { document: { write: ReturnType<typeof vi.fn> } }) =>
    mockWindow.document.write.mock.calls[0][0] as string;
  function printWindow() {
    const mockWindow = { document: { write: vi.fn(), close: vi.fn() }, print: vi.fn(), opener: null };
    const open = vi.spyOn(window, "open").mockReturnValue(mockWindow as unknown as Window);
    return { mockWindow, open };
  }

  beforeEach(() => vi.restoreAllMocks());

  it("keeps all entered digits in the calculation header and the print summary", async () => {
    const stub = serve(() => jsonResponse(SAVED(42), 201));
    const { mockWindow } = printWindow();
    renderAs(SPECIALIST_A);
    fireEvent.change(screen.getByLabelText("Budget (USD)"), { target: { value: "12345.6789" } });
    fireEvent.change(screen.getByLabelText("CO₂ Reduction (t/yr)"), { target: { value: "0.25" } });
    fireEvent.change(screen.getByLabelText("Social Impact (1–10)"), { target: { value: "7.875" } });
    await userEvent.click(saveButton());
    await screen.findByText(/Saved as evaluation #42/);
    await userEvent.click(screen.getByRole("button", { name: "Print summary" }));
    expect(saves(stub)).toHaveLength(1);
    expect(saves(stub)[0].body).toMatchObject({
      budget_usd: 12345.6789, co2_reduction_tons_per_year: 0.25, social_impact_score: 7.875,
    });
    expect(printedHtml(mockWindow)).toContain("12,345.6789");
    expect(printedHtml(mockWindow)).toContain("0.25 t/yr");
    expect(printedHtml(mockWindow)).toContain("7.875 / 10");
    expect(screen.getByText("$12,345.6789")).toBeVisible();
  });

  it("prints a confirmed saved assessment with its recorded identity", async () => {
    const stub = serve(() => jsonResponse(SAVED(42), 201));
    const { mockWindow, open } = printWindow();
    renderAs(SPECIALIST_A);
    await userEvent.click(saveButton());
    expect(await screen.findByText(/Saved as evaluation #42/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open saved evaluation" })).toHaveAttribute("href", "/evaluate?snapshot=42");
    const name = screen.getByLabelText("Project name");
    await userEvent.clear(name);
    await userEvent.type(name, "Changed name");
    await userEvent.click(screen.getByRole("button", { name: "Print summary" }));
    const html = printedHtml(mockWindow);
    expect(html).toContain("Saved evaluation #42");
    expect(html).toContain("History");
    expect(html).toContain("Download saved PDF");
    expect(html).not.toContain("Unsaved calculation");
    expect(html).toContain("Solar Farm");
    expect(html).not.toContain("Changed name");
    expect(open).toHaveBeenCalledTimes(1);
    expect(saves(stub)).toHaveLength(1);
    expect(callsOf(stub).filter(c => /report[./]pdf/.test(c.url))).toHaveLength(0);
  });

  it("prints a later calculation as unsaved without the previous ID", async () => {
    const stub = serve(() => jsonResponse(SAVED(42), 201));
    const { mockWindow } = printWindow();
    renderAs(SPECIALIST_A);
    await userEvent.click(saveButton());
    await screen.findByText(/Saved as evaluation #42/);
    await userEvent.click(screen.getByRole("button", { name: "Calculate" }));
    await waitFor(() => expect(screen.queryByText(/Saved as evaluation #42/)).not.toBeInTheDocument());
    await userEvent.click(screen.getByRole("button", { name: "Print summary" }));
    const html = printedHtml(mockWindow);
    expect(html).toContain("Unsaved calculation");
    expect(html).not.toContain("Download saved PDF");
    expect(html).not.toContain("Saved evaluation #42");
    expect(saves(stub)).toHaveLength(1);
    expect(callsOf(stub).filter(c => c.url === CALC_URL)).toHaveLength(1);
    expect(callsOf(stub).filter(c => /report[./]pdf/.test(c.url))).toHaveLength(0);
  });

  it("does not offer stale print identity after an unconfirmed repeat save", async () => {
    let attempts = 0;
    const stub = serve(() => ++attempts === 1 ? jsonResponse(SAVED(42), 201) : jsonResponse(SAVED(99), 200));
    renderAs(SPECIALIST_A);
    await userEvent.click(saveButton());
    await screen.findByText(/Saved as evaluation #42/);
    await userEvent.click(saveButton());
    await screen.findByRole("alert");
    expect(screen.queryByRole("button", { name: "Print summary" })).not.toBeInTheDocument();
    expect(screen.queryByText(/Saved as evaluation #42|#99/)).not.toBeInTheDocument();
    expect(saves(stub)).toHaveLength(2);
    expect(callsOf(stub).filter(c => /report[./]pdf/.test(c.url))).toHaveLength(0);
  });
});

describe("saved PDF download", () => {
  it.each([[206, "application/pdf"], [200, "text/html"]] as const)(
    "refuses an invalid PDF (%i %s), then retries without recalculating", async (status, type) => {
    const item = {id:42,name:"Persisted Solar",budget:250000,co2_reduction:120,
      social_impact:7,duration_months:24,total_score:61.5,environment_score:55.5,
      social_score:70.5,economic_score:58.5,success_probability:66.5,
      risk_level:"Medium",region:"Europe",created_at:"2026-10-29T10:00:00",
      recommendation:"Stored recommendation",lat:50,lon:10};
    let requests = 0;
    const stub=routeFetch([
      countryRoute,
      ["GET","/api/v1/history/42",()=>jsonResponse(item)],
      ["GET","/api/v1/history/42/report.pdf",()=> new Response("%PDF-1.4\npersisted\nstartxref\n9\n%%EOF\n", {
        status: ++requests === 1 ? status : 200,
        headers: { "Content-Type": requests === 1 ? type : "application/pdf" },
      })],
    ],()=>jsonResponse({}));
    const create=vi.fn(()=>"blob:saved-pdf"); const revoke=vi.fn();
    Object.defineProperty(URL,"createObjectURL",{configurable:true,value:create});
    Object.defineProperty(URL,"revokeObjectURL",{configurable:true,value:revoke});
    const click=vi.spyOn(HTMLAnchorElement.prototype,"click").mockImplementation(()=>{});
    seedSession(SPECIALIST_A,"tok-spec-a");
    renderWithQuery(<MemoryRouter initialEntries={["/evaluate?snapshot=42"]}><EvaluatePage /></MemoryRouter>);
    const download=await screen.findByRole("button",{name:"Download saved PDF"});
    await userEvent.click(download);
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not download the saved report. Please try again.");
    expect(create).not.toHaveBeenCalled(); expect(click).not.toHaveBeenCalled();
    expect(callsOf(stub).filter(c=>c.method==="GET"&&c.url.endsWith("/history/42/report.pdf"))).toHaveLength(1);
    await userEvent.click(download);
    await waitFor(()=>expect(click).toHaveBeenCalledTimes(1));
    expect(create).toHaveBeenCalledTimes(1); expect(revoke).toHaveBeenCalledWith("blob:saved-pdf");
    expect(callsOf(stub).filter(c=>c.method==="POST"&&c.url.includes("/evaluate"))).toHaveLength(0);
    expect(callsOf(stub).filter(c=>c.method==="GET"&&c.url.endsWith("/history/42/report.pdf"))).toHaveLength(2);
    click.mockRestore();
  });
});

describe("editing a project while the map country is being checked", () => {
  function fromMap(answer: () => Response | Promise<Response>) {
    const stub = serve(() => jsonResponse(SAVED(7), 201), [["GET", "/api/v1/countries", answer]]);
    seedSession(SPECIALIST_A, "local-test");
    renderWithQuery(<MemoryRouter initialEntries={["/evaluate?country=Germany"]}><EvaluatePage /></MemoryRouter>);
    fireEvent.change(screen.getByLabelText("Project name"), { target: { value: "Local edit" } });
    expect(saveButton()).toBeDisabled();
    expect(screen.getByRole("button", { name: "Calculate" })).toBeDisabled();
    return stub;
  }

  it.each([false, true])("waits for a stale selection to be checked before submitting (offline=%s)", async offline => {
    const pending = deferred<Response>();
    const stub = serve(() => jsonResponse(SAVED(7), 201), [["GET", "/api/v1/countries", () => pending.promise]]);
    seedSession(SPECIALIST_A, "local-test");
    const queryClient = createAppQueryClient();
    queryClient.setQueryData(["countries"], { Germany: "Europe" }, { updatedAt: Date.now() - 31_000 });
    try {
      if (offline) onlineManager.setOnline(false);
      renderWithQuery(<MemoryRouter initialEntries={["/evaluate?country=Germany"]}><EvaluatePage /></MemoryRouter>, { queryClient });
      fireEvent.change(screen.getByLabelText("Project name"), { target: { value: "Local edit" } });
      expect(saveButton()).toBeDisabled();
      expect(screen.getByRole("button", { name: "Calculate" })).toBeDisabled();
      expect(screen.getByText(offline ? /Reconnect to check the selected country/ : /Waiting for the list/)).toBeVisible();
      expect(screen.queryByRole("button", { name: /^Country Germany/ })).toBeNull();
      if (offline) await act(async () => onlineManager.setOnline(true));
      await waitFor(() => expect(callsOf(stub).filter(c => c.url === "/api/v1/countries")).toHaveLength(1));
      expect(saveButton()).toBeDisabled();
      pending.resolve(jsonResponse({ Sweden: "Europe" }));
      await screen.findByText(/does not match a single supported country/);
      expect(saveButton()).toBeDisabled();
      await userEvent.click(screen.getByRole("button", { name: /^Country Select country/ }));
      await userEvent.click(screen.getByText("Sweden"));
      expect(saveButton()).toBeEnabled();
      expect(screen.getByLabelText("Project name")).toHaveValue("Local edit");
      expect(callsOf(stub).filter(c => c.method === "POST")).toHaveLength(0);
    } finally {
      pending.resolve(jsonResponse({}));
      onlineManager.setOnline(true);
    }
  });

  it("keeps edits and requires a manual catalogue retry after a timeout", async () => {
    vi.useFakeTimers();
    const pending = deferred<Response>();
    let tries = 0;
    const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    try {
      const stub = fromMap(() => ++tries === 1 ? pending.promise : jsonResponse({ Germany: "Europe" }));
      await advance(10_050);
      expect(saveButton()).toBeDisabled();
      expect(screen.getByRole("button", { name: "Calculate" })).toBeDisabled();
      expect(screen.getByText(/timed out/)).toBeVisible();
      act(() => onlineManager.setOnline(false));
      act(() => onlineManager.setOnline(true));
      await advance(12_000);
      expect(tries).toBe(1);
      fireEvent.click(screen.getByRole("button", { name: "Retry countries" }));
      await advance(50);
      expect(screen.getByRole("button", { name: /^Country Germany/ })).toBeVisible();
      pending.resolve(jsonResponse({ Sweden: "Europe" }));
      await advance(50);
      expect(screen.getByLabelText("Project name")).toHaveValue("Local edit");
      expect(tries).toBe(2);
      expect(callsOf(stub).filter(c => c.method === "POST")).toHaveLength(0);
      fireEvent.click(saveButton());
      await advance(100);
      expect(saves(stub)).toHaveLength(1);
      expect(saves(stub)[0].body).toMatchObject({ project_name: "Local edit", country: "Germany", region: "Germany" });
    } finally {
      pending.resolve(jsonResponse({}));
      onlineManager.setOnline(true);
      vi.useRealTimers();
    }
  });

  it.each([false, true])("uses a late selection without losing edits (retry=%s)", async retry => {
    const pending = deferred<Response>();
    let tries = 0;
    const stub = fromMap(() => {
      tries++;
      return retry && tries === 1 ? jsonResponse({Germany:"Europe"}, 206) : pending.promise;
    });
    if (retry) {
      await userEvent.click(await screen.findByRole("button", { name: "Retry countries" }));
      expect(saveButton()).toBeDisabled();
    }
    pending.resolve(jsonResponse({Germany:"Europe", Sweden:"Europe"}));
    await screen.findByRole("button", {name:/^Country Germany/});
    expect(screen.getByLabelText("Project name")).toHaveValue("Local edit");
    expect(callsOf(stub).filter(c => c.method === "POST")).toHaveLength(0);
    await userEvent.click(saveButton());
    await screen.findByText(/Saved as evaluation #7/);
    expect(saves(stub)).toHaveLength(1);
    expect(saves(stub)[0].body).toMatchObject({project_name:"Local edit", country:"Germany", region:"Germany"});
    expect(tries).toBe(retry ? 2 : 1);
  });

  it("explains an unsupported country even after edits and accepts an explicit alternative", async () => {
    const pending = deferred<Response>();
    const stub = fromMap(() => pending.promise);
    pending.resolve(jsonResponse({Sweden:"Europe"}));
    await screen.findByText(/does not match a single supported country/);
    expect(saveButton()).toBeDisabled();
    await userEvent.click(screen.getByRole("button", {name:/^Country Select country/}));
    await userEvent.click(screen.getByText("Sweden"));
    expect(saveButton()).toBeEnabled();
    expect(screen.queryByText(/does not match a single supported country/)).toBeNull();
    expect(callsOf(stub).filter(c => c.method === "POST")).toHaveLength(0);
  });

  it("never overwrites a preset chosen before the catalogue response", async () => {
    const pending = deferred<Response>();
    fromMap(() => pending.promise);
    await userEvent.click(screen.getByRole("button", { name:"Solar Energy" }));
    await act(async () => { pending.resolve(jsonResponse({Germany:"Europe", Sweden:"Europe"})); });
    await userEvent.click(screen.getByRole("button", {name:/^Country Sweden/}));
    await screen.findByText("Germany");
    expect(screen.getByRole("button", {name:/^Country Sweden/})).toBeVisible();
    expect(screen.getByLabelText("Project name")).toHaveValue("Solar Farm");
  });
});
