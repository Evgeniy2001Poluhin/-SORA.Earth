/**
 * The home page states only what is true.
 *
 * Finding 12 noted several false claims: six literal KPI tiles, "Stacked ML
 * model" in step 02 (it is a RandomForest), "32 countries" in the hero and
 * tour (27 in the evaluation list, 33 on the map), and "Same backend that
 * powers the live tile above. ~300ms per evaluation." (no live tile, 300ms
 * never measured). The page's claims are checked on the rendered page. The
 * tour's step text is checked by OnboardingTour.test.tsx, which walks all five
 * steps through the rendered tour.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { HomePage } from "./HomePage";

function renderHome() {
  return render(
    <MemoryRouter>
      <HomePage />
    </MemoryRouter>
  );
}

describe("HomePage production claims", () => {
  afterEach(() => vi.unstubAllEnvs());
  it("has no KPI section", () => {
    const { container } = render(
      <MemoryRouter>
        <HomePage />
      </MemoryRouter>
    );
    expect(container.querySelector(".home-kpis")).toBeNull();
    expect(container.textContent).not.toContain("Production AUC");
    expect(container.textContent).not.toContain("Retrain cycles");
    expect(container.textContent).not.toContain("Tests passed");
  });

  it("step 02 says RandomForest, not Stacked", () => {
    const { container } = render(
      <MemoryRouter>
        <HomePage />
      </MemoryRouter>
    );
    expect(container.textContent).toContain("RandomForest");
    expect(container.textContent).not.toContain("Stacked");
  });

  it("does not claim 32 countries", () => {
    const { container } = render(
      <MemoryRouter>
        <HomePage />
      </MemoryRouter>
    );
    expect(container.textContent).not.toContain("32 countries");
  });

  it("does not mention live tile or 300ms", () => {
    const { container } = render(
      <MemoryRouter>
        <HomePage />
      </MemoryRouter>
    );
    expect(container.textContent).not.toContain("live tile");
    expect(container.textContent).not.toContain("300ms");
  });

  it("headline says ESG screening for sustainability projects", () => {
    const { container } = renderHome();
    expect(container.querySelector("h1")?.textContent).toBe(
      "ESG screening for sustainability projects."
    );
  });

  it.each(["0", "1"])("separates screening from actual outcomes (pilot=%s)", (pilot) => {
    vi.stubEnv("VITE_CLOSED_PILOT", pilot);
    const { container } = renderHome();
    const hero = container.querySelector(".home-hero p");
    expect(hero).toHaveTextContent("fixed formula");
    expect(hero).toHaveTextContent("country benchmarks");
    expect(hero).toHaveTextContent("experimental ML estimate");
    expect(hero).toHaveTextContent("administrative proxy");
    expect(hero).toHaveTextContent("has not been validated against actual project outcomes");
    expect(hero).not.toHaveTextContent(/checked daily|retrained model/i);
  });

  it("describes the project fields, units and the separate save action", () => {
    const { container } = renderHome();
    const first = container.querySelector(".how-step");
    for (const label of ["name", "category", "country", "USD", "CO₂", "t/yr", "1–10", "months"]) {
      expect(first).toHaveTextContent(label);
    }
    expect(first).not.toHaveTextContent(/six fields/i);
    expect(container.querySelector(".home-how")).toHaveTextContent("Calculate and save");
  });

  it("step 02 says the ESG total is a fixed formula and the probability is unvalidated", () => {
    const { container } = renderHome();
    const step = container.querySelectorAll(".how-step")[1];
    expect(step).toHaveTextContent("formula scores environmental, social and economic factors");
    expect(step).toHaveTextContent("Risk combines that score with an unvalidated RandomForest estimate");
    expect(step).toHaveTextContent("When available, SHAP explains");
  });

  it("step 03 says the scores are screening indices, not measured outcomes", () => {
    const { container } = renderHome();
    expect(container.textContent).toContain(
      "Compare two projects side by side. The scores are screening indices, not measured outcomes."
    );
  });

  it("drops the claims the product does not back", () => {
    const { container } = renderHome();
    for (const phrase of [
      "Planetary-scale",
      "explainable down to the feature",
      "closed-loop MLOps",
      "AI Teammate",
      "Decide with nrs",
      "A RandomForest model returns ESG total",
    ]) {
      expect(container.textContent).not.toContain(phrase);
    }
  });
});

describe("home actions match the build", () => {
  afterEach(() => vi.unstubAllEnvs());
  it("offers saved projects instead of the blocked API docs in the pilot", () => {
    vi.stubEnv("VITE_CLOSED_PILOT", "1");
    const {container} = renderHome();
    expect(container.querySelector('a[href="/docs"]')).toBeNull();
    expect(container.querySelector('a[href="/history"]')).toHaveTextContent("Saved evaluations");
    expect(container.querySelectorAll('a[href="/evaluate"]')).toHaveLength(2);
    expect(container.querySelector('a[href="/compare"]')).toBeTruthy();
    expect(container.textContent).not.toContain("checked daily");
  });
  it("keeps the docs link outside the pilot", () => {
    vi.stubEnv("VITE_CLOSED_PILOT", "0");
    expect(renderHome().container.querySelector('a[href="/docs"]')).toHaveAttribute("rel", "noreferrer");
  });
});
