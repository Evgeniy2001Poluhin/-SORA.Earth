/**
 * The country tooltip shows what each number is, where it came from, and when a
 * country has no score. C8: an incomplete country says so and names what is missing;
 * it never shows a number in place of the score. A scored country shows each input's
 * value, year and source.
 *
 * Tested through the extracted body: react-leaflet's Tooltip is a layer and is
 * not in the DOM until a marker is opened in a real map.
 */
import { describe, expect, it } from "vitest";
import { render } from "@testing-library/react";

import CountryTooltipBody from "./CountryTooltipBody";
import type { InputProvenance, MapCountry } from "./countryData";

const SWEDEN_INPUTS: Partial<Record<string, InputProvenance>> = {
  renewable_share: {
    value: 60.1, unit: "% (of total final energy consumption)", year: "2021", age_years: 5,
    max_age_years: 5, expires_at: "2027-01-01",
    source: "World Bank EG.FEC.RNEW.ZS (World Development Indicators)",
    release: "World Bank lastupdated 2026-10-08", fetched_at: "2026-10-18T13:07:20Z",
  },
  gini_index: {
    value: 27.7, unit: "index, 0-100 (survey-based, sparse years)", year: "2022", age_years: 4,
    source: "World Bank SI.POV.GINI (World Development Indicators)",
    release: "World Bank lastupdated 2026-10-08", fetched_at: "2026-10-18T13:07:16Z",
  },
};

// As the backend sends a country with a complete score from the pinned table.
const SWEDEN_OK: MapCountry = {
  code: "SE", name: "Sweden", lat: 60, lon: 15, esg: 81.5, band: "leader",
  esg_status: "ok", esg_source: "pinned_table", missing_inputs: [],
  inputs: SWEDEN_INPUTS,
  renewable_share_pct: 60.1, co2_intensity_t_per_capita: null,
};

// As the backend sends a country with a missing input: no score, names what is missing.
const ICELAND_INCOMPLETE: MapCountry = {
  code: "IS", name: "Iceland", lat: 65, lon: -19, esg: null, band: null,
  esg_status: "incomplete", esg_source: null,
  missing_inputs: ["gini_index", "gov_effectiveness"],
  renewable_share_pct: null, co2_intensity_t_per_capita: null,
};

// A real score of zero. It is a score, not a missing one.
const ZERO_OK: MapCountry = {
  code: "ZZ", name: "Zeroland", lat: 0, lon: 0, esg: 0, band: "lagging",
  esg_status: "ok", esg_source: "pinned_table", missing_inputs: [],
  renewable_share_pct: null, co2_intensity_t_per_capita: null,
};

// As /map/countries sends esg_source_meanings.
const MEANINGS: Record<string, string> = {
  pinned_table: "Every input is read from the pinned official table.",
};

function renderBody(country: MapCountry, meanings?: Record<string, string> | null) {
  return render(<CountryTooltipBody country={country} meanings={meanings} />);
}

describe("the country tooltip", () => {
  it("shows an incomplete country as incomplete, with what is missing, and no number", () => {
    const { container } = renderBody(ICELAND_INCOMPLETE, MEANINGS);
    const text = container.textContent ?? "";

    expect(text).toContain("Iceland");
    expect(text).toContain("incomplete");
    expect(text).toContain("no score");
    expect(text).toContain("Missing: Gini index, government effectiveness");
    // "CO2" carries a digit of its own; the check is for a score or a value, which would be digits.
    expect(text.replace("CO2", ""), "an incomplete country shows no score, no percentage").not.toMatch(/\d/);
    expect(text).not.toMatch(/NaN|null|undefined/);
  });

  it("does not invent input provenance for an incomplete country without observations", () => {
    const { container } = renderBody(ICELAND_INCOMPLETE, MEANINGS);
    const text = container.textContent ?? "";
    expect(text).not.toContain("source:");
    expect(text).not.toContain("Gini index 27");
    expect(container.querySelectorAll(".tip-inputs li")).toHaveLength(0);
    expect(container.querySelector("details")).toBeNull();
  });

  it("shows confirmed current indicators on an incomplete country without implying a score", () => {
    const newZealand: MapCountry = {
      ...ICELAND_INCOMPLETE, code: "NZ", name: "New Zealand", missing_inputs: ["gini_index"],
      inputs: {
        renewable_share: { ...SWEDEN_INPUTS.renewable_share!, release: "IEA W.E.B. 2025" },
        co2_per_capita: { value: 3.6, unit: "t per capita", year: "2023", age_years: 1,
          source: "National inventory", release: null, fetched_at: null },
        gini_index: { ...SWEDEN_INPUTS.gini_index!, expires_at: "2027-01-01" },
        hdi: { ...SWEDEN_INPUTS.gini_index!, value: 0.9, year: "unknown" },
      },
    };
    const { container } = render(<CountryTooltipBody country={newZealand} nowMs={Date.parse("2026-06-01T00:00:00Z")} />);
    const text = container.textContent ?? "";
    const items = Array.from(container.querySelectorAll(".tip-inputs li"));

    expect(text).toContain("incomplete");
    expect(text).toContain("no score");
    expect(container.querySelector(".tip-score-num")).toHaveTextContent("incomplete");
    expect(items).toHaveLength(1);
    expect(items[0]).toHaveTextContent("2021");
    expect(items[0]).toHaveTextContent("World Bank EG.FEC.RNEW.ZS");
    expect(items[0]).toHaveTextContent("Release: IEA W.E.B. 2025");
    expect(text).not.toContain("National inventory");
    expect(text).not.toContain("27.7");
    expect(text).not.toContain("0.900");
    expect(text).not.toContain("source: Pinned reference table");
  });

  it("requires an expiry date when nowMs is supplied and omits the empty disclosure", () => {
    const country: MapCountry = {
      ...ICELAND_INCOMPLETE,
      inputs: { renewable_share: { ...SWEDEN_INPUTS.renewable_share!, expires_at: undefined } },
    };
    const { container } = render(<CountryTooltipBody country={country} nowMs={Date.parse("2026-06-01T00:00:00Z")} />);
    expect(container.querySelector("details")).toBeNull();
    expect(container.querySelectorAll(".tip-inputs li")).toHaveLength(0);
    expect(container).not.toHaveTextContent("source:");
  });

  it("never revives a field marked missing via a conflicting physical summary", () => {
    const {container} = renderBody({
      ...ICELAND_INCOMPLETE, missing_inputs: ["renewable_share"], renewable_share_pct: 60.1,
      inputs: {renewable_share: SWEDEN_INPUTS.renewable_share!},
    });
    expect(container).not.toHaveTextContent("60.1%");
    expect(container.querySelector("details")).toBeNull();
  });

  it("omits all observation details when the client has withheld the country", () => {
    const withheld: MapCountry = {
      ...ICELAND_INCOMPLETE, client_expired: true, client_expired_on: "2027-01-01", inputs: SWEDEN_INPUTS,
    };
    const { container } = renderBody(withheld);
    expect(container.querySelector("details")).toBeNull();
    expect(container).not.toHaveTextContent("World Bank");
    expect(container).not.toHaveTextContent("27.7");
  });

  it("ties the year and source to each observation even when the score is incomplete", () => {
    const { container } = renderBody({
      ...ICELAND_INCOMPLETE, renewable_share_pct: 60.1, co2_intensity_t_per_capita: 3.6,
      inputs: { ...SWEDEN_INPUTS, co2_per_capita: {
        value: 3.6143, year: "2024", source: "CO2 series", age_years: 2,
        release: null, fetched_at: null, unit: "t",
      } },
    });
    const [renew, co2] = container.querySelectorAll(".tip-rows > div");
    expect(renew).toHaveTextContent("World Bank");
    expect(renew).toHaveTextContent("2021");
    expect(co2).toHaveTextContent("2024");
    expect(co2).toHaveTextContent("CO2 series");
    expect(co2).not.toHaveTextContent("World Bank");
  });

  it.each([SWEDEN_OK, ZERO_OK])("ties the $name scale to the marker and visible score", country => {
    const { container, getByRole } = renderBody(country);
    const meter = getByRole("meter", { name: "Country ESG score" });
    expect(meter).toHaveAttribute("aria-valuenow", String(country.esg));
    expect(meter).toHaveAttribute("aria-valuemax", "100");
    const fill = meter.querySelector<HTMLElement>(".tip-fill")!;
    expect(fill.style.width).toBe(country.esg + "%");
    expect(fill.style.backgroundColor).toBe(container.querySelector<HTMLElement>(".tip-flag")!.style.backgroundColor);
  });

  it.each([ICELAND_INCOMPLETE, { ...SWEDEN_OK, esg: 105 }])("omits a misleading meter for $esg", country => {
    const { container, queryByRole } = renderBody(country);
    expect(queryByRole("meter")).toBeNull();
    expect(container.querySelector(".tip-score-num")).toHaveTextContent(String(country.esg ?? "incomplete"));
    if (country.esg != null) expect(container).toHaveTextContent(/above the chart scale/i);
  });

  it.each([[58.26, true], [58.24, false]] as const)("checks the source of a rounded observation from %s", (value, matches) => {
    const { container } = renderBody({
      ...SWEDEN_OK, renewable_share_pct: 58.3,
      inputs: { ...SWEDEN_INPUTS, renewable_share: { ...SWEDEN_INPUTS.renewable_share!, value } },
    });
    const row = container.querySelector(".tip-rows > div");
    expect(row).toHaveTextContent("58.3%");
    expect(row).toHaveTextContent(matches ? /2021 · World Bank/ : /Year and source unverified/);
  });

  it("does not attribute a legacy or conflicting value to an unrelated input", () => {
    const { container } = renderBody({ ...SWEDEN_OK, renewable_share_pct: 21, co2_intensity_t_per_capita: 0 });
    const [renew, co2] = container.querySelectorAll(".tip-rows > div");
    expect(renew).toHaveTextContent("Year and source unverified");
    expect(renew).not.toHaveTextContent("World Bank");
    expect(co2).toHaveTextContent("0 t");
    expect(co2).toHaveTextContent("Year and source unverified");
  });

  it.each([true, false])("hides stale observations for an already incomplete country, compact %s", compact => {
    const { container } = render(<CountryTooltipBody compact={compact} nowMs={Date.parse("2027-01-01T00:00:00Z")}
      country={{ ...ICELAND_INCOMPLETE, inputs: SWEDEN_INPUTS, renewable_share_pct: 60.1 }}/>);
    expect(container).not.toHaveTextContent("60.1%");
    expect(container).toHaveTextContent("expired");
  });

  it("keeps detailed provenance behind a disclosure on selection only", () => {
    const { container, rerender } = render(<CountryTooltipBody country={SWEDEN_OK} />);
    const summary = container.querySelector<HTMLElement>("details > summary")!;
    expect(summary).toHaveTextContent("Inputs and sources");
    expect(container.querySelector(".tip-inputs")).not.toBeVisible();
    summary.click();
    expect(container.querySelector(".tip-inputs")).toBeVisible();
    rerender(<CountryTooltipBody country={SWEDEN_OK} compact />);
    expect(container.querySelector("details")).toBeNull();
    expect(container).not.toHaveTextContent("World Bank");
  });

  it("shows a real 0 score as 0, not as incomplete", () => {
    const { container } = renderBody(ZERO_OK, MEANINGS);
    const text = container.textContent ?? "";

    expect(text).toContain("Zeroland");
    expect(container.querySelector(".tip-score-num")?.textContent).toBe("0");
    expect(text).not.toContain("incomplete");
    expect(text).not.toContain("Missing");
  });

  it("lists each scored input with its value, year and source", () => {
    const { container } = renderBody(SWEDEN_OK, MEANINGS);
    const items = Array.from(container.querySelectorAll(".tip-inputs li")).map((li) => li.textContent ?? "");

    expect(items).toHaveLength(2);
    expect(items[0]).toContain("renewables share");
    expect(items[0]).toContain("60.1");
    expect(items[0]).toContain("2021");
    expect(items[0]).toContain("World Bank EG.FEC.RNEW.ZS");
    expect(items[0]).toContain("Release: World Bank lastupdated 2026-10-08");
    expect(items[1]).toContain("Gini index");
    expect(items[1]).toContain("27.7");
    expect(items[1]).toContain("2022");
  });

  it("does not label an ok score as mixed or unlabelled", () => {
    const text = renderBody(SWEDEN_OK, MEANINGS).container.textContent ?? "";
    expect(text).not.toContain("mixed");
  });

  it("shows a country's renewables, and no data for a value it lacks", () => {
    const text = renderBody(SWEDEN_OK, MEANINGS).container.textContent ?? "";

    expect(text).toContain("60.1%");
    expect(text).toContain("no data");
    expect((text.match(/no data/g) ?? []).length).toBe(1);
  });

  it("shows the backend's meaning in the source line when it sends one", () => {
    const text = renderBody(SWEDEN_OK, MEANINGS).container.textContent ?? "";

    expect(text).toContain("source: Every input is read from the pinned official table.");
  });

  it("names the reference table without exposing its storage location or schema", () => {
    const { container } = renderBody(SWEDEN_OK, {
      pinned_table: "Every input is read from data/map_inputs. See expires_at.",
    });
    expect(container).toHaveTextContent("source: Pinned reference table");
    expect(container).not.toHaveTextContent(/data\/map_inputs|expires_at|pinned_table/);
    expect(renderBody(SWEDEN_OK).container).toHaveTextContent("source: Pinned reference table");
  });

  it("separates year, value, series and the exclusive UTC deadline per observation", () => {
    const { container } = renderBody(SWEDEN_OK);
    const [renew, gini] = container.querySelectorAll(".tip-inputs li");
    expect(renew.querySelector("time")).toHaveAttribute("datetime", "2021");
    expect(renew.querySelector("data")).toHaveTextContent("60.1");
    expect(renew).toHaveTextContent("% (of total final energy consumption)");
    expect(renew).toHaveTextContent("World Bank EG.FEC.RNEW.ZS");
    expect(renew.querySelector("time[datetime='2027-01-01T00:00:00Z']")).toHaveTextContent("2027-01-01 · 00:00 UTC");
    expect(gini.querySelector("time")).toHaveAttribute("datetime", "2022");
    expect(gini).not.toHaveTextContent(/2027|usable until|undefined/);
  });

  it("names missing inputs by their human label", () => {
    const text = renderBody({ ...ICELAND_INCOMPLETE, missing_inputs: ["hdi"] }).container.textContent ?? "";
    expect(text).toContain("Missing: human development index");
  });

  it("gives the reason for each missing input, and tells no observation from observation too old", () => {
    const country: MapCountry = {
      ...ICELAND_INCOMPLETE,
      missing_inputs: ["gini_index", "hdi"],
      input_reasons: {
        gini_index: { code: "no_observation", text: "no observation in the pinned table" },
        hdi: { code: "too_old", year: "2023", age_years: 4, max_age_years: 3, expires_at: "2027-01-01" },
      },
    };
    const items = Array.from(renderBody(country, MEANINGS).container.querySelectorAll(".tip-reasons li"))
      .map((li) => li.textContent ?? "");

    expect(items).toEqual([
      "Gini index: no observation in the pinned source",
      "human development index: observation too old (2023, 4 years old; the limit is 3 years)",
    ]);
  });

  it("shows an input with no reason by its label, beside the reasons that exist", () => {
    const country: MapCountry = {
      ...ICELAND_INCOMPLETE,
      missing_inputs: ["gini_index", "hdi"],
      input_reasons: { gini_index: { code: "no_observation" } },
    };
    const text = renderBody(country, MEANINGS).container.textContent ?? "";

    expect(text).toContain("Gini index: no observation in the pinned source");
    expect(text).toContain("human development index");
  });

  it("shows the scored input's expiry in its line", () => {
    const text = renderBody(SWEDEN_OK, MEANINGS).container.textContent ?? "";
    expect(text).toContain("usable until");
  });

  it("says a withheld score is withheld, names the expiry date, and shows no number", () => {
    // What withClientExpiry returns for a score whose input expired (UTC) before the page's clock.
    const withheld: MapCountry = {
      ...SWEDEN_OK, esg: null, band: null, esg_status: "incomplete",
      client_expired: true, client_expired_on: "2027-01-01",
    };
    const { container } = renderBody(withheld, MEANINGS);
    const text = container.textContent ?? "";

    expect(text).toContain("Score withheld: an input expired on 2027-01-01 (UTC); waiting for fresh data.");
    expect(container.querySelector(".tip-score-num")?.textContent).toBe("withheld");
    expect(text).not.toContain("source:");
    expect(text).not.toContain("usable until");
    expect(text, "the withheld score is not shown").not.toContain("81.5");
    expect(text).not.toContain("60.1%");
  });
});

describe("Renewables attribution", () => {
  const url = "https://www.iea.org/data-and-statistics/data-tools/energy-statistics-data-browser?country=SWEDEN&fuel=Sustainable%20Development%20Goals&indicator=SDG72";
  const licence = "https://www.iea.org/terms/creative-commons-cc-licenses";
  function withChart(chart: string, terms = licence): MapCountry {
    return { ...SWEDEN_OK, inputs: { renewable_share: {
      ...SWEDEN_INPUTS.renewable_share!, source: "IEA 2026", year: "2023", expires_at: "2029-01-01",
      attribution: { url: chart, licence_url: terms, notice: "Derived score by SORA.Earth" },
    } } };
  }
  it("shows links and attribution only in the full country card", () => {
    const country = withChart(url);
    const { container, rerender } = render(<CountryTooltipBody country={country} />);
    const links = Array.from(container.querySelectorAll("a"), link => link.href);
    expect(links).toEqual([url, licence]);
    expect(container.textContent).toContain("Derived score by SORA.Earth");
    expect(container.textContent).toContain("Renewable share in final energy consumption (SDG 7.2)");
    rerender(<CountryTooltipBody country={country} compact />);
    expect(container.querySelector("a")).toBeNull();
  });
  it("rejects foreign links and the modern-only series", () => {
    for (const country of [withChart(url + "modern"), withChart(url.replace("www.iea.org", "example.org")),
                           withChart(url, "https://example.org")]) {
      const { container } = render(<CountryTooltipBody country={country} />);
      expect(container.querySelector("a")).toBeNull();
      expect(container.textContent).toContain("IEA 2026");
    }
  });
});
