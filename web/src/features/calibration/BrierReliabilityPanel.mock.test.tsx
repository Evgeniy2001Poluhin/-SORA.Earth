import { expect, it, vi } from "vitest";
import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderWithQuery, stubChartLayout } from "@/test/utils";
import { BrierReliabilityPanel } from "./BrierReliabilityPanel";

vi.mock("@/api/mock", async importOriginal => ({
  ...await importOriginal<typeof import("@/api/mock")>(), isMock: true,
}));

it("matches the Python scores for all three fixed examples without a server", async () => {
  stubChartLayout();
  const user = userEvent.setup();
  renderWithQuery(<BrierReliabilityPanel />);
  // app/calibration_metrics.py applied to each of the 80-draw fixtures.
  for (const [label, brier, ece] of [
    ["No shift", "0.186", "0.086"], ["±15 pp", "0.157", "0.111"], ["±35 pp", "0.185", "0.111"],
  ]) {
    const button = screen.getByRole("button", { name: label });
    await user.click(button);
    expect((await screen.findByText("Brier")).parentElement).toHaveTextContent(brier);
    expect(screen.getByText("ECE").parentElement).toHaveTextContent(ece);
    expect(button).toHaveAttribute("aria-pressed", "true");
  }
});
