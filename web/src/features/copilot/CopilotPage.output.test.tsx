import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("@/api/mock", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/mock")>();
  return { ...actual, isMock: false };
});

import { CopilotPage } from "./CopilotPage";
import { ANALYST, renderWithQuery } from "@/test/utils";
import { useAuth } from "@/store/auth";

const RECOMMENDATION = "Verify the emissions baseline.";
const explanation = Array.from({ length: 9 }, (_, i) => ({
  feature: ["co2_reduction", "budget", "social_impact", "duration_months", "budget_per_month", "co2_per_dollar", "efficiency_score", "year", "quarter"][i],
  value: i === 0 ? 0.833 : 0,
  shap_value: i === 0 ? 0.31 : i === 1 ? -0.07 : 0,
  direction: i === 0 ? "positive" : "negative",
  impact: i < 2 ? "medium" : "low",
}));
const EXPLAIN = { prediction: 1, probability: 64, base_value: 0.4, explanation, all_features: [] };
const ANSWER = {
  verdict: { label: "High scenario assumption", level: "high" }, probability: 0.87,
  confidence: "unassessed",
  key_drivers: { positive: [{ feature: "co2_reduction", feature_label: "CO2 reduction", shap_value: 0.31 }], negative: [] },
  risks: [], recommendation: RECOMMENDATION, model_version: "v5", explanation_mode: "smart_template",
  sources: [], compliance: { passed: true, pii_findings: [], bias_findings: [], policy_violations: [], redacted_text: RECOMMENDATION, risk_score: 0, engine: "regex-v1" },
  session_id: "sess-output",
};
const json = (payload: unknown, status = 200) => new Response(JSON.stringify(payload), {
  status, headers: { "content-type": "application/json" },
});

function backend(copilot: (body: {probability:number}) => Response = body => json({ ...ANSWER, probability: body.probability })) {
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/predict/explain")) return json(EXPLAIN);
    if (url.endsWith("/copilot/explain")) return copilot(JSON.parse(String(init?.body)));
    if (url.endsWith("/copilot/sessions")) return json({ sessions: [] });
    throw new Error("unexpected request: " + url);
  }) as unknown as typeof fetch;
}
const generate = () => userEvent.click(screen.getByRole("button", { name: "Generate AI Explanation" }));
const renderPage = () => renderWithQuery(<CopilotPage />);

describe("CopilotPage output validation", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useAuth.setState({ user: ANALYST });
    try { localStorage.clear(); } catch { /* not fatal */ }
  });

  it("accepts a valid response when manual assumption and model estimate differ", async () => {
    backend();
    renderPage();
    await generate();
    await screen.findByText(RECOMMENDATION);
    expect(screen.getByText(/SHAP explains the experimental model estimate of 64.00%/)).toBeVisible();
    expect(screen.getByText("Success probability (your assumption)")).toBeInTheDocument();
  });

  it.each(["probability mismatch", "null positive driver", "wrong sources type", "wrong compliance type", "partial response", "missing chat ID", "wrong chat ID"])(
    "shows an alert and removes the previous output for %s", async fault => {
      let invalid = false;
      backend(() => {
        if (!invalid) return json(ANSWER);
        const answer: Record<string, unknown> = { ...ANSWER, key_drivers: { ...ANSWER.key_drivers, positive: [...ANSWER.key_drivers.positive] } };
        let status = 200;
        if (fault === "probability mismatch") answer.probability = 0.12;
        if (fault === "null positive driver") answer.key_drivers = { ...ANSWER.key_drivers, positive: [null] };
        if (fault === "wrong sources type") answer.sources = "not-an-array";
        if (fault === "wrong compliance type") answer.compliance = [];
        if (fault === "missing chat ID") delete answer.session_id;
        if (fault === "wrong chat ID") answer.session_id = "another-chat";
        if (fault === "partial response") status = 206;
        return json(answer, status);
      });
      renderPage();
      await generate();
      await screen.findByText(RECOMMENDATION);
      invalid = true;
      await generate();
      await waitFor(() => expect(screen.getByRole("alert")).toBeVisible());
      expect(screen.queryByText(RECOMMENDATION)).toBeNull();
    },
  );
});
