/** Numeric validity checks for MLOps measurements in production mode. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { screen } from "@testing-library/react";

vi.mock("@/api/mock", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/mock")>();
  return { ...actual, isMock: false };
});

const chart = vi.hoisted(() => ({ data: [] as Array<{ name: string; value: number | null }> }));
vi.mock("recharts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("recharts")>();
  return { ...actual, ResponsiveContainer: ({ children }: { children: React.ReactNode }) => children,
    BarChart: ({ data }: { data: Array<{ name: string; value: number | null }> }) => { chart.data = data; return null; } };
});
vi.mock("./RetrainLogPanel", () => ({ RetrainLogPanel: () => null }));
vi.mock("./FeatureImportancePanel", () => ({ FeatureImportancePanel: () => null }));
vi.mock("./SchedulerPanel", () => ({ SchedulerPanel: () => null }));

import { MlopsHealthPage } from "./MlopsHealthPage";
import { renderWithQuery } from "@/test/utils";

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });
const health = { model_status: "healthy", drift_status: "stable", observations_tracked: 147 };
const status = { model_version: "seed:test", fell_back: false, current_threshold: 0.37, meta: { algorithm: "RF", total_samples: 10 }, retrain_history: [] };
const metrics = { model_version: "seed:test", fell_back: false, metrics: { accuracy: 0.8, f1_score: 0.7, roc_auc: 0.9, best_f1: 0.75, train_samples: 8, test_samples: 2 }, models_available: [] };
function render(parts = { health, status, metrics }) {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    const body = url.includes("/mlops/health") ? parts.health : url.includes("/model/status") ? parts.status : url.includes("/model/metrics") ? parts.metrics : [];
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  renderWithQuery(<MlopsHealthPage />);
}
const loaded = () => screen.findByText("MLOps Control Room");
function kpi(label: string) {
  const node = screen.getAllByText(label).find((el) => el.className.includes("kpi-lbl"))?.parentElement?.querySelector(".kpi-val");
  if (!node) throw new Error(`Missing KPI ${label}`);
  return node.textContent?.trim();
}

describe("MLOps metric numeric validity", () => {
  beforeEach(() => { vi.restoreAllMocks(); chart.data = []; });
  it("keeps valid readings and a true zero measurable", async () => {
    render({ health: { ...health, observations_tracked: 0 }, status: { ...status, current_threshold: 0 }, metrics: { ...metrics, metrics: { ...metrics.metrics, accuracy: 0 } } });
    await loaded();
    expect(screen.getByText("accuracy 0.000")).toBeInTheDocument();
    expect(kpi("Observations")).toBe("0");
    expect(kpi("Threshold")).toBe("0.00");
    expect(chart.data.find((x) => x.name === "f1")?.value).toBe(0.7);
  });
  it.each(["accuracy", "roc_auc", "f1_score", "best_f1"] as const)("rejects out-of-range %s", async (key) => {
    const value = key === "accuracy" ? -0.1 : 1.01;
    render({ health, status, metrics: { ...metrics, metrics: { ...metrics.metrics, [key]: value } } });
    await loaded();
    const label = key === "f1_score" ? "f1" : key;
    expect(screen.getByText(`${label} unavailable`)).toBeInTheDocument();
    expect(chart.data.find((x) => x.name === label)?.value).toBeNull();
  });
  it.each([
    ["train_samples", 1.5], ["train_samples", -1], ["test_samples", 2.5], ["test_samples", -1],
  ] as const)("does not report invalid split count %s=%s", async (key, value) => {
    render({ health, status, metrics: { ...metrics, metrics: { ...metrics.metrics, [key]: value } } });
    await loaded();
    expect(screen.getByText("Invalid split counts. Sample sizes withheld.")).toBeInTheDocument();
  });
  it.each([["observations_tracked", 1.5], ["observations_tracked", -1]] as const)("shows invalid observation count as dash", async (_key, value) => {
    render({ health: { ...health, observations_tracked: value }, status, metrics });
    await loaded();
    expect(kpi("Observations")).toBe("—");
  });
  it("shows a threshold above one as a dash", async () => {
    render({ health, status: { ...status, current_threshold: 1.01 }, metrics });
    await loaded();
    expect(kpi("Threshold")).toBe("—");
  });
});
