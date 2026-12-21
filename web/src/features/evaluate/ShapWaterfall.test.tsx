/**
 * The SHAP panel on the evaluate page, in the units /predict/explain answers.
 *
 * app/api/explain.py returns `probability` in percent (`round(proba * 100, 2)`)
 * but `base_value` and each `shap_value` as fractions of 1. The panel used to
 * print them side by side as they came -- `f(x) = 96.500` beside
 * `E[f(X)] = 0.602` -- so base + contributions never reached f(x) on screen.
 * The numbers below are the 2026-11-09 rehearsal's (Sweden, CO2 340).
 */
import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import type { ExplainResponse, ShapFeature } from "@/api/types";
import { ShapWaterfall } from "./EvaluatePage";

const f = (feature: string, shap_value: number): ShapFeature => ({
  feature, value: 0, shap_value,
  direction: shap_value > 0 ? "positive" : "negative", impact: "low",
});

const answer = (explanation: ShapFeature[]): ExplainResponse => ({
  prediction: 1, probability: 96.5, base_value: 0.602, explanation,
  all_features: [],
});

const nine = [
  f("budget_per_month", 0.216), f("budget", 0.158), f("co2_per_dollar", 0.037),
  f("duration_months", -0.034), f("efficiency_score", -0.026), f("co2_reduction", 0.008),
  f("social_impact", 0.004), f("year", 0.0), f("quarter", 0.0),
];

const percent = (text: string) => Number(text.replace(/[^\d.+-]/g, ""));

describe("ShapWaterfall", () => {
  it("shows f(x) and the base in the same unit as the headline estimate", () => {
    render(<ShapWaterfall data={answer(nine)} />);
    expect(screen.getByText("f(x) = 96.5%")).toBeInTheDocument();
    expect(screen.getByText("E[f(X)] = 60.2%")).toBeInTheDocument();
    expect(screen.queryByText(/0\.602/)).not.toBeInTheDocument();
    expect(screen.queryByText(/96\.500/)).not.toBeInTheDocument();
  });

  it("shows each contribution in percentage points", () => {
    render(<ShapWaterfall data={answer(nine)} />);
    expect(screen.getByText("+21.6 pp")).toBeInTheDocument();
    expect(screen.getByText("-3.4 pp")).toBeInTheDocument();
  });

  it("keeps all four scaled-input decimals, including signs and true zero", () => {
    const rows = nine.map((row, i) => ({ ...row, value: [-0.0004, 0.0001, 0, 0.3214][i] ?? 0 }));
    const { container } = render(<ShapWaterfall data={answer(rows)} />);
    const values = [...container.querySelectorAll(".shap-label .mono")].map(el => el.textContent);
    expect(values.slice(0, 4)).toEqual(["-0.0004", "0.0001", "0.0000", "0.3214"]);
  });

  it("preserves the reported estimate, baseline and contributions in their displayed units", () => {
    const rows = [
      f("budget", 0.166667), f("co2_reduction", -0.041667),
      f("social_impact", 0.000501), f("duration_months", -0.000501),
    ];
    render(<ShapWaterfall data={{ ...answer(rows), probability: 66.51, base_value: 0.540055 }} />);
    for (const text of ["f(x) = 66.51%", "E[f(X)] = 54.0055%", "+16.6667 pp", "-4.1667 pp", "+0.0501 pp", "-0.0501 pp"]) {
      expect(screen.getByText(text)).toBeVisible();
    }
  });

  it("distinguishes relative bar length from the signed number of percentage points", () => {
    render(<ShapWaterfall data={answer(nine)} />);
    expect(screen.getByText(/longest bar/i)).toHaveTextContent(/largest absolute contribution/i);
    expect(screen.getByText(/percentage points/i)).toBeVisible();
  });

  it("adds up: base plus every shown contribution is f(x), within rounding", () => {
    const { container } = render(<ShapWaterfall data={answer(nine)} />);
    const shown = [...container.querySelectorAll(".shap-val")].map(e => percent(e.textContent ?? ""));
    const total = 60.2 + shown.reduce((s, v) => s + v, 0);
    expect(Math.abs(total - 96.5)).toBeLessThanOrEqual(0.1 * (shown.length + 2));
  });

  it("names all nine factors, including the smallest and neutral ones", () => {
    const { container } = render(<ShapWaterfall data={answer(nine)} />);
    const rows = [...container.querySelectorAll(".shap-row")];
    expect(rows.map(row => row.getAttribute("data-feature"))).toEqual(nine.map(row => row.feature));
    expect(rows.map(row => row.querySelector(".shap-label b")?.textContent)).toEqual([
      "Budget per month", "Budget", "CO₂ reduction per $1,000", "Project duration",
      "Efficiency score", "Annual CO₂ reduction", "Social impact", "Calculation year (UTC)", "Calculation quarter (UTC)",
    ]);
    expect(container.querySelectorAll(".shap-val")).toHaveLength(9);
    expect(container.querySelectorAll(".shap-val.neg")).toHaveLength(2);
    expect(container.querySelectorAll(".shap-val.neutral")).toHaveLength(2);
  });

  it("keeps a small nonzero contribution distinct from a true zero", () => {
    const rows = [...nine.slice(0, 7), f("year", 0.000001), f("quarter", -0.000001)];
    render(<ShapWaterfall data={answer(rows)} />);
    expect(screen.getByText("+0.0001 pp")).toBeInTheDocument();
    expect(screen.getByText("-0.0001 pp")).toBeInTheDocument();
    expect(screen.queryByText(/^[+-]0\.0 pp$/)).not.toBeInTheDocument();
  });
});
