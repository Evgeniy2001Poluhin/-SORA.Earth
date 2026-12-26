/**
 * The reliability diagram against a successful-but-empty answer (#236).
 *
 * Found by widening the sweep: the first pass grepped for `?? 0`, which is a
 * self-selected marker — a component can crash without one. Searching instead
 * for every truthiness guard on a payload turned up this one, and rendering it
 * against `{}` crashed on `curve.bin_lower.map`.
 */
import { describe, expect, it, vi } from "vitest";
import { fireEvent, screen, within } from "@testing-library/react";

vi.mock("@/api/mock", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/mock")>();
  return { ...actual, isMock: false };
});

import { ReliabilityChart } from "./ReliabilityChart";
import { isMock } from "@/api/mock";
import { renderWithQuery, stubChartLayout } from "@/test/utils";

const CURVE = {
  n_samples: 20, n_bins: 2, brier: .2125, ece: .05, base_rate: .5,
  murphy: { reliability: .0025, resolution: .04, uncertainty: .25 },
  curve: {
    bin_lower: [0, 0.5],
    bin_upper: [0.5, 1],
    mean_predicted: [0.25, 0.75],
    mean_observed: [0.3, 0.7],
    count: [10, 10],
  },
};

describe("the guard on these tests", () => {
  it("really is in production mode", () => {
    expect(isMock).toBe(false);
  });
});

describe("ReliabilityChart", () => {
  it("shows the empty state on a payload with no curve", () => {
    stubChartLayout();

    const { container } = renderWithQuery(<ReliabilityChart data={{} as never} />);

    expect(container.querySelector(".rel-empty")).not.toBeNull();
  });

  it("shows the empty state when data is genuinely absent", () => {
    stubChartLayout();

    const { container } = renderWithQuery(<ReliabilityChart data={null} />);

    expect(container.querySelector(".rel-empty")).not.toBeNull();
  });

  it("still draws a curve the server did return", () => {
    stubChartLayout();

    const { container } = renderWithQuery(<ReliabilityChart data={CURVE} />);

    expect(container.querySelector(".rel-empty")).toBeNull();
    expect(container.querySelector(".rel-chart-wrap")).not.toBeNull();
  });
});

it("distinguishes an empty interval from zero events and keeps the upper endpoint", () => {
  stubChartLayout();
  const data = {
    curve: { bin_lower:[0,.5], bin_upper:[.5,1], count:[0,1],
      mean_predicted:[null,1], mean_observed:[null,0] },
    n_samples:1, n_bins:2, brier:1, ece:1, base_rate:0,
    murphy: {uncertainty:0, reliability:1, resolution:0},
  };
  renderWithQuery(<ReliabilityChart data={data} />);
  fireEvent.click(screen.getByText("View results by probability range"));
  const [, empty, single] = within(screen.getByRole("table")).getAllByRole("row");
  expect(empty).toHaveTextContent("0 cases");
  expect(within(empty).getAllByText("—")).toHaveLength(2);
  expect(single).toHaveTextContent("1 case");
  expect(within(single).getByText("100.00%")).toBeVisible();
  expect(within(single).getByText("0.00%")).toBeVisible();
});
