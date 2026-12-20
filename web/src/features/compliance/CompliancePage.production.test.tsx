/**
 * The CSRD/ESRS panel against a successful-but-empty answer (#236).
 *
 * `{mut.data && (...)}` is the same guard shape as the rest of the sweep, and
 * `mut.data.overall_readiness.toFixed(0)` inside it took the page down on an
 * empty 200.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, screen, waitFor } from "@testing-library/react";
import { onlineManager } from "@tanstack/react-query";
import userEvent from "@testing-library/user-event";

vi.mock("@/api/mock", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/mock")>();
  return { ...actual, isMock: false };
});

import { CompliancePage } from "./CompliancePage";
import { isMock } from "@/api/mock";
import { deferred, jsonResponse, renderWithQuery, routeFetch } from "@/test/utils";
import { callsOf, stubJson } from "@/test/http";

const runCheck = async () => {
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: /Run CSRD\/ESRS check/i }));
};

describe("the guard on these tests", () => {
  it("really is in production mode", () => {
    expect(isMock).toBe(false);
  });
});

describe("numeric inputs for a readiness check", () => {
  beforeEach(() => vi.restoreAllMocks());

  it.each([
    [/Budget \(USD\)/i, "budget_usd", "999.99", "1000.5"],
    [/CO₂ reduction/i, "co2_reduction_tons_per_year", "-1", "0"],
    [/Social impact/i, "social_impact_score", "11", "6.5"],
    [/Duration \(months\)/i, "project_duration_months", "1.5", "1"],
  ] as const)("sends only an explicit valid %s", async (label, key, invalid, valid) => {
    const stub = stubJson({});
    renderWithQuery(<CompliancePage />);
    const user = userEvent.setup();
    const input = screen.getByLabelText(label);
    const button = screen.getByRole("button", { name: /Run CSRD/ });
    await user.clear(input);
    await user.click(button);
    expect(callsOf(stub)).toHaveLength(0);
    expect(input).toHaveValue(null);
    expect(input).toHaveAccessibleDescription("Enter a value.");
    expect(button).toBeDisabled();
    await user.type(input, invalid);
    expect(input).toHaveAttribute("aria-invalid", "true");
    expect(button).toBeDisabled();
    await user.clear(input);
    await user.type(input, valid);
    expect(input).toBeValid();
    await user.click(button);
    expect(callsOf(stub)).toEqual([
      expect.objectContaining({ method: "POST", url: "/api/v1/compliance/csrd",
        body: expect.objectContaining({ [key]: Number(valid) }) }),
    ]);
  });

  it("clears the invalid draft when a different example is chosen", async () => {
    const stub = stubJson({});
    renderWithQuery(<CompliancePage />);
    await userEvent.clear(screen.getByLabelText(/CO₂ reduction/i));
    await userEvent.click(screen.getByRole("button", { name: "Reforestation" }));
    expect(screen.getByLabelText(/CO₂ reduction/i)).toHaveValue(320);
    expect(screen.getByRole("button", { name: /Run CSRD/ })).toBeEnabled();
    expect(callsOf(stub)).toHaveLength(0);
  });
});

const SCREEN = {
  project_name: "Solar Farm France", overall_readiness: 73.5, status: "partial",
  framework_version: "test", audit_ready: false,
  categories: { E1_Climate: { score: 70, status: "partial", gaps: [] } }, recommended_actions: [],
};

describe("readiness request boundaries", () => {
  beforeEach(() => vi.restoreAllMocks());

  it.each([202, 206, 200])("refuses a pending or ranged %i response", async status => {
    const response = jsonResponse(SCREEN, status);
    if (status === 200) response.headers.set("Content-Range", "bytes 0-127/4096");
    const stub = routeFetch([["POST", "/api/v1/compliance/csrd", () => response]]);
    const { container } = renderWithQuery(<CompliancePage />);
    await runCheck();
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not confirm");
    expect(container.querySelector(".cmp-result")).toBeNull();
    expect(callsOf(stub)).toHaveLength(1);
  });

  it("does not submit a queued project after reconnect", async () => {
    const stub = stubJson(SCREEN);
    const { queryClient } = renderWithQuery(<CompliancePage />);
    try {
      onlineManager.setOnline(false);
      await runCheck();
    } finally {
      await act(async () => { onlineManager.setOnline(true); });
    }
    await waitFor(() => expect(queryClient.isMutating()).toBe(0));
    expect(callsOf(stub)).toHaveLength(0);
    expect(screen.getByRole("alert")).toHaveTextContent("offline");
    await runCheck();
    await screen.findByText("Solar Farm France");
    expect(callsOf(stub)).toHaveLength(1);
  });

  it("withholds a late answer after an edit and clears the previous result on a preset change", async () => {
    const first = deferred<Response>();
    let count = 0;
    const stub = routeFetch([["POST", "/api/v1/compliance/csrd",
      () => ++count === 1 ? first.promise : jsonResponse(SCREEN)]]);
    const { container } = renderWithQuery(<CompliancePage />);
    await runCheck();
    await userEvent.type(screen.getByLabelText(/Budget/), "0");
    await act(async () => first.resolve(jsonResponse(SCREEN)));
    await waitFor(() => expect(screen.getByRole("button", { name: /Run CSRD/ })).toBeEnabled());
    expect(container.querySelector(".cmp-result")).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent("Inputs changed");
    await runCheck();
    await screen.findByText("Solar Farm France");
    await userEvent.click(screen.getByRole("button", { name: "Reforestation" }));
    expect(container.querySelector(".cmp-result")).toBeNull();
    expect(callsOf(stub)).toHaveLength(2);
  });
});

describe("CompliancePage when the API answers with nothing", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("keeps the form standing instead of blanking the page", async () => {
    stubJson({});

    const { container } = renderWithQuery(<CompliancePage />);
    await runCheck();
    await new Promise((resolve) => setTimeout(resolve, 500));

    expect(container.textContent ?? "").not.toBe("");
    expect(screen.getByRole("button", { name: /Run CSRD\/ESRS check/i })).toBeInTheDocument();
    expect(container.querySelector(".cmp-result")).toBeNull();
  });

  it("renders the readiness the server actually returned", async () => {
    stubJson({
      project_name: "Solar Farm",
      overall_readiness: 73.5,
      status: "partial",
      framework_version: "ESRS 2024",
      audit_ready: false,
      categories: { E1: { score: 70, status: "partial", gaps: [] } },
      recommended_actions: [],
    });

    const { container } = renderWithQuery(<CompliancePage />);
    await runCheck();

    await waitFor(() => expect(container.querySelector(".cmp-result")).not.toBeNull(), {
      timeout: 3000,
    });
    expect(container.textContent ?? "").toContain("74");
    expect(container.textContent ?? "").toContain("Solar Farm");
  });

  it("takes the empty state on a partial payload the section cannot render", async () => {
    // A score without categories still threw on `Object.entries`, so the
    // guard names every field the section reads, not just the headline one.
    stubJson({ project_name: "Solar Farm", overall_readiness: 73.5, status: "partial" });

    const { container } = renderWithQuery(<CompliancePage />);
    await runCheck();
    await new Promise((resolve) => setTimeout(resolve, 500));

    expect(container.querySelector(".cmp-result")).toBeNull();
    expect(screen.getByRole("button", { name: /Run CSRD\/ESRS check/i })).toBeInTheDocument();
  });

  it("drops a category with no score rather than crashing on it", async () => {
    // Item level: `v.gaps.length` and `v.score.toFixed` threw the same way
    // one layer inside a payload that was otherwise well-formed.
    stubJson({
      project_name: "Solar Farm",
      overall_readiness: 73.5,
      status: "partial",
      framework_version: "ESRS 2024",
      audit_ready: false,
      categories: { E1: { score: 70, status: "partial" }, E2: {} },
      recommended_actions: [],
    });

    const { container } = renderWithQuery(<CompliancePage />);
    await runCheck();

    await waitFor(() => expect(container.querySelector(".cmp-result")).not.toBeNull(), {
      timeout: 3000,
    });
    expect(container.querySelectorAll(".cat")).toHaveLength(1);
    expect(container.textContent ?? "").not.toContain("NaN");
  });
});
