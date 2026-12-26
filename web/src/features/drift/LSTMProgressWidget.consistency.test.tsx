import { waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/api/mock", async (original) => ({
  ...(await original<typeof import("@/api/mock")>()), isMock: false,
}));

import { LSTMProgressWidget } from "./LSTMProgressWidget";
import { renderWithQuery } from "@/test/utils";
import { stubJson } from "@/test/http";

const valid = {
  status: "ok", samples: 40, threshold: 33, observed_samples: 40,
  eligible_for_training: true, observations_remaining: 0, lstm_in_ensemble: true,
  models_active: ["LSTM", "Prophet"], weights: { lstm: .2, prophet: .8 },
  reason_code: null,
};

async function show(answer: object) {
  stubJson(answer);
  const view = renderWithQuery(<LSTMProgressWidget />);
  await waitFor(() => expect(view.container.textContent).not.toContain("Loading LSTM"));
  return view.container.textContent ?? "";
}

describe("LSTM status consistency", () => {
  it.each([
    ["non-ok status", { status: "unavailable" }],
    ["observations exceed rows", { observed_samples: 41 }],
    ["below threshold despite membership", { observed_samples: 10, observations_remaining: 23, eligible_for_training: false }],
    ["unsafe count", { samples: 2 ** 53 }],
    ["incorrect remaining", { observations_remaining: 2 }],
    ["incorrect eligibility", { eligible_for_training: false }],
    ["failed fit claims membership", { reason_code: "ensemble_fit_failed" }],
    ["membership missing from fitted models", { models_active: ["Prophet"] }],
    ["membership has zero weight", { weights: { lstm: 0, prophet: 1 } }],
    ["weights exceed one", { weights: { lstm: .2, prophet: .9 } }],
  ])("marks %s unavailable without claiming an active or misleading share", async (_name, update) => {
    const text = await show({ ...valid, ...update });
    expect(text).toContain("Unavailable");
    expect(text).not.toContain("✓ Active");
  });

  it("distinguishes no observations from a failed fit", async () => {
    const text = await show({ ...valid, samples: 0, observed_samples: 0, observations_remaining: 33,
      eligible_for_training: false, lstm_in_ensemble: null, reason_code: "no_observations",
      models_active: [], weights: {} });
    expect(text).toContain("No observations yet");
    expect(text).not.toContain("fit failed");
    expect(text).not.toContain("✓ Active");
  });

  it("accepts a fitted fallback with no weight", async () => {
    const text = await show({ ...valid, models_active: ["Lstm", "Prophet", "Linear"],
      weights: { lstm: .2, prophet: .8, linear: 0 } });
    expect(text).toContain("✓ Active");
    expect(text).toContain("Linear 0%");
  });

  it("shows all three explicitly reported ensemble weights", async () => {
    const text = await show({ ...valid, lstm_in_ensemble: false,
      models_active: ["Prophet", "Linear"], weights: { prophet: .9, lstm: 0, linear: .1 } });
    expect(text).toContain("Linear 10%");
  });

  it("caps progress at 100% while showing the observed count above threshold", async () => {
    stubJson(valid);
    const { container } = renderWithQuery(<LSTMProgressWidget />);
    await waitFor(() => expect(container.textContent).toContain("40 / 33 observations (100.0%)"));
    expect(container.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow")).toBe("100");
  });
});
