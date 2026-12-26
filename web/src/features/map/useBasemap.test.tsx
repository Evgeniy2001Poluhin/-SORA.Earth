import { act, fireEvent, render, renderHook, screen } from "@testing-library/react";
import type { TileErrorEvent, TileLayer } from "leaflet";
import { expect, it, vi } from "vitest";
import { useBasemap } from "./useBasemap";

function fixture() {
  const { result } = renderHook(() => useBasemap("en"));
  const layer = { redraw: vi.fn() } as unknown as TileLayer;
  act(() => result.current.ref(layer));
  const { eventHandlers } = result.current;
  const { container } = render(<><img alt="" /><img alt="" /></>);
  const [a, b] = Array.from(container.querySelectorAll("img")).map(tile =>
    ({ target: layer, tile }) as TileErrorEvent);
  return { result, layer, eventHandlers, a, b };
}

it("retains failures across successful neighbours and forgets unloaded tiles", () => {
  const { result, eventHandlers: events, a, b } = fixture();
  expect(result.current.notice).toBeFalsy();
  act(() => {
    events.tileerror!(a);
    events.tileload!(b);
  });
  expect(result.current.notice).toBeTruthy();
  act(() => {
    events.tileerror!(b);
    events.tileunload!(a);
  });
  expect(result.current.notice).toBeTruthy();
  act(() => events.tileunload!(b));
  expect(result.current.notice).toBeFalsy();
  act(() => events.tileerror!({ ...b, tile: new Image() }));
  expect(result.current.notice).toBeFalsy();
});

it("only redraws on demand, permits another try after failure and resets only when the layer changes", () => {
  const { result, layer, eventHandlers: events, a, b } = fixture();
  act(() => events.tileerror!(a));
  expect(layer.redraw).not.toHaveBeenCalled();
  const view = render(<>{result.current.notice}</>);
  const retry = screen.getByRole("button", { name: "Retry background" });
  fireEvent.click(retry);
  view.rerender(<>{result.current.notice}</>);
  expect(retry).toBeDisabled();
  fireEvent.click(retry);
  expect(layer.redraw).toHaveBeenCalledTimes(1);
  act(() => {
    events.tileunload!(a);
    events.tileerror!(b);
    events.load!(b);
  });
  view.rerender(<>{result.current.notice}</>);
  expect(retry).toBeEnabled();
  act(() => result.current.ref(null));
  act(() => result.current.ref(layer));
  expect(result.current.notice).toBeTruthy();
  act(() => result.current.ref({ redraw: vi.fn() } as unknown as TileLayer));
  act(() => events.tileerror!(b));
  expect(result.current.notice).toBeFalsy();
});
