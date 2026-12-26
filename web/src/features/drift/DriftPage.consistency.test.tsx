import { afterEach, describe, expect, it, vi } from "vitest";
import { act, screen, waitFor } from "@testing-library/react";
import { DriftPage } from "./DriftPage";
import { useAuth } from "@/store/auth";
import { isMock } from "@/api/mock";
import { ADMIN, jsonResponse, renderWithQuery, routeFetch } from "@/test/utils";

vi.mock("@/api/mock", async (original) => ({
  ...(await original<typeof import("@/api/mock")>()), isMock: false,
}));

const realFetch = globalThis.fetch;

const feature = (drift: boolean) => ({
  budget: {
    baseline_mean: 10, baseline_std: 2, current_mean: drift ? 20 : 10,
    z_score: drift ? 5 : 0, drift, drift_level: drift ? "HIGH" : "LOW", severity: drift ? "high" : "low",
  },
  co2_reduction: {
    baseline_mean: 5, baseline_std: 1, current_mean: 5,
    z_score: 0, drift: false, drift_level: "LOW", severity: "low",
  },
});

const report = (drift: boolean) => ({
  status: drift ? "drift_detected" : "stable",
  timestamp: "2026-12-17T00:00:00Z",
  observations: 24,
  drift_detected: drift,
  drift_score: drift ? 0.5 : 0,
  drifted_features: drift ? ["budget"] : [],
  features: feature(drift),
  recent_alerts: [],
});

function show(body: unknown, baseline: unknown = { exists: true, n_samples: 40, feature_count: 2 }) {
  return routeFetch([
    ["GET", /\/mlops\/drift$/, () => jsonResponse(body)],
    ["GET", /\/mlops\/drift\/baseline$/, () => jsonResponse(baseline)],
  ], () => jsonResponse({}, 503));
}

describe("DriftPage report consistency", () => {
  afterEach(() => {
    useAuth.setState({ user: null });
    globalThis.fetch = realFetch;
    vi.restoreAllMocks();
  });

  it("runs against production API mode", () => {
    expect(isMock).toBe(false);
  });

  it.each([
    ["stable", false, "STABLE"],
    ["drift_detected", true, "DRIFT DETECTED"],
  ] as const)("shows the consistent %s verdict and matching feature details", async (_status, drift, verdict) => {
    show(report(drift));
    const { container } = renderWithQuery(<DriftPage />);

    expect(await screen.findByText(verdict)).toBeVisible();
    expect(container.textContent).toContain(drift ? "50%" : "0%");
    expect(container.textContent).toContain("across 2 model features");
    expect(container.textContent).toContain("24");
    expect(screen.getByRole("rowheader", { name: "Budget" })).toHaveAttribute("title", "budget");
    expect(screen.getByRole("rowheader", { name: "CO₂ reduction" })).toHaveAttribute("title", "co2_reduction");
  });

  const inconsistentReports = [
    ["no comparable feature", { ...report(false), features: {} }],
    ["only unmeasurable inputs", { ...report(false), features: { budget: {drift: false, reason: "no numeric observations"} } }],
    ["zero observations", { ...report(false), observations: 0 }],
    ["duplicate names", { ...report(true), drifted_features: ["budget","budget"], drift_score: 1 }],
    ["substituted name", { ...report(true), drifted_features: ["co2_reduction"] }],
    ["stable with a positive score", { ...report(false), drift_score: .1 }],
    ["stable with missing stats", { ...report(false), features: { budget: { drift: false } } }],
    ["stable with an alert", { ...report(false), recent_alerts: [{ feature: "budget", message: "Drift detected for budget" }] }],
    ["status contradicts flag", { ...report(false), status: "drift_detected" }],
    ["fractional observation count", { ...report(false), observations: 24.5 }],
    ["score contradicts drifted feature names", { ...report(true), drift_score: 0 }],
    ["drifted feature list contradicts flags", { ...report(true), drifted_features: [] }],
    ["feature flags contradict list", { ...report(true), features: feature(false) }],
    ["stable report lists a drifted feature", { ...report(false), drifted_features: ["budget"] }],
  ] as const;

  it.each(inconsistentReports)("rejects an incomplete report: %s", async (_case, payload) => {
    show(payload);
    const { container } = renderWithQuery(<DriftPage />);
    await waitFor(() => expect(container.textContent).toContain("Drift report incomplete"));
    expect(container.textContent).not.toContain("STABLE");
    expect(container.textContent).not.toContain("DRIFT DETECTED");
  });

  it("explains incompatible inputs without suggesting that a longer wait will fix them", async () => {
    show({ status: "insufficient_data", reason_code: "no_comparable_features",
      drift_detected: false, drift_score: 0, observations: 24 });
    renderWithQuery(<DriftPage />);
    expect(await screen.findByText("No comparable inputs")).toBeVisible();
    expect(screen.queryByText("WAITING FOR DATA")).toBeNull();
    expect(screen.queryByText("STABLE")).toBeNull();
  });

  it.each([{ exists: true }, { exists: true, fitted: false, n_samples: 1, feature_count: 1 },
    { exists: true, n_samples: -1, feature_count: 1 }])("disables admin changes with an incomplete baseline", async baseline => {
    useAuth.setState({ user: ADMIN });
    show(report(false), baseline);
    const { container } = renderWithQuery(<DriftPage />);
    expect(await screen.findByText("Reference sample status unavailable.")).toBeVisible();
    expect(container.textContent).not.toContain("undefined samples");
    const controls = screen.getAllByRole("button", { name: /baseline|simulate/i });
    expect(controls).toHaveLength(4);
    for (const control of controls) expect(control).toBeDisabled();
  });

  it("drops a cached stable verdict on a bad refresh and retries using fresh evidence", async () => {
    const body = report(false);
    show(body);
    const { queryClient } = renderWithQuery(<DriftPage />);
    expect(await screen.findByText("STABLE")).toBeVisible();
    body.drift_score = .5;
    await act(async () => { await queryClient.invalidateQueries({ queryKey: ["drift"] }); });
    expect(await screen.findByText("Drift report incomplete")).toBeVisible();
    expect(screen.queryByText("STABLE")).toBeNull();
    Object.assign(body, report(true));
    await act(async () => { screen.getByRole("button", { name: "Retry" }).click(); });
    expect(await screen.findByText("DRIFT DETECTED")).toBeVisible();
    expect(screen.queryByText("Drift report incomplete")).toBeNull();
  });

  it("keeps guest controls hidden and sends no POST requests", async () => {
    useAuth.setState({ user: null });
    const fetch = show(report(false));
    renderWithQuery(<DriftPage />);

    expect(await screen.findByText("STABLE")).toBeVisible();
    expect(screen.queryByRole("button", { name: /fit baseline|delete baseline|simulate/i })).toBeNull();
    await waitFor(() => expect(fetch.mock.calls.some(([, init]) => String(init?.method ?? "GET").toUpperCase() === "POST")).toBe(false));
  });
});
