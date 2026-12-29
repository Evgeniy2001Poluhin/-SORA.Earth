/**
 * A saved evaluation opened from History (/evaluate?snapshot=ID).
 *
 * It used to be one fetch with `.catch(() => {})`: a 401, a 404 or a 503 left
 * the Solar Farm preset in the form, looking like the saved record. A null
 * column reached `.toLocaleString` and the stored region was put into the
 * country field. Now each failure says what it is, the record is shown as
 * stored without recalculating, and a late answer for a previous account never
 * reaches the next one.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { onlineManager } from "@tanstack/react-query";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";

vi.mock("@/api/mock", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/mock")>();
  return { ...actual, isMock: false };
});
vi.mock("@/components/ModelBadge", () => ({ ModelBadge: () => null }));
vi.mock("@/app/OnboardingTour", () => ({ default: () => null }));

import { EvaluatePage } from "./EvaluatePage";
import { App } from "@/app/App";
import { useAuth } from "@/store/auth";
import { callsOf } from "@/test/http";
import {
  ADMIN, SPECIALIST_A, deferred, jsonResponse, renderApp, renderWithQuery, routeFetch, seedSession,
} from "@/test/utils";

vi.setConfig({ testTimeout: 15_000 });

const ROW = {
  id: 7, name: "Peat restoration", budget: 250000, co2_reduction: 410, social_impact: 6,
  duration_months: 30, total_score: 64.2, environment_score: 70.1, social_score: 58.3,
  economic_score: 61.9, success_probability: 57.5, recommendation: null, risk_level: "MED",
  region: "Europe", lat: 50, lon: 10, created_at: "2026-10-20T08:00:00Z",
};
const NULL_ROW = Object.fromEntries(Object.keys(ROW).map((k) => [k, k === "id" ? 7 : null]));
const PROVENANCE = {
  schema_version: 1,
  methodology: {
    id: "sora-esg-project-v1",
    calculation_kind: "project_formula_with_experimental_model",
    weights: { environment: 0.4, social: 0.3, economic: 0.3 },
  },
  location: { country: "Germany", region: "Europe" },
  inputs: [
    { name: "budget", value: 250000, unit: "USD" },
    { name: "duration_months", value: 30, unit: "months" },
  ],
  calculation_values: [
    { name: "co2_per_capita", value: 6.9, unit: "tCO2e/person/year", source: "World Bank", period: 2024, series: "EN.GHG.CO2.PC.CE.AR5", retrieved_at: "2026-09-29" },
  ],
  model: { status: "confirmed", identity: "seed:20261114", role: "experimental success probability" },
  response_context: { used_in_score: false as const, values: { indicators: { gdp_per_capita: 56000 } } },
};

const renderAt = (path: string) =>
  renderWithQuery(<MemoryRouter initialEntries={[path]}><EvaluatePage /></MemoryRouter>);
const card = () => screen.getByRole("region", { name: "Saved evaluation" });

beforeEach(() => {
  vi.restoreAllMocks();
  seedSession(SPECIALIST_A, "tok-a");
});

describe("stored risk evidence", () => {
  it.each([true, false, undefined])("shows a verified warning only for a flagged record (%s)", async conflict => {
    const fetches = routeFetch([
      ["GET", "/api/v1/history/7", () => jsonResponse({ ...ROW, risk_advice_conflict: conflict })],
    ], () => jsonResponse({}));
    renderAt("/evaluate?snapshot=7");
    expect(await within(card()).findByText("MED")).toBeVisible();
    if (conflict) {
      expect(within(card()).getByRole("alert")).toHaveTextContent("Stored risk and recommendation disagree");
    } else {
      expect(within(card()).queryByText(/Stored risk and recommendation disagree/)).toBeNull();
    }
    expect(within(card()).getByRole("button", { name: "Download saved PDF" })).toBeEnabled();
    expect(callsOf(fetches).filter(call => call.method === "POST")).toHaveLength(0);
  });
});

describe("a saved evaluation requires a complete response", () => {
  it.each(["headers", "body"])("bounds saved record %s without offering actions on an unverified row", async stage => {
    vi.useFakeTimers();
    const headers = deferred<Response>();
    const json = deferred<unknown>();
    const reads: RequestInit[] = [];
    const fetches = routeFetch([
      ["GET", "/api/v1/history/7", ({ init }) => {
        if (reads.push(init) > 1) return jsonResponse(ROW);
        if (stage === "headers") return headers.promise;
        const stalled = jsonResponse({});
        vi.spyOn(stalled, "json").mockReturnValue(json.promise);
        return stalled;
      }],
    ], () => jsonResponse({}));
    const view = renderAt("/evaluate?snapshot=7");
    const saved = within(card());
    const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    try {
      await advance(9_999);
      expect(saved.getByText(/Loading the saved evaluation/)).toBeVisible();
      expect(reads[0].signal?.aborted).toBe(false);
      await advance(51);
      expect(saved.getByRole("alert")).toHaveTextContent("Loading the saved evaluation timed out.");
      expect(reads[0].signal?.aborted).toBe(true);
      expect(saved.queryByRole("button", { name: /PDF|inputs|variant/i })).toBeNull();
      await advance(20_000);
      expect(reads).toHaveLength(1);
      act(() => saved.getByRole("button", { name: "Retry saved evaluation" }).click());
      await advance(100);
      expect(saved.getByText(ROW.name)).toBeVisible();
      const stale = { ...ROW, name: "Stale record" };
      headers.resolve(jsonResponse(stale));
      json.resolve(stale);
      await advance(100);
      expect(card()).not.toHaveTextContent("Stale record");
      for (const name of ["Download saved PDF", "Create linked variant", "Use these inputs in the form"]) {
        expect(saved.getByRole("button", { name })).toBeEnabled();
      }
      expect(reads).toHaveLength(2);
      expect(callsOf(fetches).filter(call => call.method === "POST")).toHaveLength(0);
    } finally {
      view.unmount();
      headers.resolve(jsonResponse({}));
      json.resolve({});
      vi.useRealTimers();
    }
  });

  it.each([202, 206, 204, 200])("blocks reuse, linked variants and PDF until a complete retry (%i)", async status => {
    let calls = 0;
    const fetches = routeFetch([
      ["GET", "/api/v1/history/7", () => ++calls === 1
        ? new Response(status === 204 ? null : JSON.stringify(ROW), {
          status, headers: status === 200 ? { "Content-Range": "bytes 0-200/300" } : {},
        })
        : jsonResponse(ROW)],
    ], () => jsonResponse({}));
    renderAt("/evaluate?snapshot=7");
    const saved = within(card());
    await waitFor(() => expect(saved.queryByText(/Loading the saved evaluation/)).toBeNull());
    expect(card()).not.toHaveTextContent(ROW.name);
    expect(saved.getByRole("alert")).toHaveTextContent(/incomplete/i);
    expect(saved.queryByRole("button", { name: /PDF|inputs|variant/i })).toBeNull();
    expect(calls).toBe(1);

    await userEvent.click(saved.getByRole("button", { name: "Retry saved evaluation" }));
    expect(await saved.findByText(ROW.name)).toBeVisible();
    for (const name of ["Download saved PDF", "Create linked variant", "Use these inputs in the form"]) {
      expect(saved.getByRole("button", { name })).toBeEnabled();
    }
    expect(calls).toBe(2);
    expect(callsOf(fetches).filter(call => call.method === "POST")).toHaveLength(0);
  });
});

describe("a failed load is said as a failure", () => {

  it("pauses a saved evaluation offline without offering stale actions", async () => {
    let reads = 0;
    const fetches = routeFetch([
      ["GET", "/api/v1/history/7", () => { reads++; return jsonResponse(ROW); }],
    ], () => jsonResponse({}));
    try {
      onlineManager.setOnline(false);
      renderAt("/evaluate?snapshot=7");
      const saved = within(card());
      expect(saved.getByRole("status")).toHaveTextContent(/Offline/);
      expect(saved.queryByRole("button", { name: /Retry|PDF|inputs|variant/i })).toBeNull();
      expect(reads).toBe(0);
      await act(async () => { onlineManager.setOnline(true); });
      expect(await saved.findByText(ROW.name)).toBeVisible();
      expect(reads).toBe(1);
      expect(callsOf(fetches).every(call => call.method === "GET")).toBe(true);
    } finally {
      await act(async () => { onlineManager.setOnline(true); });
    }
  });

  it.each([403, 404])("does not re-request a refused snapshot (%s) when the network returns", async status => {
    let reads = 0;
    routeFetch([
      ["GET", "/api/v1/history/7", () => { reads++; return jsonResponse({}, status); }],
    ], () => jsonResponse({}));
    renderAt("/evaluate?snapshot=7");
    const saved = within(card());
    await saved.findByRole("alert");
    await act(async () => { onlineManager.setOnline(false); });
    await act(async () => { onlineManager.setOnline(true); });
    expect(reads).toBe(1);
    expect(saved.getByRole("alert")).toBeVisible();
  });

  it.each(["503", "network"])("reloads the same saved ID on explicit retry after %s", async failure => {
    let reads = 0;
    const fetches = routeFetch([
      ["GET", "/api/v1/history/7", () => {
        if (++reads > 1) return jsonResponse(ROW);
        if (failure === "network") throw new TypeError("Failed to fetch");
        return new Response("private diagnostic", { status: 503 });
      }],
    ], () => jsonResponse({}));
    renderAt("/evaluate?snapshot=7");
    const saved = within(card());
    expect(await saved.findByRole("alert")).toHaveTextContent("Could not load the evaluation");
    expect(saved.queryByRole("button", { name: /PDF|inputs|variant/i })).toBeNull();
    expect(reads).toBe(1);
    await userEvent.click(saved.getByRole("button", { name: "Retry saved evaluation" }));
    expect(await saved.findByText(ROW.name)).toBeVisible();
    expect(saved.queryByRole("alert")).toBeNull();
    expect(reads).toBe(2);
    expect(callsOf(fetches).every(call => call.method === "GET")).toBe(true);
  });

  it.each([
    { name: [] }, { risk_level: {} }, { created_at: 11 }, { saved_at_utc: ["2026-01-01"] },
    { region: {} }, { budget: "900k" }, { co2_reduction: false }, { social_impact: "7" },
    { duration_months: 2.5 }, { variant_of_evaluation_id: {} },
  ])("keeps malformed stored fields %j out of the editor and report actions", async patch => {
    let calls = 0;
    const fetches = routeFetch([
      ["GET", "/api/v1/history/7", () => jsonResponse(++calls === 1 ? { ...ROW, ...patch } : ROW)],
    ], () => jsonResponse({}));
    renderAt("/evaluate?snapshot=7");
    const saved = within(card());
    expect(await saved.findByRole("alert")).toHaveTextContent(/incomplete|unreadable/i);
    expect(saved.queryByRole("button", { name: /PDF|inputs|variant/i })).toBeNull();
    expect(saved.queryByText(ROW.name)).toBeNull();
    await userEvent.click(saved.getByRole("button", { name: "Retry saved evaluation" }));
    expect(await saved.findByText(ROW.name)).toBeVisible();
    expect(calls).toBe(2);
    expect(callsOf(fetches).every(call => call.method === "GET")).toBe(true);
  });

  it.each([8, "7", null, undefined])("rejects a history response with a mismatched or unverified id (%s)", async id => {
    const fetches = routeFetch([
      ["GET", "/api/v1/history/7", () => jsonResponse({ ...ROW, id, name: "Unrelated assessment" })],
    ], () => jsonResponse({}));
    renderAt("/evaluate?snapshot=7");
    expect(await within(card()).findByRole("alert")).toHaveTextContent(/could not verify/i);
    expect(card()).not.toHaveTextContent("Unrelated assessment");
    expect(card()).not.toHaveTextContent("Saved evaluation #");
    expect(within(card()).queryByRole("button", { name: /PDF|inputs|variant/i })).not.toBeInTheDocument();
    expect(callsOf(fetches).filter(call => call.url.includes("/history/"))).toHaveLength(1);
  });

  it.each(["9007199254740993", "7&snapshot=8"])("does not fetch an ambiguous snapshot URL (%s)", async value => {
    const fetches = routeFetch([], () => jsonResponse(ROW));
    renderAt("/evaluate?snapshot=" + value);
    expect(await within(card()).findByRole("alert")).toHaveTextContent("Evaluation not found or not available.");
    expect(callsOf(fetches).some(call => call.url.includes("/history/"))).toBe(false);
  });
  it.each([
    [401, "Sign in to open this evaluation."],
    [403, "Saved evaluations are not available for your role."],
    [404, "Evaluation not found or not available."],
    [503, "Could not load the evaluation"],
  ])("%i", async (status, message) => {
    routeFetch([["GET", "/api/v1/history/7", () => new Response("private diagnostic", { status })]], () => jsonResponse({}));
    renderAt("/evaluate?snapshot=7");

    await waitFor(() => expect(within(card()).getByRole("alert")).toHaveTextContent(message));
    expect(card()).not.toHaveTextContent("private diagnostic");
    if (status < 500) expect(within(card()).queryByRole("button", { name: "Retry saved evaluation" })).toBeNull();
    // Nothing from a preset stands in for the record.
    expect(card().textContent).not.toContain("Solar Farm");
    expect(card().textContent).not.toMatch(/\d+\.\d/);
    expect(within(card()).queryByRole("button", { name: /Use these inputs/ })).not.toBeInTheDocument();
  });

  it("an id that is not an id is not found, and nothing is requested", async () => {
    const stub = routeFetch([], () => jsonResponse({}));
    renderAt("/evaluate?snapshot=abc");
    expect(within(card()).getByRole("alert")).toHaveTextContent("Evaluation not found or not available.");
    expect(callsOf(stub).some((c) => c.url.includes("/history/"))).toBe(false);
  });
});

it("signing out closes a snapshot and never re-requests the saved id as a guest", async () => {
  const stub = routeFetch([
    ["GET", "/api/v1/history/7", () => jsonResponse(ROW)],
  ], () => jsonResponse({}));
  renderApp("/evaluate?snapshot=7", <App />);
  expect(await screen.findByText("Peat restoration")).toBeVisible();
  await userEvent.click(screen.getByRole("button", {name: "Sign out"}));
  const links = await screen.findAllByRole("link", {name: "Sign in"});
  expect(links.every(link => !decodeURIComponent(link.getAttribute("href")!).includes("snapshot"))).toBe(true);
  expect(within(card()).getByRole("alert")).toHaveTextContent("Sign in to open this evaluation.");
  expect(screen.queryByText("Peat restoration")).toBeNull();
  expect(callsOf(stub).filter(c => c.url.endsWith("/history/7"))).toHaveLength(1);
});

it("never loads a saved snapshot from a guest's history entry", async () => {
  await act(async () => { await useAuth.getState().logout(); });
  const stub = routeFetch([], () => jsonResponse(ROW));
  renderAt("/evaluate?snapshot=7");
  expect(await within(card()).findByRole("link", {name: "Sign in"})).toHaveAttribute("href", "/login?next=%2Fhistory");
  expect(callsOf(stub).some(c => c.url.endsWith("/history/7"))).toBe(false);
  expect(within(card()).queryByRole("button", {name: /PDF|inputs|variant/i})).toBeNull();
});

describe("the record as stored", () => {
  it("separates an invalid ESG score from missing and boundary values in a saved assessment", async () => {
    routeFetch([["GET", "/api/v1/history/7", () => jsonResponse({
      ...ROW, total_score: 100.001, environment_score: 100, social_score: null, economic_score: 0,
    })]], () => jsonResponse({}));
    renderAt("/evaluate?snapshot=7");
    expect(await within(card()).findByText("Peat restoration")).toBeVisible();
    expect(within(card()).getByText("Invalid score")).toBeVisible();
    expect(within(card()).getByText("100.0")).toBeVisible();
    expect(within(card()).getByText("0.0")).toBeVisible();
  });

  it("preserves the recorded score just below the risk threshold on reopen", async () => {
    const record = { ...ROW, total_score: 39.99, risk_level: "High" };
    routeFetch([["GET", "/api/v1/history/7", () => jsonResponse(record)]], () => jsonResponse({}));
    renderAt("/evaluate?snapshot=7");
    expect(await within(card()).findByText("39.99")).toBeVisible();
    expect(within(card()).getByText("High")).toBeVisible();
  });

  it.each([0.01, 99.99])("keeps the recorded percentage (%s) in the saved card", async value => {
    routeFetch([["GET", "/api/v1/history/7", () => jsonResponse({ ...ROW, success_probability: value })]], () => jsonResponse({}));
    renderAt("/evaluate?snapshot=7");
    expect(await within(card()).findByText(value + "%", { exact: true })).toBeVisible();
  });

  it.each([-1, 101, "70"])("marks an invalid percentage (%s) without hiding the score", async value => {
    routeFetch([["GET", "/api/v1/history/7", () => jsonResponse({ ...ROW, success_probability: value })]], () => jsonResponse({}));
    renderAt("/evaluate?snapshot=7");
    expect(await within(card()).findByText("Peat restoration")).toBeVisible();
    expect(card()).toHaveTextContent("64.2");
    expect(card()).toHaveTextContent("Invalid probability");
    expect(card()).not.toHaveTextContent("%");
  });

  it.each([
    [0.25, "0.25"], [0.000012, "0.000012"], [0, "0"],
  ])("preserves the recorded reduction %s and all input digits when reusing the project", async (co2, shown) => {
    const fetches = routeFetch([["GET", "/api/v1/history/7", () => jsonResponse({
      ...ROW, budget: 12345.6789, co2_reduction: co2, social_impact: 7.875,
    })]], () => jsonResponse({}));
    renderAt("/evaluate?snapshot=7");
    const saved = within(card());
    await saved.findByText(ROW.name);
    expect(saved.getByText("CO₂ reduction (t/yr)").nextElementSibling?.textContent).toBe(shown);
    expect(saved.getByText("Social impact").nextElementSibling?.textContent).toBe("7.875");
    expect(saved.getByText("Budget (USD)").nextElementSibling?.textContent).toBe("$12,345.6789");
    await userEvent.click(saved.getByRole("button", { name: "Use these inputs in the form" }));
    expect(screen.getByLabelText("CO₂ Reduction (t/yr)")).toHaveValue(co2);
    expect(screen.getByLabelText("Social Impact (1–10)")).toHaveValue(7.875);
    expect(screen.getByLabelText("Budget (USD)")).toHaveValue(12345.6789);
    expect(callsOf(fetches).every(call => call.method === "GET")).toBe(true);
  });

  it("shows the stored values with the Bearer and no-store, and does not recalculate", async () => {
    const stub = routeFetch([["GET", "/api/v1/history/7", () => jsonResponse(ROW)]], () => jsonResponse({}));
    renderAt("/evaluate?snapshot=7");

    expect(await within(card()).findByText("Peat restoration")).toBeInTheDocument();
    expect(within(card()).getByText("Saved evaluation #7")).toBeVisible();
    expect(card().textContent).toContain("64.2");
    expect(within(card()).getByText("Success probability · unvalidated", { exact: true })).toBeVisible();
    expect(card().textContent).toContain("Europe");
    const get = callsOf(stub).find((c) => c.url === "/api/v1/history/7")!;
    expect(get.headers["Authorization"]).toBe("Bearer tok-a");
    expect((stub.mock.calls.find(([u]) => String(u) === "/api/v1/history/7")![1] as RequestInit).cache).toBe("no-store");
    await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
    expect(callsOf(stub).some((c) => c.method === "POST")).toBe(false);
  });

  it("renders a row whose every column is null, and will not reuse its inputs", async () => {
    routeFetch([["GET", "/api/v1/history/7", () => jsonResponse(NULL_ROW)]], () => jsonResponse({}));
    renderAt("/evaluate?snapshot=7");

    expect(await within(card()).findByText("Unnamed evaluation")).toBeInTheDocument();
    expect(within(card()).getByRole("button", { name: "Inputs incomplete: cannot reuse" })).toBeDisabled();
  });

  it.each([
    [{ economic: 0.25, social: 0.75, environment: 0 }, "Environment 0 · Social 0.75 · Economic 0.25"],
    [{ environment: 0.125, economic: null }, "Environment 0.125 · Social Not recorded · Economic Not recorded"],
    [{ environment: true, social: "private-marker", economic: [] }, "Environment Invalid weight · Social Invalid weight · Economic Invalid weight"],
    [null, "Not recorded"],
    ["private-marker", "Invalid weights"],
  ] as const)("shows only the recorded ESG weights (%#)", async (weights, expected) => {
    const snapshot = { ...PROVENANCE, methodology: { ...PROVENANCE.methodology, weights } };
    const fetches = routeFetch([["GET", "/api/v1/history/7",
      () => jsonResponse({ ...ROW, calculation_provenance: snapshot })]], () => jsonResponse({}));
    renderAt("/evaluate?snapshot=7");
    const panel = await within(card()).findByRole("region", { name: "Calculation provenance" });
    expect(within(panel).getByText("ESG weights").nextElementSibling?.textContent).toBe(expected);
    expect(panel).not.toHaveTextContent("private-marker");
    expect(callsOf(fetches).filter(req => req.method === "POST")).toHaveLength(0);
  });

  it.each(["archive", "current", "unknown_method", "unknown_schema"])(
    "explains the archived renewable_bonus only for project v1 (%s)", async mode => {
      const value = { env_mult: 1.1, soc_mult: 1.05, eco_mult: 1, ...(mode === "current" ? {} : { renewable_bonus: 0 }) };
      const snapshot = {
        ...PROVENANCE, schema_version: mode === "unknown_schema" ? 2 : 1,
        methodology: mode === "unknown_method" ? { ...PROVENANCE.methodology, id: "another-method" } : PROVENANCE.methodology,
        calculation_values: [{ name: "regional_factors", source: "SORA.Earth methodology", status: "known", value }],
      };
      routeFetch([["GET", "/api/v1/history/7",
        () => jsonResponse({ ...ROW, calculation_provenance: snapshot })]], () => jsonResponse({}));
      renderAt("/evaluate?snapshot=7");
      const panel = await within(card()).findByRole("region", { name: "Calculation provenance" });
      expect(panel).toHaveTextContent(JSON.stringify(value));
      const knownMethod = mode === "archive" || mode === "current";
      expect(Boolean(within(panel).queryByText("Regional multipliers"))).toBe(knownMethod);
      if (knownMethod) {
        expect(panel).toHaveTextContent("Environment ×1.1 · Social ×1.05 · Economic ×1");
        await userEvent.click(within(panel).getByText("Recorded formula values"));
        expect(within(panel).getByText("regional_factors")).toBeVisible();
      }
      expect(panel.textContent?.includes("Archived renewable_bonus did not enter the project score.")).toBe(mode === "archive");
    },
  );

  it("labels the saved fallback independently of the selected country", async () => {
    const snapshot = { ...PROVENANCE, location: { country: "Germany", benchmark_country: "Global Average" } };
    routeFetch([["GET", "/api/v1/history/7", () => jsonResponse({ ...ROW, calculation_provenance: snapshot })]],
      () => jsonResponse({}));
    renderAt("/evaluate?snapshot=7");
    const panel = await screen.findByRole("region", { name: "Calculation provenance" });
    expect(panel).toHaveTextContent("Global Average fallback");
    expect(panel).toHaveTextContent("EN.GHG.CO2.PC.CE.AR5");
    expect(panel).not.toHaveTextContent("country year unspecified");
  });

  it("shows the stored calculation provenance without recomputing it", async () => {
    routeFetch([["GET", "/api/v1/history/7", () => jsonResponse({ ...ROW, calculation_provenance: PROVENANCE })]], () => jsonResponse({}));
    renderAt("/evaluate?snapshot=7");

    const provenance = await screen.findByRole("region", { name: "Calculation provenance" });
    expect(provenance).toHaveTextContent("sora-esg-project-v1");
    expect(provenance).toHaveTextContent("seed:20261114");
    expect(provenance).toHaveTextContent("budget: 250000 USD");
    expect(provenance).toHaveTextContent("co2_per_capita: 6.9 tCO2e/person/year; World Bank; 2024");
    expect(provenance).toHaveTextContent("Retrieved 2026-09-29");
    expect(provenance).toHaveTextContent("Series EN.GHG.CO2.PC.CE.AR5");
    expect(provenance).toHaveTextContent("was not used in the score");
  });

  it.each([false, true])("shows repeated entries without guessing the submitted value (reverse %s)", async reverse => {
    const inputs = [0, 19].map(value => ({ name: "co2_per_capita", value }));
    const references = [
      { name: "hdi", value: 0.6, source: "Archive A", period: 2023 },
      { name: "hdi", value: 0.8, source: "Archive B", period: 2024 },
    ];
    const snapshot = {
      ...PROVENANCE, inputs: reverse ? inputs.reverse() : inputs,
      calculation_values: [
        { name: "co2_per_capita", value: 7.5, source: "SORA.Earth methodology default" },
        ...(reverse ? references.reverse() : references),
      ],
    };
    routeFetch([["GET", "/api/v1/history/7", () => jsonResponse({ ...ROW, calculation_provenance: snapshot })]], () => jsonResponse({}));
    renderAt("/evaluate?snapshot=7");
    const panel = await screen.findByRole("region", { name: "Calculation provenance" });
    expect(panel).not.toHaveTextContent("Default applied (submitted:");
    expect(panel).toHaveTextContent("Default applied (multiple submitted entries)");
    expect(panel).toHaveTextContent("Repeated input names. Check all entries for co2_per_capita.");
    expect(panel).toHaveTextContent("Repeated calculation names. Check all entries for hdi.");
    const [submitted, effective] = within(panel).getAllByRole("list");
    expect(submitted).toHaveTextContent("co2_per_capita: 0");
    expect(submitted).toHaveTextContent("co2_per_capita: 19");
    expect(effective).toHaveTextContent("hdi: 0.6; Archive A; 2023");
    expect(effective).toHaveTextContent("hdi: 0.8; Archive B; 2024");
  });

  it("explains recorded methodology defaults beside the effective values", async () => {
    const macro = {
      ...PROVENANCE,
      methodology: { ...PROVENANCE.methodology, id: "sora-esg-macro-v1", calculation_kind: "macro_formula" },
      inputs: [
        { name: "co2_per_capita", value: 0, unit: "tCO2e/person/year" },
        { name: "renewable_share", value: 55, unit: "%" },
        { name: "industrial_share", value: null, unit: "%" },
      ],
      calculation_values: [
        { name: "co2_per_capita", value: 7.5, unit: "tCO2e/person/year", source: "SORA.Earth methodology default" },
        { name: "forest_area", value: 30, unit: "%", source: "SORA.Earth methodology default" },
        { name: "industrial_share", value: 25, unit: "%", source: "SORA.Earth methodology default" },
        { name: "renewable_share", value: 55, unit: "%", source: "request" },
      ],
    };
    routeFetch([["GET", "/api/v1/history/7", () => jsonResponse({ ...ROW, calculation_provenance: macro })]], () => jsonResponse({}));
    renderAt("/evaluate?snapshot=7");

    const provenance = await screen.findByRole("region", { name: "Calculation provenance" });
    const effectiveItems = within(provenance).getAllByRole("list")[1];
    const rows = within(effectiveItems).getAllByRole("listitem");
    expect(rows[0]).toHaveTextContent("co2_per_capita: 7.5 tCO2e/person/year");
    expect(rows[0]).toHaveTextContent("Default applied (submitted: 0 tCO2e/person/year)");
    expect(rows[1]).toHaveTextContent("Default applied (input omitted)");
    expect(rows[2]).toHaveTextContent("Default applied (input empty)");
    expect(rows[3]).not.toHaveTextContent("Default applied");
    expect(effectiveItems).not.toHaveTextContent("Series");
  });

  it("labels missing provenance as legacy instead of using current settings", async () => {
    routeFetch([["GET", "/api/v1/history/7", () => jsonResponse({ ...ROW, calculation_provenance: null })]], () => jsonResponse({}));
    renderAt("/evaluate?snapshot=7");

    const provenance = await screen.findByRole("region", { name: "Calculation provenance" });
    expect(provenance).toHaveTextContent("Not recorded for this legacy evaluation");
    expect(provenance).toHaveTextContent("were not used to reconstruct it");
  });

  it.each([false, true])("blocks reuse of repeated inputs but keeps the PDF available (reverse %s)", async reverse => {
    const categories = ["Solar", "Wind"].map(value => ({ name: "category", value }));
    const snapshot = { ...PROVENANCE, inputs: [...PROVENANCE.inputs, ...(reverse ? categories.reverse() : categories)] };
    const stub = routeFetch([["GET", "/api/v1/history/7", () => jsonResponse({ ...ROW, calculation_provenance: snapshot })]], () => jsonResponse({}));
    renderAt("/evaluate?snapshot=7");
    const record = within(card());
    const variant = await record.findByRole("button", { name: "Create linked variant" });
    expect(variant).toBeDisabled();
    expect(record.getByRole("button", { name: "Use these inputs in the form" })).toBeDisabled();
    expect(record.getByText(/Start a new calculation with verified inputs/)).toBeVisible();
    expect(record.getByRole("button", { name: "Download saved PDF" })).toBeEnabled();
    await userEvent.click(variant);
    expect(screen.queryByRole("region", { name: "Variant source" })).not.toBeInTheDocument();
    expect(callsOf(stub).filter(call => call.method === "POST")).toHaveLength(0);
  });

  it("reuses the captured country for an independent calculation", async () => {
    const savePath = "/api/v1/evaluate?save=true";
    const stub = routeFetch([
      ["GET", "/api/v1/history/7", () => jsonResponse({ ...ROW, calculation_provenance: PROVENANCE })],
      ["POST", savePath, () => jsonResponse({ ...ROW, saved: true, evaluation_id: 8 }, 201)],
    ], () => jsonResponse({}));
    renderAt("/evaluate?snapshot=7");
    const user = userEvent.setup();
    await user.click(await within(card()).findByRole("button", { name: "Use these inputs in the form" }));

    expect(screen.getByRole("button", { name: "Country Germany" })).toBeVisible();
    expect(screen.queryByRole("region", { name: "Variant source" })).not.toBeInTheDocument();
    expect(callsOf(stub).filter(call => call.method === "POST")).toHaveLength(0);
    await user.click(screen.getByRole("button", { name: "Calculate and save" }));

    await screen.findByText(/Saved as evaluation #8/);
    const saves = callsOf(stub).filter(call => call.url.includes("?save=true"));
    expect(saves).toHaveLength(1);
    expect(saves[0].url).toBe(savePath);
    expect(saves[0].body).toMatchObject({ country: "Germany", region: "Germany", budget_usd: 250000 });
  });

  it("reuses the inputs, but not the region as the country", async () => {
    routeFetch([["GET", "/api/v1/history/7", () => jsonResponse(ROW)]], () => jsonResponse({}));
    renderAt("/evaluate?snapshot=7");
    await userEvent.click(await within(card()).findByRole("button", { name: "Use these inputs in the form" }));

    expect(screen.getByDisplayValue("Peat restoration")).toBeInTheDocument();
    expect(screen.getByDisplayValue("250000")).toBeInTheDocument();
    expect(screen.queryByDisplayValue("Europe")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Calculate" })).toBeDisabled();
    expect(screen.getByText("Select a country to calculate.")).toBeInTheDocument();
  });
});

describe("a late answer for a previous account", () => {
  let observer: MutationObserver | null = null;
  afterEach(() => observer?.disconnect());

  it("does not reach the next account's screen", async () => {
    const forA = deferred<Response>();
    routeFetch(
      [
        ["GET", "/api/v1/history/7", ({ init }) =>
          (init.headers as Record<string, string>)["Authorization"] === "Bearer tok-a"
            ? forA.promise
            : jsonResponse({ ...ROW, name: "B's own record" })],
        ["POST", "/api/v1/auth/login-json", () => jsonResponse({ access_token: "tok-b", refresh_token: "r", token_type: "bearer", expires_in: 1 })],
        ["GET", "/api/v1/auth/me", () => jsonResponse(ADMIN)],
      ],
      () => jsonResponse({}),
    );
    renderApp("/evaluate?snapshot=7", <App />);
    expect(await screen.findByText("Loading the saved evaluation…")).toBeInTheDocument();

    let leaked = false;
    observer = new MutationObserver(() => {
      if ((document.body.textContent ?? "").includes("A's secret record")) leaked = true;
    });
    observer.observe(document.body, { subtree: true, childList: true, characterData: true });

    await act(async () => {
      await useAuth.getState().login("root", "pw", "/evaluate?snapshot=7");
    });
    expect(await screen.findByText("B's own record")).toBeInTheDocument();

    await act(async () => {
      forA.resolve(jsonResponse({ ...ROW, name: "A's secret record" }));
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(screen.getByText("B's own record")).toBeInTheDocument();
    expect(leaked).toBe(false);
  });
});


describe("the probability model belongs to the saved calculation", () => {

  it.each([
    { schema_version: 1 },
    { ...PROVENANCE, location: null, inputs: null, calculation_values: null, model: null },
    { ...PROVENANCE, location: { benchmark_country: "Germany" }, model: { identity: "seed:unverified" },
      inputs: [null], calculation_values: [null] },
  ])("opens partial provenance without inferring the project country or model (%#)", async partial => {
    const fetches = routeFetch([
      ["GET", "/api/v1/history/7", () => jsonResponse({ ...ROW, calculation_provenance: partial })],
    ], () => jsonResponse({}));
    renderAt("/evaluate?snapshot=7");
    const evidence = await screen.findByRole("region", { name: "Calculation provenance" });
    expect(card()).toHaveTextContent(ROW.name);
    expect(evidence).toHaveTextContent("Not recorded for this calculation");
    expect(evidence).not.toHaveTextContent("seed:unverified");
    expect(evidence).toHaveTextContent(/Stored inputs\s*Not recorded/);
    expect(evidence).toHaveTextContent(/Values used in the calculation\s*Not recorded/);
    expect(within(card()).getByRole("button", { name: "Download saved PDF" })).toBeVisible();
    await userEvent.click(within(card()).getByRole("button", { name: "Use these inputs in the form" }));
    expect(screen.getByDisplayValue(ROW.name)).toBeVisible();
    expect(screen.getByText("Select a country to calculate.")).toBeVisible();
    expect(screen.getByRole("button", { name: "Calculate" })).toBeDisabled();
    expect(callsOf(fetches).every(call => call.method === "GET")).toBe(true);
  });

  it.each([
    { inputs: undefined, reason: "submitted inputs not recorded" },
    { inputs: [null, { name: "unrelated", value: 0 }], reason: "submitted inputs not recorded" },
    { inputs: [{ name: "co2_per_capita" }], reason: "submitted value not recorded" },
  ])("distinguishes missing input history from a deliberately omitted value (%#)", async ({ inputs, reason }) => {
    const partial = { ...PROVENANCE, inputs,
      calculation_values: [{ name: "co2_per_capita", value: 7.5, source: "SORA.Earth methodology default" }] };
    routeFetch([["GET", "/api/v1/history/7", () => jsonResponse({ ...ROW, calculation_provenance: partial })]],
      () => jsonResponse({}));
    renderAt("/evaluate?snapshot=7");
    const evidence = await screen.findByRole("region", { name: "Calculation provenance" });
    expect(evidence).toHaveTextContent("Default applied (" + reason + ")");
    expect(evidence).not.toHaveTextContent(/input omitted|input empty/);
  });
  it.each([
    [{status:"confirmed", identity:"seed:historic-11"}, "Bundled seed model: seed:historic-11", "ML success probability · unvalidated"],
    [{status:"confirmed", identity:"active:historic-run"}, "Activated model: active:historic-run", "ML success probability · unvalidated"],
    [{status:"not_applicable", identity:null}, "Not used (formula-based probability)", "Formula-based success probability · unvalidated"],
    [{status:"not_applicable", identity:"formula:macro"}, "Not used (formula-based probability)", "Formula-based success probability · unvalidated"],
    [{status:"not_applicable", identity:"seed:wrong"}, "Not recorded for this calculation", "Success probability · unvalidated"],
    [{status:"confirmed", identity:"formula:macro"}, "Not recorded for this calculation", "Success probability · unvalidated"],
    [{status:"unknown", identity:"formula:macro"}, "Not recorded for this calculation", "Success probability · unvalidated"],
    [{status:"confirmed", identity:" unknown "}, "Not recorded for this calculation", "Success probability · unvalidated"],
    [{status:"unknown", identity:null}, "Not recorded for this calculation", "Success probability · unvalidated"],
    [{status:"confirmed", identity:42}, "Not recorded for this calculation", "Success probability · unvalidated"],
    [{status:"confirmed", identity:{legacy:"object"}}, "Not recorded for this calculation", "Success probability · unvalidated"],
  ])("describes %j without borrowing current registry identity", async (model, expected, label) => {
    routeFetch([["GET", "/api/v1/history/7", () => jsonResponse({ ...ROW, calculation_provenance: {...PROVENANCE, model} })]], () => jsonResponse({name:"wrong-current-registry",alias:"champion",version:"new-version"}));
    renderAt("/evaluate?snapshot=7");
    const evidence = await screen.findByRole("region", {name:"Calculation provenance"});
    expect(evidence).toHaveTextContent("Model used for probability");
    expect(evidence).toHaveTextContent(expected);
    expect(within(card()).getByText(label, { exact: true })).toBeVisible();
    expect(evidence).toHaveTextContent("model identity does not validate predictive accuracy");
    expect(evidence).not.toHaveTextContent("wrong-current-registry");
  });
});
