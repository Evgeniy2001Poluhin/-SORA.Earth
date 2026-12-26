import { describe, expect, it, vi } from "vitest";
import { fireEvent, waitFor, act } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { deferred, jsonResponse, renderWithQuery, routeFetch, stubChartLayout } from "@/test/utils";
import ForecastPage from "./ForecastPage";
import { ForecastTooltip } from "./ForecastLegend";
import ForecastComparePage from "./ForecastComparePage";

vi.mock("@/api/mock", async importOriginal => ({
  ...await importOriginal<typeof import("@/api/mock")>(), isMock: false,
}));

const day = (i: number) => new Date(Date.UTC(2026, 8, i)).toISOString().slice(0, 10);
function answer(model = "Ensemble", horizon = 30) {
  return {
    metric: "score", model, confidence: "medium" as const,
    history: [1, 2, 3].map(i => ({ds: day(i), y: 40 + i})),
    forecast: Array.from({length: horizon}, (_, i) =>
      ({ds: day(4 + i), yhat: 51, yhat_lower: 45, yhat_upper: 56})),
  };
}
const path = /^\/api\/v1\/forecast\?/;
function single() {
  stubChartLayout();
  return renderWithQuery(<MemoryRouter><ForecastPage /></MemoryRouter>);
}
function compare(body: (model: string) => unknown, metrics: unknown = {}) {
  stubChartLayout();
  routeFetch([
    ["GET", path, ({url}) => jsonResponse(body(new URL(url, "http://local").searchParams.get("model")!))],
    ["GET", "/api/v1/forecast/metrics/latest", () => jsonResponse(metrics)],
  ]);
  return renderWithQuery(<MemoryRouter><ForecastComparePage /></MemoryRouter>);
}

describe("selected series and the actual response", () => {
  it.each([
    ["wrong metric", {metric: "co2_reduction"}],
    ["short horizon", answer("Ensemble", 29)],
    ["wrong date", {history: [{ds:"2026-02-31",y:60}]}],
    ["gap", {history: answer().history.slice(1).reverse()}],
    ["wrong scale", {history: answer().history.map(p => ({...p, y: 110}))}],
    ["unknown model", {model: "Anything"}],
    ["invalid metadata", {metadata: {mc_samples: {unexpected: true}}}],
    ["mixed provenance", {history: answer().history.map((p, i) => i ? {...p, is_observed: true} : p)}],
    ["unrelated training threshold", {metadata: {lstm_min_observations: 33}}],
  ] as const)("withholds estimates for %s", async (_, changes) => {
    routeFetch([["GET", path, () => jsonResponse({...answer(), ...changes})]]);
    const ui = single();
    expect(await ui.findByRole("alert")).toHaveTextContent("Forecast unavailable");
    expect(ui.queryByText("+30d est")).toBeNull();
  });

  it("rejects a partial HTTP response even with 30 days", async () => {
    routeFetch([["GET", path, () => jsonResponse(answer(), 206)]]);
    expect(await single().findByRole("alert")).toHaveTextContent("Forecast unavailable");
  });

  it("distinguishes the actual model and clears estimates on failed refresh", async () => {
    let calls = 0;
    routeFetch([["GET", path, () => ++calls === 1 ? jsonResponse(answer("LinearTrend")) : jsonResponse({}, 503)]]);
    const ui = single();
    await ui.findByText("+30d est");
    expect(ui.container.textContent).toMatch(/requested ensemble.*linear/i);
    await act(async () => { await ui.queryClient.invalidateQueries({queryKey: ["forecast"]}); });
    await ui.findByRole("alert");
    expect(ui.queryByText("+30d est")).toBeNull();
    expect(ui.container.querySelector(".recharts-wrapper")).toBeNull();
  });

  it("a late 30-day answer cannot replace a 14-day forecast", async () => {
    const late = deferred<Response>();
    routeFetch([["GET", path, ({url}) => url.includes("horizon=30") ? late.promise : jsonResponse(answer("Ensemble", 14))]]);
    const ui = single();
    fireEvent.click(ui.getByRole("button", {name: "14d"}));
    await ui.findByText("+14d est");
    await act(async () => late.resolve(jsonResponse(answer())));
    expect(ui.queryByText("+30d est")).toBeNull();
    expect(ui.getByText("+14d est")).toBeTruthy();
  });

  it("does not compare three copies of a fallback under requested names", async () => {
    const ui = compare(() => answer("LinearTrend"));
    expect(await ui.findByRole("alert")).toHaveTextContent(/linear/i);
    expect(ui.container.querySelector(".recharts-wrapper")).toBeNull();
  });

  it("cannot mix histories with different values on one date", async () => {
    const ui = compare(model => {
      const result = answer(model);
      if (model === "lstm") result.history[0].y++;
      return result;
    });
    expect(await ui.findByRole("alert")).toHaveTextContent(/histor/i);
    expect(ui.container.querySelector(".recharts-wrapper")).toBeNull();
  });

  it("keeps a valid plot while declining incorrect performance statistics", async () => {
    const ui = compare(m => answer(m), {score: {prophet: {
      trained_at: "2026-09-10T00:00:00", train_samples: 40, test_samples: 5, mae: -35, rmse: 1, mape: 2, r2_score: 9,
    }}});
    await waitFor(() => expect(ui.container.querySelector(".recharts-wrapper")).not.toBeNull());
    expect(ui.container.textContent).not.toContain("-35.00");
    expect(ui.container.textContent).not.toContain("9.00");
    expect(ui.container.textContent).not.toMatch(/walk-forward/i);
  });
});

it("uses the same precision in the estimate and key, and reports contributors after renormalizing", async () => {
  const values = answer();
  values.forecast[29].yhat = 51.27;
  const history = [{ds: day(0), y: 40, is_observed: true}, ...values.history.map((p, i) => ({...p, is_observed: i !== 1}))];
  routeFetch([["GET", path, () => jsonResponse({...values, history, metadata: {
    models_used: ["Prophet", "LinearTrend"], weights: {prophet: 0.3, lstm: 0.5, linear: 0.2}, total_weight: 0.5,
  }})]]);
  const ui = single();
  await ui.findByText("+30d est");
  expect(ui.getAllByText("51.27")).toHaveLength(2);
  expect(ui.container.textContent).toContain("3 observed · 1 interpolated");
  expect(ui.container.textContent).toContain("Prophet 60% · LinearTrend 40%");
});

it("retains two real forecasts but omits the model which fell back", async () => {
  const ui = compare(model => answer(model === "lstm" ? "Prophet" : model));
  expect(await ui.findByRole("alert")).toHaveTextContent("LSTM returned Prophet");
  const legend = ui.getByRole("list", {name: "Chart legend"});
  expect(legend).toHaveTextContent("Prophet");
  expect(legend).toHaveTextContent("Ensemble");
  expect(legend).not.toHaveTextContent("LSTM");
});

it("does not present a Prophet-only ensemble as a separate projection when LSTM falls back", async () => {
  const ui = compare(model => {
    const result = answer(model === "lstm" ? "Prophet" : model);
    return model === "ensemble" ? {...result, metadata: {
      models_used: ["Prophet"], weights: {prophet: 1}, total_weight: 1,
    }} : result;
  });
  expect(await ui.findByRole("alert")).toHaveTextContent("LSTM returned Prophet");
  expect(ui.getByRole("alert")).toHaveTextContent(/only Prophet/i);
  expect(ui.container.querySelector(".recharts-wrapper")).toBeNull();
  expect(ui.queryByRole("list", {name: "Chart legend"})).toBeNull();
});

it("keeps independent Prophet and LSTM curves while omitting a Prophet-only ensemble", async () => {
  const ui = compare(model => {
    const result = answer(model === "lstm" ? "LSTM" : model);
    return model === "ensemble" ? {...result, metadata: {
      models_used: ["Prophet"], weights: {prophet: 1}, total_weight: 1,
    }} : result;
  });
  await waitFor(() => expect(ui.container.querySelector(".recharts-wrapper")).not.toBeNull());
  const legend = ui.getByRole("list", {name: "Chart legend"});
  expect(legend).toHaveTextContent("Prophet");
  expect(legend).toHaveTextContent("LSTM");
  expect(legend).not.toHaveTextContent("Ensemble");
});

it.each([
  ["unsupported contributor", {models_used: ["Prophet", "Other"], weights: {prophet: 0.6, other: 0.4}, total_weight: 1}],
  ["duplicate contributor", {models_used: ["Prophet", "prophet"], weights: {prophet: 0.5}, total_weight: 1}],
  ["invalid total", {models_used: ["Prophet", "LSTM"], weights: {prophet: 0.9, lstm: 0.9}, total_weight: 1.8}],
  ["inconsistent total weight", {models_used: ["Prophet"], weights: {prophet: 0.6}, total_weight: 1}],
] as const)("does not claim unsupported contributor weights for a single forecast (%s)", async (_, metadata) => {
  routeFetch([["GET", path, () => jsonResponse({...answer(), metadata})]]);
  const ui = single();
  expect(await ui.findByRole("alert")).toHaveTextContent("Forecast unavailable");
  expect(ui.queryByText("+30d est")).toBeNull();
  expect(ui.container.textContent).not.toContain("Models used");
});

it("reports a statistics outage separately and retries only statistics", async () => {
  stubChartLayout();
  let requests = 0;
  let metrics = 0;
  routeFetch([
    ["GET", path, ({ url }) => {
      requests++;
      return jsonResponse(answer(new URL(url, "http://local").searchParams.get("model")!));
    }],
    ["GET", "/api/v1/forecast/metrics/latest", () => jsonResponse(++metrics === 1 ? {score: null} : {})],
  ]);
  const ui = renderWithQuery(<MemoryRouter><ForecastComparePage /></MemoryRouter>);
  const refresh = await ui.findByRole("button", {name: "Retry statistics"});
  fireEvent.click(refresh);
  await ui.findByText(/No historical checks/);
  expect(requests).toBe(3);
  expect(metrics).toBe(2);
});

function sparse(model: string, count: number) {
  const values = answer(model);
  const history = Array.from({length: 35}, (_, i) => ({
    ds: day(i - 31), y: 34 + i, is_observed: i === 34 || i < count - 1,
  }));
  return {...values, history};
}

it("explains why 35 calendar days with two real values give no projection on either page", async () => {
  const data = {...sparse("linear-trend", 2), forecast: [], confidence: null};
  routeFetch([["GET", path, () => jsonResponse(data)]]);
  const ui = single();
  expect(await ui.findByText(/at least three observed days/i)).toBeTruthy();
  expect(ui.container.textContent).toContain("2 observed · 33 interpolated");
  expect(ui.getByText("2 of 3 days recorded")).toBeTruthy();
  expect(ui.container.querySelectorAll(".observed-values time")).toHaveLength(2);
  expect(ui.getByRole("button", {name: "180d"})).toBeDisabled();
  expect(ui.getByRole("button", {name: "CO₂ Reduction"})).toBeEnabled();
  expect(ui.queryByText("+30d est")).toBeNull();
  ui.unmount();
  const comparison = compare(() => data);
  expect(await comparison.findByText(/at least three observed days/i)).toBeTruthy();
  expect(comparison.getByText("2 of 3 days recorded")).toBeTruthy();
  expect(comparison.getByRole("checkbox")).toBeDisabled();
  expect(comparison.container.querySelectorAll(".observed-values time")).toHaveLength(2);
  expect(comparison.container.querySelector(".recharts-wrapper")).toBeNull();
});

it("shows a verified probability mean with units and recovers after new observations", async () => {
  let ready = false;
  routeFetch([["GET", path, ({url}) => {
    const metric = new URL(url, "http://local").searchParams.get("metric")!;
    if (metric === "score" && ready) return jsonResponse(answer());
    return jsonResponse({metric, model: "linear-trend", forecast: [],
      history: [{ds: day(1), y: metric === "prob" ? 0.175 : 62, is_observed: true}]});
  }]]);
  const ui = single();
  expect(await ui.findByText("62.00")).toBeTruthy();
  fireEvent.click(ui.getByRole("button", {name: "Success Prob · unvalidated"}));
  expect(await ui.findByText("17.5%")).toBeTruthy();
  expect(ui.getByText(/needs 2 more distinct days/)).toBeTruthy();
  expect(ui.queryByText("62.00")).toBeNull();
  fireEvent.click(ui.getByRole("button", {name: "ESG Score"}));
  await ui.findByText("62.00");
  await waitFor(() => expect(ui.getByRole("button", {name: "Refresh history"})).toBeEnabled());
  ready = true;
  fireEvent.click(ui.getByRole("button", {name: "Refresh history"}));
  expect(await ui.findByText("+30d est")).toBeTruthy();
  expect(ui.getByRole("button", {name: "180d"})).toBeEnabled();
  expect(ui.queryByText("Shared history")).toBeNull();
});

it("refuses a forecast based on only two observed values even with a long calendar history", async () => {
  routeFetch([["GET", path, () => jsonResponse(sparse("Ensemble", 2))]]);
  expect(await single().findByRole("alert")).toHaveTextContent("Forecast unavailable");
});

it("explains the observed-day requirement when LSTM falls back", async () => {
  const data = {...sparse("Prophet", 32), metadata: {lstm_min_observations: 33}};
  routeFetch([["GET", path, ({url}) => jsonResponse(url.includes("model=lstm") ? data : sparse("Ensemble", 32))]]);
  const ui = single();
  fireEvent.click(ui.getByRole("button", {name: "LSTM"}));
  await ui.findByText("+30d est");
  expect(ui.container.textContent).toMatch(/LSTM requires 33 observed days/);
  expect(ui.container.textContent).toMatch(/Showing Prophet/);
  ui.unmount();
  const comparison = compare(model => model === "lstm" ? data : sparse(model, 32));
  expect(await comparison.findByRole("alert")).toHaveTextContent("LSTM requires 33 observed days");
});

it("identifies each day individually, including legacy history and hidden bands", () => {
  const values = answer();
  const data = {...values, history: values.history.map((p, i) => ({...p, is_observed: [true, false, null][i]}))};
  const tip = (i: number, bands = true) => <ForecastTooltip day={day(i)} series={[{name: "Ensemble", data}]} showBands={bands} />;
  const ui = renderWithQuery(tip(1));
  expect(ui.container.textContent).toContain("Observed daily mean");
  ui.rerender(tip(2));
  expect(ui.container.textContent).toContain("Interpolated value");
  expect(ui.container.textContent).toContain("42.000");
  ui.rerender(tip(3));
  expect(ui.container.textContent).toContain("Source unknown");
  ui.rerender(tip(4));
  expect(ui.container.textContent).toContain("45.00 – 56.00");
  ui.rerender(tip(4, false));
  expect(ui.container.textContent).toContain("51.000");
  expect(ui.container.textContent).not.toContain("45.00");
  ui.rerender(tip(60));
  expect(ui.container.textContent).toBe("");
});

describe("display precision and units", () => {
  it.each([[0.001, "Prophet 99.9% · LSTM 0.1%"], [0.00001, "Prophet >99.99% · LSTM <0.01%"]] as const)(
    "preserves a positive contributor with weight %s", async (weight, label) => {
      routeFetch([["GET", path, () => jsonResponse({...answer(), metadata: {
        models_used: ["Prophet", "LSTM"], weights: {prophet: 1 - weight, lstm: weight}, total_weight: 1,
      }})]]);
      const ui = single();
      await ui.findByText("+30d est");
      expect(ui.container.querySelector(".forecast-weights b")?.textContent).toBe(label);
    },
  );

  it("keeps sub-cent changes and bounds visible on a small carbon series", async () => {
    const data = answer();
    routeFetch([["GET", path, () => jsonResponse({...data, metric: "co2_reduction",
      history: data.history.map(p => ({...p, y: 0.004})),
      forecast: data.forecast.map(p => ({...p, yhat: 0.003, yhat_lower: 0.001, yhat_upper: 0.004})),
    })]]);
    const ui = single();
    fireEvent.click(ui.getByRole("button", {name: "CO₂ Reduction"}));
    const legend = await ui.findByRole("list", {name: "Chart legend"});
    expect(legend).toHaveTextContent("0.004 t/yr");
    expect(legend).toHaveTextContent("0.003 t/yr");
    expect(ui.getByText("Δ 30d").parentElement).toHaveTextContent("-0.001 t/yr");
  });

  it("expresses probability deltas, slopes and widths in percentage points", async () => {
    const data = answer("linear-trend");
    routeFetch([["GET", path, () => jsonResponse({...data, metric: "prob",
      history: data.history.map(p => ({...p, y: 0.534})),
      forecast: data.forecast.map(p => ({...p, yhat: 0.535, yhat_lower: 0.48, yhat_upper: 0.58})),
      metadata: {avg_ci_width: 0.1, slope_per_day: 0.00003},
    })]]);
    const ui = single();
    fireEvent.click(ui.getByRole("button", {name: "Success Prob · unvalidated"}));
    await ui.findByText("+30d est");
    expect(ui.getByText("Δ 30d").parentElement).toHaveTextContent("+0.1 pp");
    expect(ui.container.querySelector(".forecast-details")).toHaveTextContent("10.000 pp");
    expect(ui.container.querySelector(".forecast-details")).toHaveTextContent("Daily slope 0.0030 pp");
    expect(ui.container.textContent).toContain("percentage points");
  });

  it("rejects a shifted forecast date even when the histories agree", async () => {
    const ui = compare(model => {
      const data = answer(model);
      if (model === "prophet") data.forecast.forEach((p, i) => { p.ds = day(i + 5); });
      return data;
    });
    expect(await ui.findByRole("alert")).toHaveTextContent("could not be verified");
    expect(ui.queryByRole("list", {name: "Chart legend"})).toBeNull();
  });
});

describe("historical runs", () => {
  const values = {
    trained_at: "2026-03-01T01:03:00.123456+03:00", train_samples: 40, test_samples: 6,
    mae: 0.004, rmse: 0.007, mape: 0.004, r2_score: -0.003,
  };

  it("keeps the UTC day, signed errors and real zero distinct", async () => {
    const ui = compare(answer, {score: {
      prophet: values,
      lstm: {...values, trained_at: "2026-03-01T23:59:59.999999", mae: 0, mape: 0, r2_score: 0.99999},
    }});
    const table = await ui.findByRole("region", {name: "Model statistics"});
    const rows = Array.from(table.querySelectorAll("tbody tr"), tr =>
      Array.from(tr.querySelectorAll("td"), cell => cell.textContent));
    expect(rows[0]).toEqual(["prophet", "0.004", "0.007", "0.004%", "-0.003", "40 / 6", "2026-02-28"]);
    expect(rows[1]).toEqual(["lstm", "0.00", "0.007", "0.00%", "0.99999", "40 / 6", "2026-03-01"]);
    expect(ui.container.textContent).toContain("Negative R²");
  });

  it.each(["2026-03-01", "2026-03-01T24:00:00", "2026-02-30T00:00:00Z", "2026-03-01T02:25:00+24:00"])(
    "keeps verified siblings while withholding a bad run timestamp %s", async trained_at => {
      const ui = compare(answer, {score: {prophet: values, lstm: {...values, trained_at}}});
      const table = await ui.findByRole("region", {name: "Model statistics"});
      expect(table.querySelectorAll("tbody tr")).toHaveLength(1);
      expect(table.querySelector("tbody")).toHaveTextContent("prophet");
      expect(await ui.findByRole("alert")).toHaveTextContent("statistics could not be verified");
    },
  );
});

it.each(["single", "compare"])("explains an unsupported input scale on %s and lets the user recover", async mode => {
  let failing = true;
  stubChartLayout();
  routeFetch([
    ["GET", path, ({url}) => failing
      ? jsonResponse({detail: {reason_code: "invalid_forecast_scale", message: "do not render"}}, 503)
      : jsonResponse(answer(new URL(url, "http://local").searchParams.get("model")!))],
    ["GET", "/api/v1/forecast/metrics/latest", () => jsonResponse({})],
  ]);
  const ui = renderWithQuery(<MemoryRouter>{mode === "single" ? <ForecastPage /> : <ForecastComparePage />}</MemoryRouter>);
  expect(await ui.findByRole("alert")).toHaveTextContent("outside the expected range");
  expect(ui.container.textContent).not.toContain("do not render");
  expect(ui.queryByRole("list", {name: "Chart legend"})).toBeNull();
  failing = false;
  const retry = ui.getByRole("button", {name: /Retry/});
  await waitFor(() => expect(retry).toBeEnabled());
  fireEvent.click(retry);
  await ui.findByRole("list", {name: "Chart legend"});
  expect(ui.queryByRole("alert")).toBeNull();
  expect(ui.container.textContent).toContain("may include synthetic examples");
});

it("restores each screen's selection without creating a history entry for every switch", async () => {
  function LocationCheck() {
    const {pathname, search} = useLocation();
    const go = useNavigate();
    return <><output data-testid="route">{pathname}{search}</output>
      <button onClick={() => go(-1)}>Back</button>
      <button onClick={() => go(1)}>Forward</button></>;
  }
  stubChartLayout();
  routeFetch([
    ["GET", path, ({url}) => {
      const q = new URL(url, "http://local").searchParams;
      return jsonResponse({...answer(q.get("model")!, Number(q.get("horizon"))), metric: q.get("metric")});
    }],
    ["GET", "/api/v1/forecast/metrics/latest", () => jsonResponse({})],
  ]);
  const ui = renderWithQuery(
    <MemoryRouter initialEntries={["/forecast?model=__proto__&horizon=999&metric=unknown&other=omit"]}>
      <LocationCheck />
      <Routes>
        <Route path="/forecast" element={<ForecastPage />} />
        <Route path="/forecast/compare" element={<ForecastComparePage />} />
      </Routes>
    </MemoryRouter>,
  );
  const control = (name: string) => ui.getByRole("button", {name});
  for (const name of ["Model", "Horizon", "Metric"]) {
    expect(ui.getByRole("group", {name}).querySelectorAll('button[aria-pressed="true"]')).toHaveLength(1);
  }
  const select = (name: string) => fireEvent.click(control(name));
  await ui.findByText("+30d est");
  expect(control("ensemble")).toHaveAttribute("aria-pressed", "true");
  select("180d");
  select("prophet");
  select("CO₂ Reduction");
  await ui.findByText("+180d est");
  expect(ui.getByTestId("route")).not.toHaveTextContent(/other|omit/);
  fireEvent.click(ui.getByRole("link", {name: "Compare Models"}));
  expect(ui.queryByRole("group", {name: "Model"})).toBeNull();
  expect(control("180d")).toHaveAttribute("aria-pressed", "true");
  select("14d");
  select("ESG Score");
  fireEvent.click(ui.getByRole("checkbox"));
  await ui.findByRole("list", {name: "Chart legend"});
  const url = new URL(ui.getByTestId("route").textContent!, "http://local");
  expect(Object.fromEntries(url.searchParams)).toEqual({metric: "score", horizon: "14", bands: "off"});
  select("Back");
  await ui.findByText("+180d est");
  expect(control("prophet")).toHaveAttribute("aria-pressed", "true");
  expect(control("CO₂ Reduction")).toHaveAttribute("aria-pressed", "true");
  select("Forward");
  expect(control("14d")).toHaveAttribute("aria-pressed", "true");
  expect(ui.getByRole("checkbox")).not.toBeChecked();
});
