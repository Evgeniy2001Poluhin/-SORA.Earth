import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { onlineManager } from "@tanstack/react-query";
import { CopilotPage } from "./CopilotPage";
import { ANALYST, renderWithQuery } from "@/test/utils";
import { useAuth } from "@/store/auth";
import { callsOf } from "@/test/http";

vi.mock("@/api/mock", async (original) => ({
  ...(await original<typeof import("@/api/mock")>()), isMock: false,
}));

const realFetch = globalThis.fetch;
const explain = { prediction: 1, probability: 70, base_value: 0.5,
  explanation: [
    { feature: "co2_reduction", value: 8000, shap_value: 0.3, direction: "positive", impact: "high" },
    { feature: "budget", value: 2000000, shap_value: -0.1, direction: "negative", impact: "medium" },
    ...["social_impact", "duration_months", "budget_per_month", "co2_per_dollar", "efficiency_score", "year", "quarter"]
      .map(feature => ({ feature, value: 0, shap_value: 0, direction: "negative", impact: "low" })),
  ], all_features: [] };
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200,
  headers: { "content-type": "application/json" } });

function backend() {
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/predict/explain")) return json(explain);
    if (url.endsWith("/copilot/sessions")) return json({ sessions: [] });
    const probability = JSON.parse(String(init?.body)).probability;
    const compliance = { passed:true, pii_findings:[], bias_findings:[], policy_violations:[],
      redacted_text:"Synthetic control.", risk_score:0, engine:"test" };
    if (url.endsWith("/copilot/explain")) return json({
      probability, session_id:"synthetic-offline", confidence:"unassessed", verdict:{label:"Scenario assumption",level:"moderate"},
      key_drivers:{positive:[],negative:[]}, recommendation:"Synthetic control.",
      risks:[], model_version:"v5", explanation_mode:"smart_template", compliance, sources:[],
    });
    if (url.endsWith("/copilot/explain/stream")) return new Response([
      {type:"meta",probability,rag_query:"test",session_id:"synthetic-offline"}, {type:"token",value:"Synthetic control."},
      {type:"done",sources:[],compliance},
    ].map(e => "data: " + JSON.stringify(e) + "\n\n").join(""), {headers:{"Content-Type":"text/event-stream"}});
    throw new Error("unexpected request: " + url);
  });
  globalThis.fetch = fetch as unknown as typeof globalThis.fetch;
  return fetch;
}
const calculationCalls = (fetch: ReturnType<typeof backend>) => callsOf(fetch)
  .filter(call => call.url.endsWith("/predict/explain") || call.url.endsWith("/copilot/explain")
    || call.url.endsWith("/copilot/explain/stream"));

afterEach(() => {
  cleanup();
  onlineManager.setOnline(true);
  globalThis.fetch = realFetch;
  useAuth.setState({ user: null });
});

describe("Copilot offline calculation intent", () => {
  it.each(["form", "HIGH", "MODERATE", "LOW", "stream"])(
    "%s is not queued on reconnect and requires a fresh click", async action => {
      useAuth.setState({ user: ANALYST });
      const fetch = backend();
      const {container} = renderWithQuery(<CopilotPage />);
      const budget = container.querySelector<HTMLInputElement>('input[name="budget"]')!;
      await userEvent.clear(budget);
      await userEvent.type(budget, "123456");
      if (action === "stream") await userEvent.click(screen.getByLabelText(/Stream mode/));
      const button = () => screen.getByRole("button", {
        name: action === "stream" ? /Stream AI Explanation/ : action === "form" ? "Generate AI Explanation" : action,
      });
      onlineManager.setOnline(false);
      await userEvent.click(button());
      await act(async () => { onlineManager.setOnline(true); });
      expect(calculationCalls(fetch)).toHaveLength(0);
      expect(await screen.findByRole("alert")).toHaveTextContent(/offline/i);
      const budgets: Record<string, number> = {HIGH:2_000_000, MODERATE:1_500_000, LOW:5_000_000};
      expect(budget).toHaveValue(budgets[action] ?? 123456);
      await userEvent.click(button());
      await screen.findByText("Synthetic control.");
      await waitFor(() => expect(calculationCalls(fetch)).toHaveLength(2));
      expect(calculationCalls(fetch).filter(call => call.url.endsWith("/predict/explain"))).toHaveLength(1);
      expect(calculationCalls(fetch).filter(call => call.url.endsWith(action === "stream"
        ? "/copilot/explain/stream" : "/copilot/explain"))).toHaveLength(1);
    },
  );
});
