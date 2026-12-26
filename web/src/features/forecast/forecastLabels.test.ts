import { describe, expect, it } from "vitest";
import { axisLabel, bandLabel } from "./forecastLabels";

const CAVEAT = "model-based, coverage not validated";

describe("bandLabel: the level is named only when the server states it (C16)", () => {
  it("names a 90% level as nominal 90%", () => {
    expect(bandLabel(0.9)).toBe(`nominal 90% interval (${CAVEAT})`);
  });

  it("names a 95% level as nominal 95%", () => {
    expect(bandLabel(0.95)).toBe(`nominal 95% interval (${CAVEAT})`);
  });

  it("calls a band with a null level a neutral model interval", () => {
    expect(bandLabel(null)).toBe(`model interval (${CAVEAT})`);
  });

  it("calls a band with a missing level (older responses) a neutral model interval", () => {
    expect(bandLabel(undefined)).toBe(`model interval (${CAVEAT})`);
  });

  it("never names a level it was not given", () => {
    for (const level of [null, undefined]) {
      expect(bandLabel(level)).not.toMatch(/nominal \d+%/);
    }
  });
});

it("keeps the first carbon digit on a narrow axis without changing other scales", () => {
  expect(axisLabel(250_000_000, "co2_reduction")).toBe("250M");
  expect(axisLabel(0.000035, "co2_reduction")).toBe("3.5e-5");
  expect(axisLabel(10000, "co2_reduction")).toBe("10000");
  expect(axisLabel(0.75, "prob")).toBe("75%");
  expect(axisLabel(75, "score")).toBe("75");
});
