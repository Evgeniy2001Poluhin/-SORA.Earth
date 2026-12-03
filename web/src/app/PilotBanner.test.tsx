import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { PilotBanner } from "./PilotBanner";

afterEach(() => vi.unstubAllEnvs());

describe("closed-pilot reminder", () => {
  it("shows the data and model limitations when explicitly enabled", () => {
    vi.stubEnv("VITE_CLOSED_PILOT", "1");
    render(<PilotBanner />);
    const note = screen.getByRole("complementary", { name: "Условия закрытого пилота" });
    expect(note).toHaveTextContent("Закрытый пилот");
    expect(note).toHaveTextContent("Вводите вымышленные данные");
    expect(note).toHaveTextContent("Модельная вероятность экспериментальная");
  });

  it.each([undefined, "", "0", "true", " 1 "])("stays off for an ordinary build (%s)", (value) => {
    vi.stubEnv("VITE_CLOSED_PILOT", value);
    const { container } = render(<PilotBanner />);
    expect(container).toBeEmptyDOMElement();
  });
});
