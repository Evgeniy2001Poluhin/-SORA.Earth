import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { onlineManager } from "@tanstack/react-query";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CalculationProvenance, HistoryItem, SavedComparison } from "@/api/endpoints/history";
import { useAuth } from "@/store/auth";
import { reportApi, UnconfirmedComparison } from "@/api/endpoints/report";
import { callsOf } from "@/test/http";
import { deferred, jsonResponse, renderWithQuery, routeFetch, seedSession, SPECIALIST_A, SPECIALIST_B } from "@/test/utils";
import { SavedComparisonPage } from "./SavedComparisonPage";

vi.mock("@/api/mock", async (original) => ({ ...await original<typeof import("@/api/mock")>(), isMock: false }));

const METHOD = {
  id: "sora-esg-project-v1",
  calculation_kind: "project_formula_with_experimental_model",
  weights: { environment: 0.4, social: 0.3, economic: 0.3 },
};
const PROVENANCE: CalculationProvenance = {
  schema_version: 1,
  methodology: METHOD,
  location: { country: "Germany", region: "Europe" },
  inputs: [{ name: "budget", value: 100000, unit: "USD" }, { name: "country", value: "Germany" }],
  calculation_values: [],
  model: { status: "confirmed", identity: "seed:baseline" },
};
const ORIGINAL: HistoryItem = {
  id: 7, name: "Solar original", budget: 100000, co2_reduction: 150, social_impact: 7, duration_months: 24,
  total_score: 59.23, environment_score: 65, social_score: 64, economic_score: 49, success_probability: 58,
  recommendation: null, risk_level: "MED", region: "Europe", lat: null, lon: null, created_at: null,
  calculation_provenance: PROVENANCE,
};
const VARIANT: HistoryItem = {
  ...ORIGINAL, id: 8, name: "Solar variant", budget: 175000, total_score: 61.48, economic_score: 56.5,
  success_probability: 61, source_evaluation_id: 7, variant_of_evaluation_id: 7,
  calculation_provenance: {
    ...PROVENANCE, variant_of: { evaluation_id: 7 },
    inputs: [{ name: "budget", value: 175000, unit: "USD" }, { name: "country", value: "Germany" }],
  },
};

function openComparison(path = "/compare/saved/8") {
  return renderWithQuery(<MemoryRouter initialEntries={[path]}><Routes>
    <Route path="/compare/saved/:variantId" element={<SavedComparisonPage />} />
    <Route path="*" element={<p>Left comparison</p>} />
  </Routes></MemoryRouter>);
}
const PATH = "/api/v1/history/8/comparison";
const NOTE_PATH = "/api/v1/history/8/comparison-note";
const EVIDENCE: SavedComparison["evidence"] = {
  method_status: "matching",
  scores: [
    { label: "Total ESG index", original: "59.23", variant: "61.48", change: "+2.25" },
    { label: "Environment", original: "65.00", variant: "65.00", change: "0.00" },
    { label: "Social", original: "64.00", variant: "64.00", change: "0.00" },
    { label: "Economic", original: "49.00", variant: "56.50", change: "+7.50" },
  ],
  changes: [{ label: "Budget", original: "100,000 USD", variant: "175,000 USD" }],
  review_points: ["Variant: verify defaults for CO₂ per capita 7.5 tCO2e/person/year."],
};
const PAIR: SavedComparison = {
  original: ORIGINAL, variant: VARIANT, can_edit_note: true, note: null, evidence: EVIDENCE,
};
const DIFFERENT: SavedComparison["evidence"] = {
  ...EVIDENCE, method_status: "different", scores: EVIDENCE.scores.map(row => ({ ...row, change: null })),
};
function ranged(data: unknown) {
  const response = jsonResponse(data);
  response.headers.set("Content-Range", "bytes 0-127/4096");
  return response;
}

function serve(override: Partial<SavedComparison> = {}) {
  return routeFetch([["GET", PATH, () => jsonResponse({ ...PAIR, ...override })]]);
}

beforeEach(() => {
  vi.restoreAllMocks();
  seedSession(SPECIALIST_A, "tok-a");
});

describe("saved comparison", () => {
  it("does not round historical estimates to the boundaries", async () => {
    serve({ original: { ...ORIGINAL, success_probability: 0.004 }, variant: { ...VARIANT, success_probability: 99.996 } });
    openComparison();
    expect(await screen.findByText("Evaluation #7")).toBeVisible();
    expect(screen.getByText("0.004%")).toBeVisible();
    expect(screen.getByText("99.996%")).toBeVisible();
  });

  it("flags an invalid percentage independently for each saved record", async () => {
    serve({ original: { ...ORIGINAL, success_probability: -0.01 }, variant: { ...VARIANT, success_probability: 100 } });
    openComparison();
    expect(await screen.findByText("Evaluation #7")).toBeVisible();
    expect(screen.getByText("Invalid probability")).toBeVisible();
    expect(screen.getByText("100.00%")).toBeVisible();
    expect(screen.queryByText("-0.01%")).not.toBeInTheDocument();
  });

  it("does not claim equality when repeated inputs prevent a complete comparison", async () => {
    const inputs = [...PROVENANCE.inputs, { name: " budget ", value: 50000, unit: "USD" }];
    serve({
      original: { ...ORIGINAL, calculation_provenance: { ...PROVENANCE, inputs } },
      evidence: { ...EVIDENCE, changes: [], excluded_inputs: ["budget"],
        review_points: ["Original has repeated inputs for Budget. These inputs were excluded."] },
    });
    openComparison();
    const summary = await screen.findByRole("region", { name: "Decision summary" });
    const details = screen.getByRole("region", { name: "Changed inputs" });
    expect(summary).toHaveTextContent("Original has repeated inputs for Budget");
    for (const section of [summary, details]) {
      expect(section).toHaveTextContent("Repeated inputs excluded");
      expect(section).not.toHaveTextContent("No differences in the recorded inputs");
    }
  });

  it.each([
    ["budget", "Budget"], ["duration_months", "Duration"], ["co2_reduction", "CO₂ reduction"],
    ["hdi", "Human development index"], ["new_indicator", "new indicator"],
  ])("rejects an excluded input also reported as changed (%s)", async (name, label) => {
    const inputs = [0, 1].map(value => ({ name, value }));
    serve({
      original: { ...ORIGINAL, calculation_provenance: { ...PROVENANCE, inputs } },
      evidence: { ...EVIDENCE, changes: [{ label, original: "0", variant: "1" }], excluded_inputs: [name] },
    });
    openComparison();
    expect(await screen.findByRole("alert")).toHaveTextContent("Saved comparison unavailable");
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
  });

  it("keeps a budget change when only the category was excluded", async () => {
    const inputs = [...PROVENANCE.inputs, ...["Wind", "Solar"].map(value => ({ name: "category", value }))];
    serve({
      original: { ...ORIGINAL, calculation_provenance: { ...PROVENANCE, inputs } },
      evidence: { ...EVIDENCE, excluded_inputs: ["category"] },
    });
    openComparison();
    const summary = await screen.findByRole("region", { name: "Decision summary" });
    expect(summary).toHaveTextContent("Repeated inputs excluded");
    expect(summary).toHaveTextContent("Budget 100,000 USD → 175,000 USD");
  });

  it("rejects a comparison that silently chose one of the repeated inputs", async () => {
    const inputs = [...PROVENANCE.inputs, { name: "budget", value: 50000, unit: "USD" }];
    serve({ original: { ...ORIGINAL, calculation_provenance: { ...PROVENANCE, inputs } } });
    openComparison();
    expect(await screen.findByRole("alert")).toHaveTextContent("Saved comparison unavailable");
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
  });

  it("uses only the paired saved snapshots and explains what to check", async () => {
    const fetches = serve();
    const first = openComparison();
    const summary = await screen.findByRole("region", { name: "Decision summary" });
    expect(screen.getByText("Evaluation #7")).toBeVisible();
    expect(screen.getByText("Evaluation #8")).toBeVisible();
    expect(summary).toHaveTextContent("Budget 100,000 USD → 175,000 USD");
    expect(summary).toHaveTextContent("Total ESG index 59.23 → 61.48 (+2.25 points)");
    expect(summary).toHaveTextContent("Economic+7.50");
    expect(summary).toHaveTextContent(EVIDENCE.review_points[0]);
    const scores = screen.getByRole("table", { name: "ESG scores" });
    const row = within(scores).getByRole("row", { name: /Total ESG index/ });
    expect(within(row).getAllByRole("cell").map(cell => cell.textContent)).toEqual(["59.23", "61.48", "+2.25"]);
    const inputs = screen.getByRole("table", { name: "Changed inputs" });
    const budget = within(inputs).getByRole("row", { name: /Budget/ });
    expect(within(budget).getAllByRole("cell").map(cell => cell.textContent)).toEqual(["100,000 USD", "175,000 USD"]);
    expect(within(inputs).queryByRole("row", { name: /Country/ })).not.toBeInTheDocument();
    expect(callsOf(fetches).map(({ method, url }) => [method, url])).toEqual([["GET", PATH]]);
    expect(fetches.mock.calls[0][1]?.cache).toBe("no-store");
    expect(new Headers(fetches.mock.calls[0][1]?.headers).get("Authorization")).toBe("Bearer tok-a");

    first.unmount();
    openComparison();
    const reopened = await screen.findByRole("row", { name: /Total ESG index/ });
    expect(within(reopened).getAllByRole("cell").map(cell => cell.textContent)).toEqual(["59.23", "61.48", "+2.25"]);
    expect(callsOf(fetches)).toHaveLength(2);
  });

  it("keeps the absolute scores when the methodology and probability sources differ", async () => {
    serve({
      variant: { ...VARIANT, calculation_provenance: {
        ...PROVENANCE, methodology: { ...METHOD, id: "sora-esg-macro-v1", calculation_kind: "macro_formula" },
        model: { status: "not_applicable", identity: null },
      } },
      evidence: DIFFERENT,
    });
    openComparison();
    const row = await screen.findByRole("row", { name: /Total ESG index/ });
    expect(within(row).getAllByRole("cell").map(cell => cell.textContent)).toEqual(["59.23", "61.48", "—"]);
    expect(screen.getByText(/methodologies or weights differ/)).toBeInTheDocument();
    expect(within(screen.getByRole("region", { name: "Decision summary" })).queryByText(/\+2.25 points/)).toBeNull();
    expect(screen.getByText("Formula-based success probability · unvalidated")).toBeInTheDocument();
    expect(screen.getByText("ML success probability · unvalidated")).toBeInTheDocument();
    expect(screen.getByText("The probability sources differ between the records.")).toBeInTheDocument();
  });

  it("matches complete recorded weights regardless of key order", async () => {
    serve({ variant: { ...VARIANT, calculation_provenance: {
      ...PROVENANCE, methodology: { ...METHOD, weights: { social: 0.3, economic: 0.3, environment: 0.4 } },
    } } });
    openComparison();
    expect(await screen.findByRole("region", { name: "Decision summary" })).toHaveTextContent("+2.25 points");
  });

  it.each([
    { environment: 0.4, social: 0.3 },
    { ...METHOD.weights, economic: "0.3" },
    { ...METHOD.weights, extra: null },
  ])("rejects a false match on two equally malformed weight sets (%#)", async weights => {
    const snapshot = { ...PROVENANCE, methodology: { ...METHOD, weights } };
    routeFetch([["GET", PATH, () => jsonResponse({
      ...PAIR, original: { ...ORIGINAL, calculation_provenance: snapshot },
      variant: { ...VARIANT, calculation_provenance: snapshot },
    })]]);
    openComparison();
    expect(await screen.findByRole("alert")).toHaveTextContent("Saved comparison unavailable");
    expect(screen.queryByRole("region", { name: "Decision summary" })).toBeNull();
  });

  it("explains changed recorded weights even when the displayed method id is unchanged", async () => {
    const point = "Environment weight changed from 0.4 to 0.5.";
    serve({
      variant: { ...VARIANT, calculation_provenance: {
        ...PROVENANCE, methodology: { ...METHOD, weights: { environment: 0.5, social: 0.2, economic: 0.3 } },
      } },
      evidence: { ...DIFFERENT, review_points: [point, "Social weight changed from 0.3 to 0.2."] },
    });
    openComparison();
    const summary = await screen.findByRole("region", { name: "Decision summary" });
    expect(within(summary).getByText(point)).toBeVisible();
    expect(summary).not.toHaveTextContent("+2.25");
    expect(screen.getAllByText(METHOD.id)).toHaveLength(2);
  });

  it("shows server reference series and period changes without changed inputs", async () => {
    const fetches = serve({ evidence: { ...EVIDENCE, changes: [], reference_changes: [
      { label: "CO₂ per capita · Series", original: "A.CODE", variant: "B.CODE" },
      { label: "CO₂ per capita · Period", original: "2020", variant: "2021" },
    ] } });
    openComparison();
    const table = await screen.findByRole("table", { name: "Reference changes" });
    const headers = within(table).getAllByRole("columnheader");
    expect(headers.map(cell => cell.textContent)).toEqual(["Indicator", "Original", "Variant"]);
    const rows = within(table).getAllByRole("row").slice(1);
    expect(rows.map(row => within(row).getByRole("rowheader").textContent)).toEqual([
      "CO₂ per capita · Series", "CO₂ per capita · Period",
    ]);
    expect(rows.map(row => within(row).getAllByRole("cell").map(cell => cell.textContent))).toEqual([
      ["A.CODE", "B.CODE"], ["2020", "2021"],
    ]);
    expect(screen.getByRole("region", { name: "Changed inputs" })).toHaveTextContent("No differences in the recorded inputs.");
    expect(screen.getByText("These differences alone do not establish why a score changed.")).toBeVisible();
    expect(callsOf(fetches)).toHaveLength(1);
  });

  it.each([{ reference_changes: undefined }, { reference_changes: [] }])(
    "hides absent or empty reference changes (%j)", async ({ reference_changes }) => {
      serve({ evidence: { ...EVIDENCE, reference_changes } });
      openComparison();
      await screen.findByRole("table", { name: "ESG scores" });
      expect(screen.queryByRole("table", { name: "Reference changes" })).not.toBeInTheDocument();
    });

  it.each([
    [{ status: "confirmed", identity: "seed:updated" }, "The probabilities came from different recorded models."],
    [{ status: "unknown", identity: "seed:baseline" }, "A shared model identity could not be verified."],
    [PROVENANCE.model, null],
  ] as const)("checks the recorded probability source (%#)", async (model, expected) => {
    serve({ variant: { ...VARIANT, calculation_provenance: { ...PROVENANCE, model } } });
    openComparison();
    await screen.findByRole("table", { name: "ESG scores" });
    if (expected) expect(screen.getByText(expected)).toBeInTheDocument();
    else expect(screen.queryByText(/different recorded models|shared model identity|probability sources differ/i)).toBeNull();
  });

  it.each([
    { status: "not_applicable", identity: null },
    { status: "confirmed", identity: "seed:verified" },
  ])("does not claim sources differ when one recorded source is unreliable ($status)", async model => {
    serve({
      original: { ...ORIGINAL, calculation_provenance: { ...PROVENANCE, model } },
      variant: { ...VARIANT, calculation_provenance: {
        ...PROVENANCE, variant_of: { evaluation_id: ORIGINAL.id },
        model: { status: "not_applicable", identity: "seed:wrong" },
      } },
    });
    openComparison();
    await screen.findByRole("table", { name: "ESG scores" });
    expect(screen.getByText("A shared model identity could not be verified.")).toBeInTheDocument();
    expect(screen.getByText("Success probability · unvalidated")).toHaveAttribute("title", expect.stringContaining("source could not be verified"));
    expect(screen.queryByText("The probability sources differ between the records.")).not.toBeInTheDocument();
  });

  it("accepts a delta rounded independently from the two displayed scores", async () => {
    serve({
      original: { ...ORIGINAL, total_score: 59.234 },
      variant: { ...VARIANT, total_score: 61.476 },
      evidence: { ...EVIDENCE, scores: [{ ...EVIDENCE.scores[0], change: "+2.24" }] },
    });
    openComparison();
    const summary = await screen.findByRole("region", { name: "Decision summary" });
    expect(summary).toHaveTextContent("59.23 → 61.48 (+2.24 points)");
  });

  it("allows an explicitly marked invalid ESG score with no delta", async () => {
    serve({
      variant: { ...VARIANT, total_score: 100.001 },
      evidence: { ...EVIDENCE, scores: [{ ...EVIDENCE.scores[0], variant: "Invalid score", change: null }] },
    });
    openComparison();
    const summary = await screen.findByRole("region", { name: "Decision summary" });
    expect(summary).toHaveTextContent("Total ESG index 59.23 → Invalid score");
    expect(summary).not.toHaveTextContent("points)");
  });

  it("keeps typed macro inputs and the applied pair visible together", async () => {
    const point = "CO₂ per capita used 7.5 tCO2e/person/year (default) then 0 tCO2e/person/year (submitted).";
    const method = { ...METHOD, id: "sora-esg-macro-v1", calculation_kind: "macro_formula" };
    const macro = (value: string | number) => ({
      ...PROVENANCE, methodology: method, model: { status: "not_applicable" },
      inputs: [{ name: "co2_per_capita", value, unit: "tCO2e/person/year" }],
      calculation_values: [{ name: "co2_per_capita", value: value ? 0 : 7.5, unit: "tCO2e/person/year",
        source: value ? "request" : "SORA.Earth methodology default" }],
    });
    serve({
      original: { ...ORIGINAL, calculation_provenance: macro(0) },
      variant: { ...VARIANT, calculation_provenance: { ...macro("0"), variant_of: { evaluation_id: ORIGINAL.id } } },
      evidence: { ...EVIDENCE, review_points: [point], changes: [
        { label: "CO₂ per capita", original: "0 tCO2e/person/year", variant: '"0" tCO2e/person/year' },
      ] },
    });
    openComparison();
    const summary = await screen.findByRole("region", { name: "Decision summary" });
    expect(summary).toHaveTextContent('0 tCO2e/person/year → "0" tCO2e/person/year');
    expect(summary).toHaveTextContent(point);
  });

  it("keeps a legacy missing value distinct from a recorded zero", async () => {
    serve({
      original: { ...ORIGINAL, calculation_provenance: null, total_score: null, co2_reduction: null },
      evidence: {
        ...DIFFERENT, method_status: "unavailable",
        scores: [{ label: "Total ESG index", original: "Not recorded", variant: "61.48", change: null }],
        changes: [{ label: "CO₂ reduction", original: "Not recorded", variant: "0 tCO2e/year" }],
      },
    });
    openComparison();
    const row = await screen.findByRole("row", { name: /Total ESG index/ });
    expect(within(row).getAllByRole("cell").map(cell => cell.textContent)).toEqual(["Not recorded", "61.48", "—"]);
    const input = screen.getByRole("row", { name: /CO₂ reduction/ });
    expect(within(input).getAllByRole("cell").map(cell => cell.textContent)).toEqual(["Not recorded", "0 tCO2e/year"]);
    expect(screen.getByText(/shared model identity could not be verified/)).toBeInTheDocument();
  });

  it.each([null, 999])("does not display an invalid link %s", async source => {
    const fetches = serve({ variant: { ...VARIANT, source_evaluation_id: source } });
    openComparison();
    expect(await screen.findByRole("alert")).toHaveTextContent("Saved comparison unavailable");
    expect(callsOf(fetches).map(call => call.url)).toEqual([PATH]);
    expect(screen.queryByText("Solar variant")).not.toBeInTheDocument();
  });

  it.each([
    ["missing evidence", { evidence: undefined }],
    ["false match without original", { original: { ...ORIGINAL, calculation_provenance: null } }],
    ["false match on invalid schema", { variant: { ...VARIANT, calculation_provenance: { ...PROVENANCE, schema_version: true } } }],
    ["false match on method id", { variant: { ...VARIANT, calculation_provenance: {
      ...PROVENANCE, methodology: { ...METHOD, id: "another-method" },
    } } }],
    ["false match on calculation kind", { variant: { ...VARIANT, calculation_provenance: {
      ...PROVENANCE, methodology: { ...METHOD, calculation_kind: "macro_formula" },
    } } }],
    ["false match on changed weights", { variant: { ...VARIANT, calculation_provenance: {
      ...PROVENANCE, methodology: { ...METHOD, weights: { environment: 0.3, social: 0.4, economic: 0.3 } },
    } } }],
    ["false match on extra weight", { variant: { ...VARIANT, calculation_provenance: {
      ...PROVENANCE, methodology: { ...METHOD, weights: { ...METHOD.weights, additional: 0 } },
    } } }],
    ["rounded invalid ESG score", { variant: { ...VARIANT, total_score: 100.001 },
      evidence: { ...EVIDENCE, scores: [{ ...EVIDENCE.scores[0], variant: "100.00", change: "+40.77" }] } }],
    ["invalid ESG score delta", { evidence: { ...EVIDENCE, scores: [{ ...EVIDENCE.scores[0], change: "+99.00" }] } }],
    ["invalid ESG score cell", { evidence: { ...EVIDENCE, scores: [{ ...EVIDENCE.scores[0], original: "56.78" }] } }],
    ["missing scores", { evidence: { ...EVIDENCE, scores: undefined } }],
    ["empty scores", { evidence: { ...EVIDENCE, scores: [] } }],
    ["missing review points", { evidence: { ...EVIDENCE, review_points: undefined } }],
    ["string scores", { evidence: { ...EVIDENCE, scores: "invalid" } }],
    ["false repeated input", { evidence: { ...EVIDENCE, excluded_inputs: ["budget"] } }],
    ["invalid excluded inputs", { evidence: { ...EVIDENCE, excluded_inputs: null } }],
    ["string changes", { evidence: { ...EVIDENCE, changes: "invalid" } }],
    ["string reference changes", { evidence: { ...EVIDENCE, reference_changes: "invalid" } }],
    ["null score row", { evidence: { ...EVIDENCE, scores: [...EVIDENCE.scores, null] } }],
    ["missing score delta", { evidence: { ...EVIDENCE, scores: [{ ...EVIDENCE.scores[0], change: undefined }] } }],
    ["missing input value", { evidence: { ...EVIDENCE, changes: [{ ...EVIDENCE.changes[0], variant: undefined }] } }],
    ["invalid reference row", { evidence: { ...EVIDENCE, reference_changes: [null] } }],
    ["invalid review point", { evidence: { ...EVIDENCE, review_points: [{}] } }],
    ["invalid note", { note: 42 }],
    ["missing note", { note: undefined }],
    ["invalid source and link", { original: { ...ORIGINAL, id: null }, variant: { ...VARIANT, source_evaluation_id: null } }],
    ["invalid name", { original: { ...ORIGINAL, name: {} } }],
    ["invalid legacy date", { original: { ...ORIGINAL, created_at: 12 } }],
    ["invalid method name", { variant: { ...VARIANT, calculation_provenance: { methodology: { id: {} } } } }],
    ["non-boolean note permission", { can_edit_note: "yes" }],
    ["unknown method status", { evidence: { ...DIFFERENT, method_status: "unknown" } }],
    ["different methods with a delta", { evidence: { ...EVIDENCE, method_status: "different" } }],
    ["missing methods with a delta", { evidence: { ...EVIDENCE, method_status: "unavailable" } }],
    ["component mistaken for total", { evidence: { ...EVIDENCE, scores: EVIDENCE.scores.slice(1) } }],
  ] as const)("rejects malformed saved comparison: %s", async (_case, override) => {
    const fetches = routeFetch([["GET", PATH, () => jsonResponse({ ...PAIR, note: "Unrelated note", ...override })]]);
    openComparison();
    expect(await screen.findByRole("alert")).toHaveTextContent("Saved comparison unavailable");
    expect(screen.queryByText("Solar original")).not.toBeInTheDocument();
    expect(screen.queryByText("Solar variant")).not.toBeInTheDocument();
    expect(screen.queryByText("Unrelated note")).not.toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Specialist conclusion")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /pdf/i })).not.toBeInTheDocument();
    expect(callsOf(fetches).map(({ method, url }) => [method, url])).toEqual([["GET", PATH]]);
  });

  it("preserves a recorded zero, a null note and an omitted reference list", async () => {
    const fetches = serve({
      original: { ...ORIGINAL, total_score: 0 },
      evidence: { ...EVIDENCE, scores: [
        { ...EVIDENCE.scores[0], original: "0.00", change: "+61.48" }, ...EVIDENCE.scores.slice(1),
      ] },
    });
    openComparison();
    expect(await screen.findByRole("region", { name: "Decision summary" })).toHaveTextContent("0.00 → 61.48 (+61.48 points)");
    expect(screen.getByLabelText("Specialist conclusion")).toHaveValue("");
    expect(screen.getByRole("button", { name: /pdf/i })).toBeEnabled();
    expect(callsOf(fetches).map(({ method, url }) => [method, url])).toEqual([["GET", PATH]]);
  });

  it.each(["headers", "body"])("bounds stalled comparison %s before allowing a manual retry", async stage => {
    vi.useFakeTimers();
    const headers = deferred<Response>();
    const json = deferred<unknown>();
    const inits: RequestInit[] = [];
    const fetches = routeFetch([["GET", PATH, ({ init }) => {
      if (inits.push(init) > 1) return jsonResponse({ ...PAIR, note: "Current note" });
      if (stage === "headers") return headers.promise;
      const stalled = jsonResponse(PAIR);
      vi.spyOn(stalled, "json").mockReturnValue(json.promise);
      return stalled;
    }]]);
    const { unmount } = openComparison();
    const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    try {
      await advance(9_999);
      expect(screen.getByText("Loading saved comparison…")).toBeVisible();
      expect(inits[0].signal?.aborted).toBe(false);
      await advance(51);
      expect(inits[0].signal?.aborted).toBe(true);
      expect(screen.getByRole("alert")).toHaveTextContent("Loading the saved comparison timed out.");
      expect(screen.queryByLabelText("Specialist conclusion")).toBeNull();
      expect(screen.queryByRole("button", { name: /PDF/ })).toBeNull();
      await advance(20_000);
      expect(inits).toHaveLength(1);
      act(() => screen.getByRole("button", { name: "Retry" }).click());
      await advance(100);
      expect(screen.getByLabelText("Specialist conclusion")).toHaveValue("Current note");
      const stale = { ...PAIR, note: "Stale note" };
      headers.resolve(jsonResponse(stale));
      json.resolve(stale);
      await advance(100);
      expect(screen.getByLabelText("Specialist conclusion")).toHaveValue("Current note");
      expect(screen.getByRole("button", { name: "Download comparison PDF" })).toBeEnabled();
      expect(callsOf(fetches).map(call => call.method)).toEqual(["GET", "GET"]);
    } finally {
      unmount();
      headers.resolve(jsonResponse({}));
      json.resolve({});
      vi.useRealTimers();
    }
  });

  it.each(["headers", "body"])("keeps the draft on stalled PUT %s and a stalled follow-up read", async stage => {
    vi.useFakeTimers();
    const headers = deferred<Response>();
    const json = deferred<unknown>();
    const review = deferred<Response>();
    let reads = 0;
    const fetches = routeFetch([
      ["GET", PATH, () => {
        if (++reads === 1) return jsonResponse(PAIR);
        if (reads === 2) return review.promise;
        return jsonResponse({ ...PAIR, note: "Server version" });
      }],
      ["PUT", NOTE_PATH, () => {
        if (stage === "headers") return headers.promise;
        const stalled = jsonResponse({});
        vi.spyOn(stalled, "json").mockReturnValue(json.promise);
        return stalled;
      }],
    ]);
    const { unmount } = openComparison();
    const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    const button = (name: string) => screen.getByRole("button", { name });
    try {
      await advance(100);
      const editor = screen.getByLabelText("Specialist conclusion");
      fireEvent.change(editor, { target: { value: "Draft  A" } });
      fireEvent.click(button("Save conclusion"));
      await advance(10_050);
      expect(editor).toBeEnabled();
      expect(editor).toHaveValue("Draft  A");
      expect(screen.getByRole("alert")).toHaveTextContent(/could not confirm/i);
      fireEvent.change(editor, { target: { value: "Revised  draft" } });
      fireEvent.click(button("Review saved conclusion"));
      await advance(10_050);
      expect(screen.getByRole("alert")).toHaveTextContent(/Could not load the saved conclusion/);
      expect(button("Save conclusion")).toBeDisabled();
      expect(button("Download comparison PDF")).toBeDisabled();
      expect(editor).toHaveValue("Revised  draft");
      fireEvent.click(button("Review saved conclusion"));
      await advance(100);
      expect(screen.getByText("Server version")).toBeVisible();
      headers.resolve(jsonResponse({ note: "Draft A" }));
      json.resolve({ note: "Draft A" });
      review.resolve(jsonResponse({ ...PAIR, note: "Stale note" }));
      await advance(100);
      expect(screen.getByText("Server version")).toBeVisible();
      expect(screen.queryByText(/Conclusion saved/)).toBeNull();
      fireEvent.click(button("Keep my draft"));
      expect(editor).toHaveValue("Revised  draft");
      expect(button("Save conclusion")).toBeEnabled();
      expect(button("Download comparison PDF")).toBeDisabled();
      expect(callsOf(fetches).map(call => call.method)).toEqual(["GET", "PUT", "GET", "GET"]);
    } finally {
      unmount();
      headers.resolve(jsonResponse({}));
      json.resolve({});
      review.resolve(jsonResponse({}));
      vi.useRealTimers();
    }
  });

  it("cancels the comparison PDF and ignores a stale version error after cancellation", async () => {
    const held = deferred<Blob>();
    const load = vi.spyOn(reportApi, "comparisonPdf").mockReturnValueOnce(held.promise);
    const fetches = serve({});
    openComparison();
    const download = await screen.findByRole("button", { name: "Download comparison PDF" });
    await userEvent.click(download);
    expect(download).toBeDisabled();
    await userEvent.click(screen.getByRole("button", { name: "Cancel download" }));
    expect(load.mock.calls[0][3].aborted).toBe(true);
    expect(screen.getByText("PDF download cancelled.")).toHaveAttribute("role", "status");
    await act(async () => { held.reject(new UnconfirmedComparison()); await Promise.resolve(); });
    expect(screen.queryByRole("button", { name: "Reload comparison" })).toBeNull();
    expect(download).toBeEnabled();
    expect(load).toHaveBeenCalledOnce();
    expect(callsOf(fetches).map(call => call.method)).toEqual(["GET"]);
  });

  it("rejects a ranged comparison before rendering and recovers on an explicit read", async () => {
    const reads = [ranged({ ...PAIR, note: "Incomplete note" }), jsonResponse({ ...PAIR, note: "Current note" })];
    const fetches = routeFetch([["GET", PATH, () => reads.shift()!]]);
    openComparison();
    await waitFor(() => expect(screen.queryByText("Loading saved comparison…")).not.toBeInTheDocument());
    expect(screen.queryByLabelText("Specialist conclusion")).toBeNull();
    expect(screen.queryByRole("button", { name: "Download comparison PDF" })).toBeNull();
    expect(screen.getByRole("alert")).toHaveTextContent(/could not load/i);
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByDisplayValue("Current note")).toBeVisible();
    expect(screen.getByRole("button", { name: "Download comparison PDF" })).toBeEnabled();
    expect(callsOf(fetches).map(call => call.method)).toEqual(["GET", "GET"]);
  });

  it("shows the same empty failure for a forbidden or missing pair", async () => {
    const fetches = routeFetch([["GET", PATH, () => jsonResponse({}, 404)]]);
    openComparison();
    expect(await screen.findByRole("alert")).toHaveTextContent("Saved comparison unavailable");
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    expect(screen.queryByText("Solar variant")).not.toBeInTheDocument();
    expect(callsOf(fetches)).toHaveLength(1);
  });

  it("does not fetch for anonymous visitors or invalid evaluation IDs", () => {
    const fetches = routeFetch([]);
    useAuth.setState({ user: null, phase: "ready" });
    const first = openComparison();
    expect(screen.getByRole("link", { name: "Sign in" })).toBeVisible();
    first.unmount();
    seedSession(SPECIALIST_A, "tok-a");
    openComparison("/compare/saved/9999999999999999999999");
    expect(screen.getByRole("alert")).toHaveTextContent("Saved comparison unavailable");
    expect(fetches).not.toHaveBeenCalled();
  });

  it("drops a late pair and its private conclusion after the account changes", async () => {
    const held = deferred<Response>();
    const fetches = routeFetch([
      ["GET", PATH, ({ init }) => new Headers(init?.headers).get("Authorization") === "Bearer tok-a"
        ? held.promise : jsonResponse({}, 404)],
    ]);
    openComparison();
    await waitFor(() => expect(callsOf(fetches)).toHaveLength(1));

    act(() => seedSession(SPECIALIST_B, "tok-b"));
    expect(await screen.findByRole("alert")).toHaveTextContent("Saved comparison unavailable");
    await act(async () => held.resolve(jsonResponse({ ...PAIR, note: "Private conclusion" })));
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    expect(screen.queryByDisplayValue("Private conclusion")).not.toBeInTheDocument();
    expect(callsOf(fetches).map(call => call.url)).toEqual([PATH, PATH]);
  });

  it("sends a single conclusion update for two clicks before the pending render", async () => {
    const held = deferred<Response>();
    const user = userEvent.setup();
    const writes: unknown[] = [];
    routeFetch([
      ["GET", PATH, () => jsonResponse(PAIR)],
      ["PUT", NOTE_PATH, ({ init }) => {
        writes.push(JSON.parse(String(init?.body)));
        return writes.length === 1 ? held.promise : jsonResponse({ note: "AB" });
      }],
    ]);
    openComparison();
    const editor = await screen.findByLabelText("Specialist conclusion");
    await user.type(editor, "A");
    const save = screen.getByRole("button", { name: "Save conclusion" });
    act(() => { save.click(); save.click(); });
    await waitFor(() => expect(editor).toBeDisabled());
    expect(writes).toEqual([{ note: "A", previous_note: null }]);
    expect(screen.getByRole("button", { name: "Download comparison PDF" })).toBeDisabled();
    await act(async () => held.resolve(jsonResponse({ note: "A" })));
    expect(await screen.findByText("Conclusion saved.")).toBeVisible();

    await user.type(editor, "B");
    await user.click(screen.getByRole("button", { name: "Save conclusion" }));
    expect(await screen.findByText("Conclusion saved.")).toBeVisible();
    expect(writes).toEqual([{ note: "A", previous_note: null }, { note: "AB", previous_note: "A" }]);
  });

  it("does not queue an offline conclusion and saves the draft only on a fresh click", async () => {
    const user = userEvent.setup();
    const fetches = routeFetch([
      ["GET", PATH, () => jsonResponse(PAIR)],
      ["PUT", NOTE_PATH, () => jsonResponse({ note: "Check" })],
    ]);
    const { queryClient } = openComparison();
    const editor = await screen.findByLabelText("Specialist conclusion");
    await user.type(editor, "Check");
    const save = screen.getByRole("button", { name: "Save conclusion" });
    try {
      onlineManager.setOnline(false);
      await user.click(save);
      expect(callsOf(fetches).filter(c => c.method === "PUT")).toHaveLength(0);
    } finally {
      await act(async () => { onlineManager.setOnline(true); });
    }
    await waitFor(() => expect(queryClient.isMutating()).toBe(0));
    expect(callsOf(fetches).filter(c => c.method === "PUT")).toHaveLength(0);
    expect(await screen.findByRole("alert")).toHaveTextContent("Save was not sent");
    expect(editor).toHaveValue("Check");
    expect(screen.getByRole("button", { name: "Download comparison PDF" })).toBeDisabled();
    await user.click(save);
    expect(await screen.findByText("Conclusion saved.")).toBeVisible();
    expect(callsOf(fetches).filter(c => c.method === "PUT")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Download comparison PDF" })).toBeEnabled();
  });

  it("keeps export tied to the saved conclusion and does not send an extra evaluation", async () => {
    const user = userEvent.setup();
    let note: string | null = null;
    const fetches = routeFetch([
      ["GET", PATH, () => jsonResponse({ ...PAIR, note })],
      ["PUT", NOTE_PATH, ({ init }) => {
        const payload = JSON.parse(String(init?.body));
        expect(payload).toEqual({ note: "Verify project figures", previous_note: null });
        note = payload.note;
        return jsonResponse({ note });
      }],
    ]);
    const first = openComparison();
    await user.type(await screen.findByLabelText("Specialist conclusion"), "Verify project figures");
    expect(screen.getByRole("button", { name: "Download comparison PDF" })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Save conclusion" }));
    expect(await screen.findByText("Conclusion saved.")).toBeVisible();
    expect(screen.getByRole("button", { name: "Download comparison PDF" })).toBeEnabled();

    first.unmount();
    openComparison();
    expect(await screen.findByDisplayValue("Verify project figures")).toBeVisible();
    expect(callsOf(fetches).map(({ method, url }) => [method, url])).toEqual([
      ["GET", PATH], ["PUT", NOTE_PATH], ["GET", PATH],
    ]);
  });

  it.each([
    ["ranged acknowledgement", () => ranged({ note: "Check sources" })],
    ["gateway timeout after commit", () => jsonResponse({}, 504)],
    ["missing note", () => jsonResponse({})],
    ["wrong text", () => jsonResponse({ note: "Unrelated response" })],
    ["wrong type", () => jsonResponse({ note: 123 })],
    ["unexpected removal", () => jsonResponse({ note: null })],
    ["asynchronous acknowledgement", () => jsonResponse({ note: "Check sources" }, 202)],
    ["no content", () => new Response(null, { status: 204 })],
    ["broken JSON", () => new Response("{", { status: 200 })],
    ["lost response", () => { throw new TypeError("fetch failed"); }],
  ] as const)("keeps the draft until a save is confirmed (%s)", async (_, reply) => {
    const user = userEvent.setup();
    let saved = "Earlier note";
    const fetches = routeFetch([
      ["GET", PATH, () => jsonResponse({ ...PAIR, note: saved })],
      ["PUT", NOTE_PATH, () => { saved = "Check sources"; return reply(); }],
    ]);
    openComparison();
    const editor = await screen.findByLabelText("Specialist conclusion");
    await user.clear(editor);
    await user.type(editor, "Check  sources");
    const save = screen.getByRole("button", { name: "Save conclusion" });
    const download = screen.getByRole("button", { name: "Download comparison PDF" });
    await user.click(save);
    await waitFor(() => expect(editor).toBeEnabled());
    expect(editor).toHaveValue("Check  sources");
    expect(screen.getByRole("alert")).toHaveTextContent(/could not confirm/i);
    expect(screen.queryByText(/Conclusion (saved|removed)/)).toBeNull();
    expect(save).toBeDisabled();
    expect(download).toBeDisabled();
    expect(callsOf(fetches).map(call => call.method)).toEqual(["GET", "PUT"]);
    await user.click(screen.getByRole("button", { name: "Review saved conclusion" }));
    const panel = await screen.findByRole("region", { name: "Saved conclusion from server" });
    expect(panel).toHaveTextContent("Check sources");
    await user.click(within(panel).getByRole("button", { name: "Use saved conclusion" }));
    expect(editor).toHaveValue("Check sources");
    expect(download).toBeEnabled();
    expect(callsOf(fetches).map(call => call.method)).toEqual(["GET", "PUT", "GET"]);
  });

  it.each([
    ["complete", () => jsonResponse({ note: null }), true],
    ["missing", () => jsonResponse({}), false],
    ["ranged", () => ranged({ note: null }), false],
  ] as const)("only confirms a removal on an explicit null note (%s)", async (_, reply, confirmed) => {
    const user = userEvent.setup();
    const fetches = routeFetch([
      ["GET", PATH, () => jsonResponse({ ...PAIR, note: "Existing note" })],
      ["PUT", NOTE_PATH, reply],
    ]);
    openComparison();
    const editor = await screen.findByLabelText("Specialist conclusion");
    await user.clear(editor);
    await user.click(screen.getByRole("button", { name: "Save conclusion" }));
    await waitFor(() => expect(editor).toBeEnabled());
    expect(editor).toHaveValue("");
    expect(!!screen.queryByText("Conclusion removed.")).toBe(confirmed);
    if (!confirmed) {
      expect(screen.getByRole("alert")).toHaveTextContent(/could not confirm/i);
      expect(screen.getByRole("button", { name: "Save conclusion" })).toBeDisabled();
    }
    expect(screen.getByRole("button", { name: "Download comparison PDF" })).toHaveProperty("disabled", !confirmed);
    expect(callsOf(fetches).map(call => call.method)).toEqual(["GET", "PUT"]);
  });

  it.each([409, 200])("requires a reload if the server does not confirm the displayed conclusion (%s)", async status => {
    const user = userEvent.setup();
    let note = "First version";
    let revision = "";
    const fetches = routeFetch([
      ["GET", PATH, () => jsonResponse({ ...PAIR, note })],
      ["GET", PATH + ".pdf", ({ init }) => {
        revision = new Headers(init?.headers).get("X-Sora-Comparison-Revision") ?? "";
        return status === 409 ? jsonResponse({}, 409) : new Response("%PDF-other", {status: 200});
      }],
    ]);
    openComparison();
    await screen.findByDisplayValue(note);
    note = "Changed in another tab";
    const download = screen.getByRole("button", {name: "Download comparison PDF"});
    await user.click(download);
    expect(await screen.findByRole("alert")).toHaveTextContent(/Reload the comparison/);
    expect(download).toBeDisabled();
    expect(revision).toMatch(/^[a-f0-9]{64}$/);
    await user.click(screen.getByRole("button", {name: "Reload comparison"}));
    expect(await screen.findByDisplayValue(note)).toBeVisible();
    expect(callsOf(fetches).map(call => call.url)).toEqual([PATH, PATH + ".pdf", PATH]);
  });

  it("waits offline and reads only the current account's pair once on reconnect", async () => {
    const fetches = routeFetch([
      ["GET", PATH, ({ init }) => new Headers(init?.headers).get("Authorization") === "Bearer tok-b"
        ? jsonResponse({ ...PAIR, note: "Current account" }) : jsonResponse({}, 403)],
    ]);
    try {
      onlineManager.setOnline(false);
      openComparison();
      expect(screen.getByRole("status")).toHaveTextContent(/Offline/);
      act(() => seedSession(SPECIALIST_B, "tok-b"));
      expect(screen.queryByRole("table")).toBeNull();
      expect(fetches).not.toHaveBeenCalled();
      await act(async () => { onlineManager.setOnline(true); });
      expect(await screen.findByDisplayValue("Current account")).toBeVisible();
      expect(callsOf(fetches).map(call => call.url)).toEqual([PATH]);
    } finally {
      await act(async () => { onlineManager.setOnline(true); });
    }
  });

  it("hides stale evidence during an offline reload after a PDF conflict", async () => {
    let reads = 0;
    const fetches = routeFetch([
      ["GET", PATH, () => jsonResponse({ ...PAIR, note: ++reads === 1 ? "Stale" : "Verified" })],
      ["GET", PATH + ".pdf", () => jsonResponse({}, 409)],
    ]);
    openComparison();
    await screen.findByDisplayValue("Stale");
    await userEvent.click(screen.getByRole("button", { name: "Download comparison PDF" }));
    const reload = await screen.findByRole("button", { name: "Reload comparison" });
    try {
      await act(async () => { onlineManager.setOnline(false); });
      await userEvent.click(reload);
      expect(await screen.findByRole("status")).toHaveTextContent(/Offline/);
      expect(screen.queryByDisplayValue("Stale")).toBeNull();
      expect(screen.queryByRole("button", { name: /PDF|Reload comparison/ })).toBeNull();
      expect(reads).toBe(1);
      await act(async () => { onlineManager.setOnline(true); });
      expect(await screen.findByDisplayValue("Verified")).toBeVisible();
      expect(callsOf(fetches).map(call => call.url)).toEqual([PATH, PATH + ".pdf", PATH]);
    } finally {
      await act(async () => { onlineManager.setOnline(true); });
    }
  });

  it("does not queue a draft discard across an offline conflict", async () => {
    const fetches = routeFetch([
      ["GET", PATH, () => jsonResponse(PAIR)],
      ["PUT", NOTE_PATH, () => jsonResponse({}, 409)],
    ]);
    openComparison();
    const editor = await screen.findByLabelText("Specialist conclusion");
    await userEvent.type(editor, "My draft");
    await userEvent.click(screen.getByRole("button", { name: "Save conclusion" }));
    const discard = await screen.findByRole("button", { name: "Discard draft and reload" });
    try {
      await act(async () => { onlineManager.setOnline(false); });
      expect(discard).toBeDisabled();
      expect(screen.getByRole("button", { name: "Review saved conclusion" })).toBeDisabled();
      expect(screen.getByRole("status")).toHaveTextContent(/Offline/);
      await userEvent.click(discard);
      await userEvent.type(editor, " plus a change");
      await act(async () => { onlineManager.setOnline(true); });
      expect(discard).toBeEnabled();
      expect(editor).toHaveValue("My draft plus a change");
      expect(callsOf(fetches).map(call => call.url)).toEqual([PATH, NOTE_PATH]);
    } finally {
      await act(async () => { onlineManager.setOnline(true); });
    }
  });

  it("keeps the draft on a concurrent-write conflict and reloads only when asked", async () => {
    const user = userEvent.setup();
    let latest = "Initial note";
    const fetches = routeFetch([
      ["GET", PATH, () => jsonResponse({ ...PAIR, note: latest })],
      ["PUT", NOTE_PATH, () => { latest = "Other tab"; return jsonResponse({}, 409); }],
    ]);
    openComparison();
    const editor = await screen.findByLabelText("Specialist conclusion");
    await user.clear(editor);
    await user.type(editor, "My draft");
    await user.click(screen.getByRole("button", { name: "Save conclusion" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("another tab");
    expect(editor).toHaveValue("My draft");
    expect(screen.getByRole("button", { name: "Save conclusion" })).toBeDisabled();
    expect(callsOf(fetches)).toHaveLength(2);
    await user.click(screen.getByRole("button", { name: "Discard draft and reload" }));
    expect(await screen.findByDisplayValue("Other tab")).toBeVisible();
  });

  it("reviews a changed conclusion without writing, then checks the reviewed version on every save", async () => {
    const user = userEvent.setup();
    let latest: string | null = "First";
    const writes: unknown[] = [];
    const fetches = routeFetch([
      ["GET", PATH, () => jsonResponse({ ...PAIR, note: latest })],
      ["PUT", NOTE_PATH, ({ init }) => {
        const payload = JSON.parse(String(init?.body));
        writes.push(payload);
        if (payload.previous_note !== latest) return jsonResponse({}, 409);
        latest = payload.note;
        return jsonResponse({ note: latest });
      }],
    ]);
    openComparison();
    const editor = await screen.findByLabelText("Specialist conclusion");
    const save = screen.getByRole("button", { name: "Save conclusion" });
    const download = screen.getByRole("button", { name: "Download comparison PDF" });
    await user.clear(editor);
    await user.type(editor, "Сверить  расчёт");
    for (const [index, version] of ["Other tab", null].entries()) {
      latest = version;
      await user.click(save);
      const review = await screen.findByRole("button", { name: "Review saved conclusion" });
      expect(save).toBeDisabled();
      expect(download).toBeDisabled();
      await user.click(review);
      const panel = await screen.findByRole("region", { name: "Saved conclusion from server" });
      expect(panel).toHaveTextContent(version ?? "No saved conclusion.");
      expect(editor).toHaveValue("Сверить  расчёт");
      expect(save).toBeDisabled();
      await user.click(within(panel).getByRole("button", { name: "Keep my draft" }));
      expect(editor).toHaveValue("Сверить  расчёт");
      expect(download).toBeDisabled();
      expect(save).toBeEnabled();
      expect(writes).toHaveLength(index + 1);
    }
    await user.click(save);
    expect(await screen.findByText("Conclusion saved.")).toBeVisible();
    expect(download).toBeEnabled();
    expect(writes).toEqual(["First", "Other tab", null].map(previous_note => ({ note: "Сверить расчёт", previous_note })));
    expect(callsOf(fetches).map(call => call.method)).toEqual(["GET", "PUT", "GET", "PUT", "GET", "PUT"]);
  });

  it.each([
    ["network failure", jsonResponse({}, 503)],
    ["no access", jsonResponse({}, 404)],
    ["read only", jsonResponse({ ...PAIR, note: "Unrelated note", can_edit_note: false })],
    ["invalid value", jsonResponse({ ...PAIR, note: { text: "Unrelated note" } })],
    ["incomplete evidence", jsonResponse({ ...PAIR, note: "Unrelated note", evidence: { ...EVIDENCE, scores: [] } })],
    ["partial content", jsonResponse({ ...PAIR, note: "Unrelated note" }, 206)],
    ["ranged review", ranged({ ...PAIR, note: "Unrelated note" })],
    ["wrong variant", jsonResponse({ ...PAIR, note: "Unrelated note", variant: { ...VARIANT, id: 9 } })],
    ["broken link", jsonResponse({ ...PAIR, note: "Unrelated note", variant: { ...VARIANT, source_evaluation_id: 9 } })],
    ["different pair", jsonResponse({ ...PAIR, note: "Unrelated note", original: { ...ORIGINAL, id: 9 },
      variant: { ...VARIANT, source_evaluation_id: 9, variant_of_evaluation_id: 9,
        calculation_provenance: { ...PROVENANCE, variant_of: { evaluation_id: 9 } } } })],
  ] as const)("keeps a conflicted draft safe on %s and lets the user retry without a write", async (_, failure) => {
    const user = userEvent.setup();
    const reads = [jsonResponse(PAIR), failure, jsonResponse({ ...PAIR, note: "Current note" })];
    const fetches = routeFetch([
      ["GET", PATH, () => reads.shift()!],
      ["PUT", NOTE_PATH, () => jsonResponse({}, 409)],
    ]);
    openComparison();
    const editor = await screen.findByLabelText("Specialist conclusion");
    await user.type(editor, "Draft");
    const save = screen.getByRole("button", { name: "Save conclusion" });
    await user.click(save);
    await user.click(await screen.findByRole("button", { name: "Review saved conclusion" }));
    expect(await screen.findByText(/Could not load the saved conclusion/)).toBeVisible();
    expect(screen.queryByText("Unrelated note")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Keep my draft" })).not.toBeInTheDocument();
    expect(editor).toHaveValue("Draft");
    expect(save).toBeDisabled();
    const download = screen.getByRole("button", { name: "Download comparison PDF" });
    expect(download).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Review saved conclusion" }));
    await user.click(await screen.findByRole("button", { name: "Use saved conclusion" }));
    expect(editor).toHaveValue("Current note");
    expect(download).toBeEnabled();
    expect(save).toBeDisabled();
    expect(callsOf(fetches).map(call => call.method)).toEqual(["GET", "PUT", "GET", "GET"]);
  });

  it("cancels a pending conclusion review on account change and forgets the draft", async () => {
    const user = userEvent.setup();
    const held = deferred<Response>();
    const reads = [jsonResponse(PAIR), held.promise, jsonResponse({}, 404)];
    const fetches = routeFetch([
      ["GET", PATH, () => reads.shift()!],
      ["PUT", NOTE_PATH, () => jsonResponse({}, 409)],
    ]);
    openComparison();
    await user.type(await screen.findByLabelText("Specialist conclusion"), "Private draft");
    await user.click(screen.getByRole("button", { name: "Save conclusion" }));
    const review = await screen.findByRole("button", { name: "Review saved conclusion" });
    await user.dblClick(review);
    await waitFor(() => expect(callsOf(fetches)).toHaveLength(3));
    const request = fetches.mock.calls[2][1];
    expect(request?.cache).toBe("no-store");
    act(() => seedSession(SPECIALIST_B, "tok-b"));
    expect(await screen.findByRole("alert")).toHaveTextContent("Saved comparison unavailable");
    expect(request?.signal?.aborted).toBe(true);
    await act(async () => held.resolve(jsonResponse({ ...PAIR, note: "Other private note" })));
    expect(screen.queryByDisplayValue("Private draft")).not.toBeInTheDocument();
    expect(screen.queryByText("Other private note")).not.toBeInTheDocument();
    expect(callsOf(fetches)).toHaveLength(4);
  });

  it("explains a refused incomplete PDF and clears the warning after saving corrected text", async () => {
    const user = userEvent.setup();
    const note = "❌ Согласовать проект";
    routeFetch([
      ["GET", PATH, () => jsonResponse({ ...PAIR, note })],
      ["GET", PATH + ".pdf", () => jsonResponse({
        detail: { reason_code: "unsupported_pdf_characters", message: "Internal server message",
          section: "conclusion", can_edit_section: true },
      }, 422)],
      ["PUT", NOTE_PATH, () => jsonResponse({ note: "Не согласовывать" })],
    ]);
    openComparison();
    const editor = await screen.findByDisplayValue(note);
    await user.click(screen.getByRole("button", { name: "Download comparison PDF" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/font cannot display.*saved conclusion/);
    expect(alert).toHaveTextContent(/Replace.*save/);
    expect(alert).not.toHaveTextContent("Internal server message");
    expect(editor).toHaveValue(note);
    expect(editor).toBeEnabled();
    await user.clear(editor);
    await user.type(editor, "Не согласовывать");
    await user.click(screen.getByRole("button", { name: "Save conclusion" }));
    expect(await screen.findByText("Conclusion saved.")).toBeVisible();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it.each([
    [false, "conclusion", true, /saved conclusion.*on screen/],
    [true, "conclusion", false, /saved conclusion.*on screen/],
    [true, "assessment", true, /saved assessment.*on screen/],
    [true, "unexpected", true, /Review the saved text on screen/],
    [true, undefined, true, /Review the saved text on screen/],
  ] as const)("never suggests editing without matching ownership and section (%s, %s, %s)", async (editable, section, permitted, message) => {
    const user = userEvent.setup();
    const fetches = routeFetch([
      ["GET", PATH, () => jsonResponse({ ...PAIR, can_edit_note: editable, note: "Original text" })],
      ["GET", PATH + ".pdf", () => jsonResponse({
        detail: { reason_code: "unsupported_pdf_characters", message: "Internal server message",
          section, can_edit_section: permitted },
      }, 422)],
    ]);
    openComparison();
    await user.click(await screen.findByRole("button", { name: "Download comparison PDF" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(message);
    expect(alert).not.toHaveTextContent(/Replace|Internal server message/);
    if (!editable) expect(screen.queryByLabelText("Specialist conclusion")).not.toBeInTheDocument();
    expect(callsOf(fetches).map(call => call.method)).toEqual(["GET", "GET"]);
  });

  it("ignores a private PDF correction hint after switching accounts", async () => {
    const user = userEvent.setup();
    const held = deferred<Response>();
    const fetches = routeFetch([
      ["GET", PATH, ({ init }) => new Headers(init?.headers).get("Authorization") === "Bearer tok-a"
        ? jsonResponse({ ...PAIR, note: "Private conclusion" }) : jsonResponse({}, 404)],
      ["GET", PATH + ".pdf", () => held.promise],
    ]);
    openComparison();
    await user.click(await screen.findByRole("button", { name: "Download comparison PDF" }));
    await waitFor(() => expect(callsOf(fetches)).toHaveLength(2));
    act(() => seedSession(SPECIALIST_B, "tok-b"));
    expect(await screen.findByRole("alert")).toHaveTextContent("Saved comparison unavailable");
    await act(async () => held.resolve(jsonResponse({ detail: {
      reason_code: "unsupported_pdf_characters", section: "conclusion", can_edit_section: true,
    } }, 422)));
    expect(screen.queryByText(/font cannot display/)).not.toBeInTheDocument();
    expect(screen.queryByDisplayValue("Private conclusion")).not.toBeInTheDocument();
  });

  it.each(["Solar original", "Solar variant", "Back to history"])("keeps an unsaved draft when cancelling %s", async link => {
    const user = userEvent.setup();
    const leave = vi.spyOn(window, "confirm").mockReturnValue(false);
    const fetches = serve();
    openComparison();
    const editor = await screen.findByLabelText("Specialist conclusion");
    await user.type(editor, "Check unit");
    const destination = screen.getByRole("link", { name: link });
    await user.click(destination);
    expect(leave).toHaveBeenCalledOnce();
    expect(editor).toHaveValue("Check unit");
    expect(callsOf(fetches).map(call => call.method)).toEqual(["GET"]);
    const unload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(unload);
    expect(unload.defaultPrevented).toBe(true);
    leave.mockReturnValue(true);
    await user.click(destination);
    expect(await screen.findByText("Left comparison")).toBeVisible();
    expect(window.dispatchEvent(new Event("beforeunload", { cancelable: true }))).toBe(true);
    expect(callsOf(fetches)).toHaveLength(1);
  });

  it("allows on-page review and removes the guard after discarding a draft", async () => {
    const user = userEvent.setup();
    const leave = vi.spyOn(window, "confirm").mockReturnValue(false);
    serve({ evidence: { ...EVIDENCE, changes: Array(3).fill(EVIDENCE.changes[0]).map(
      (entry, i) => ({ ...entry, label: "Input " + i })) } });
    openComparison();
    const editor = await screen.findByLabelText("Specialist conclusion");
    await user.type(editor, "Review");
    await user.click(screen.getByRole("link", { name: "See all changed inputs" }));
    expect(editor).toHaveValue("Review");
    await user.click(screen.getByRole("button", { name: "Discard draft" }));
    await user.click(screen.getByRole("link", { name: "Back to history" }));
    expect(await screen.findByText("Left comparison")).toBeVisible();
    expect(leave).not.toHaveBeenCalled();
  });

  it("protects a pending write and a conflict but never prevents an account change", async () => {
    const user = userEvent.setup();
    const leave = vi.spyOn(window, "confirm").mockReturnValue(false);
    const held = deferred<Response>();
    routeFetch([
      ["GET", PATH, ({ init }) => new Headers(init?.headers).get("Authorization") === "Bearer tok-a"
        ? jsonResponse(PAIR) : jsonResponse({}, 404)],
      ["PUT", NOTE_PATH, () => held.promise],
    ]);
    openComparison();
    const editor = await screen.findByLabelText("Specialist conclusion");
    await user.type(editor, "Unsaved");
    await user.click(screen.getByRole("button", { name: "Save conclusion" }));
    await screen.findByRole("button", { name: "Saving…" });
    const back = screen.getByRole("link", { name: "Back to history" });
    await user.click(back);
    expect(leave).toHaveBeenCalledOnce();
    await act(async () => held.resolve(jsonResponse({}, 409)));
    await screen.findByRole("button", { name: "Review saved conclusion" });
    await user.click(back);
    expect(leave).toHaveBeenCalledTimes(2);
    expect(editor).toHaveValue("Unsaved");
    act(() => seedSession(SPECIALIST_B, "tok-b"));
    expect(await screen.findByRole("alert")).toHaveTextContent("Saved comparison unavailable");
    expect(window.dispatchEvent(new Event("beforeunload", { cancelable: true }))).toBe(true);
    await user.click(screen.getByRole("link", { name: "Back to history" }));
    expect(await screen.findByText("Left comparison")).toBeVisible();
    expect(leave).toHaveBeenCalledTimes(2);
  });

  it("allows opening a separate tab and stops warning after a successful save", async () => {
    const user = userEvent.setup();
    const leave = vi.spyOn(window, "confirm").mockReturnValue(false);
    routeFetch([
      ["GET", PATH, () => jsonResponse(PAIR)],
      ["PUT", NOTE_PATH, () => jsonResponse({ note: "Save this" })],
    ]);
    openComparison();
    const editor = await screen.findByLabelText("Specialist conclusion");
    await user.type(editor, "Save this");
    const link = screen.getByRole("link", { name: "Solar original" });
    // Inspect the event at the link, then stop jsdom from opening a new tab.
    let intercepted = false;
    link.addEventListener("click", event => {
      intercepted = event.defaultPrevented;
      event.preventDefault();
    }, { once: true });
    link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true }));
    expect(intercepted).toBe(false);
    expect(editor).toHaveValue("Save this");
    await user.click(screen.getByRole("button", { name: "Save conclusion" }));
    expect(await screen.findByText("Conclusion saved.")).toBeVisible();
    expect(window.dispatchEvent(new Event("beforeunload", { cancelable: true }))).toBe(true);
    await user.click(link);
    expect(await screen.findByText("Left comparison")).toBeVisible();
    expect(leave).not.toHaveBeenCalled();
  });
});
