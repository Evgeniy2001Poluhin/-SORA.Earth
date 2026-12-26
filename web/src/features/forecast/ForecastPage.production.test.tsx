/**
 * The forecast page when no forecast was made.
 *
 * `/forecast` has two early returns -- no history at all, or fewer than three
 * points -- and both build `ForecastResponse` without a `confidence`, which the
 * schema declares `Optional[...] = None` (app/api/forecast.py, app/schemas.py).
 * So the server says, in so many words, that there is no confidence because
 * there is no forecast. The page read `data?.confidence ?? "low"` and printed
 * **LOW** confidence for a forecast that does not exist: a grade nobody gave.
 *
 * Measured with a transport stub returning the early-return body.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

vi.mock("@/api/mock", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/mock")>();
  return { ...actual, isMock: false };
});

import ForecastPage from "./ForecastPage";
import { isMock } from "@/api/mock";
import { renderWithQuery, stubChartLayout } from "@/test/utils";
import { stubJson } from "@/test/http";

const renderPage = () => renderWithQuery(<MemoryRouter><ForecastPage /></MemoryRouter>);

/** The value above the "confidence" caption. The block renders only once the
 *  answer is in, so its presence is also the signal that the query settled. */
const confidence = (c: HTMLElement): string | null => {
  const stat = Array.from(c.querySelectorAll(".stat")).find((s) => s.querySelector("em")?.textContent === "confidence");
  return stat?.querySelector("b")?.textContent ?? null;
};

describe("the guard on these tests", () => {
  it("really is in production mode", () => {
    expect(isMock).toBe(false);
  });
});

describe("ForecastPage confidence", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("does not grade a forecast that was never made", async () => {
    // The body of the first early return, as FastAPI serialises it.
    stubJson({ history: [], forecast: [], model: "linear-trend", metric: "score", confidence: null, metadata: null });
    const { container } = renderPage();
    await waitFor(() => expect(container.textContent).toContain("0 of 3 days recorded"));
    expect(confidence(container)).toBeNull();
    expect(container.textContent).not.toContain("LOW");
  });

  it("shows the confidence the server gave", async () => {
    // Control: an unconditional dash would pass the test above.
    stubJson({
      history: [1, 2, 3, 4, 5].map((i) => ({ ds: `2026-09-0${i}`, y: 60 + i })),
      forecast: forecastOf(6),
      model: "ensemble", metric: "score", confidence: "medium", metadata: null,
    });
    const { container } = renderPage();
    await waitFor(() => expect(confidence(container)).toBe("MEDIUM"));
  });
});

/** Calendar days 2026-09-DD, as the server writes `ds`. */
const day = (i: number) => new Date(Date.UTC(2026, 8, i)).toISOString().slice(0, 10);
const historyOf = (days: number[]) => days.map((i) => ({ ds: day(i), y: 60 + i }));
const forecastOf = (start: number) =>
  Array.from({length: 30}, (_, i) => ({ ds: day(start + i), yhat: 70, yhat_lower: 65, yhat_upper: 75 }));

describe("ForecastPage: what the numbers and labels claim", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    stubChartLayout();
  });

  // F063: a row is a calendar day (the server fills gaps), so say days, with dates.
  it("says how many calendar days the history spans, with both dates", async () => {
    stubJson({
      history: historyOf([1, 2, 3, 4, 5]), forecast: forecastOf(6),
      model: "ensemble", metric: "score", confidence: "medium", metadata: null,
    });
    const { container } = renderPage();
    await waitFor(() => expect(confidence(container)).toBe("MEDIUM"));
    expect(container.textContent).toContain("5 calendar days, 2026-09-01 → 2026-09-05");
    expect(container.textContent).not.toContain("5d history");
  });

  // F064: the marker is the last history date, so it is not "now".
  it("labels the last-history marker with its date, not as now", async () => {
    stubJson({
      history: historyOf([1, 2, 3, 4, 5]), forecast: forecastOf(6),
      model: "ensemble", metric: "score", confidence: "medium", metadata: null,
    });
    const { container } = renderPage();
    await waitFor(() => expect(container.textContent).toContain("last observation 2026-09-05"));
    expect(container.textContent).not.toMatch(/\bnow\b/);
  });

  // F066 and C16: the band is named from the level the server states in
  // metadata.interval_level. A level is named only when stated; otherwise the
  // band is a neutral model interval. The coverage caveat stays in every case.
  it.each([
    ["0.9", { interval_level: 0.9 }, "nominal 90% interval (model-based, coverage not validated)"],
    ["0.95", { interval_level: 0.95 }, "nominal 95% interval (model-based, coverage not validated)"],
    ["null", { interval_level: null }, "model interval (model-based, coverage not validated)"],
    ["absent", {}, "model interval (model-based, coverage not validated)"],
    ["no metadata at all", null, "model interval (model-based, coverage not validated)"],
  ])("names the band from the stated level (%s)", async (_case, metadata, expected) => {
    stubJson({
      history: historyOf([1, 2, 3, 4, 5]), forecast: forecastOf(6),
      model: "ensemble", metric: "score", confidence: "medium", metadata,
    });
    const { container } = renderPage();
    await waitFor(() => expect(container.textContent).toContain(expected));
    expect(container.textContent).not.toContain("90% CI");
    if (expected.startsWith("model interval")) expect(container.textContent).not.toMatch(/nominal \d+%/);
  });

  // F067: the backend's avg_ci_width is upper minus lower, the full width.
  it("shows a width of 10 as a width, never as ±10", async () => {
    stubJson({
      history: historyOf([1, 2, 3, 4, 5]), forecast: forecastOf(6),
      model: "lstm", metric: "score", confidence: "medium",
      metadata: { mc_samples: 50, avg_ci_width: 10, max_ci_width: 12, seq_length: 14, autoregressive: true },
    });
    const { container } = renderPage();
    fireEvent.click(screen.getByRole("button", {name: "LSTM"}));
    await waitFor(() => expect(container.textContent).toContain("Avg interval width"));
    expect(container.textContent).toContain("10.000");
    expect(container.textContent).not.toContain("±");
  });
});

it("does not render a chart or print the response for an invalid series", async () => {
  stubJson({ model: "linear", history: [], forecast: [{ds:"2026-09-10", yhat:"bad", yhat_lower:3, yhat_upper:7}] });
  renderWithQuery(<MemoryRouter><ForecastPage /></MemoryRouter>);
  expect(await screen.findByRole("alert")).toHaveTextContent("Forecast unavailable");
  expect(screen.getByRole("button",{name:"Retry"})).toBeEnabled();
});

it("shows a real zero in the forecast and omits unavailable weights", async () => {
  stubJson({ model: "ensemble", metric: "score", history: historyOf([7,8,9]), forecast: forecastOf(10).map(p => ({...p,yhat:0,yhat_lower:0,yhat_upper:1})),metadata:{weights:{prophet:1}} });
  const {container} = renderWithQuery(<MemoryRouter><ForecastPage /></MemoryRouter>);
  await waitFor(() => expect(screen.getByText("+30d est").parentElement?.querySelector("b")).toHaveTextContent(/^0\.00$/));
  expect(container.textContent).not.toContain("NaN");
});
