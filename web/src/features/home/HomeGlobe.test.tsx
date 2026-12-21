import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { HomePage } from "./HomePage";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("HomePage decorative globe", () => {
  it.each(["no WebGL", "context creation failed", "reduced motion"])(
    "keeps the local Earth image and project actions available with %s", async (mode) => {
      vi.stubGlobal("WebGLRenderingContext", mode === "no WebGL" ? undefined : class {});
      vi.stubGlobal("matchMedia", () => ({
        matches: mode === "reduced motion", addEventListener: vi.fn(), removeEventListener: vi.fn(),
      }));
      const context = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => {
        throw new Error("Graphics unavailable");
      });
      const { container } = render(<MemoryRouter><HomePage /></MemoryRouter>);
      const globe = container.querySelector(".home-globe")!;
      if (mode === "context creation failed") await waitFor(() => expect(context).toHaveBeenCalled());
      else expect(context).not.toHaveBeenCalled();
      expect(globe).toHaveAttribute("aria-hidden", "true");
      expect(globe).toHaveAttribute("data-globe-fallback", "true");
      const image = globe.querySelector("img")!;
      expect(image).toHaveAttribute("alt", "");
      expect(image.getAttribute("src")).toMatch(/^\/(?!\/)|^data:image\//);
      expect(globe.querySelector("canvas")).toBeNull();
      expect(globe).not.toHaveTextContent(/error|failed|unavailable/i);
      expect(screen.getAllByRole("link", { name: /run evaluation/i })[0]).toHaveAttribute("href", "/evaluate");
      expect(screen.getByRole("link", { name: /compare two/i })).toHaveAttribute("href", "/compare");
    },
  );
});

it("waits for visibility and restores the still on loss, texture failure and unmount", () => {
  vi.stubGlobal("WebGLRenderingContext", class {});
  let update!: (entries: { isIntersecting: boolean }[]) => void;
  const disconnect = vi.fn();
  vi.stubGlobal("IntersectionObserver", class {
    constructor(callback: typeof update) { update = callback; }
    observe() {}
    disconnect = disconnect;
  });
  const image = new Image();
  vi.stubGlobal("Image", class { constructor() { return image; } });
  // Simulate a context acquired before the texture arrives.
  const context = vi.spyOn(HTMLCanvasElement.prototype, "getContext")
    .mockReturnValue({} as WebGL2RenderingContext);
  const { container, unmount } = render(<MemoryRouter><HomePage /></MemoryRouter>);
  const globe = container.querySelector(".home-globe")!;
  expect(context).not.toHaveBeenCalled();
  update([{ isIntersecting: true }]);
  expect(context).toHaveBeenCalledTimes(1);
  const canvas = globe.querySelector("canvas")!;
  const loss = new Event("webglcontextlost", { cancelable: true });
  canvas.dispatchEvent(loss);
  expect(loss.defaultPrevented).toBe(true);
  expect(globe).toHaveAttribute("data-globe-fallback", "true");
  canvas.dispatchEvent(new Event("webglcontextrestored"));
  expect(globe).toHaveAttribute("data-globe-fallback", "true");
  image.dispatchEvent(new Event("error"));
  expect(globe.querySelector("canvas")).toBeNull();
  expect(disconnect).toHaveBeenCalledTimes(1);
  unmount();
  update([{ isIntersecting: true }]);
  expect(context).toHaveBeenCalledTimes(1);
  expect(image.onload).toBeNull();
  expect(image.onerror).toBeNull();
});
