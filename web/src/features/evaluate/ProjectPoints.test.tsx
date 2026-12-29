import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ProjectPoints } from "./ProjectPoints";
import { projectPoints } from "./scoreContributions";

function example() {
  return {
    environment_score: 60, social_score: 60, economic_score: 60, total_score: 54,
    calculation_provenance: {
      schema_version: 1,
      methodology: {
        id: "sora-esg-project-v1", calculation_kind: "project_formula_with_experimental_model",
        weights: { environment: .4, social: .3, economic: .3 },
      },
      calculation_values: [{ name: "duration_factor", value: .9, unit: "multiplier",
        status: "known", source: "SORA.Earth methodology" }],
      inputs: [{name: "duration_months", unit: "months", value: 49}], location: {}, model: {status: "unknown"},
    },
  };
}

describe("project index contributions", () => {
  it("uses only the recorded weights and multiplier, matching the saved PDF", () => {
    const row = example();
    render(<ProjectPoints row={row} />);
    const summary = screen.getByText("How the score adds up");
    fireEvent.click(summary);
    expect(summary.parentElement).toHaveAttribute("open");
    expect(screen.getByText("21.60 pts")).toBeVisible();
    expect(screen.getAllByText("16.20 pts")).toHaveLength(2);
    expect(screen.getByText(/Check cost effectiveness/)).toBeVisible();
    expect(row.total_score).toBe(54);
  });
  it("retains zero, rounds half up and tolerates component rounding", () => {
    const row = example();
    row.calculation_provenance.calculation_values[0].value = .95;
    row.calculation_provenance.inputs[0].value = 37;
    const result = projectPoints({ ...row, environment_score: 0, social_score: 1, total_score: 17.42 });
    expect(result?.items.map(i => i.points)).toEqual(["0.00", "0.29", "17.10"]);
  });
  it("requires a consistent duration in the saved row and calculation inputs", () => {
    const row = example();
    const snapshot = row.calculation_provenance;
    expect(projectPoints({ ...row, duration_months: 49 })).not.toBeNull();
    expect(projectPoints({ ...row, duration_months: 50 })).toBeNull();
    const months = snapshot.inputs[0];
    for (const value of [0, 36, 48, 49.5, 121]) {
      snapshot.inputs = [{ ...months, value }];
      expect(projectPoints(row)).toBeNull();
    }
    snapshot.inputs = [months, { ...months, name: " duration_months " }];
    expect(projectPoints(row)).toBeNull();
    snapshot.inputs = [{ ...months, unit: "years" }];
    expect(projectPoints(row)).toBeNull();
    snapshot.inputs = [];
    expect(projectPoints(row)).toBeNull();
    expect(projectPoints({ ...row, duration_months: 49 })).not.toBeNull();
  });
  it.each(["absent", "duplicate", "unknown", "unit", "source", "weight", "score", "schema", "kind", "total"])(
    "withholds a misleading breakdown for %s", reason => {
      const row = example(), p = row.calculation_provenance;
      const factor = p.calculation_values[0];
      if (reason === "absent") p.calculation_values = [];
      if (reason === "duplicate") p.calculation_values.push({...factor, name: " duration_factor "});
      if (reason === "unknown") factor.status = "unknown";
      if (reason === "unit") factor.unit = "%";
      if (reason === "source") factor.source = "request";
      if (reason === "weight") p.methodology.weights.social = .4;
      if (reason === "score") row.social_score = NaN;
      if (reason === "schema") p.schema_version = 2;
      if (reason === "kind") p.methodology.calculation_kind = "macro_formula";
      if (reason === "total") row.total_score = 55;
      expect(projectPoints(row)).toBeNull();
    });
});
