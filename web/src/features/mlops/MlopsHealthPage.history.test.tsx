/**
 * Malformed production payloads must not crash the MLOps page or appear as data.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { screen, within } from "@testing-library/react";

vi.mock("@/api/mock", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/mock")>();
  return { ...actual, isMock: false };
});

vi.mock("./RetrainLogPanel", () => ({ RetrainLogPanel: () => null }));
vi.mock("./FeatureImportancePanel", () => ({ FeatureImportancePanel: () => null }));
vi.mock("./SchedulerPanel", () => ({ SchedulerPanel: () => null }));

import { MlopsHealthPage } from "./MlopsHealthPage";
import { renderWithQuery } from "@/test/utils";

const HEALTH = { model_status: "healthy", drift_status: "stable", observations_tracked: 7 };
const STATUS = { model_version: "seed:v9", fell_back: false, current_threshold: 0.4, retrain_history: [] };
const METRICS = { model_version: "seed:v9", fell_back: false,
  metrics: { accuracy: 0.8, f1_score: 0.7, roc_auc: 0.75, best_f1: 0.7 },
  models_available: ["model.pkl"],
};
const RUN = {
  started_at: "2026-05-07T15:11:32Z",
  finished_at: "2026-05-07T15:17:52Z",
  duration_sec: 380,
  status: "success",
  trigger_source: "scheduled",
  model_version: "v9",
  metrics: { accuracy: 0.8 },
};

function stub(parts: { health?: unknown; status?: unknown; metrics?: unknown } = {}) {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    const body = url.includes("/mlops/health")
      ? (parts.health ?? HEALTH)
      : url.includes("/model/status")
        ? (parts.status ?? STATUS)
        : url.includes("/model/metrics")
          ? (parts.metrics ?? METRICS)
          : [];
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
}

const load = async () => {
  renderWithQuery(<MlopsHealthPage />);
  await screen.findByText("MLOps Control Room");
};

const history = () => {
  const heading = screen.getByText(/^Retrain history/);
  const section = heading.closest<HTMLElement>(".mlops-section");
  if (!section) throw new Error("missing retrain history section");
  return section;
};

const realFetch = globalThis.fetch;
beforeEach(() => vi.restoreAllMocks());
afterEach(() => { globalThis.fetch = realFetch; });

describe("malformed history and KPI payloads", () => {
  it.each([null, { nested: { status: "success" } }])(
    "handles malformed retrain_history: %j",
    async (value) => {
      stub({ status: { ...STATUS, retrain_history: [value] } });
      await load();
      expect(within(history()).getByText("unavailable")).toBeInTheDocument();
    },
  );

  it.each(["0.8", -0.1, 1.01])("does not show invalid accuracy %j as a metric", async (value) => {
    stub({ status: { ...STATUS, retrain_history: [{ ...RUN, metrics: { accuracy: value } }] } });
    await load();
    expect(within(history()).getByText("v9").parentElement?.children[3].textContent).toBe("—");
  });

  it("keeps a valid zero duration and accuracy", async () => {
    stub({ status: { ...STATUS, retrain_history: [{ ...RUN, metrics: { accuracy: 0 }, duration_sec: 0 }] } });
    await load();
    expect(within(history()).getByText("0.0s")).toBeInTheDocument();
    expect(within(history()).getByText("0.000")).toBeInTheDocument();
  });

  it("does not show a negative duration as a measurement", async () => {
    stub({ status: { ...STATUS, retrain_history: [{ ...RUN, duration_sec: -2 }] } });
    await load();
    expect(within(history()).getByText("v9").parentElement?.children[2].textContent).toBe("—");
  });

  it("handles arbitrary model artifact objects without a false count", async () => {
    stub({ metrics: { ...METRICS, models_available: [{ arbitrary: true }] } });
    await load();
    expect(screen.queryByText("Model artifacts · 1")).toBeNull();
    expect(screen.getByText("Model artifacts · —")).toBeInTheDocument();
  });

  it("shows UNKNOWN for an arbitrary model status object", async () => {
    stub({ health: { ...HEALTH, model_status: { arbitrary: true } } });
    await load();
    const label = screen.getByText("Model", { selector: ".kpi-lbl" });
    expect(label.parentElement?.querySelector(".kpi-val")?.textContent?.trim()).toBe("UNKNOWN");
  });
});
it("preserves the server order with newest records first and repeated version labels", async () => {
  stub({ status: { ...STATUS, retrain_history: [
    { ...RUN, trigger_source: "latest" }, { ...RUN, trigger_source: "older" }] } });
  await load();
  const rows = history().querySelectorAll(".mlops-row:not(.mlops-head)");
  expect(rows).toHaveLength(2);
  expect(rows[0].textContent).toContain("latest");
});

it.each(["seed:older", undefined, "unknown"])("withholds unbound metrics for version %s", async version => {
  stub({ metrics: { ...METRICS, model_version: version } });
  await load();
  expect(screen.queryByText("accuracy 0.800")).toBeNull();
  expect(screen.getByText("Model versions could not be matched")).toBeVisible();
  expect(screen.getByRole("button", { name: "Refresh report" })).toBeVisible();
});

it("makes a fallback explicit even with a valid report", async () => {
  stub({ status: { ...STATUS, fell_back: true }, metrics: { ...METRICS, fell_back: true } });
  await load();
  expect(screen.getByText(/Fallback model in use/)).toBeVisible();
  expect(screen.getByText("accuracy 0.800")).toBeVisible();
});
