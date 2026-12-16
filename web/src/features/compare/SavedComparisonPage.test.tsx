import { act, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CalculationProvenance, HistoryItem } from "@/api/endpoints/history";
import { useAuth } from "@/store/auth";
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
  </Routes></MemoryRouter>);
}
function serve(original: HistoryItem = ORIGINAL, variant: HistoryItem = VARIANT) {
  return routeFetch([
    ["GET", "/api/v1/history/8", () => jsonResponse(variant)],
    ["GET", "/api/v1/history/7", () => jsonResponse(original)],
  ]);
}

beforeEach(() => {
  vi.restoreAllMocks();
  seedSession(SPECIALIST_A, "tok-a");
});

describe("saved comparison", () => {
  it("uses only the linked snapshots, with stable recorded scores and changed inputs", async () => {
    const fetches = serve();
    const first = openComparison();
    const scores = await screen.findByRole("table", { name: "ESG scores" });
    const row = within(scores).getByRole("row", { name: /Total ESG index/ });
    expect(within(row).getAllByRole("cell").map(cell => cell.textContent)).toEqual(["59.23", "61.48", "+2.25"]);
    const inputs = screen.getByRole("table", { name: "Changed inputs" });
    const budget = within(inputs).getByRole("row", { name: /Budget/ });
    expect(within(budget).getAllByRole("cell").map(cell => cell.textContent)).toEqual(["100,000 USD", "175,000 USD"]);
    expect(within(inputs).queryByRole("row", { name: /Country/ })).not.toBeInTheDocument();
    expect(callsOf(fetches).map(({ method, url }) => [method, url])).toEqual([
      ["GET", "/api/v1/history/8"], ["GET", "/api/v1/history/7"],
    ]);
    for (const [, init] of fetches.mock.calls) {
      expect(init?.cache).toBe("no-store");
      expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer tok-a");
    }

    first.unmount();
    openComparison();
    const reopened = await screen.findByRole("row", { name: /Total ESG index/ });
    expect(within(reopened).getAllByRole("cell").map(cell => cell.textContent)).toEqual(["59.23", "61.48", "+2.25"]);
    expect(callsOf(fetches)).toHaveLength(4);
  });

  it("retains stored values and labels when the methodology and model differ", async () => {
    serve(ORIGINAL, { ...VARIANT, calculation_provenance: {
      ...PROVENANCE, methodology: { ...METHOD, weights: { environment: 0.5, social: 0.2, economic: 0.3 } },
      model: { status: "confirmed", identity: "active:later" },
    } });
    openComparison();
    const row = await screen.findByRole("row", { name: /Total ESG index/ });
    expect(within(row).getAllByRole("cell").map(cell => cell.textContent)).toEqual(["59.23", "61.48", "—"]);
    expect(screen.getByText(/methodologies or weights differ/)).toBeInTheDocument();
    expect(screen.getByText(/different recorded models/)).toBeInTheDocument();
    expect(screen.getByText("Bundled seed model: seed:baseline")).toBeInTheDocument();
    expect(screen.getByText("Activated model: active:later")).toBeInTheDocument();
  });

  it("labels a formula probability and keeps it distinct from the original's model estimate", async () => {
    serve(ORIGINAL, { ...VARIANT, calculation_provenance: {
      ...PROVENANCE, methodology: { ...METHOD, id: "sora-esg-macro-v1", calculation_kind: "macro_formula" },
      model: { status: "not_applicable", identity: null },
    } });
    openComparison();
    expect(await screen.findByText("Formula-based success probability · unvalidated")).toBeInTheDocument();
    expect(screen.getByText("ML success probability · unvalidated")).toBeInTheDocument();
    expect(screen.getByText("The probability sources differ between the records.")).toBeInTheDocument();
    expect(screen.getByText(/methodologies or weights differ/)).toBeInTheDocument();
  });

  it("keeps unavailable legacy scores and an entered zero distinct", async () => {
    serve({ ...ORIGINAL, calculation_provenance: null, total_score: null, co2_reduction: null },
      { ...VARIANT, co2_reduction: 0, calculation_provenance: {
        ...PROVENANCE, inputs: [{ name: "co2_reduction", value: 0, unit: "tCO2e/year" }],
        model: { status: "unknown" },
      } });
    openComparison();
    const row = await screen.findByRole("row", { name: /Total ESG index/ });
    expect(within(row).getAllByRole("cell").map(cell => cell.textContent)).toEqual(["Not recorded", "61.48", "—"]);
    const input = screen.getByRole("row", { name: /CO₂ reduction/ });
    expect(within(input).getAllByRole("cell").map(cell => cell.textContent)).toEqual(["Not recorded", "0 tCO2e/year"]);
    expect(screen.getByText(/shared model identity could not be verified/)).toBeInTheDocument();
  });

  it.each([null, 999])("does not fetch an unavailable or mismatched original %s", async source => {
    const fetches = serve(ORIGINAL, { ...VARIANT, source_evaluation_id: source });
    openComparison();
    expect(await screen.findByRole("alert")).toHaveTextContent("Saved comparison unavailable");
    expect(callsOf(fetches).map(call => call.url)).toEqual(["/api/v1/history/8"]);
    expect(screen.queryByText("Solar variant")).not.toBeInTheDocument();
  });

  it.each([8, 7])("shows the same empty failure for a forbidden or missing record %s", async missing => {
    const fetches = routeFetch([
      ["GET", "/api/v1/history/8", () => missing === 8 ? jsonResponse({}, 404) : jsonResponse(VARIANT)],
      ["GET", "/api/v1/history/7", () => jsonResponse({}, 404)],
    ]);
    openComparison();
    expect(await screen.findByRole("alert")).toHaveTextContent("Saved comparison unavailable");
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    expect(screen.queryByText("Solar variant")).not.toBeInTheDocument();
    expect(callsOf(fetches)).toHaveLength(missing === 8 ? 1 : 2);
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

  it("drops a late original from the previous account", async () => {
    const held = deferred<Response>();
    const fetches = routeFetch([
      ["GET", "/api/v1/history/8", ({ init }) => new Headers(init?.headers).get("Authorization") === "Bearer tok-a"
        ? jsonResponse(VARIANT) : jsonResponse({}, 404)],
      ["GET", "/api/v1/history/7", () => held.promise],
    ]);
    openComparison();
    await waitFor(() => expect(callsOf(fetches).map(call => call.url)).toContain("/api/v1/history/7"));

    act(() => seedSession(SPECIALIST_B, "tok-b"));
    expect(await screen.findByRole("alert")).toHaveTextContent("Saved comparison unavailable");
    await act(async () => held.resolve(jsonResponse(ORIGINAL)));
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    expect(screen.queryByText("Solar original")).not.toBeInTheDocument();
    expect(callsOf(fetches).map(call => call.url)).toEqual(["/api/v1/history/8", "/api/v1/history/7", "/api/v1/history/8"]);
  });
});
