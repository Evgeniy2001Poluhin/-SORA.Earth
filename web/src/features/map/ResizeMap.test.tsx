import { render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ResizeMap } from "./ResizeMap";

const map = vi.hoisted(() => ({
  invalidateSize: vi.fn(),
  panInside: vi.fn(),
  getContainer: () => document.body,
}));
vi.mock("react-leaflet", () => ({ useMap: () => map }));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it("keeps focus after the inspector shrinks the viewport, then releases it", () => {
  let resize = () => {};
  const disconnect = vi.fn();
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: () => void) { resize = callback; }
    observe() {}
    disconnect = disconnect;
  });

  const city = {lat:55.75, lon:37.62};
  const page = render(<ResizeMap focus={city} />);
  expect(map.panInside).toHaveBeenCalledWith([city.lat, city.lon], expect.objectContaining({animate:false}));
  vi.clearAllMocks();

  // Enter selects the single search result. It already had focus before
  // the card took half the canvas, so the lat/lon dependency doesn't change.
  page.rerender(<ResizeMap focus={{...city}} />);
  resize();
  expect(map.invalidateSize).toHaveBeenCalledOnce();
  expect(map.panInside).toHaveBeenCalledOnce();
  expect(map.panInside.mock.invocationCallOrder[0]).toBeGreaterThan(map.invalidateSize.mock.invocationCallOrder[0]);

  page.rerender(<ResizeMap />);
  vi.clearAllMocks();
  resize();
  expect(map.invalidateSize).toHaveBeenCalledOnce();
  expect(map.panInside).not.toHaveBeenCalled();
  page.unmount();
  expect(disconnect).toHaveBeenCalledOnce();
});
