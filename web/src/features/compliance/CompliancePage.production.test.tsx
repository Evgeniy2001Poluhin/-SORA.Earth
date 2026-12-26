/**
 * The CSRD/ESRS panel against a successful-but-empty answer (#236).
 *
 * `{mut.data && (...)}` is the same guard shape as the rest of the sweep, and
 * `mut.data.overall_readiness.toFixed(0)` inside it took the page down on an
 * empty 200.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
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
  project_name: "Solar Farm France", region: "France", overall_readiness: 73.5, status: "partial",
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
    expect(container.querySelector(".csrd-result")).toBeNull();
    expect(callsOf(stub)).toHaveLength(1);
  });

  it.each(["headers", "body"])("bounds stalled screening %s and submits only the current draft on request", async stage => {
    vi.useFakeTimers();
    const headers = deferred<Response>();
    const json = deferred<unknown>();
    const attempts: RequestInit[] = [];
    const fetches = routeFetch([["POST", "/api/v1/compliance/csrd", ({ init }) => {
      if (attempts.push(init) > 1) return jsonResponse({ ...forest, project_name: "Revised project" });
      if (stage === "headers") return headers.promise;
      const response = jsonResponse({});
      vi.spyOn(response, "json").mockReturnValue(json.promise);
      return response;
    }]]);
    const { container, unmount } = renderWithQuery(<CompliancePage />);
    const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    const button = screen.getByRole("button", { name: /Run CSRD/ });
    const project = screen.getByLabelText("Project name");
    try {
      fireEvent.click(button);
      await advance(9_999);
      expect(attempts[0].signal?.aborted).toBe(false);
      expect(button).toBeDisabled();
      if (stage === "body") {
        fireEvent.change(project, { target: { value: "Revised project" } });
        expect(screen.getByRole("status")).toHaveTextContent("Checking the previous inputs");
        expect(screen.queryByText(/Run the check again/)).toBeNull();
      }
      await advance(51);
      expect(button).toBeEnabled();
      expect(attempts[0].signal?.aborted).toBe(true);
      expect(screen.getByRole("alert")).toHaveTextContent(/timed out/);
      expect(container.querySelector(".csrd-result")).toBeNull();
      if (stage === "headers") fireEvent.change(project, { target: { value: "Revised project" } });
      await advance(30_000);
      expect(fetches).toHaveBeenCalledOnce();
      expect(project).toHaveValue("Revised project");
      fireEvent.click(button);
      await advance(100);
      expect(container.querySelector(".meta")).toHaveTextContent("Revised project");
      headers.resolve(jsonResponse(SCREEN));
      json.resolve(SCREEN);
      await advance(100);
      expect(container.querySelector(".meta")).toHaveTextContent("Revised project");
      expect(screen.queryByRole("alert")).toBeNull();
      expect(callsOf(fetches).map(call => call.body)).toEqual([
        expect.objectContaining({ name: "Solar Farm France" }),
        expect.objectContaining({ name: "Revised project" }),
      ]);
    } finally {
      unmount();
      headers.resolve(jsonResponse({}));
      json.resolve({});
      vi.useRealTimers();
    }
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
    expect(container.querySelector(".csrd-result")).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent("Inputs changed");
    await runCheck();
    await screen.findByText("Solar Farm France");
    await userEvent.click(screen.getByRole("button", { name: "Reforestation" }));
    expect(container.querySelector(".csrd-result")).toBeNull();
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
    expect(container.querySelector(".csrd-result")).toBeNull();
  });

  it("renders the readiness the server actually returned", async () => {
    stubJson({
      project_name: "Solar Farm France", region: "France",
      overall_readiness: 73.5,
      status: "partial",
      framework_version: "ESRS 2024",
      audit_ready: false,
      categories: { E1: { score: 70, status: "partial", gaps: [] } },
      recommended_actions: [],
    });

    const { container } = renderWithQuery(<CompliancePage />);
    await runCheck();

    await waitFor(() => expect(container.querySelector(".csrd-result")).not.toBeNull(), {
      timeout: 3000,
    });
    expect(container.querySelector(".big-score")).toHaveTextContent("73.5/100");
    expect(container.textContent ?? "").toContain("Solar Farm");
  });

  it("takes the empty state on a partial payload the section cannot render", async () => {
    // A score without categories still threw on `Object.entries`, so the
    // guard names every field the section reads, not just the headline one.
    stubJson({ project_name: "Solar Farm France", region: "France", overall_readiness: 73.5, status: "partial" });

    const { container } = renderWithQuery(<CompliancePage />);
    await runCheck();
    await new Promise((resolve) => setTimeout(resolve, 500));

    expect(container.querySelector(".csrd-result")).toBeNull();
    expect(screen.getByRole("button", { name: /Run CSRD\/ESRS check/i })).toBeInTheDocument();
  });

  it("drops a category with no score rather than crashing on it", async () => {
    // Item level: `v.gaps.length` and `v.score.toFixed` threw the same way
    // one layer inside a payload that was otherwise well-formed.
    stubJson({
      project_name: "Solar Farm France", region: "France",
      overall_readiness: 73.5,
      status: "partial",
      framework_version: "ESRS 2024",
      audit_ready: false,
      categories: { E1: { score: 70, status: "partial" }, E2: {} },
      recommended_actions: [],
    });

    const { container } = renderWithQuery(<CompliancePage />);
    await runCheck();

    await waitFor(() => expect(container.querySelector(".csrd-result")).not.toBeNull(), {
      timeout: 3000,
    });
    expect(container.querySelectorAll(".cat")).toHaveLength(1);
    expect(container.textContent ?? "").not.toContain("NaN");
  });
});

// Synthetic scores from assess_csrd with equal totals but different category minima.
const forest = {
  ...SCREEN, framework: "CSRD_ESRS", overall_readiness: 89.8, status: "ready", audit_ready: true,
  weights: { E1_Climate: .3, E3_Water: .15, E4_Biodiversity: .15, S1_Workforce: .2, G1_Governance: .2 },
  categories: {
    E1_Climate: { score: 100, status: "ready", gaps: [] },
    E3_Water: { score: 60, status: "partial", gaps: ["Missing water risk assessment"] },
    E4_Biodiversity: { score: 85, status: "ready", gaps: [] },
    S1_Workforce: { score: 100, status: "ready", gaps: [] },
    G1_Governance: { score: 90, status: "ready", gaps: [] },
  },
};

const waterAction = {
  category: "E3_Water", current_score: 60, action: "Missing water risk assessment", priority: "medium",
};

describe("screening identity and evidence", () => {
  beforeEach(() => vi.restoreAllMocks());

  it.each([
    { project_name: "Another project" }, { project_name: "" }, { region: "Canada" }, { region: undefined },
    { recommended_actions: [{ ...waterAction, category: "E4_Biodiversity" }] },
    { recommended_actions: [{ ...waterAction, priority: "high" }] },
    { recommended_actions: [{ ...waterAction, current_score: 90 }] },
    { recommended_actions: [{ ...waterAction, action: "Unrelated finding" }] },
  ])("rejects a mismatched report and recovers on explicit retry %#", async overrides => {
    let count = 0;
    routeFetch([["POST", "/api/v1/compliance/csrd", () => jsonResponse(++count === 1
      ? { ...forest, ...overrides } : { ...forest, recommended_actions: [waterAction] })]]);
    const { container } = renderWithQuery(<CompliancePage />);
    await runCheck();
    await waitFor(() => expect(count).toBe(1));
    await waitFor(() => expect(screen.getByRole("button", { name: /Run CSRD/ })).toBeEnabled());
    expect(container.querySelector(".csrd-result")).toBeNull();
    expect(screen.getByRole("alert")).toHaveTextContent("Could not confirm");
    expect(container).not.toHaveTextContent("Another project");
    await runCheck();
    await screen.findByText("Solar Farm France");
    expect(container.querySelector(".actions")).toHaveTextContent("Which assessment covers water risks at this site?");
    expect(container.querySelector("details")).toHaveTextContent(waterAction.action);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(count).toBe(2);
  });

  it.each([
    [100, 89.7, "Unverified"], // 89.75 rounds to 89.8
    [95, 88.2, "Met"], [95, 88.3, "Unverified"], // 88.25 rounds to 88.2
  ] as const)("checks the server's one-decimal rounding %#", async (score, overall_readiness, verdict) => {
    stubJson({ ...forest, overall_readiness, categories: { ...forest.categories,
      E1_Climate: { ...forest.categories.E1_Climate, score },
    } });
    const { container } = renderWithQuery(<CompliancePage />);
    await runCheck();
    await screen.findByText("Solar Farm France");
    expect(container.querySelector(".meta")).toHaveTextContent("Internal threshold: " + verdict);
  });
});

describe("internal screening", () => {
  beforeEach(() => vi.restoreAllMocks());

  it.each([
    [forest, "Met"],
    [{ ...forest, audit_ready: false, categories: { ...forest.categories,
      E3_Water: { score: 95, status: "ready", gaps: [] },
      E4_Biodiversity: { score: 50, status: "gap", gaps: ["No biodiversity impact assessment"] },
    } }, "Below threshold"],
  ] as const)("explains equal totals with a different lowest category %#", async (payload, label) => {
    stubJson(payload);
    const { container } = renderWithQuery(<CompliancePage />);
    await runCheck();
    await screen.findByText("Solar Farm France");
    expect(container.querySelector(".big-score")).toHaveTextContent("89.8/100");
    expect(container.querySelector(".meta")).toHaveTextContent("Internal threshold: " + label);
    expect(screen.getByText(/at least 80 overall and at least 60 in each/i)).toBeInTheDocument();
    expect(screen.getByText(/does not examine documents or certify compliance/i)).toBeInTheDocument();
    expect(screen.getByText("E3 · Water & Marine").closest(".cat")).toHaveTextContent("Weight 15%");
    expect(screen.getByText(payload.categories.E3_Water.gaps[0] ?? "No biodiversity impact assessment")).toBeInTheDocument();
    expect(container.textContent).not.toMatch(/Audit-ready/i);
  });

  it.each([
    [{ categories: { E1_Climate: { score: 90, status: "ready", gaps: [] } } }, "1 of 5 category scores"],
    [{ audit_ready: false }, "The category scores, weights or threshold could not be verified"],
  ] as const)("separates unverified figures from a decision and restores a complete result %#", async (changes, reason) => {
    let calls = 0;
    const spy = routeFetch([["POST", "/api/v1/compliance/csrd", () => jsonResponse(++calls === 1
      ? { ...forest, ...changes } : { ...forest, recommended_actions: [waterAction] })]]);
    const { container } = renderWithQuery(<CompliancePage />);
    await runCheck();
    const warning = await screen.findByRole("alert");
    expect(warning).toHaveTextContent(reason);
    expect(warning).toHaveTextContent(/Do not use these numbers/);
    const disclosure = screen.getByText("Inspect unverified figures");
    expect(disclosure.closest("details")).not.toHaveAttribute("open");
    const number = container.querySelector(".big-score")!;
    expect(number.closest("details")).toBe(disclosure.closest("details"));
    expect(container.querySelector(".s-ready, .s-partial, .s-gap, .bar, .actions")).toBeNull();
    await userEvent.click(disclosure);
    expect(number).toBeVisible();
    expect(number).toHaveTextContent("89.8/100");
    expect(spy).toHaveBeenCalledOnce();
    await runCheck();
    await screen.findByText("Met");
    expect(screen.queryByText("Inspect unverified figures")).toBeNull();
    expect(container.querySelectorAll(".bar")).toHaveLength(5);
    expect(container.querySelector(".big-score")).toHaveClass("s-ready");
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it.each([
    { audit_ready: "false" }, { audit_ready: false }, { categories: SCREEN.categories },
    { weights: { ...forest.weights, S1_Workforce: .1 } }, { overall_readiness: 90 }, { overall_readiness: 89.79 },
    { categories: { ...forest.categories, E3_Water: { score: 60, status: "ready", gaps: [] } } },
  ])("withholds the verdict on inconsistent evidence %#", async overrides => {
    stubJson({ ...forest, ...overrides });
    const { container } = renderWithQuery(<CompliancePage />);
    await runCheck();
    await screen.findByText("Solar Farm France");
    expect(container.querySelector(".meta")).toHaveTextContent("Internal threshold: Unverified");
    expect(container.querySelector(".big-score")).not.toHaveClass("s-ready");
  });

  it.each([
    { overall_readiness: "89.8" }, { overall_readiness: 101 }, { recommended_actions: [null] },
    { categories: { E1_Climate: { score: 90, gaps: "invalid" } } },
  ])("rejects malformed values without crashing %#", async overrides => {
    stubJson({ ...forest, ...overrides });
    const { container } = renderWithQuery(<CompliancePage />);
    await runCheck();
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not confirm");
    expect(container.querySelector(".csrd-result")).toBeNull();
    expect(screen.getByRole("button", { name: /Run CSRD/ })).toBeEnabled();
  });
});

describe("screening form controls", () => {
  beforeEach(() => vi.restoreAllMocks());

  it("announces the chosen example and clears the choice when edited", async () => {
    renderWithQuery(<CompliancePage />);
    const user = userEvent.setup();
    const solar = screen.getByRole("button", { name: "Solar Farm" });
    const forest = screen.getByRole("button", { name: "Reforestation" });
    expect(solar).toHaveAttribute("aria-pressed", "true");
    await user.click(forest);
    expect(solar).toHaveAttribute("aria-pressed", "false");
    expect(forest).toHaveAttribute("aria-pressed", "true");
    await user.type(screen.getByLabelText("Project name"), "2");
    expect(forest).toHaveAttribute("aria-pressed", "false");
  });

  it.each(["Project name", "Country"])("blocks a blank %s and submits once by Enter after correction", async label => {
    const stub = stubJson({ ...forest, recommended_actions: [waterAction] });
    renderWithQuery(<CompliancePage />);
    const user = userEvent.setup();
    const input = screen.getByLabelText(label);
    await user.clear(input);
    await user.type(input, "   {Enter}");
    expect(screen.getByRole("button", { name: /Run CSRD/ })).toBeDisabled();
    expect(input).toHaveAttribute("aria-invalid", "true");
    expect(input).toHaveAccessibleDescription(/enter/i);
    expect(callsOf(stub)).toHaveLength(0);
    await user.clear(input);
    await user.type(input, (label === "Country" ? "France" : "Solar Farm France") + "{Enter}");
    const result = await screen.findByRole("heading", { name: "Screening result" });
    await waitFor(() => expect(result).toHaveFocus());
    expect(callsOf(stub)).toHaveLength(1);
    expect(screen.getByText("medium").closest("li")).toHaveTextContent("E3 · Water & Marine");
    expect(screen.queryByText(/E3_Water/)).toBeNull();
  });
});

describe("screening flags are prompts, not findings about project records", () => {
  beforeEach(() => vi.restoreAllMocks());

  it("asks the reviewer for evidence and keeps the original wording behind a disclosure", async () => {
    stubJson({ ...forest, recommended_actions: [waterAction] });
    const { container } = renderWithQuery(<CompliancePage />);
    await runCheck();
    await screen.findByText("Solar Farm France");
    const flag = screen.getByText(waterAction.action);
    expect(flag.closest("details")).not.toBeNull();
    expect(flag.closest("details")).not.toHaveAttribute("open");
    expect(container.querySelector(".actions")).not.toHaveTextContent(waterAction.action);
    expect(container.querySelector(".actions")).toHaveTextContent("Which assessment covers water risks at this site?");
    expect(flag.closest(".cat")).toHaveTextContent("Which assessment covers water risks at this site?");
    await userEvent.click(screen.getByText(/Show rule wording/i));
    expect(flag.closest("details")).toHaveAttribute("open");
  });

  it("preserves an unfamiliar flag for review without treating it as proof", async () => {
    stubJson({ ...forest, categories: { ...forest.categories, E3_Water: {
      ...forest.categories.E3_Water, gaps: ["Unfamiliar assertion"],
    } } });
    renderWithQuery(<CompliancePage />);
    await runCheck();
    const flag = await screen.findByText("Unfamiliar assertion");
    expect(flag.closest("details")).not.toBeNull();
    expect(flag.closest(".cat")).toHaveTextContent("Which project records address this screening flag?");
  });
});

describe("recovery after a country rejection", () => {
  beforeEach(() => vi.restoreAllMocks());

  const countryError = { detail: [{ loc: ["body", "country"], msg: "private diagnostic" }] };

  it("offers supported spellings without replacing the draft or resubmitting it", async () => {
    let count = 0;
    const spy = routeFetch([
      ["POST", "/api/v1/compliance/csrd", () => ++count === 1 ? jsonResponse(countryError, 422) : jsonResponse(forest)],
      ["GET", "/api/v1/countries", () => jsonResponse({ France: "Europe", Canada: "North America" })],
    ]);
    const { container } = renderWithQuery(<CompliancePage />);
    const user = userEvent.setup();
    const country = screen.getByLabelText("Country");
    await user.clear(country);
    await user.type(country, "france{Enter}");
    const select = await screen.findByRole("combobox", { name: "Supported countries" });
    expect(country).toHaveValue("france");
    expect(country).toHaveAttribute("aria-invalid", "true");
    expect(country).toHaveAccessibleDescription(/country/i);
    expect(container).not.toHaveTextContent("private diagnostic");
    expect(select).toHaveValue("");
    await user.selectOptions(select, "France");
    expect(country).toHaveFocus();
    expect(country).toHaveValue("France");
    expect(country).toHaveAttribute("aria-invalid", "false");
    expect(count).toBe(1);
    await user.keyboard("{Enter}");
    await screen.findByText("Solar Farm France");
    expect(callsOf(spy).filter(c => c.method === "POST").map(c => c.body)).toEqual([
      expect.objectContaining({ country: "france" }), expect.objectContaining({ country: "France" }),
    ]);
  });

  it.each([false, true])("retries just the catalogue and respects manual correction (%s)", async manual => {
    const next = deferred<Response>();
    let reads = 0;
    const spy = routeFetch([
      ["POST", "/api/v1/compliance/csrd", () => jsonResponse(countryError, 422)],
      ["GET", "/api/v1/countries", () => ++reads === 1 ? jsonResponse({}, 503) : next.promise],
    ]);
    const user = userEvent.setup();
    const { queryClient } = renderWithQuery(<CompliancePage />);
    const country = screen.getByLabelText("Country");
    await user.clear(country);
    await user.type(country, "france{Enter}");
    await screen.findByText(/Could not load supported countries/);
    const retry = screen.getByRole("button", { name: "Retry countries" });
    retry.focus();
    await user.keyboard("{Enter}");
    await screen.findByText(/Loading supported countries/);
    expect(screen.queryByRole("button", { name: "Retry countries" })).toBeNull();
    expect(country).toHaveFocus();
    expect(country).toHaveValue("france");
    if (manual) {
      await user.clear(country);
      await user.type(country, "Canada");
    }
    await act(async () => next.resolve(jsonResponse({ France: "Europe", Canada: "North America" })));
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    if (!manual) {
      const select = await screen.findByRole("combobox", { name: "Supported countries" });
      expect(country).toHaveValue("france");
      await user.tab();
      expect(select).toHaveFocus();
      await user.selectOptions(select, "France");
    }
    expect(country).toHaveValue(manual ? "Canada" : "France");
    expect(country).toHaveFocus();
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(reads).toBe(2);
    expect(callsOf(spy).filter(c => c.method === "POST")).toHaveLength(1);
  });

  it("keeps manual correction available if the country list is incomplete", async () => {
    routeFetch([
      ["POST", "/api/v1/compliance/csrd", () => jsonResponse(countryError, 422)],
      ["GET", "/api/v1/countries", () => jsonResponse({ France: "Europe" }, 206)],
    ]);
    renderWithQuery(<CompliancePage />);
    await runCheck();
    await screen.findByText(/Could not load supported countries/i);
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.getByLabelText("Country")).toBeEnabled();
    await userEvent.click(screen.getByRole("button", { name: "Reforestation" }));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it.each([422, 500])("does not label an unrelated %i error as a country rejection", async status => {
    const spy = routeFetch([["POST", "/api/v1/compliance/csrd", () => jsonResponse(
      status === 422 ? { detail: [{ loc: ["body", "budget_usd"] }] } : countryError, status,
    )]]);
    renderWithQuery(<CompliancePage />);
    await runCheck();
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not confirm");
    expect(screen.getByLabelText("Country")).toHaveAttribute("aria-invalid", "false");
    expect(callsOf(spy)).toHaveLength(1);
  });
});
