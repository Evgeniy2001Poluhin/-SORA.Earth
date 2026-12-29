/**
 * EvaluatePage against a successful-but-empty answer (#236).
 *
 * Found while writing the production-mode coverage for #218: a 200 carrying
 * `{}` passed the `!result` guard (an empty object is truthy), reached
 * `fmtNum(result.budget_usd)` with `undefined`, and took the entire page
 * down — `Cannot read properties of undefined (reading 'toLocaleString')`,
 * a blank white screen where the ESG score belongs.
 *
 * That is the loudest face of the same defect `UncertaintyCard` (0.0%) and
 * `WhatIf` (+0.00 bars) showed quietly. All three come from one missing
 * distinction: **absent** and **empty** are different answers.
 *
 * The formatter in `src/lib/format.ts` is deliberately left strict rather
 * than taught to print a dash for `undefined`. A crash is loud; a dash where
 * a score belongs is the quiet kind of wrong (#216). The fix is to stop
 * calling it with nothing.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { QueryClient } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";

vi.mock("@/api/mock", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/mock")>();
  return { ...actual, isMock: false };
});

import { EvaluatePage } from "./EvaluatePage";
import { isMock } from "@/api/mock";
import { renderWithQuery } from "@/test/utils";
import { callsOf, stubJson, stubStatus } from "@/test/http";
import { SUCCESS_PROBABILITY_LABEL, SUCCESS_PROBABILITY_NOTE } from "./successProbabilityNote";

const renderPage = () => renderWithQuery(<MemoryRouter><EvaluatePage /></MemoryRouter>);
const runEvaluation = async () => {
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Calculate" }));
};

describe("the guard on these tests", () => {
  it("really is in production mode", () => {
    expect(isMock).toBe(false);
  });
});

describe("EvaluatePage when the API answers with nothing", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("keeps the page standing instead of blanking it", async () => {
    stubJson({});

    const { container } = renderPage();
    await runEvaluation();
    await new Promise((resolve) => setTimeout(resolve, 500));

    // The regression this file exists for: the whole page used to unmount.
    expect(container.textContent ?? "").not.toBe("");
    expect(container.querySelector(".ev-result")).not.toBeNull();
  });

  it("shows the empty state rather than a score of zero", async () => {
    stubJson({});

    renderPage();
    await runEvaluation();

    await waitFor(() => expect(screen.getByText(/No evaluation yet/i)).toBeInTheDocument(), {
      timeout: 3000,
    });
  });

  it("shows the empty state when the request fails outright", async () => {
    stubStatus(500);

    renderPage();
    await runEvaluation();
    await new Promise((resolve) => setTimeout(resolve, 500));

    expect(screen.getByText(/No evaluation yet/i)).toBeInTheDocument();
  });

  it("keeps a partial scored assessment and distinguishes a zero from an unavailable value", async () => {
    stubJson({ total_score: 61.5, environment_score: 0, economic_score: null, region: "Europe" });

    const { container } = renderPage();
    await runEvaluation();

    expect(await screen.findByText("Success probability was not returned.")).toBeVisible();
    expect(container.querySelector(".ev-prob .big")).toHaveTextContent("—");
    expect(container.querySelector(".ev-bar.env .v")).toHaveTextContent(/^0$/);
    expect(container.querySelector(".ev-bar.soc .v")).toHaveTextContent("—");
    expect(container.querySelector(".ev-bar.eco .v")).toHaveTextContent("—");
    expect(screen.getByText("Risk not returned")).toBeVisible();
    expect(screen.getByRole("button", { name: "Print summary" })).toBeEnabled();
  });

  it("shows a series only when the preview captured its identifier", async () => {
    stubJson({
      total_score: 61.5, saved: false,
      calculation_provenance: {
        schema_version: 1,
        methodology: {id: "sora-esg-project-v1", calculation_kind: "project_formula_with_experimental_model", weights: {}},
        location: {country: "Germany"}, inputs: [],
        calculation_values: [
          {name: "co2_per_capita", value: 6.9, source: "World Bank", series: "EN.GHG.CO2.PC.CE.AR5"},
          {name: "regional_factors", value: 1, series: "   "},
          {name: "duration_factor", value: 1, series: null},
        ],
        model: {status: "unknown", identity: null},
      },
    });
    renderPage();
    await runEvaluation();
    const panel = await screen.findByRole("region", {name: "Calculation provenance"});
    const [carbon, region, duration] = within(panel).getAllByRole("listitem");
    expect(carbon).toHaveTextContent("Series EN.GHG.CO2.PC.CE.AR5");
    expect(region).not.toHaveTextContent("Series");
    expect(duration).not.toHaveTextContent("Series");
  });

  it("shows which submitted value was defaulted in an unsaved assessment", async () => {
    const fetch = stubJson({
      total_score: 61.5, model_identity: "formula:macro", saved: false,
      calculation_provenance: {
        schema_version: 1,
        methodology: {id: "sora-esg-macro-v1", calculation_kind: "macro", weights: {}},
        location: {country: "Germany"},
        inputs: [{name: "co2_per_capita", value: 0, unit: "tCO2e/person/year"}],
        calculation_values: [{
          name: "co2_per_capita", value: 7.5, unit: "tCO2e/person/year", source: "SORA.Earth methodology default",
        }],
        model: {status: "not_applicable", identity: null},
      },
    });
    renderPage();
    await runEvaluation();

    const provenance = within(await screen.findByRole("region", {name: "Calculation provenance"}));
    expect(provenance.getByRole("heading", {name: "Submitted inputs"})).toBeVisible();
    const [submitted, used] = provenance.getAllByRole("listitem");
    expect(submitted).toHaveTextContent("co2_per_capita: 0 tCO2e/person/year");
    expect(used).toHaveTextContent("co2_per_capita: 7.5 tCO2e/person/year; SORA.Earth methodology default");
    expect(used).toHaveTextContent("Default applied (submitted: 0 tCO2e/person/year)");
    expect(callsOf(fetch).filter(call => call.url.startsWith("/api/v1/evaluate"))).toEqual([
      expect.objectContaining({url: "/api/v1/evaluate"}),
    ]);
  });

  it("renders the score when the server actually sends one", async () => {
    // The other half: the guard must not suppress a real answer. 61.5 is
    // unlike anything the canned payload produces.
    stubJson({
      total_score: 61.5,
      environment_score: 55.5,
      social_score: 70.5,
      economic_score: 58.5,
      risk_level: "Medium",
      success_probability: 66.5,
      recommendations: [],
      region: "EU",
    });

    renderPage();
    await runEvaluation();

    await waitFor(() => expect(screen.queryByText(/No evaluation yet/i)).not.toBeInTheDocument(), {
      timeout: 3000,
    });
    expect(screen.getByText("Medium risk")).toBeInTheDocument();
  });
});

describe("every field on the form is named by its visible caption", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("finds each control through its label, not through the markup around it", () => {
    stubJson({});
    renderPage();

    const inputs: Array<[string, string]> = [
      ["Project name", "ev-project-name"],
      ["Budget (USD)", "ev-budget"],
      ["CO₂ Reduction (t/yr)", "ev-co2"],
      ["Social Impact (1–10)", "ev-social"],
      ["Duration (months)", "ev-duration"],
    ];
    for (const [caption, id] of inputs) {
      const control = screen.getByLabelText(caption);
      expect(control.tagName).toBe("INPUT");
      expect(control.id).toBe(id);
    }

    // The country picker is a button; its name is the caption followed by
    // what it currently shows, so the selection is announced with the field.
    const country = screen.getByRole("button", { name: /^Country\b/ });
    expect(country.id).toBe("ev-country");
    expect(country).toHaveAttribute("aria-expanded", "false");
    expect(country).toHaveAccessibleName(`Country ${country.textContent?.replace(/v$/, "").trim()}`);
  });
});

describe("PDF download escaping (GHSA-jmpv-7wjf-87q9)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("prints the recorded project sources, including legacy ranges and escaped series", async () => {
    const preview = { document: { write: vi.fn(), close: vi.fn() }, print: vi.fn(), opener: null };
    vi.spyOn(window, "open").mockReturnValue(preview as unknown as Window);
    stubJson({
      total_score: 61.5, saved: false, recommendations: [],
      calculation_provenance: {
        schema_version: 1,
        methodology: { id: "sora-esg-project-v1", calculation_kind: "project_formula_with_experimental_model", weights: {} },
        location: { benchmark_country: "Germany" }, inputs: [],
        calculation_values: [
          { name: "renewable_share", value: 46.3, unit: "% electricity output", period: "2011-2021",
            source: "World Bank", series: "EG.ELC.RNEW.ZS", retrieved_at: "2026-09-29", status: "known" },
          { name: "hdi", value: 0, unit: "index 0-1", source: "A & B", series: "<img src=x>" },
        ],
        model: { status: "unknown" },
      },
    });
    renderPage();
    await runEvaluation();
    const panel = await screen.findByRole("region", { name: "Calculation provenance" });
    expect(within(panel).getByText("Renewable electricity")).toBeVisible();
    expect(panel).toHaveTextContent("country year unspecified");
    expect(panel).toHaveTextContent("comparison window only");
    expect(panel).toHaveTextContent("original source of this value is unverified");
    await userEvent.click(screen.getByRole("button", { name: "Print summary" }));
    const html = preview.document.write.mock.calls[0][0];
    const doc = new DOMParser().parseFromString(html, "text/html");
    expect(doc.querySelector("img")).toBeNull();
    for (const token of ["46.3 % electricity output", "2011-2021", "country year unspecified", "comparison window only",
      "EG.ELC.RNEW.ZS", "2026-09-29", "0 index 0-1", "A & B", "<img src=x>", "final energy consumption"]) {
      expect(doc.body.textContent).toContain(token);
    }
  });

  it("explains a blocked print preview and retries the same completed assessment", async () => {
    const preview = { document: { write: vi.fn(), close: vi.fn() }, print: vi.fn(), opener: null };
    const open = vi.spyOn(window, "open").mockReturnValueOnce(null)
      .mockReturnValue(preview as unknown as Window);
    const fetch = stubJson({
      total_score: 75, environment_score: 70, social_score: 80, economic_score: 75,
      success_probability: 60, risk_level: "Low", recommendations: [], region: "Europe",
    });
    renderPage();
    await runEvaluation();
    const download = await screen.findByRole("button", { name: "Print summary" });
    await userEvent.click(download);

    const explanation = "The browser blocked the print preview. Allow pop-ups and try again.";
    expect(await screen.findByText(explanation)).toHaveAttribute("role", "alert");
    expect(download).toBeEnabled();
    await userEvent.click(screen.getByRole("button", { name: /^Wind Farm$/ }));
    await userEvent.click(download);

    expect(open).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(explanation)).not.toBeInTheDocument();
    expect(preview.document.write).toHaveBeenCalledTimes(1);
    const html = preview.document.write.mock.calls[0][0];
    expect(html).toContain("<h1>Solar Farm</h1>");
    expect(html).not.toContain("Offshore Wind");
    expect(callsOf(fetch).filter(call => call.url === "/api/v1/evaluate")).toHaveLength(1);
  });

  it("escapes recorded fields and provenance in the summary before a draft edit", async () => {
    interface MockWindow {
      document: {
        write: ReturnType<typeof vi.fn>;
        close: ReturnType<typeof vi.fn>;
      };
      print: ReturnType<typeof vi.fn>;
      opener: null | undefined;
    }

    const mockWindow: MockWindow = {
      document: {
        write: vi.fn(),
        close: vi.fn(),
      },
      print: vi.fn(),
      opener: undefined,
    };
    const openSpy = vi.spyOn(window, "open").mockReturnValue(mockWindow as unknown as Window);

    stubJson({
      total_score: 75.0,
      environment_score: 70.0,
      social_score: 80.0,
      economic_score: 75.0,
      risk_level: "Low",
      success_probability: 80.0,
      recommendations: ["Install solar panels"],
      region: "Europe",
      calculation_provenance: {
        schema_version: 1,
        methodology: {
          id: "ESG<v1>", calculation_kind: "project",
          weights: { environment: 0, social: 0.625, economic: 0.375 },
        },
        location: { country: "France", benchmark_country: "A & B" },
        inputs: [], calculation_values: [], model: { status: "unknown" },
      },
    });

    renderPage();

    // Fill form with markup in the project name.
    const user = userEvent.setup();
    const nameInput = screen.getByLabelText("Project name");
    await user.clear(nameInput);
    await user.type(nameInput, '<b id="x">x</b>');
    const categoryInput = screen.getByLabelText("Category");
    await user.clear(categoryInput);
    await user.type(categoryInput, '<em>Research</em>');

    await runEvaluation();
    await waitFor(() => expect(screen.queryByText(/No evaluation yet/i)).not.toBeInTheDocument(), {
      timeout: 3000,
    });

    await user.click(screen.getByRole("button", { name: "Wind Farm" }));

    expect(screen.getByRole("status", { name: "Draft changes" }))
      .toHaveTextContent(/print summary use the last calculation/i);
    const pdfButton = screen.getByRole("button", { name: "Print summary" });
    await user.click(pdfButton);

    // Check that window.open was called and document.write was called with escaped HTML
    expect(openSpy).toHaveBeenCalled();
    expect(mockWindow.document.write).toHaveBeenCalled();
    const writtenHtml = mockWindow.document.write.mock.calls[0][0];

    // The markup should be escaped
    expect(writtenHtml).toContain("&lt;b id=&quot;x&quot;&gt;x&lt;/b&gt;");
    expect(writtenHtml).not.toContain("<b id=\"x\">x</b>");
    expect(writtenHtml).toContain("&lt;em&gt;Research&lt;/em&gt;");
    expect(writtenHtml).not.toContain("<em>Research</em>");
    expect(writtenHtml).not.toContain("Wind Energy");
    const weights = "Environment 0 · Social 0.625 · Economic 0.375";
    expect(screen.getByText(weights)).toBeVisible();
    expect(writtenHtml).toContain('<td class="k">ESG weights</td><td>' + weights + '</td>');
    expect(writtenHtml).toContain('<td class="k">Methodology</td><td>ESG&lt;v1&gt;</td>');
    expect(writtenHtml).toContain('<td class="k">Benchmark country</td><td>A &amp; B</td>');

    // And opener should be nulled
    expect(mockWindow.opener).toBeNull();

    openSpy.mockRestore();
  });
});

describe("the success probability is labelled as an unvalidated estimate", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  const answer = {
    model_identity: "seed:measured",
    total_score: 61.5,
    environment_score: 55.5,
    social_score: 70.5,
    economic_score: 58.5,
    risk_level: "Medium",
    success_probability: 66.5,
    recommendations: [],
    region: "EU",
  };

  it("shows the label, the note, and the hover text beside the number", async () => {
    stubJson(answer);

    const { container } = renderPage();
    await runEvaluation();

    await waitFor(() => expect(screen.getByText(SUCCESS_PROBABILITY_LABEL)).toBeInTheDocument(), {
      timeout: 3000,
    });
    const note = screen.getByText(SUCCESS_PROBABILITY_NOTE);
    expect(note).toBeVisible();
    expect(note).toHaveTextContent("status is Closed and its closing date has passed");
    expect(note).toHaveTextContent("has not been validated against independently verified outcomes");
    expect(note).not.toHaveTextContent(/after its scheduled end/);
    expect(container.querySelector(".ev-prob")).toHaveAttribute("title", SUCCESS_PROBABILITY_NOTE);
  });

  it("says the same in the printed report", async () => {
    const mockWindow = {
      document: { write: vi.fn(), close: vi.fn() },
      print: vi.fn(),
      opener: undefined,
    };
    const openSpy = vi.spyOn(window, "open").mockReturnValue(mockWindow as unknown as Window);
    stubJson(answer);

    renderPage();
    await runEvaluation();
    await waitFor(() => expect(screen.getByText(SUCCESS_PROBABILITY_LABEL)).toBeInTheDocument(), {
      timeout: 3000,
    });
    await userEvent.setup().click(screen.getByRole("button", { name: "Print summary" }));

    expect(openSpy).toHaveBeenCalled();
    const writtenHtml = mockWindow.document.write.mock.calls[0][0];
    expect(writtenHtml).toContain("66.5% success probability (unvalidated model estimate)");
    expect(writtenHtml).toContain("status is Closed and its closing date has passed");
    expect(writtenHtml).not.toContain("after its scheduled end");

    openSpy.mockRestore();
  });
});

/* -- the hero's Models and Status come from GET /api/v1/health, and nothing else -- */

const HEALTH_URL = "/api/v1/health";
const jsonResponse = (payload: unknown, status = 200) =>
  new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });

const HEALTHY = {
  status: "healthy",
  model_provenance: { source: "seed", model_version: "20260712_200332" },
  checks: {
    models: { status: "healthy", loaded: true, neural_network_loaded: false, xgboost_loaded: true },
  },
};

/**
 * Answers GET /api/v1/health with `answer()` and every other call with
 * `otherAnswer` (an empty object by default), so the hero is judged on the health
 * answer alone. A fresh Response per call, since a body can be read once. Same
 * transport shape as stubJson and stubStatus in @/test/http, routed by URL.
 */
function stubHealth(answer: () => Response, otherAnswer: unknown = {}) {
  const stub = vi.fn(async (input: RequestInfo | URL) =>
    String(input) === HEALTH_URL ? answer() : jsonResponse(otherAnswer),
  );
  globalThis.fetch = stub as unknown as typeof fetch;
  return stub;
}

/** The whole hero, which must exist: a missing hero would make a negative match pass. */
function heroText(container: HTMLElement): string {
  const hero = container.querySelector(".ev-hero");
  if (!hero) throw new Error("no .ev-hero on the page");
  return hero.textContent ?? "";
}

/** The value beside a hero label ("Models", "Status"), read from the DOM. */
function heroValue(container: HTMLElement, label: string): string {
  const row = Array.from(container.querySelectorAll(".ev-hero-row")).find(
    (r) => r.querySelector(".k")?.textContent === label,
  );
  if (!row) throw new Error(`no "${label}" row in the hero`);
  return row.querySelector(".v")?.textContent ?? "";
}

/**
 * Waits until the health call has been made and has settled. Waiting for the
 * request alone is not enough: "Unknown" is also what the hero shows before any
 * answer arrives, so a check made too early would pass for the wrong reason.
 */
async function settleHealth(stub: ReturnType<typeof stubHealth>, queryClient: QueryClient) {
  await waitFor(() => expect(stub).toHaveBeenCalledWith(HEALTH_URL, expect.anything()));
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
}

describe("the hero reports the health answer, and nothing it was not given", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("names the loaded models and says Core online for a healthy service", async () => {
    // The neural network is not loaded in production, so MLP must not appear.
    const stub = stubHealth(() => jsonResponse(HEALTHY));
    const { container, queryClient } = renderPage();
    await settleHealth(stub, queryClient);

    expect(heroValue(container, "Models")).toBe("RandomForest · XGBoost");
    expect(heroValue(container, "Status")).toBe("Core online");
  });

  it("names MLP only when the service reports the network loaded", async () => {
    const stub = stubHealth(() =>
      jsonResponse({
        ...HEALTHY,
        checks: { models: { loaded: true, xgboost_loaded: true, neural_network_loaded: true } },
      }),
    );
    const { container, queryClient } = renderPage();
    await settleHealth(stub, queryClient);

    expect(heroValue(container, "Models")).toBe("RandomForest · XGBoost · MLP");
  });

  it("shows unknown, not Core online and not a default list, for an empty 200", async () => {
    const stub = stubHealth(() => jsonResponse({}));
    const { container, queryClient } = renderPage();
    await settleHealth(stub, queryClient);

    expect(heroValue(container, "Models")).toBe("unknown");
    expect(heroValue(container, "Status")).toBe("Unknown");
    expect(heroText(container)).not.toMatch(/MLP|Core online/);
  });

  it("shows unknown, not a default list, when the models block reports no flags", async () => {
    // The models object is present, but says nothing about which models are loaded.
    const stub = stubHealth(() =>
      jsonResponse({ status: "healthy", checks: { models: { status: "healthy" } } }),
    );
    const { container, queryClient } = renderPage();
    await settleHealth(stub, queryClient);

    expect(heroValue(container, "Models")).toBe("unknown");
    expect(heroValue(container, "Status")).toBe("Core online");
    expect(heroText(container)).not.toMatch(/MLP|RandomForest|XGBoost/);
  });

  it("shows unknown when the health request fails", async () => {
    const stub = stubHealth(() => new Response("upstream said no", { status: 503 }));
    const { container, queryClient } = renderPage();
    await settleHealth(stub, queryClient);

    expect(heroValue(container, "Models")).toBe("unknown");
    expect(heroValue(container, "Status")).toBe("Unknown");
    expect(heroText(container)).not.toMatch(/MLP|Core online/);
  });

  it("shows Degraded for a status other than healthy", async () => {
    const stub = stubHealth(() => jsonResponse({ ...HEALTHY, status: "degraded" }));
    const { container, queryClient } = renderPage();
    await settleHealth(stub, queryClient);

    expect(heroValue(container, "Status")).toBe("Degraded");
    expect(heroText(container)).not.toMatch(/Core online/);
  });

  it("has no AUC and none of the invented figures in the hero", async () => {
    const stub = stubHealth(() => jsonResponse(HEALTHY));
    const { container, queryClient } = renderPage();
    await settleHealth(stub, queryClient);

    expect(heroText(container)).not.toMatch(/AUC/);
    expect(heroText(container)).not.toMatch(/0\.82|0\.98/);
  });
});

/* -- printed reports use calculation-bound identity, not current health -- */

const SCORED = {
  total_score: 61.5,
  environment_score: 55.5,
  social_score: 70.5,
  economic_score: 58.5,
  risk_level: "Medium",
  success_probability: 66.5,
  recommendations: [],
  region: "EU",
};

/**
 * Runs an evaluation with the given health answer, presses Print summary, and
 * returns the HTML the page wrote to the print window. Same mechanism as the PDF
 * escaping test above. `afterFirstAnswer`, when given, runs once the first health
 * answer has settled, to change what the service answers next.
 */
async function printedReportWith(
  health: () => Response,
  afterFirstAnswer?: (queryClient: QueryClient) => Promise<void>,
  scored: Partial<typeof SCORED> & { model_identity?: string; calculation_provenance?: unknown } = SCORED,
): Promise<string> {
  const mockWindow = {
    document: { write: vi.fn(), close: vi.fn() },
    print: vi.fn(),
    opener: undefined,
  };
  const openSpy = vi.spyOn(window, "open").mockReturnValue(mockWindow as unknown as Window);
  const stub = stubHealth(health, scored);

  const { queryClient } = renderPage();
  await settleHealth(stub, queryClient);
  if (afterFirstAnswer) await afterFirstAnswer(queryClient);
  await runEvaluation();
  await waitFor(() => expect(screen.getByText("Medium risk")).toBeInTheDocument(), {
    timeout: 3000,
  });
  await userEvent.setup().click(screen.getByRole("button", { name: "Print summary" }));

  expect(openSpy).toHaveBeenCalled();
  openSpy.mockRestore();
  return mockWindow.document.write.mock.calls[0][0] as string;
}

describe("the formula-based probability", () => {
  beforeEach(() => vi.restoreAllMocks());

  it("distinguishes typed macro inputs from applied values on the card and in print", async () => {
    const html = await printedReportWith(() => jsonResponse(HEALTHY), undefined, {
      ...SCORED, model_identity: "formula:macro", calculation_provenance: {
        schema_version: 1,
        methodology: { id: "sora-esg-macro-v1", calculation_kind: "macro_formula", weights: {} },
        inputs: [
          { name: "co2_per_capita", value: "0", unit: "tCO2e/person/year" },
          { name: "renewable_share", value: 0, unit: "%" },
          { name: "category", value: "Solar Energy" },
        ],
        calculation_values: [
          { name: "co2_per_capita", value: 0, unit: "tCO2e/person/year", source: "request" },
          { name: "renewable_share", value: 35, unit: "%", source: "SORA.Earth methodology default" },
          { name: "energy_intensity", value: 3, unit: "index", source: "<b>source</b>" },
        ],
        model: { status: "not_applicable" },
      },
    });
    const panel = screen.getByRole("region", { name: "Calculation provenance" });
    const printed = new DOMParser().parseFromString(html, "text/html");
    expect(panel).toHaveTextContent("category: Solar Energy");
    for (const text of ['co2_per_capita: "0" tCO2e/person/year', "renewable_share: 0 %",
      "co2_per_capita: 0 tCO2e/person/year; request", "renewable_share: 35 %; SORA.Earth methodology default"]) {
      expect(panel).toHaveTextContent(text);
      expect(printed.body.textContent).toContain(text);
    }
    expect(printed.body.textContent).toContain("<b>source</b>");
    expect(printed.querySelector("b")).toBeNull();
  });

  it("does not infer applied macro values from repeated or absent records in print", async () => {
    const html = await printedReportWith(() => jsonResponse(HEALTHY), undefined, {
      ...SCORED, calculation_provenance: {
        schema_version: 1,
        methodology: { id: "sora-esg-macro-v1", calculation_kind: "macro_formula", weights: {} },
        inputs: [{ name: "forest_area", value: "0" }, { name: " forest_area ", value: 20 }],
        calculation_values: null,
      },
    });
    const printed = new DOMParser().parseFromString(html, "text/html");
    expect(printed.body.textContent).toContain("Repeated entries for forest_area");
    expect(printed.body.textContent).toContain("Applied macro valuesNot recorded");
    expect(printed.body.textContent).not.toContain("SORA.Earth methodology default");
  });

  it("uses formula attribution on the assessment and in its printed report", async () => {
    const html = await printedReportWith(
      () => jsonResponse(HEALTHY), undefined, { ...SCORED, model_identity: "formula:macro" },
    );

    expect(screen.getByText("Formula-based success probability · unvalidated")).toBeVisible();
    expect(document.querySelector(".ev-hero")).not.toHaveTextContent(/experimental ML estimate/i);
    expect(screen.queryByText(SUCCESS_PROBABILITY_LABEL)).not.toBeInTheDocument();
    expect(html).toContain("66.5% success probability (unvalidated formula estimate)");
    expect(html).not.toContain("administrative proxy");
    expect(html).not.toContain("experimental ML estimate");
    expect(html).toContain("Not used (formula-based probability)");
  });
});

describe("a print preview when some assessment fields are unavailable", () => {
  beforeEach(() => vi.restoreAllMocks());

  it.each([-0.01, 100.01])("rejects an invalid percentage (%s) before rounding on screen and paper", async value => {
    const html = await printedReportWith(
      () => jsonResponse(HEALTHY), undefined, { ...SCORED, success_probability: value },
    );
    expect(screen.getByText("Invalid probability. Expected a percentage from 0 to 100.")).toBeVisible();
    expect(html).toContain("Invalid probability. Expected a percentage from 0 to 100.");
    expect(html).not.toContain("% success probability");
    expect(html).toContain('<div class="score">61.5</div>');
  });

  it.each([0.01, 0.25, 99.99])("preserves fractional percentages (%s) on screen and paper", async value => {
    const html = await printedReportWith(
      () => jsonResponse(HEALTHY), undefined, { ...SCORED, success_probability: value },
    );
    expect(document.querySelector(".ev-prob .big")?.textContent).toBe(value + "%");
    expect(html).toContain(value + "% success probability");
  });

  it.each([0, 100])("preserves a valid boundary percentage (%s) in print", async value => {
    const html = await printedReportWith(
      () => jsonResponse(HEALTHY), undefined, { ...SCORED, success_probability: value },
    );
    expect(html).toContain(value.toFixed(1) + "% success probability");
  });

  it("keeps the macro threshold visible in both the assessment and print summary", async () => {
    // Default macro inputs with 41.7% renewables score 69.99. Low risk starts at 70.
    const html = await printedReportWith(() => jsonResponse(HEALTHY), undefined, {
      ...SCORED, model_identity: "formula:macro", total_score: 69.99, environment_score: 84.77,
      social_score: 79, economic_score: 41.26, success_probability: 100, risk_level: "Medium",
    });
    expect(document.querySelector(".ev-score")?.textContent).toBe("69.99");
    expect(document.querySelector(".ev-bar.env .v")?.textContent).toBe("84.77");
    expect(html).toContain('<div class="score">69.99</div>');
    expect(html).toContain('<td class="k">Economic</td><td>41.26</td>');
    expect(html).toContain("Medium risk");
  });

  it("marks an invalid ESG score independently on the component bar and in print", async () => {
    const html = await printedReportWith(
      () => jsonResponse(HEALTHY), undefined,
      { ...SCORED, total_score: 100, social_score: 100.001, economic_score: 0 },
    );
    expect(screen.getByText("Invalid score")).toBeVisible();
    expect(html).toContain('<div class="score">100.0</div>');
    expect(html).toContain('<td class="k">Social</td><td>Invalid score</td>');
    expect(html).toContain('<td class="k">Economic</td><td>0.0</td>');
  });

  it("prints the genuine score and zero component without inventing a probability", async () => {
    const html = await printedReportWith(
      () => jsonResponse(HEALTHY), undefined,
      { total_score: 61.5, environment_score: 0, risk_level: "Medium" },
    );
    expect(html).toContain('<div class="score">61.5</div>');
    expect(html).toContain('<td class="k">Environment</td><td>0.0</td>');
    expect(html).toContain('<td class="k">Methodology</td><td>Not recorded</td>');
    expect(html).toContain('<td class="k">Benchmark country</td><td>Not recorded</td>');
    expect(html).toContain('<td class="k">Social</td><td>—</td>');
    expect(html).toContain("Success probability was not returned.");
    expect(html).toContain("Unsaved calculation");
    expect(html).not.toContain("% success probability");
  });
});

describe("probability origin on screen and paper", () => {
  beforeEach(() => vi.restoreAllMocks());

  it.each([
    ["no identity", {}],
    ["unknown identity", { model_identity: "unknown" }],
    ["case conflict", { model_identity: "seed:Case", calculation_provenance: {
      model: { status: "confirmed", identity: "seed:case" },
    } }],
    ["reserved marker", { model_identity: " UNKNOWN " }],
    ["different model", { model_identity: "active:one", calculation_provenance: {
      model: { status: "confirmed", identity: "seed:other" },
    } }],
    ["unknown snapshot", { model_identity: "active:one", calculation_provenance: {
      model: { status: "unknown", identity: null },
    } }],
    ["disputed formula", { model_identity: "formula:macro", calculation_provenance: {
      model: { status: "confirmed", identity: "seed:other" },
    } }],
    ["disputed ML", { model_identity: "active:one", calculation_provenance: {
      model: { status: "not_applicable", identity: null },
    } }],
  ] as const)("keeps %s unverified in every view", async (_, source) => {
    const html = await printedReportWith(() => jsonResponse(HEALTHY), undefined, { ...SCORED, ...source });
    expect(screen.getByText("Success probability · unvalidated")).toBeVisible();
    expect(screen.getByText(/The probability source could not be verified/)).toBeVisible();
    expect(document.querySelector(".ev-hero")).not.toHaveTextContent(/experimental ML estimate/i);
    expect(screen.getByLabelText("Calculation model")).toHaveTextContent("Not recorded for this calculation");
    expect(screen.getByLabelText("Calculation model")).not.toHaveTextContent("Recorded for this calculation.");
    const panel = screen.queryByRole("region", { name: "Calculation provenance" });
    if ("calculation_provenance" in source) expect(panel).toHaveTextContent("Not recorded for this calculation");
    expect(html).toContain("66.5% success probability (unvalidated estimate, source unverified)");
    expect(html).not.toContain("administrative proxy");
    expect(html).not.toMatch(/experimental ML estimate|formula-based estimate|seed:other|active:one|Recorded for this calculation\./);
    expect(html).toContain("Not recorded for this calculation");
  });

  it("preserves the case and spacing of a recorded historical ID", async () => {
    const identity = "registered:Solar_A ";
    const html = await printedReportWith(() => jsonResponse(HEALTHY), undefined, {
      ...SCORED, model_identity: identity, calculation_provenance: { model: { status: "confirmed", identity } },
    });
    expect(html).toContain(`Model used for probability: ${identity}.`);
  });

  it.each([
    ["seed:snapshot", "confirmed", "ML success probability · unvalidated", "Bundled seed model: seed:snapshot"],
    [null, "not_applicable", "Formula-based success probability · unvalidated", "Not used (formula-based probability)"],
  ] as const)("uses the recorded %s source when only the snapshot is present", async (identity, status, label, model) => {
    const html = await printedReportWith(() => jsonResponse(HEALTHY), undefined, {
      ...SCORED, calculation_provenance: { model: { identity, status } },
    });
    expect(screen.getByText(label)).toBeVisible();
    expect(screen.getByLabelText("Calculation model")).toHaveTextContent(model);
    expect(html).toContain(model);
    expect(html).not.toContain("source unverified");
  });
});

describe("a report with no captured model identity", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("does not copy the registry into a calculation with no identity", async () => {
    const html = await printedReportWith(() => jsonResponse(HEALTHY));

    expect(html).toContain("Model used for probability: Not recorded for this calculation");
    expect(html).not.toContain("models reported by the service at export");
    expect(html).not.toContain("MLP");
  });

  it("says unknown when the health request fails", async () => {
    const html = await printedReportWith(() => new Response("upstream said no", { status: 503 }));

    expect(html).toContain("Model used for probability: Not recorded for this calculation");
    expect(html).not.toContain("MLP");
  });

  it("says unknown after a refetch fails, even though the last good answer is still cached", async () => {
    let answer: () => Response = () => jsonResponse(HEALTHY);
    const html = await printedReportWith(
      () => answer(),
      async (queryClient) => {
        answer = () => new Response("upstream said no", { status: 503 });
        await queryClient.invalidateQueries({ queryKey: ["service-health"] });
        await waitFor(() => expect(queryClient.getQueryState(["service-health"])?.status).toBe("error"));
      },
    );

    expect(html).toContain("Model used for probability: Not recorded for this calculation");
    expect(html).not.toContain("RandomForest");
    expect(html).not.toContain("MLP");
  });
});

/* -- a failed refetch is not answered with the last good answer -- */

describe("a failed health refetch does not keep the last good answer", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("reads Unknown after the refetch fails, and Core online again once it recovers", async () => {
    let answer: () => Response = () => jsonResponse(HEALTHY);
    const stub = stubHealth(() => answer());
    const { container, queryClient } = renderPage();
    await settleHealth(stub, queryClient);

    expect(heroValue(container, "Status")).toBe("Core online");
    expect(heroValue(container, "Models")).toBe("RandomForest · XGBoost");

    // The service stops answering. The last good answer is still in the cache.
    answer = () => new Response("upstream said no", { status: 503 });
    await queryClient.invalidateQueries({ queryKey: ["service-health"] });
    await waitFor(() => expect(queryClient.getQueryState(["service-health"])?.status).toBe("error"));

    expect(heroValue(container, "Status")).toBe("Unknown");
    expect(heroValue(container, "Models")).toBe("unknown");
    expect(heroText(container)).not.toMatch(/Operational|RandomForest|XGBoost|MLP/);

    // The service answers healthy again, and a later successful answer is trusted.
    answer = () => jsonResponse(HEALTHY);
    await queryClient.invalidateQueries({ queryKey: ["service-health"] });
    await waitFor(() => expect(heroValue(container, "Status")).toBe("Core online"));
    expect(heroValue(container, "Models")).toBe("RandomForest · XGBoost");
  });
});

/* -- a partial models block names what it states, and never claims none loaded for what it does not -- */

describe("a partial models block is not reported as none loaded", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ["only loaded, false", { loaded: false }, "unknown"],
    ["only xgboost_loaded, false", { xgboost_loaded: false }, "unknown"],
    ["only neural_network_loaded, false", { neural_network_loaded: false }, "unknown"],
    ["loaded true, the other two missing", { loaded: true }, "RandomForest · others unknown"],
    ["only xgboost_loaded, true", { xgboost_loaded: true }, "XGBoost · others unknown"],
    ["only neural_network_loaded, true", { neural_network_loaded: true }, "MLP · others unknown"],
    [
      "loaded true, xgboost null, neural false",
      { loaded: true, xgboost_loaded: null, neural_network_loaded: false },
      "RandomForest · others unknown",
    ],
    ["loaded as the string \"true\"", { loaded: "true" }, "unknown"],
    [
      "all three false",
      { loaded: false, xgboost_loaded: false, neural_network_loaded: false },
      "none loaded",
    ],
    [
      "all three true",
      { loaded: true, xgboost_loaded: true, neural_network_loaded: true },
      "RandomForest · XGBoost · MLP",
    ],
  ])("when the models block says %s", async (_case, models, expected) => {
    const stub = stubHealth(() => jsonResponse({ status: "healthy", checks: { models } }));
    const { container, queryClient } = renderPage();
    await settleHealth(stub, queryClient);

    expect(heroValue(container, "Models")).toBe(expected);
  });
});

/* -- an empty status is unknown, not degraded -- */

describe("an empty status is unknown, not degraded", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it.each([[""], ["  "]])("reads Unknown for the status %j", async (status) => {
    const stub = stubHealth(() => jsonResponse({ ...HEALTHY, status }));
    const { container, queryClient } = renderPage();
    await settleHealth(stub, queryClient);

    expect(heroValue(container, "Status")).toBe("Unknown");
    expect(heroText(container)).not.toMatch(/Degraded|Core online/);
  });
});

/* -- the hero says what the score is, and nothing it cannot back (audit F006-F008) -- */

// <br/> adds no text, so the two halves of the headline meet in textContent.
const HERO_HEADLINE = "Evaluate an ESG projectfrom the figures you enter.";
const HERO_PARAGRAPH =
  "A fixed formula scores environment, social and economic factors against country benchmarks. An experimental ML estimate with SHAP explanations sits beside it; it was learned from an administrative proxy, not verified outcomes.";
const DROPPED_CLAIMS = [
  "Calibrated ESG Models",
  "planetary precision",
  "closed-loop retraining",
  "ML Scoring Engine",
];
const UNIT_TEXT = "Formula score + experimental ML estimate";

describe("the Evaluate hero says what the score is", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("states the headline and the paragraph exactly", async () => {
    const stub = stubHealth(() => jsonResponse(HEALTHY));
    const { container, queryClient } = renderPage();
    await settleHealth(stub, queryClient);

    const heading = container.querySelector(".ev-hero h1");
    expect(heading?.textContent).toBe(HERO_HEADLINE);
    expect(heading?.querySelector("em")?.textContent).toBe("ESG");
    expect(screen.getByText(HERO_PARAGRAPH)).toBeInTheDocument();
  });

  it("labels the eyebrow as a formula with an experimental estimate, not calibration", async () => {
    const stub = stubHealth(() => jsonResponse(HEALTHY));
    const { container, queryClient } = renderPage();
    await settleHealth(stub, queryClient);

    expect(heroText(container)).toContain("Formula score · Experimental ML estimate");
  });

  it("names the Unit as the formula plus the estimate, not an ML engine", async () => {
    const stub = stubHealth(() => jsonResponse(HEALTHY));
    const { container, queryClient } = renderPage();
    await settleHealth(stub, queryClient);

    expect(heroValue(container, "Unit")).toBe(`◆ ${UNIT_TEXT}`);
    expect(container.textContent ?? "").not.toContain("ML Scoring Engine");
  });

  it("does not call the printed report footer an ML scoring engine", async () => {
    const html = await printedReportWith(() => jsonResponse(HEALTHY), undefined, { ...SCORED, model_identity: "active:measured" });

    expect(html).toContain(`· ${UNIT_TEXT} ·`);
    expect(html).not.toContain("ML Scoring Engine");
  });

  it("drops the claims the data does not back, anywhere on the page", async () => {
    const stub = stubHealth(() => jsonResponse(HEALTHY));
    const { container, queryClient } = renderPage();
    await settleHealth(stub, queryClient);

    for (const claim of DROPPED_CLAIMS) {
      expect(heroText(container)).not.toContain(claim);
      expect(container.textContent ?? "").not.toContain(claim);
    }
  });
});


describe("a new result and its printed report use calculation-bound identity", () => {
  it("shows the returned seed identity and never the current health model list", async () => {
    stubHealth(() => jsonResponse(HEALTHY), {...SCORED, model_identity:"seed:captured-result"});
    renderPage();
    await runEvaluation();
    const note = await screen.findByLabelText("Calculation model");
    expect(note).toHaveTextContent("Bundled seed model: seed:captured-result");
    expect(note).not.toHaveTextContent("RandomForest");
  });

  it("prints the captured identity independently of later live service health", async () => {
    const html = await printedReportWith(() => jsonResponse(HEALTHY), undefined, {...SCORED, model_identity:"active:captured-run"});
    expect(html).toContain("Model used for probability: Activated model: active:captured-run");
    expect(html).not.toContain("models reported by the service at export");
  });
});

describe("country links from the map", () => {
  it("uses the chosen country in the request, without running on arrival", async () => {
    const fetch = stubJson({ Germany: "Europe", Sweden: "Europe" });
    renderWithQuery(<MemoryRouter initialEntries={["/evaluate?country=Germany"]}><EvaluatePage /></MemoryRouter>);
    expect(await screen.findByRole("button", {name: /^Country Germany/})).toBeInTheDocument();
    const sent = () => callsOf(fetch).filter(c => c.url === "/api/v1/evaluate");
    expect(sent()).toHaveLength(0);
    await runEvaluation();
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(JSON.stringify(sent())).toContain("Germany");
  });

  it.each(["?country=", "?country=Unknown", "?country=Germany&country=Sweden", "?country=constructor"])(
    "keeps calculation disabled for an ambiguous or unsupported selection %s", async query => {
      stubJson({ Germany: "Europe", Sweden: "Europe" });
      renderWithQuery(<MemoryRouter initialEntries={["/evaluate" + query]}><EvaluatePage /></MemoryRouter>);
      await screen.findByText(/does not match a single supported country/);
      expect(screen.getByRole("button", {name:"Calculate"})).toBeDisabled();
    });
});
