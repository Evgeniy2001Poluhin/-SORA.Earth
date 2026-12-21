/**
 * WhatIf against the production path (#218).
 *
 * The mock-mode block in `WhatIf.test.tsx` covers the tornado rendering; the
 * payload block above it stubs `evaluateApi.whatIf` directly and is
 * mode-independent. Neither exercises the branch that runs on the deployed
 * site.
 *
 * The failure this guards is specific to a sensitivity view: a tornado drawn
 * from nothing still looks like an answer. `tornado` falls back to
 * `?? 0` per row, so the empty-state check below is what keeps a failed
 * request from rendering three bars all reading "no effect" as if measured.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { onlineManager } from "@tanstack/react-query";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("@/api/mock", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/mock")>();
  return { ...actual, isMock: false };
});

import { WhatIf } from "./WhatIf";
import { evaluateApi } from "@/api/endpoints/evaluate";
import { isMock } from "@/api/mock";
import { deferred, jsonResponse, renderWithQuery, routeFetch, stubChartLayout } from "@/test/utils";
import { callsOf, scoreLikeNumbersIn, stubJson, stubStatus, stubTransportError } from "@/test/http";

const FORM = {
  project_name: "Solar Farm",
  country: "Sweden",
  budget_usd: 150000,
  co2_reduction_tons_per_year: 120,
  social_impact_score: 8,
  project_duration_months: 24,
};

/** A variation as /what-if answers it: `new_value` is what the server applied
 *  to the field it varied, and `score_change` is that change's effect. */
const variation = (newValue: number, change: number) => ({
  new_value: newValue,
  new_score: 50 + change,
  score_change: change,
  new_probability: 0.5,
  prob_change: 0,
});

/** Applied to FORM the way the server applies it: budget +20% is +30,000,
 *  CO2 is +20 tonnes a year (not a percentage), and social 8 is raised by 2
 *  to 10. Score changes no canned run produces, ordered so the tornado's sort
 *  is observable: CO2 must come first. */
const SERVER_WHATIF = {
  base: { total_score: 50 },
  variations: {
    budget: variation(180000, 1.5),
    co2_reduction: variation(140, 9.25),
    social_impact: variation(10, -3.75),
  },
};

/** A /evaluate answer carrying only the score the sweep and baseline read. */
const scored = (total: number) =>
  ({ total_score: total }) as unknown as Awaited<ReturnType<typeof evaluateApi.evaluate>>;

describe("the guard on these tests", () => {
  it("really is in production mode", () => {
    expect(isMock).toBe(false);
  });
});

describe("WhatIf on the production path", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    stubChartLayout();
  });

  it("asks the what-if endpoint rather than answering from canned data", async () => {
    const fetchStub = stubJson(SERVER_WHATIF);

    await evaluateApi.whatIf({ budget: 150000, co2_reduction: 120, social_impact: 8 });

    const [call] = callsOf(fetchStub);
    expect(call.url).toBe("/api/v1/what-if");
    expect(call.method).toBe("POST");
  });

  it.each(["Wind Energy", null])("uses the last calculated category %s in the tornado and every sweep point", async (category) => {
    const fetchStub = stubJson({ ...SERVER_WHATIF, total_score: 50 });
    renderWithQuery(<WhatIf form={{ ...FORM, category: "Solar Energy" }} lastRun={{ ...FORM, category }} />);

    await waitFor(() => {
      const request = callsOf(fetchStub).find(call => call.url === "/api/v1/what-if");
      expect(request?.body).toMatchObject({ category });
    }, { timeout: 3000 });

    await userEvent.click(screen.getByRole("button", { name: /run sweep/i }));
    await waitFor(() => {
      const points = callsOf(fetchStub).filter(call => call.url === "/api/v1/evaluate");
      expect(points).toHaveLength(12);
      for (const point of points) {
        expect(point.body).toMatchObject({ category });
      }
    });
  });

  it("returns the server's variations, unaltered", async () => {
    stubJson(SERVER_WHATIF);

    const data = await evaluateApi.whatIf({ budget: 150000, co2_reduction: 120, social_impact: 8 });

    expect(data.variations.co2_reduction.score_change).toBe(9.25);
    expect(data.variations.social_impact.score_change).toBe(-3.75);
  });

  it("renders a tornado ordered by the server's magnitudes", async () => {
    stubJson(SERVER_WHATIF);

    const { container } = renderWithQuery(<WhatIf form={FORM} lastRun={FORM} />);

    await waitFor(() => expect(screen.getByText("CO2 +20 t/yr")).toBeInTheDocument(), {
      timeout: 3000,
    });
    // Ordering is by |score_change|, so CO2 (9.25) precedes Social (3.75)
    // precedes Budget (1.5). Each label is the change the server applied.
    const labels = Array.from(container.querySelectorAll(".wi-lbl")).map((n) => n.textContent);
    expect(labels).toEqual(["CO2 +20 t/yr", "Social +2", "Budget +$30,000"]);
    expect(container.querySelectorAll(".wi-bar.pos")).toHaveLength(2);
    expect(container.querySelectorAll(".wi-bar.neg")).toHaveLength(1);
  });

  it("labels each row with the change the server applied, not a fixed description", async () => {
    // Social 4 raised by 2 to 6. A label written in advance said "Social +1",
    // which is what the code once said, not what was sent or returned.
    const social4 = { ...FORM, social_impact_score: 4 };
    stubJson({ base: { total_score: 50 }, variations: { social_impact: variation(6, 2.5) } });

    const { container } = renderWithQuery(<WhatIf form={social4} lastRun={social4} />);

    await waitFor(() => expect(container.querySelectorAll(".wi-row")).toHaveLength(1), {
      timeout: 3000,
    });
    expect(screen.getByText("Social +2")).toBeInTheDocument();
    expect(screen.queryByText("Social +1")).not.toBeInTheDocument();
  });

  it("a score clamped at the top of the scale is labelled with the clamped change", async () => {
    // Social 9 cannot rise by 2: the server clamps it to 10, so the change it
    // applied is +1. The label follows the response, so it says +1 here.
    const social9 = { ...FORM, social_impact_score: 9 };
    stubJson({ base: { total_score: 50 }, variations: { social_impact: variation(10, 0.5) } });

    const { container } = renderWithQuery(<WhatIf form={social9} lastRun={social9} />);

    await waitFor(() => expect(container.querySelectorAll(".wi-row")).toHaveLength(1), {
      timeout: 3000,
    });
    expect(screen.getByText("Social +1")).toBeInTheDocument();
  });

  it.each([
    [24, 18, -1.5, "Duration -6 mo", "-1.50"],
    [2, 1, 0.2, "Duration -1 mo", "+0.20"],
    [1, 1, 0, "Duration 0 mo", "+0.00"],
  ] as const)("shows the applied change from %i months", async (duration, next, delta, label, value) => {
    const stub = stubJson({ base: { total_score: 50 }, variations: {
      duration_months: variation(next, delta),
    } });
    renderWithQuery(<WhatIf form={FORM} lastRun={{ ...FORM, project_duration_months: duration, total_score: 50 }} />);
    await waitFor(() => expect(screen.queryByText(/Calculating sensitivity/)).not.toBeInTheDocument());
    expect(callsOf(stub)[0].body).toMatchObject({ duration_months: duration });
    expect(screen.getByText(label)).toBeVisible();
    expect(screen.getByText(value)).toBeVisible();
  });

  it("distinguishes tiny changes at the input limits from no change", async () => {
    const nearLimits = { ...FORM, budget_usd: 99_999_999_999.999, social_impact_score: 9.9999,
      co2_reduction_tons_per_year: 9_999.9999 };
    stubJson({ base: { total_score: 50 }, variations: {
      budget: variation(100_000_000_000, 0),
      social_impact: variation(10, 0),
      co2_reduction: variation(10_000, 0),
    } });
    renderWithQuery(<WhatIf form={nearLimits} lastRun={nearLimits} />);
    expect(await screen.findByText("Social increase <0.001")).toBeVisible();
    expect(screen.getByText("CO2 increase <0.001 t/yr")).toBeVisible();
    expect(screen.getByText("Budget increase <$0.01")).toBeVisible();
    expect(screen.getAllByText("+0.00")).toHaveLength(3);
  });

  it("shows a fractional increase at the CO2 limit", async () => {
    const nearLimit = { ...FORM, co2_reduction_tons_per_year: 9999.8 };
    stubJson({ base: { total_score: 50 }, variations: { co2_reduction: variation(10000, 0.1) } });

    renderWithQuery(<WhatIf form={nearLimit} lastRun={nearLimit} />);

    expect(await screen.findByText("CO2 +0.2 t/yr")).toBeInTheDocument();
  });

  it("a 500 rejects instead of returning a sensitivity", async () => {
    stubStatus(500);
    await expect(
      evaluateApi.whatIf({ budget: 1, co2_reduction: 1, social_impact: 1 }),
    ).rejects.toThrow(/500/);
  });

  it("a dropped connection rejects instead of returning a sensitivity", async () => {
    stubTransportError();
    await expect(
      evaluateApi.whatIf({ budget: 1, co2_reduction: 1, social_impact: 1 }),
    ).rejects.toThrow();
  });

  it("the rejection carries no number a caller could render", async () => {
    stubStatus(502);

    const error = await evaluateApi
      .whatIf({ budget: 1, co2_reduction: 1, social_impact: 1 })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(Error);
    expect(scoreLikeNumbersIn({ ...(error as Error) })).toEqual([]);
  });

  it("an empty variations map draws no bars rather than three reading +0.00", async () => {
    // #236. `if(!v) return []` guarded `undefined`; `{variations:{}}` is
    // truthy and each row fell back to `?? 0`, so the page drew three bars
    // claiming every parameter changes the score by exactly zero — a
    // sensitivity result nobody computed, presented as one.
    stubJson({ base: { total_score: 50 }, variations: {} });

    const { container } = renderWithQuery(<WhatIf form={FORM} lastRun={FORM} />);

    expect(await screen.findByRole("alert")).toHaveTextContent("No sensitivity results were returned.");
    expect(container.querySelectorAll(".wi-row")).toHaveLength(0);
    expect(container.textContent ?? "").not.toContain("+0.00");
  });

  it("a partial variations map draws only the rows the server answered", async () => {
    // Dropping the unanswered rows rather than zero-filling them: the two
    // the server did compute are real and must still be shown.
    stubJson({
      base: { total_score: 50 },
      variations: {
        co2_reduction: variation(140, 4.5),
        budget: variation(180000, -1.25),
      },
    });

    const { container } = renderWithQuery(<WhatIf form={FORM} lastRun={FORM} />);

    await waitFor(() => expect(container.querySelectorAll(".wi-row")).toHaveLength(2), {
      timeout: 3000,
    });
    // Only the two answered rows are labelled; the sweep's "Social (1-10)" tab
    // is a control, not a tornado row, so the labels are read from .wi-lbl.
    const labels = Array.from(container.querySelectorAll(".wi-lbl")).map((n) => n.textContent);
    expect(labels).toEqual(["CO2 +20 t/yr", "Budget +$30,000"]);
  });

  it("discards offline sensitivity after the debounce even if the page closes before reconnect", async () => {
    const fetch = stubJson(SERVER_WHATIF);
    const { queryClient, rerender } = renderWithQuery(<WhatIf form={FORM} lastRun={FORM} />);
    try {
      onlineManager.setOnline(false);
      await waitFor(() => expect(queryClient.isMutating() > 0 || !!screen.queryByRole("alert")).toBe(true));
      rerender(<p>Left sensitivity</p>);
    } finally {
      await act(async () => { onlineManager.setOnline(true); });
    }
    await waitFor(() => expect(queryClient.isMutating()).toBe(0));
    expect(fetch).not.toHaveBeenCalled();
  });

  it("lets a user retry offline sensitivity with the last submitted values", async () => {
    const fetch = stubJson(SERVER_WHATIF);
    try {
      onlineManager.setOnline(false);
      renderWithQuery(<WhatIf form={{ ...FORM, budget_usd: 250000 }} lastRun={FORM} />);
      expect(await screen.findByRole("alert")).toHaveTextContent("Sensitivity calculation failed.");
    } finally {
      await act(async () => { onlineManager.setOnline(true); });
    }
    expect(fetch).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Retry sensitivity" }));
    expect(await screen.findByText("CO2 +20 t/yr")).toBeVisible();
    expect(callsOf(fetch)).toHaveLength(1);
    expect(callsOf(fetch)[0].body).toMatchObject({ budget: 150000 });
  });

  it.each(["headers", "body", "unmount"])("stops a stalled sensitivity request at %s", async stage => {
    vi.useFakeTimers();
    const headers = deferred<Response>();
    const json = deferred<unknown>();
    let pendingSignal: AbortSignal | undefined;
    let attempts = 0;
    const fetch = routeFetch([["POST", "/api/v1/what-if", ({ init }) => {
      if (++attempts > 1) return jsonResponse(SERVER_WHATIF);
      pendingSignal = init.signal ?? undefined;
      if (stage !== "body") return headers.promise;
      const response = jsonResponse({});
      vi.spyOn(response, "json").mockReturnValue(json.promise);
      return response;
    }]]);
    const { unmount } = renderWithQuery(<WhatIf form={FORM} lastRun={FORM} />);
    const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    try {
      await advance(500);
      expect(pendingSignal?.aborted).toBe(false);
      if (stage === "unmount") {
        unmount();
        expect(pendingSignal?.aborted).toBe(true);
        return;
      }
      await advance(10_000);
      expect(pendingSignal?.aborted).toBe(true);
      expect(screen.getByRole("alert")).toHaveTextContent("Sensitivity timed out");
      await advance(30_000);
      expect(attempts).toBe(1);
      act(() => screen.getByRole("button", { name: "Retry sensitivity" }).click());
      await advance(50);
      expect(screen.getByText("CO2 +20 t/yr")).toBeInTheDocument();
      headers.resolve(jsonResponse({}));
      json.resolve({});
      await advance(10_050);
      expect(screen.getByText("CO2 +20 t/yr")).toBeInTheDocument();
      expect(screen.queryByRole("alert")).toBeNull();
      const requests = callsOf(fetch);
      expect(requests).toHaveLength(2);
      expect(requests[1].body).toEqual(requests[0].body);
    } finally {
      unmount();
      headers.resolve(jsonResponse({}));
      json.resolve({});
      vi.useRealTimers();
    }
  });

  it("identifies a failed sensitivity request and retries the same submitted inputs", async () => {
    let calls = 0;
    const fetchStub = routeFetch([
      ["POST", "/api/v1/what-if", () => ++calls === 1 ? jsonResponse({}, 503) : jsonResponse(SERVER_WHATIF)],
    ]);
    const { container } = renderWithQuery(
      <WhatIf form={{ ...FORM, budget_usd: 250000 }} lastRun={FORM} />,
    );

    expect(screen.getByRole("status")).toHaveTextContent("Calculating sensitivity");
    expect(await screen.findByRole("alert")).toHaveTextContent("Sensitivity calculation failed.");
    expect(container.querySelectorAll(".wi-row")).toHaveLength(0);
    await userEvent.click(screen.getByRole("button", { name: "Retry sensitivity" }));

    expect(await screen.findByText("CO2 +20 t/yr")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    const requests = callsOf(fetchStub);
    expect(requests.map(call => call.url)).toEqual(["/api/v1/what-if", "/api/v1/what-if"]);
    expect(requests[0].body).toMatchObject({ budget: 150000 });
    expect(requests[1].body).toEqual(requests[0].body);
  });

  it("withholds a differing baseline until sensitivity matches the completed assessment", async () => {
    let calls = 0;
    const fetch = routeFetch([
      ["POST", "/api/v1/what-if", () =>
        jsonResponse({ ...SERVER_WHATIF, base: { total_score: ++calls === 1 ? 71.5 : 50 } })],
    ]);
    const { container } = renderWithQuery(
      <WhatIf form={{ ...FORM, budget_usd: 250000 }} lastRun={{ ...FORM, total_score: 50 }} />,
    );
    const user = userEvent.setup();

    expect(await screen.findByText("Sensitivity returned a different ESG baseline. Retry or calculate the project again.")).toHaveAttribute("role", "alert");
    expect(container.querySelectorAll(".wi-row")).toHaveLength(0);

    await user.click(screen.getByRole("button", { name: "Retry sensitivity" }));

    expect(await screen.findByText("CO2 +20 t/yr")).toBeVisible();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    const requests = callsOf(fetch).filter(call => call.url === "/api/v1/what-if");
    expect(requests).toHaveLength(2);
    expect(requests[0].body).toMatchObject({ budget: 150000 });
    expect(requests[1].body).toEqual(requests[0].body);
  });

  it.each([undefined, null, "50", -1, 100.001])("rejects an unusable comparison baseline %s", async total_score => {
    stubJson({ ...SERVER_WHATIF, base: { total_score } });
    const { container } = renderWithQuery(<WhatIf form={FORM} lastRun={{ ...FORM, total_score: 50 }} />);
    await waitFor(() => expect(screen.queryByText(/Calculating sensitivity/)).not.toBeInTheDocument());
    expect(container.querySelectorAll(".wi-row")).toHaveLength(0);
    expect(screen.getByRole("alert")).toHaveTextContent(/valid ESG baseline/);
    expect(screen.getByRole("button", { name: "Retry sensitivity" })).toBeVisible();
  });

  it("keeps the verified zero and retries only on request if other effects are inconsistent", async () => {
    let calls = 0;
    const fetch = routeFetch([
      ["POST", "/api/v1/what-if", () => jsonResponse(++calls === 1 ? {
        base: { total_score: 50 },
        variations: {
          budget: { ...variation(180000, 1.5), new_score: 48.5 },
          co2_reduction: { ...variation(140, 50), new_score: 100.001 },
          social_impact: variation(10, 0),
        },
      } : SERVER_WHATIF)],
    ]);
    const { container } = renderWithQuery(
      <WhatIf form={{ ...FORM, budget_usd: 250000 }} lastRun={{ ...FORM, total_score: 50 }} />,
    );
    expect(await screen.findByText("Social +2")).toBeVisible();
    expect(container.querySelectorAll(".wi-row")).toHaveLength(1);
    expect(screen.getByText("+0.00")).toBeVisible();
    expect(container.querySelector(".wi-bar")).toHaveClass("neutral");
    expect(container.querySelector(".wi-bar")).toHaveStyle({ width: "0%" });
    expect(screen.getByRole("alert")).toHaveTextContent(/could not be verified/);
    expect(callsOf(fetch)).toHaveLength(1);
    await userEvent.click(screen.getByRole("button", { name: "Retry sensitivity" }));
    expect(await screen.findByText("CO2 +20 t/yr")).toBeVisible();
    expect(container.querySelectorAll(".wi-row")).toHaveLength(3);
    expect(screen.queryByRole("alert")).toBeNull();
    const requests = callsOf(fetch);
    expect(requests).toHaveLength(2);
    expect(requests[0].body).toMatchObject({ budget: 150000 });
    expect(requests[1].body).toEqual(requests[0].body);
  });

  it("accepts fractional score changes despite floating point subtraction and rejects missing scores", async () => {
    stubJson({ base: { total_score: 50.1 }, variations: {
      budget: { ...variation(180000, 0.2), new_score: 50.3 },
      co2_reduction: { new_value: 140, score_change: 2 },
      social_impact: { ...variation(10, 0.3), new_score: 50.39 },
    } });
    const { container } = renderWithQuery(<WhatIf form={FORM} lastRun={{ ...FORM, total_score: 50.1 }} />);
    expect(await screen.findByText("+0.20")).toBeVisible();
    expect(container.querySelectorAll(".wi-row")).toHaveLength(1);
    expect(screen.getByRole("alert")).toHaveTextContent(/could not be verified/);
  });

  it.each([
    { budget_usd: 999 }, { co2_reduction_tons_per_year: -1 }, { social_impact_score: 11 },
    { project_duration_months: 1.5 }, { project_duration_months: undefined },
  ])("holds both sensitivity requests for incomplete or invalid metrics %j", async invalid => {
    const fetch = stubJson(SERVER_WHATIF);
    renderWithQuery(<WhatIf form={{ ...FORM, ...invalid }} lastRun={null} />);
    expect(screen.getByRole("button", { name: "Run sweep" })).toBeDisabled();
    expect(screen.getByText(/duration/i)).toBeVisible();
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 450)); });
    expect(callsOf(fetch)).toHaveLength(0);
  });

  it("keeps a valid effect but hides impossible inputs and score changes with no input change", async () => {
    stubJson({ base: { total_score: 50 }, variations: {
      budget: variation(180000, 1.5),
      co2_reduction: variation(120, 4),
      duration_months: variation(12.5, 2),
      social_impact: variation(11, 0.3),
    } });
    const { container } = renderWithQuery(<WhatIf form={FORM} lastRun={FORM} />);
    expect(await screen.findByText("Budget +$30,000")).toBeVisible();
    expect(container.querySelectorAll(".wi-row")).toHaveLength(1);
    expect(screen.getByRole("alert")).toHaveTextContent(/could not be verified/);
  });

  it("asks for the missing inputs before making a sensitivity request", () => {
    const fetchStub = stubJson({});
    renderWithQuery(<WhatIf form={{ ...FORM, country: "" }} lastRun={null} />);
    expect(screen.getByText("Check the country, budget, CO₂ reduction, social impact and duration before comparing scenarios.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry sensitivity" })).not.toBeInTheDocument();
    expect(callsOf(fetchStub)).toHaveLength(0);
  });
});

describe("the baseline dot on the production path", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    stubChartLayout();
  });

  /** Runs the live sweep and waits for its line to be drawn. */
  async function runSweep(container: HTMLElement) {
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Run sweep" }));
    await waitFor(() => expect(container.querySelector(".recharts-line")).not.toBeNull(), {
      timeout: 3000,
    });
  }

  it("keeps the annual CO2 unit on every horizontal tick", async () => {
    vi.spyOn(evaluateApi, "evaluate").mockResolvedValue(scored(60));
    stubJson(SERVER_WHATIF);
    const { container } = renderWithQuery(<WhatIf form={FORM} lastRun={FORM} />);
    await userEvent.click(screen.getByRole("button", { name: "CO2 (t/yr)" }));
    await runSweep(container);
    // The test layout gives every text measurement the full chart width,
    // so Recharts may only draw the last tick and split it into tspans.
    await waitFor(() => {
      const ticks = container.querySelectorAll(".recharts-xAxis-tick-labels .recharts-cartesian-axis-tick-value");
      const labels = Array.from(ticks, tick => tick.textContent?.replace(/\s/g, ""));
      expect(labels).toContain("800t/yr");
      labels.forEach(label => expect(label).toMatch(/^[\d.]+t\/yr$/));
    });
  });

  it("does not round a sweep score up to a threshold or a perfect score", async () => {
    const scores = [39.999, 74.995, 99.999, 0, 100, 61.125];
    vi.spyOn(evaluateApi, "evaluate").mockImplementation(async () => scored(scores.shift() ?? 60));
    stubJson(SERVER_WHATIF);
    const { container } = renderWithQuery(<WhatIf form={FORM}
      lastRun={{ ...FORM, budget_usd: 49_999.999, total_score: 74.999 }} />);
    await runSweep(container);
    expect(screen.getByText(/\$49,999.999 is outside the sweep range. ESG 74.999\/100/)).toBeVisible();
    await userEvent.click(screen.getByText("View 12 values"));
    const cells = within(screen.getByRole("table", { name: "Sweep results" })).getAllByRole("cell");
    expect(cells.slice(0, 6).map(cell => cell.textContent)).toEqual(["39.999", "74.995", "99.999", "0", "100", "61.13"]);
  });

  it("shows coverage and breaks the curve at unavailable sweep points", async () => {
    let point = 0;
    const fetchStub = routeFetch([
      ["POST", "/api/v1/what-if", () => jsonResponse(SERVER_WHATIF)],
      ["POST", "/api/v1/evaluate", () => {
        point += 1;
        if (point === 5) return jsonResponse({}, 503);
        if (point === 6) return jsonResponse({});
        return jsonResponse({ total_score: point === 1 ? 0 : 50 + point });
      }],
    ]);

    const { container } = renderWithQuery(<WhatIf form={FORM} lastRun={FORM} />);
    await runSweep(container);

    await waitFor(() => {
      const curve = container.querySelector(".recharts-line-curve")?.getAttribute("d");
      expect(curve?.match(/M/g)).toHaveLength(2);
      expect(container.querySelectorAll(".recharts-line-dot")).toHaveLength(10);
    }, { timeout: 3000 });
    expect(screen.getByText("10 of 12 points scored. Gaps mark unavailable scores.")).toBeInTheDocument();
    expect(callsOf(fetchStub).filter(call => call.url === "/api/v1/evaluate")).toHaveLength(12);
    await userEvent.click(screen.getByText("View 12 values"));
    const rows = within(screen.getByRole("table", { name: "Sweep results" })).getAllByRole("row");
    expect(within(rows[1]).getByRole("cell")).toHaveTextContent(/^0$/);
    expect(rows[2]).toHaveTextContent("$90,909.09");
    expect(rows[5]).toHaveTextContent("Unavailable");
    expect(rows[6]).toHaveTextContent("Unavailable");
  });

  it.each([
    ["CO2 (t/yr)", "118.18 t/yr", "Social (1-10)"],
    ["Social (1-10)", "1.82/10", "Budget (USD)"],
  ])("labels %s concisely and exposes the measured scores without hovering", async (label, point, next) => {
    const evaluate = vi.spyOn(evaluateApi, "evaluate").mockResolvedValue(scored(61.125));
    stubJson(SERVER_WHATIF);
    const { container } = renderWithQuery(<WhatIf form={FORM} lastRun={FORM} />);
    await userEvent.click(screen.getByRole("button", { name: label }));
    await runSweep(container);
    expect(evaluate).toHaveBeenCalledTimes(12);
    expect(container.querySelector(".recharts-surface")).toHaveAttribute("width", "800");
    expect(container.querySelector(".recharts-surface")).toHaveAttribute("height", "260");
    expect(container.querySelector(".recharts-wrapper")?.textContent).not.toMatch(/\.\d{6}/);
    await userEvent.click(screen.getByText("View 12 values"));
    const rows = within(screen.getByRole("table", { name: "Sweep results" })).getAllByRole("row");
    expect(rows).toHaveLength(13);
    expect(rows[2]).toHaveTextContent(point);
    expect(rows[2]).toHaveTextContent("61.13");
    await userEvent.click(screen.getByRole("button", { name: next }));
    expect(screen.queryByText("View 12 values")).not.toBeInTheDocument();
    expect(container.querySelector(".recharts-wrapper")).toBeNull();
  });

  it("explains an off-chart project without moving its marker to the edge", async () => {
    vi.spyOn(evaluateApi, "evaluate").mockResolvedValue(scored(51));
    stubJson(SERVER_WHATIF);
    const { container } = renderWithQuery(<WhatIf form={FORM}
      lastRun={{ ...FORM, budget_usd: 850000, total_score: 59 }} />);
    await runSweep(container);
    expect(screen.getByText(/\$850,000 is outside the sweep range/)).toBeVisible();
    expect(container.querySelector(".recharts-reference-dot")).toBeNull();
  });

  it("breaks the sweep at out-of-range scores and keeps both valid boundaries", async () => {
    const scores = [0, 10, 20, -0.01, 40, 50, 60, 100.01, 70, 80, 90, 100];
    let point = 0;
    const evaluate = vi.spyOn(evaluateApi, "evaluate").mockImplementation(async () => scored(scores[point++]));
    stubJson(SERVER_WHATIF);
    const { container } = renderWithQuery(<WhatIf form={FORM} lastRun={FORM} />);
    await runSweep(container);

    expect(evaluate).toHaveBeenCalledTimes(12);
    expect(screen.getByText("10 of 12 points scored. Gaps mark unavailable scores.")).toBeVisible();
    await waitFor(() => {
      const curve = container.querySelector(".recharts-line-curve")?.getAttribute("d");
      expect(curve?.match(/M/g)).toHaveLength(3);
      expect(container.querySelectorAll(".recharts-line-dot")).toHaveLength(10);
    }, { timeout: 3000 });
  });

  it("does not draw a sweep if every score is out of range", async () => {
    const evaluate = vi.spyOn(evaluateApi, "evaluate").mockResolvedValue(scored(100.001));
    stubJson(SERVER_WHATIF);
    const { container } = renderWithQuery(<WhatIf form={FORM} lastRun={FORM} />);
    await userEvent.click(screen.getByRole("button", { name: "Run sweep" }));
    expect(await screen.findByText("No valid scores were returned for this sweep.")).toHaveAttribute("role", "alert");
    expect(evaluate).toHaveBeenCalledTimes(12);
    expect(container.querySelector(".recharts-line")).toBeNull();
  });

  it("draws no baseline dot when no run has been scored, rather than one at 50", async () => {
    // The old fallback was `base?.total_score ?? 50`: a dot at 50 presented as
    // the baseline score, with no evaluation behind it.
    vi.spyOn(evaluateApi, "evaluate").mockResolvedValue(scored(60));
    stubJson(SERVER_WHATIF);

    const { container } = renderWithQuery(<WhatIf form={FORM} lastRun={null} />);
    await runSweep(container);

    expect(container.querySelector(".recharts-reference-dot")).toBeNull();
  });

  it("draws the baseline dot when the base run carries its own score", async () => {
    // A real value still renders: the dot is there when the score is.
    vi.spyOn(evaluateApi, "evaluate").mockResolvedValue(scored(60));
    stubJson(SERVER_WHATIF);

    const { container } = renderWithQuery(<WhatIf form={FORM} lastRun={{ ...FORM, total_score: 71 }} />);
    await runSweep(container);

    const dot = container.querySelector(".recharts-reference-dot circle");
    expect(dot).not.toBeNull();
    // Placed by its score, not at a constant: the sweep is scored at 60 and the
    // baseline at 71, so the dot must sit higher on the chart (smaller cy).
    const sweepCy = Number(container.querySelector(".recharts-line-dot")?.getAttribute("cy"));
    expect(Number(dot?.getAttribute("cy"))).toBeLessThan(sweepCy);
  });
});
