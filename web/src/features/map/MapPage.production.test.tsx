/**
 * The map against a successful-but-empty answer, and against a legitimately
 * empty one (#236).
 *
 * Two different failures live here. `{}` crashed on `data.countries.filter`,
 * the same shape as the rest of the sweep. But `{countries: []}` — a perfectly
 * valid answer meaning "no countries yet" — crashed on `countries[0].name`,
 * which needs no malformed payload at all.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAppQueryClient } from "@/app/queryClient";
import { act, waitFor, screen, fireEvent, within } from "@testing-library/react";
import { MemoryRouter, Routes, Route, useNavigate } from "react-router-dom";
import RegionDetail from "../region/RegionDetail";

vi.mock("@/api/mock", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/mock")>();
  return { ...actual, isMock: false };
});

import MapPage from "./MapPage";
import { isMock } from "@/api/mock";
import { deferred, jsonResponse, renderWithQuery, routeFetch } from "@/test/utils";
import { stubJson, stubStatus, stubTransportError } from "@/test/http";

const render = () => renderWithQuery(<MemoryRouter><MapPage /></MemoryRouter>);

describe("the guard on these tests", () => {
  it("really is in production mode", () => {
    expect(isMock).toBe(false);
  });
});

describe("MapPage", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("renders nothing rather than crashing on an empty 200", async () => {
    // A guarded component returning null and a crashed one both leave an
    // empty container, so the DOM cannot tell them apart -- the first version
    // of this test asserted on the DOM and survived its own mutation, which
    // is how it was caught. The thrown error is the only observable
    // difference, so that is what is asserted.
    stubJson({});
    const thrown: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args) => {
      thrown.push(args.map(String).join(" "));
    });

    render();
    await new Promise((resolve) => setTimeout(resolve, 400));

    expect(thrown.filter((m) => /TypeError/.test(m))).toEqual([]);
  });

  it("stays up when the server legitimately reports no countries", async () => {
    stubJson({ total_countries: 0, countries: [], bands: {} });

    const { container } = render();

    // Not the `.map-page` selector: the loading state carries that class
    // too, so the wait would resolve before the payload ever arrived.
    await waitFor(() => expect(container.textContent ?? "").toContain("0 countries"), {
      timeout: 3000,
    });
    const text = container.textContent ?? "";
    // Averaging an empty list divides by zero.
    expect(text).not.toContain("NaN");
  });

  it("still shows the leader stats when countries are present", async () => {
    stubJson({
      total_countries: 2,
      countries: [
        { name: "Sweden", esg: 81.5, band: "leader", code: "SE", lat: 60, lon: 15 },
        { name: "Chile", esg: 62.5, band: "mid", code: "CL", lat: -33, lon: -70 },
      ],
      bands: {},
    });

    const { container } = render();

    await waitFor(() => expect(container.textContent ?? "").toContain("Sweden"), { timeout: 3000 });
    expect(container.textContent ?? "").toContain("72");
  });
});

/** The value beside a stat's label: `statValue(c, "avg ESG")` -> "72". */
function statValue(container: HTMLElement, label: string): string | null {
  const em = Array.from(container.querySelectorAll(".map-stats .stat em")).find((e) => e.textContent === label);
  return em?.parentElement?.querySelector("b")?.textContent ?? null;
}
const topNames = (container: HTMLElement) =>
  Array.from(container.querySelectorAll(".top-list li b")).map((b) => b.textContent);
const topRows = (container: HTMLElement) =>
  Array.from(container.querySelectorAll(".top-list li")).map((li) => li.textContent ?? "");
const scopeLines = (container: HTMLElement) =>
  Array.from(container.querySelectorAll(".map-scope")).map((p) => p.textContent ?? "");

/** The pinned-data facts the backend sends beside the countries (C8 part 3). */
const PINNED = {
  table_available: true,
  snapshot_date: "2026-10-18",
  earliest_expiry: "2027-01-01",
  expiry_notice_days: 60,
};
const SCORED_ONE = {
  total_countries: 1, bands: {},
  countries: [{
    name: "Sweden", esg: 81.5, band: "leader", code: "SE", lat: 60, lon: 15,
    esg_status: "ok", esg_source: "pinned_table", missing_inputs: [],
  }],
};

/** The notice counts days from the page's clock (UTC), so these pin that clock. Only Date is faked:
 *  timers stay real and `waitFor` keeps working. */
function atUtc(iso: string) {
  vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
  vi.setSystemTime(new Date(iso));
}

describe("MapPage pinned data (C8 part 3)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("shows the snapshot date and the earliest expiry", async () => {
    atUtc("2026-10-19T12:00:00Z");
    stubJson({ ...SCORED_ONE, ...PINNED, days_to_earliest_expiry: 74, expiry_notice: false });

    const { container } = render();
    await waitFor(() => expect(container.textContent ?? "").toContain("Pinned data"), { timeout: 3000 });

    const text = container.textContent ?? "";
    expect(text).toContain("snapshot 2026-10-18");
    expect(text).toContain("the earliest input expires 2027-01-01");
  });

  it("shows no expiry notice more than 60 days out", async () => {
    atUtc("2026-10-19T12:00:00Z"); // 74 days before 2027-01-01
    stubJson({ ...SCORED_ONE, ...PINNED, days_to_earliest_expiry: 74, expiry_notice: false });

    const { container } = render();
    await waitFor(() => expect(container.textContent ?? "").toContain("Pinned data"), { timeout: 3000 });

    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it("shows a notice with the date and the days left within 60 days", async () => {
    atUtc("2026-12-02T12:00:00Z"); // 30 days before 2027-01-01
    stubJson({ ...SCORED_ONE, ...PINNED, days_to_earliest_expiry: 30, expiry_notice: true });

    const { container } = render();
    await waitFor(() => expect(container.querySelector('[role="alert"]')).not.toBeNull(), { timeout: 3000 });

    expect(container.querySelector('[role="alert"]')?.textContent ?? "")
      .toContain("The pinned data expires on 2027-01-01, in 30 days.");
  });

  it.each([
    ["no country deadline", null], ["later country deadline", "2027-06-01"],
  ])("withholds a score at its first input deadline even with %s", async (_, earliest_expiry) => {
    atUtc("2027-01-01T00:00:00Z");
    stubJson({
      ...PINNED, earliest_expiry:"2027-06-01", bands:{}, total_countries:2,
      countries: [{
        ...SWEDEN_OK, earliest_expiry, inputs: {
          renewable_share: { year: "2021", value: 60.1, source:"Fixture", expires_at: "2027-01-01" },
        },
      }, { ...CHILE_OK, earliest_expiry:"2027-06-01" }],
    });
    const { container } = render();
    const picker = await screen.findByRole("combobox", {name:/Country/});
    expect(topNames(container)).toEqual(["Chile"]);
    expect(statValue(container, "avg ESG")).toBe("63");
    expect(screen.getByRole("alert")).toHaveTextContent("expired on 2027-01-01");
    fireEvent.change(picker, {target:{value:"SE"}});
    const panel = screen.getByRole("complementary", {name:"Country details"});
    expect(panel).toHaveTextContent("Score withheld: an input expired on 2027-01-01");
    expect(panel).not.toHaveTextContent(/81\.5|60\.1%/);
  });

  it("counts countries once even if two inputs expire together and omits already incomplete rows", async () => {
    atUtc("2026-12-21T11:00:00Z");
    const measured = { year: "2021", value: 45, source: "Fixture", expires_at: "2027-01-01" };
    stubJson({
      ...PINNED, bands: {}, total_countries: 3, countries: [
        { ...SWEDEN_OK, earliest_expiry: "2027-01-01", inputs: {
          renewable_share: measured, hdi: { ...measured, value: 0.81, year: "2023" },
        } },
        { ...CHILE_OK, earliest_expiry: "2027-06-01" },
        { ...ICELAND_INCOMPLETE, earliest_expiry: "2027-01-01" },
      ],
    });
    render();
    const notice = await screen.findByRole("alert");
    expect(notice).toHaveTextContent("1 of 2 current scores");
    expect(notice).toHaveTextContent("00:00 UTC");
    expect(notice).toHaveTextContent("renewables share");
    expect(notice).toHaveTextContent("human development index");
  });

  it("explains an empty ranking from the first second of the expiry date", async () => {
    atUtc("2027-01-01T00:00:00Z");
    stubJson({ ...PINNED, bands: {}, total_countries: 1, countries: [{
      ...ICELAND_INCOMPLETE, missing_inputs: ["hdi"],
      input_reasons: { hdi: { code: "too_old", expires_at: PINNED.earliest_expiry } },
    }] });
    const { container } = render();
    const notice = await screen.findByRole("alert");
    expect(notice).toHaveTextContent("expired on 2027-01-01");
    expect(notice).toHaveTextContent("human development index");
    expect(container.querySelector(".top-list")).toHaveTextContent("No countries can be ranked");
    expect(container.querySelector(".map-stats")).toBeNull();
    expect(container).not.toHaveTextContent(/expires 2027-01-01|before that date/);
  });

  it("says the data has expired once the date has passed", async () => {
    atUtc("2027-01-03T12:00:00Z"); // 2 days after 2027-01-01
    stubJson({ ...SCORED_ONE, ...PINNED, days_to_earliest_expiry: -2, expiry_notice: true });

    const { container } = render();
    await waitFor(() => expect(container.querySelector('[role="alert"]')).not.toBeNull(), { timeout: 3000 });

    expect(container.querySelector('[role="alert"]')?.textContent ?? "").toContain("expired on 2027-01-01");
  });

  it("says no pinned data is loaded, and gives no snapshot, when the table is unavailable", async () => {
    stubJson({
      ...SCORED_ONE, table_available: false, table_unavailable_reason: "manifest.json is not the manifest pinned",
      snapshot_date: null, earliest_expiry: null, days_to_earliest_expiry: null, expiry_notice: false,
    });

    const { container } = render();
    await waitFor(() => expect(container.textContent ?? "").toContain("No pinned data is loaded"), { timeout: 3000 });

    expect(container.textContent ?? "").not.toContain("snapshot");
    expect(topNames(container)).toEqual([]);
    expect(container.textContent).not.toContain("81.5");
  });
});

// Shapes as /map/countries sends them (C8).
const ICELAND_INCOMPLETE = {
  name: "Iceland", esg: null, band: null, code: "IS", lat: 65, lon: -19,
  esg_status: "incomplete", esg_source: null, missing_inputs: ["gini_index", "gov_effectiveness"],
  renewable_share_pct: null, co2_intensity_t_per_capita: null,
};
const SWEDEN_OK = {
  name: "Sweden", esg: 81.5, band: "leader", code: "SE", lat: 60, lon: 15,
  esg_status: "ok", esg_source: "pinned_table", missing_inputs: [],
  renewable_share_pct: 60.1, co2_intensity_t_per_capita: null,
};
const CHILE_OK = {
  name: "Chile", esg: 62.5, band: "developing", code: "CL", lat: -33, lon: -70,
  esg_status: "ok", esg_source: "pinned_table", missing_inputs: [],
  renewable_share_pct: null, co2_intensity_t_per_capita: null,
};
const ZERO_OK = {
  name: "Zeroland", esg: 0, band: "lagging", code: "ZZ", lat: 0, lon: 0,
  esg_status: "ok", esg_source: "pinned_table", missing_inputs: [],
  renewable_share_pct: null, co2_intensity_t_per_capita: null,
};

describe("country rankings require one whole response", () => {
  const valid = { total_countries: 2, bands: {}, countries: [SWEDEN_OK, CHILE_OK] };

  it("explains missing reference data without exposing a server path", async () => {
    stubJson({ total_countries: 1, countries: [ICELAND_INCOMPLETE], bands: {},
      table_available: false, table_unavailable_reason: "missing data/map_inputs/manifest.json" });
    const { container } = render();
    await waitFor(() => expect(container).toHaveTextContent("No pinned data is loaded"));
    expect(container).not.toHaveTextContent(/map_inputs|manifest\.json/);
    expect(topNames(container)).toEqual([]);
  });

  it.each([202, 206, 204, 200])("refuses partial HTTP %i and recovers with a fresh read", async status => {
    const read = stubJson(valid);
    read.mockResolvedValueOnce(new Response(status === 204 ? null : JSON.stringify(SCORED_ONE), {
      status, headers: status === 200 ? { "content-range": "bytes 0-127/900" } : {},
    }));
    const { container } = render();
    await waitFor(() => expect(screen.queryByText("Loading map...")).toBeNull());
    expect(container.querySelector(".map-stats")).toBeNull();
    expect(screen.getByRole("alert")).toHaveTextContent(/incomplete/i);
    const retry = screen.getByRole("button", { name: "Retry map" });
    fireEvent.click(retry);
    await waitFor(() => expect(topNames(container)).toEqual(["Sweden", "Chile"]));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it.each([
    ["short country list", { ...valid, total_countries: 3 }],
    ["duplicate code", { ...valid, countries: [SWEDEN_OK, SWEDEN_OK] }],
    ["wrong scored count", { ...valid, scored_countries: 1 }],
    ["false leader", { ...valid, countries: [SWEDEN_OK, { ...CHILE_OK, esg: 63, band: "leader" }] }],
    ["false legacy leader", { ...valid, countries: [SWEDEN_OK, { ...CHILE_OK, esg_status: null, band: "leader" }] }],
    ["invalid category", { ...SCORED_ONE, countries: [{ ...SWEDEN_OK, band: "toString" }] }],
    ["missing category", { ...SCORED_ONE, countries: [{ ...SWEDEN_OK, band: null }] }],
    ["negative index", { ...SCORED_ONE, countries: [{ ...ZERO_OK, esg: -0.01 }] }],
    ["above formula maximum", { ...SCORED_ONE, countries: [{ ...SWEDEN_OK, esg: 106 }] }],
    ["leader without score", { ...SCORED_ONE, countries: [{ ...ICELAND_INCOMPLETE, band: "leader" }] }],
    ["ok without score", { ...SCORED_ONE, countries: [{ ...SWEDEN_OK, esg: null, band: null }] }],
    ["incomplete score", { ...SCORED_ONE, countries: [{ ...SWEDEN_OK, esg_status: "incomplete" }] }],
    ["missing input", { ...SCORED_ONE, countries: [{ ...SWEDEN_OK, missing_inputs: ["hdi"] }] }],
    ["invalid calendar date", { ...SCORED_ONE, countries: [{ ...SWEDEN_OK, earliest_expiry: "2027-02-29" }] }],
    ["broken input", { ...SCORED_ONE, countries: [{ ...SWEDEN_OK, inputs: { hdi: { value: "invalid" } } }] }],
    ["invalid input expiry", { ...SCORED_ONE, countries: [{ ...SWEDEN_OK, inputs: {
      hdi: { year:"2023", value:0.91, source:"Fixture", expires_at:"2027-02-29" },
    } }] }],
    ["malformed citation", { ...SCORED_ONE, countries: [{ ...SWEDEN_OK, inputs: {
      hdi: { year:"2023", value:0.91, source:{ hidden: "detail" } },
    } }] }],
    ["invalid missing reason", { ...SCORED_ONE, countries: [{ ...ICELAND_INCOMPLETE,
      input_reasons:{ gini_index:{ code:"no_observation", text:["internal"] } } }] }],
    ["invalid latitude", { ...SCORED_ONE, countries: [{ ...SWEDEN_OK, lat: 101 }] }],
  ])("withholds the whole ranking for %s", async (_, body) => {
    stubJson(body);
    const { container } = render();
    await waitFor(() => expect(screen.queryByText("Loading map...")).toBeNull());
    expect(topNames(container)).toEqual([]);
    expect(container.querySelector(".map-stats")).toBeNull();
    expect(screen.getByRole("alert")).toHaveTextContent(/incomplete/i);
  });

  it.each(["headers", "body"])("bounds stalled map %s and keeps the manual replacement", async stage => {
    vi.useFakeTimers();
    const client = createAppQueryClient();
    const headers = deferred<Response>();
    const json = deferred<unknown>();
    let signal: AbortSignal | undefined;
    let requests = 0;
    routeFetch([["GET", "/api/v1/map/countries", ({ init }) => {
      if (++requests > 1) return jsonResponse(valid);
      signal = init.signal ?? undefined;
      if (stage === "headers") return headers.promise;
      const response = jsonResponse({});
      vi.spyOn(response, "json").mockReturnValue(json.promise);
      return response;
    }]]);
    const page = renderWithQuery(<MemoryRouter><MapPage /></MemoryRouter>, { queryClient: client });
    const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    try {
      await advance(9_999);
      expect(signal?.aborted).toBe(false);
      expect(screen.getByText("Loading map...")).toBeVisible();
      await advance(51);
      expect(signal?.aborted).toBe(true);
      expect(screen.getByRole("alert")).toHaveTextContent(/timed out/);
      expect(topNames(page.container)).toEqual([]);
      await advance(30_000);
      expect(requests).toBe(1);
      fireEvent.click(screen.getByRole("button", { name: "Retry map" }));
      await advance(100);
      expect(topNames(page.container)).toEqual(["Sweden", "Chile"]);
      headers.resolve(jsonResponse(SCORED_ONE));
      json.resolve(SCORED_ONE);
      await advance(10_050);
      expect(requests).toBe(2);
      expect(topNames(page.container)).toEqual(["Sweden", "Chile"]);
      expect(screen.queryByRole("alert")).toBeNull();
    } finally {
      page.unmount();
      headers.resolve(jsonResponse({}));
      json.resolve({});
      client.clear();
      vi.useRealTimers();
    }
  });

  it("allows only manual recovery from a rate limit, even across a map remount", async () => {
    vi.useFakeTimers();
    const client = createAppQueryClient();
    const view = () => renderWithQuery(<MemoryRouter><MapPage /></MemoryRouter>, { queryClient: client });
    let requests = 0;
    routeFetch([["GET", "/api/v1/map/countries", () => ++requests === 1
      ? new Response("limited", { status: 429, headers: { "Retry-After": "60" } })
      : jsonResponse(valid)]]);
    const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    let page = view();
    try {
      await advance(8_200);
      expect(requests).toBe(1);
      expect(screen.getByRole("alert")).toHaveTextContent("Request limit reached");
      expect(screen.queryByRole("button", { name: /Россия — карта регионов/ })).toBeNull();
      expect(screen.getByRole("button", { name: "Retry map" })).toBeDisabled();
      page.unmount();
      page = view();
      await advance(51_000);
      expect(requests).toBe(1);
      expect(screen.getByRole("button", { name: "Retry map" })).toBeDisabled();
      await advance(1_000);
      expect(requests).toBe(1);
      const retry = screen.getByRole("button", { name: "Retry map" });
      expect(retry).toBeEnabled();
      fireEvent.click(retry);
      await advance(100);
      expect(requests).toBe(2);
      expect(topNames(page.container)).toEqual(["Sweden", "Chile"]);
      expect(screen.queryByRole("alert")).toBeNull();
    } finally {
      page.unmount();
      client.clear();
      vi.useRealTimers();
    }
  });

  it("opens the regional map separately when country scores fail and keeps the failed request idle", async () => {
    const countries = vi.fn(() => jsonResponse({}, 503));
    const regions = vi.fn(() => jsonResponse({ count: 1, source: "db-esg-v1-asyncpg",
      regions: [{ code: "RU-MOW", score_kind: "structural", score_vintage: "2024",
        esg: { score: 82.6, e_score: 74, s_score: 80, g_score: 94 } }] }));
    routeFetch([
      ["GET", "/api/v1/map/countries", countries],
      ["GET", "/api/v1/map/russia", regions],
    ]);
    render();
    await screen.findByText(/ESG map unavailable/);
    const open = screen.getByRole("button", { name: /Россия — карта регионов/ });
    expect(regions).not.toHaveBeenCalled();
    fireEvent.click(open);
    const search = screen.getByRole("textbox", { name: "Поиск региона или столицы" });
    fireEvent.change(search, { target: { value: "Москва" } });
    fireEvent.keyDown(search, { key: "Enter" });
    await screen.findByText("82.6");
    fireEvent.keyDown(search, { key: "Escape" });
    expect(open).toHaveFocus();
    expect(screen.getByRole("button", { name: "Retry map" })).toBeEnabled();
    expect(countries).toHaveBeenCalledTimes(1);
    expect(regions).toHaveBeenCalledTimes(1);
  });

  it("does not offer to repeat a denied map request", async () => {
    stubStatus(403);
    render();
    expect(await screen.findByText(/ESG map unavailable/)).toBeVisible();
    expect(screen.queryByRole("button", { name: /Россия — карта регионов/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Retry map" })).toBeNull();
  });
});

describe("MapPage scores (C8)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("leaves an incomplete country out of the top-10, the average and the leaders", async () => {
    stubJson({ total_countries: 3, bands: {}, countries: [ICELAND_INCOMPLETE, SWEDEN_OK, CHILE_OK] });

    const { container } = render();
    await waitFor(() => expect(topNames(container).length).toBeGreaterThan(0), { timeout: 3000 });

    expect(topNames(container)).toEqual(["Sweden", "Chile"]);
    expect(statValue(container, "avg ESG"), "(81.5 + 62.5) / 2, without Iceland").toBe("72");
    expect(statValue(container, "leaders"), "Iceland has no score, so it is not a leader").toBe("1");
    // Every marker can be selected by keyboard, including unscored countries.
    expect(container.querySelector(".top-list")).not.toHaveTextContent("Iceland");
    expect(container.querySelector(".map-stats")).not.toHaveTextContent("Iceland");
    expect(container.querySelector('option[value="IS"]')).toHaveTextContent("Iceland");
  });

  it("states N as x of y countries, with the ok count, in the header and above the top-10", async () => {
    stubJson({ total_countries: 3, bands: {}, countries: [ICELAND_INCOMPLETE, SWEDEN_OK, CHILE_OK] });

    const { container } = render();
    await waitFor(() => expect(topNames(container).length).toBeGreaterThan(0), { timeout: 3000 });

    expect(container.textContent ?? "").toContain("N = 2 of 3 countries have a score");
    // Only the lines that state N: the pinned-data line is also a scope line now (C8 part 3).
    const lines = scopeLines(container).filter((line) => line.includes("N = "));
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      expect(line).toContain("N = 2 of 3 countries (2 ok); 1 incomplete, excluded");
    }
  });

  it("a real 0 score is scored: it is ranked and counted in the average", async () => {
    stubJson({ total_countries: 2, bands: {}, countries: [SWEDEN_OK, ZERO_OK] });

    const { container } = render();
    await waitFor(() => expect(topNames(container).length).toBeGreaterThan(0), { timeout: 3000 });

    expect(topNames(container)).toEqual(["Sweden", "Zeroland"]);
    expect(statValue(container, "avg ESG"), "(81.5 + 0) / 2, rounded").toBe("41");
  });

  it("a null score is never averaged as 0", async () => {
    stubJson({ total_countries: 2, bands: {}, countries: [SWEDEN_OK, ICELAND_INCOMPLETE] });

    const { container } = render();
    await waitFor(() => expect(topNames(container).length).toBeGreaterThan(0), { timeout: 3000 });

    expect(statValue(container, "avg ESG"), "the average of Sweden alone, not (81.5 + 0) / 2").toBe("82");
  });

  it("ranks an ok score without a status suffix", async () => {
    stubJson({ total_countries: 2, bands: {}, countries: [SWEDEN_OK, CHILE_OK] });

    const { container } = render();
    await waitFor(() => expect(topNames(container).length).toBeGreaterThan(0), { timeout: 3000 });

    const chile = topRows(container).find((t) => t.includes("Chile")) ?? "";
    expect(chile).not.toContain("mixed");
    expect(chile).toContain("62.5");
  });

  it("with no scored country, shows no average and does not print NaN or null", async () => {
    stubJson({ total_countries: 1, bands: {}, countries: [ICELAND_INCOMPLETE] });

    const { container } = render();
    await waitFor(() => expect(container.textContent ?? "").toContain("no complete score"), { timeout: 3000 });

    const text = container.textContent ?? "";
    expect(text).toContain("no complete score: N = 0 of 1 countries");
    expect(text).not.toMatch(/NaN|null|undefined/);
    expect(topNames(container)).toEqual([]);
  });

  it("shows unavailable on a failed request, not an incomplete score", async () => {
    stubStatus(500, "upstream said no");

    const { container } = render();
    await waitFor(() => expect(container.textContent ?? "").toContain("unavailable"), { timeout: 3000 });

    expect(container.textContent ?? "").not.toContain("incomplete");
  });

  it("shows unavailable on a transport error too", async () => {
    stubTransportError();

    const { container } = render();
    await waitFor(() => expect(container.textContent ?? "").toContain("unavailable"), { timeout: 3000 });
  });
});

function serveCatalogue(getCountries: () => Response | Promise<Response>) {
  return routeFetch([
    ["GET", "/api/v1/map/countries", () => jsonResponse({
      total_countries: 2, bands: {}, countries: [SWEDEN_OK, CHILE_OK],
    })],
    ["GET", "/api/v1/countries", getCountries],
  ]);
}

it.each(["headers", "body"])("bounds catalogue %s without linking the wrong selection", async stage => {
  vi.useFakeTimers();
  const client = createAppQueryClient();
  const headers = deferred<Response>();
  const json = deferred<unknown>();
  let attempts = 0;
  let signal: AbortSignal | undefined;
  const fetch = routeFetch([
    ["GET", "/api/v1/map/countries", () => jsonResponse({ total_countries: 2, bands: {}, countries: [SWEDEN_OK, CHILE_OK] })],
    ["GET", "/api/v1/countries", ({ init }) => {
      if (++attempts > 1) return jsonResponse({ Chile: "South America" });
      signal = init.signal ?? undefined;
      if (stage === "headers") return headers.promise;
      const response = jsonResponse({});
      vi.spyOn(response, "json").mockReturnValue(json.promise);
      return response;
    }],
  ]);
  const view = renderWithQuery(<MemoryRouter><MapPage /></MemoryRouter>, { queryClient: client });
  const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  try {
    await advance(50);
    const picker = screen.getByRole("combobox", { name: /Country/ });
    fireEvent.change(picker, { target: { value: "SE" } });
    await advance(9_999);
    expect(signal?.aborted).toBe(false);
    expect(screen.getByText("Checking project availability…")).toBeVisible();
    fireEvent.change(picker, { target: { value: "CL" } });
    await advance(51);
    expect(signal?.aborted).toBe(true);
    const panel = screen.getByRole("complementary", { name: "Country details" });
    expect(panel).toHaveTextContent("Chile");
    expect(panel).toHaveTextContent(/timed out/);
    expect(within(panel).queryByRole("link")).toBeNull();
    await advance(30_000);
    expect(attempts).toBe(1);
    fireEvent.click(within(panel).getByRole("button", { name: "Retry countries" }));
    await advance(50);
    expect(within(panel).getByRole("link")).toHaveAttribute("href", "/evaluate?country=Chile");
    headers.resolve(jsonResponse({ Sweden: "Europe" }));
    json.resolve({ Sweden: "Europe" });
    await advance(100);
    expect(attempts).toBe(2);
    expect(within(panel).getByRole("link")).toHaveAttribute("href", "/evaluate?country=Chile");
    expect(fetch.mock.calls.every(([, options]) => (options?.method ?? "GET") === "GET")).toBe(true);
  } finally {
    view.unmount();
    headers.resolve(jsonResponse({}));
    json.resolve({});
    client.clear();
    vi.useRealTimers();
  }
});

it("keeps details available without hover and offers the selected country to Evaluate", async () => {
  serveCatalogue(() => jsonResponse({ Sweden: "Europe" }));
  render();
  const picker = await screen.findByRole("combobox", {name: /Country/});
  fireEvent.change(picker, {target: {value: "SE"}});
  const panel = screen.getByRole("complementary", {name:"Country details"});
  expect(await within(panel).findByRole("link")).toHaveAttribute("href", "/evaluate?country=Sweden");
  expect(panel.querySelector(".tip-source")).toBeInTheDocument();
  fireEvent.click(within(panel).getByRole("button", {name:"Close country details"}));
  expect(panel).not.toBeInTheDocument();
  expect(picker).toHaveValue("");
});

it("opens a ranked country for inspection even when its score cannot be used to start a project", async () => {
  const reply = deferred<Response>();
  const fetch = serveCatalogue(() => reply.promise);
  render();
  const trigger = await screen.findByRole("button", { name: "View details for Chile" });
  fireEvent.click(trigger);
  const panel = screen.getByRole("complementary", {name: "Country details"});
  await waitFor(() => expect(panel).toHaveFocus());
  expect(panel).toHaveTextContent("Checking project availability");
  expect(panel).toHaveTextContent("62.5");
  expect(screen.queryByRole("link", {name:/Evaluate project/})).toBeNull();
  reply.resolve(jsonResponse({ Sweden:"Europe" }));
  await within(panel).findByText(/Project evaluation is not available for Chile/);
  expect(panel.querySelector(".tip-source")).toBeInTheDocument();
  expect(screen.queryByRole("link", {name:/Evaluate project/})).toBeNull();
  fireEvent.click(within(panel).getByRole("button", {name:"Close country details"}));
  expect(trigger).toHaveFocus();
  expect(fetch.mock.calls.every(([, options]) => (options?.method ?? "GET") === "GET")).toBe(true);
});

it.each([
  ["empty", () => jsonResponse({})],
  ["malformed", () => jsonResponse({Sweden: {region:"Europe"}})],
  ["blank", () => jsonResponse({Sweden: " "})],
  ["partial", () => jsonResponse({Sweden:"Europe"}, 206)],
  ["ranged", () => new Response('{"Sweden":"Europe"}', { headers: {"Content-Range":"bytes 0-18/79"} })],
  ["failure", () => jsonResponse({}, 503)],
] as const)("keeps the card but withholds links for a %s catalogue until retry", async (_, failure) => {
  let tries = 0;
  serveCatalogue(() => ++tries === 1 ? failure() : jsonResponse({ Sweden:"Europe" }));
  render();
  fireEvent.change(await screen.findByRole("combobox"), { target: {value:"SE"} });
  const panel = screen.getByRole("complementary", {name:"Country details"});
  const retry = await within(panel).findByRole("button", { name:"Retry countries" });
  expect(panel).toHaveTextContent("81.5");
  expect(panel).not.toHaveTextContent("not available for Sweden");
  expect(within(panel).queryByRole("link")).toBeNull();
  fireEvent.click(retry);
  expect(await within(panel).findByRole("link")).toHaveAttribute("href", "/evaluate?country=Sweden");
  expect(tries).toBe(2);
  fireEvent.change(screen.getByRole("combobox"), {target: {value:"CL"}});
  expect(screen.queryByRole("link", { name:/Evaluate project/ })).toBeNull();
});

describe("returning from regional sources", () => {
  function Back() {
    const navigate = useNavigate();
    return <button onClick={() => navigate(-1)}>Browser back</button>;
  }

  function show(state?: unknown) {
    routeFetch([
      ["GET", "/api/v1/countries", () => jsonResponse({ Sweden:"Europe" })],
      ["GET", "/api/v1/map/countries", () => jsonResponse({total_countries:1, countries:[SWEDEN_OK], bands:{}})],
      ["GET", "/api/v1/map/russia", () => jsonResponse({count:1, source:"db-esg-v1-asyncpg",
        regions:[{code:"RU-MOW", score_kind:"structural", score_vintage:"2024",
          esg:{score:82.6, e_score:74, s_score:80, g_score:94}, sources_used:["rosstat"]}]})],
      ["GET", "/api/v1/map/russia/RU-MOW", () => jsonResponse({
        region:{code:"RU-MOW",name:"Москва"}, esg:null, sources_used:[], sources_missing:[], inputs:null,
      })],
      ["GET", "/api/v1/map/russia/RU-OMS", () => jsonResponse({}, 503)],
    ]);
    renderWithQuery(<MemoryRouter initialEntries={[{pathname:"/map",state}]}>
      <Routes>
        <Route path="/map" element={<MapPage />} />
        <Route path="/region/:code" element={<><Back /><RegionDetail /></>} />
      </Routes>
    </MemoryRouter>);
  }

  it("only closes the active map layer on Escape and returns to its opener", async () => {
    show();
    const rank = await screen.findByRole("button", {name: "View details for Sweden"});
    fireEvent.click(rank);
    const panel = screen.getByRole("complementary", {name: "Country details"});
    await waitFor(() => expect(panel).toHaveFocus());
    const open = screen.getByRole("button", {name:/Россия — карта регионов/});
    // A pointer click need not focus the button in WebKit.
    fireEvent.click(open);
    const input = screen.getByRole("textbox", {name:"Поиск региона или столицы"});
    expect(input).toHaveFocus();
    fireEvent.change(input, {target:{value:"Москва"}});
    fireEvent.keyDown(input, {key:"Enter"});
    await screen.findByText("82.6");
    fireEvent.keyDown(input, {key:"Escape"});
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(panel).toBeVisible();
    expect(open).toHaveFocus();
    fireEvent.keyDown(open, {key:"Escape", repeat:true});
    expect(panel).toBeVisible();
    fireEvent.keyDown(open, {key:"Escape"});
    expect(panel).not.toBeInTheDocument();
    expect(rank).toHaveFocus();
  });

  it("returns from the country panel to the country picker when there was no ranking trigger", async () => {
    show();
    const picker = await screen.findByRole("combobox", {name:/Country/});
    fireEvent.change(picker, {target:{value:"SE"}});
    const close = screen.getByRole("button", {name:"Close country details"});
    close.focus();
    fireEvent.keyDown(close, {key:"Escape", isComposing:true});
    expect(close).toHaveFocus();
    fireEvent.keyDown(close, {key:"Escape"});
    expect(picker).toHaveFocus();
    expect(picker).toHaveValue("");
    expect(close).not.toBeInTheDocument();
  });

  it.each([
    ["Москва","RU-MOW","К карте",true],
    ["Омск","RU-OMS","К карте",false],
    ["Москва","RU-MOW","Browser back",false],
    ["Омск","RU-OMS","Browser back",true],
  ] as const)("restores %s (%s) via %s in ESG mode %s", async (city, code, back, esg) => {
    show();
    const open = await screen.findByRole("button", {name:/Россия — карта регионов/});
    fireEvent.click(open);
    const dialog = within(screen.getByRole("dialog"));
    if (esg) fireEvent.click(dialog.getByRole("button", {name:"ESG"}));
    const query = dialog.getByRole("textbox");
    fireEvent.change(query, {target:{value:city}});
    fireEvent.keyDown(query, {key:"Enter"});
    const card = within(dialog.getByRole("complementary"));
    if (code === "RU-MOW") await card.findByText("82.6");
    fireEvent.click(card.getByRole("link"));
    if (code === "RU-OMS") await screen.findByRole("alert");
    else await screen.findByText(/Оценка ESG пока недоступна/);
    fireEvent.click(await screen.findByText(new RegExp(back)));
    const returned = within(await screen.findByRole("dialog"));
    expect(returned.getByRole("complementary")).toHaveTextContent(code);
    expect(Boolean(returned.queryByRole("group", {name:"Шкала ESG"}))).toBe(esg);
    fireEvent.click(returned.getByRole("button", {name:"Закрыть карточку региона"}));
    expect(returned.queryByRole("complementary")).toBeNull();
    fireEvent.change(returned.getByRole("textbox"), {target:{value:city}});
    fireEvent.keyDown(returned.getByRole("textbox"), {key:"Enter"});
    expect(returned.getByRole("complementary")).toHaveTextContent(code);
    fireEvent.click(returned.getByRole("button", {name:"Закрыть карту"}));
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(screen.getByRole("button", {name:/Россия — карта регионов/}));
    const fresh = within(screen.getByRole("dialog"));
    expect(fresh.queryByRole("complementary")).toBeNull();
    expect(fresh.getByRole("textbox")).toHaveValue("");
  });

  it("ignores an unknown region in navigation state", async () => {
    show({regionCode:"RU-UNKNOWN",regionMode:"esg"});
    await screen.findByRole("button", {name:/Россия — карта регионов/});
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
