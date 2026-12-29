/**
 * ExplainPage against the production path (#218).
 *
 * The mock-mode file asserts that the canned SHAP payload carries the field
 * names the page reads and echoes the caller's inputs. Neither can see the
 * branch that runs on the deployed site, where `explainApi.local` and the
 * forest waterfall are two separate requests that can fail independently.
 *
 * What matters most here: an explanation that failed must not leave feature
 * attributions on the page. A SHAP row reading `co2_reduction +8.4` when the
 * server never answered is precisely the #216 failure in a new place.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { onlineManager } from "@tanstack/react-query";
import userEvent from "@testing-library/user-event";

vi.mock("@/api/mock", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/mock")>();
  return { ...actual, isMock: false };
});

import { ExplainPage } from "./ExplainPage";
import { explainApi } from "@/api/endpoints/explain";
import { isMock } from "@/api/mock";
import { ANALYST, deferred, renderWithQuery, seedSession } from "@/test/utils";
import { useAuth } from "@/store/auth";
import { callsOf, scoreLikeNumbersIn, stubStatus, stubTransportError } from "@/test/http";

const REQUEST = { budget: 150000, co2_reduction: 340, social_impact: 9, duration_months: 18 };

/** Feature names the canned payload does not use, so a row rendered from the
 *  mock instead of from this is visible rather than plausible. */
const SERVER_EXPLANATION = {
  prediction: 0.611,
  base_value: 0.402,
  top_contributions: [
    { feature: "server_side_feature_a", value: 1, shap_value: 0.21 },
    { feature: "server_side_feature_b", value: 2, shap_value: -0.09 },
  ],
};

// One transparent 1×1 PNG. The production route never returns SVG.
const PNG = Uint8Array.from(atob(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
), c => c.charCodeAt(0));

/** The page fires two requests at once. Answering them by URL keeps the
 *  legacy PNG path covered alongside the new data representation. */
function stubExplainEndpoints(payload: unknown = SERVER_EXPLANATION) {
  const stub = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("waterfall")) {
      return new Response(PNG, {
        status: 200,
        headers: { "content-type": "image/png" },
      });
    }
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });
  globalThis.fetch = stub as unknown as typeof fetch;
  return stub;
}

beforeEach(() => {
    Object.defineProperty(URL, "createObjectURL", { configurable: true, writable: true, value: vi.fn(() => "blob:test") });
    Object.defineProperty(URL, "revokeObjectURL", { configurable: true, writable: true, value: vi.fn() });
});

describe("the guard on these tests", () => {
  it("really is in production mode", () => {
    expect(isMock).toBe(false);
  });
});

describe("SHAP explain on the production path", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("asks the explain endpoint rather than answering from canned data", async () => {
    const fetchStub = stubExplainEndpoints();

    await explainApi.local(REQUEST);

    const [call] = callsOf(fetchStub);
    expect(call.url).toBe("/api/v1/explain/local");
    expect(call.method).toBe("POST");
    expect(call.body).toMatchObject({ budget: 150000, co2_reduction: 340 });
  });

  it("returns the server's contributions, unaltered", async () => {
    stubExplainEndpoints();

    const data = await explainApi.local(REQUEST);

    expect(data).toEqual(SERVER_EXPLANATION);
    expect(data.top_contributions.map((c) => c.feature)).toEqual([
      "server_side_feature_a",
      "server_side_feature_b",
    ]);
  });

  it("renders the server's feature names, not the canned ones", async () => {
    stubExplainEndpoints();
    const user = userEvent.setup();
    renderWithQuery(<ExplainPage />);

    await user.click(screen.getByRole("button", { name: "MED" }));

    await waitFor(
      () => expect(screen.getByText("server_side_feature_a")).toBeInTheDocument(),
      { timeout: 3000 },
    );
    // The canned payload's names must not appear when the server answered.
    expect(screen.queryByText("co2_reduction")).not.toBeInTheDocument();
  });

  it("a 500 rejects instead of returning an explanation", async () => {
    stubStatus(500);
    await expect(explainApi.local(REQUEST)).rejects.toThrow(/500/);
  });

  it("a failing waterfall rejects rather than yielding a blank image", async () => {
    stubStatus(500);
    await expect(explainApi.waterfallBlob(REQUEST)).rejects.toThrow(/500/);
  });

  it("a dropped connection rejects instead of returning an explanation", async () => {
    stubTransportError();
    await expect(explainApi.local(REQUEST)).rejects.toThrow();
  });

  it("the rejection carries no number a caller could render", async () => {
    stubStatus(503);

    const error = await explainApi.local(REQUEST).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(Error);
    expect(scoreLikeNumbersIn({ ...(error as Error) })).toEqual([]);
  });

  it("leaves no attribution on the page when the request fails", async () => {
    stubStatus(500);
    const user = userEvent.setup();
    renderWithQuery(<ExplainPage />);

    expect(screen.getByText("No data yet")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "MED" }));

    await waitFor(() => expect(screen.getByText("No data yet")).toBeInTheDocument(), {
      timeout: 3000,
    });
    expect(screen.queryByText("server_side_feature_a")).not.toBeInTheDocument();
    expect(screen.queryByText("co2_reduction")).not.toBeInTheDocument();
  });
});

/** The value cell of one contribution row, as the reader sees it. */
const valueFor = (feature: string) =>
  screen.getByText(feature).closest(".contrib-row")?.querySelector(".contrib-val")?.textContent;

describe("ExplainPage: what the numbers and labels claim", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("keeps the ensemble scale endpoints and reports a decode failure only for the forest", async () => {
    stubExplainEndpoints({ ...SERVER_EXPLANATION, prediction: 1, prediction_proba: 1, base_value: 0 });
    renderWithQuery(<ExplainPage />);
    await userEvent.click(screen.getByRole("button", { name: "MED" }));
    fireEvent.error(await screen.findByAltText("SHAP waterfall"));
    expect(await screen.findByRole("alert")).toHaveTextContent("Random forest image unavailable");
    expect(screen.queryByAltText("SHAP waterfall")).toBeNull();
    expect(screen.queryByRole("button", { name: "Enlarge random forest chart" })).toBeNull();
    expect(screen.getByText("1.000")).toBeInTheDocument();
    expect(screen.getByText("0.000")).toBeInTheDocument();
    expect(screen.getByText("server_side_feature_a")).toBeInTheDocument();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:test");
  });

  it("enlarges the current image locally and drops it on edit", async () => {
    const stub = stubExplainEndpoints();
    const { container } = renderWithQuery(<ExplainPage />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "MED" }));
    const preview = await screen.findByAltText("SHAP waterfall");
    const open = screen.getByRole("button", { name: "Enlarge random forest chart" });
    const dialog = container.querySelector("dialog")!;
    // jsdom does not model native modal focus or Escape handling.
    dialog.showModal = () => dialog.setAttribute("open", "");
    dialog.close = () => { dialog.removeAttribute("open"); fireEvent(dialog, new Event("close")); };
    await user.click(open);
    const chart = screen.getByRole("dialog", { name: "Random forest · SHAP waterfall" });
    expect(preview).toHaveAttribute("src", "blob:test");
    expect(chart.querySelector("img")).toHaveAttribute("src", preview.getAttribute("src"));
    const viewport = screen.getByRole("region", { name: /Full-size chart/ });
    Object.defineProperties(viewport, { clientWidth: { value: 300 }, scrollWidth: { value: 1187 } });
    fireEvent.keyDown(viewport, { key: "ArrowRight" });
    expect(viewport.scrollLeft).toBe(100);
    fireEvent.keyDown(viewport, { key: "ArrowLeft", altKey: true });
    expect(viewport.scrollLeft).toBe(100);
    fireEvent.keyDown(viewport, { key: "ArrowLeft" });
    expect(viewport.scrollLeft).toBe(0);
    await user.click(screen.getByRole("button", { name: "Close" }));
    expect(chart).not.toHaveAttribute("open");
    expect(callsOf(stub)).toHaveLength(2);
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
    fireEvent.change(screen.getByLabelText("Budget USD"), { target: { value: "500" } });
    expect(container.querySelector("dialog")).toBeNull();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:test");
    expect(open).not.toBeInTheDocument();
  });

  it("labels model inputs without losing feature identifiers", async () => {
    stubExplainEndpoints({ ...SERVER_EXPLANATION, top_contributions: [
      { feature: "country_gdp_per_capita", shap_value: 0.1 },
      { feature: "duration_months", shap_value: 0.095 },
      { feature: "new_metric", shap_value: 0.014 },
    ] });
    renderWithQuery(<ExplainPage />);
    await userEvent.click(screen.getByRole("button", { name: "MED" }));
    await screen.findByText("new_metric");
    expect(screen.getByText("GDP per capita input")).toHaveAttribute("title", "country_gdp_per_capita");
    expect(screen.getByText("Project duration")).toHaveAttribute("title", "duration_months");
  });

  it("distinguishes the forest waterfall from the ensemble estimate and its fixed defaults", async () => {
    stubExplainEndpoints();
    renderWithQuery(<ExplainPage />);
    await userEvent.click(screen.getByRole("button", { name: "MED" }));
    const image = await screen.findByAltText("SHAP waterfall");
    expect(image.closest(".explain-img-wrap")).toHaveTextContent("Random forest");
    expect(screen.getByText(/Ensemble v2.*Top contributions/)).toBeInTheDocument();
    expect(screen.getByText("0.611").closest(".kpi")).toHaveTextContent("Ensemble v2 probability (0–1)");
    expect(screen.getByText(/Solar Energy.*Europe/)).toBeInTheDocument();
    expect(screen.getByText(/unvalidated/i)).toBeInTheDocument();
  });

  it.each([
    { prediction: 1.0001 }, { base_value: -0.0001 }, { prediction: "0.61" }, { base_value: null },
    { prediction_proba: 0.6 }, { top_contributions: [null] }, { top_contributions: {} },
    { top_contributions: [{ feature: "budget", shap_value: "0.5" }] },
  ])("rejects malformed or contradictory ensemble response %#", async overrides => {
    stubExplainEndpoints({ ...SERVER_EXPLANATION, ...overrides });
    renderWithQuery(<ExplainPage />);
    await userEvent.click(screen.getByRole("button", { name: "MED" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Explanation unavailable");
    expect(screen.queryByText("server_side_feature_a")).toBeNull();
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  it.each([
    ["json", 202, "application/json"], ["json", 206, "application/json"],
    ["json", 200, "application/json"], ["image", 200, "image/png"],
    ["image", 206, "image/png"], ["image", 202, "image/png"],
    ["html", 200, "text/html"], ["blank", 200, "image/png"],
    ["truncated", 200, "image/png"], ["wrong", 200, "image/png"],
  ] as const)("refuses an incomplete pair %s %i %s", async (part, status, type) => {
    const normal = stubExplainEndpoints();
    globalThis.fetch = vi.fn(async (url: RequestInfo | URL) => {
      if (String(url).includes("waterfall") === (part === "json")) return normal(url);
      const headers = new Headers({ "content-type": type });
      if (status === 200 && (part === "image" || part === "json")) headers.set("Content-Range", "bytes 0-5/80");
      const content = part === "json" ? JSON.stringify(SERVER_EXPLANATION)
        : part === "blank" ? "" : part === "truncated" ? PNG.slice(0, -1) : part === "wrong" ? "x".repeat(90) : PNG;
      return new Response(content, { status, headers });
    }) as typeof fetch;
    const { queryClient } = renderWithQuery(<ExplainPage />);
    await userEvent.click(screen.getByRole("button", { name: "MED" }));
    await waitFor(() => expect(queryClient.isMutating()).toBe(0));
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    expect(screen.queryByText("server_side_feature_a")).toBeNull();
    expect(await screen.findByRole("alert")).toHaveTextContent("Explanation unavailable");
  });

  // F025: the subtitle's fixed latency figures are not measured on anything shown.
  it("quotes no fixed latency figures and no cache behaviour in the subtitle", () => {
    const { container } = renderWithQuery(<ExplainPage />);
    expect(container.textContent).not.toMatch(/\b500 ?ms\b/);
    expect(container.textContent).not.toMatch(/\b14 ?ms\b/);
    expect(container.textContent).not.toContain("disk-cached");
  });

  // F025/F026: the response carries no cache field or header, so no cache verdict
  // may be shown, however fast the call was.
  it("shows the measured time after a request, with no cached or cold verdict", async () => {
    stubExplainEndpoints();
    const user = userEvent.setup();
    const { container } = renderWithQuery(<ExplainPage />);

    await user.click(screen.getByRole("button", { name: "MED" }));

    await waitFor(() => expect(container.querySelector(".elapsed-pill")).not.toBeNull(), { timeout: 3000 });
    expect(container.querySelector(".elapsed-pill")!.textContent).toMatch(/^\d+ ?ms$/);
    expect(container.textContent).not.toContain("cached");
    expect(container.textContent).not.toContain("cold");
  });

  // F027: a SHAP value the server did not send is unknown, not zero; a real zero is zero.
  it.each([
    [0.99989, 0.99999, ["0.99989", "0.99999", "-0.0001"]],
    [0.0002, 0.0001, ["0.0002", "0.0001", "+0.0001"]],
    [0.50111, 0.50112, ["0.50111", "0.50112", "-0.00001"]],
    [0.0000001, 0, ["<0.000001", "0.000", "+1.0e-7"]],
    [0.9999999, 1, [">0.999999", "1.000", "-1.0e-7"]],
    [0.4, 0.4, ["0.400", "0.400", "0.000"]],
  ] as const)("distinguishes a small effect from a zero at %s", async (prediction, baseline, expected) => {
    stubExplainEndpoints({
      prediction, base_value: baseline,
      top_contributions: [
        { feature: "tiny_gain", shap_value: 0.0001 },
        { feature: "tiny_loss", shap_value: -0.0002 },
        { feature: "no_effect", shap_value: 0 },
        { feature: "unknown", shap_value: null },
      ],
    });
    const { container } = renderWithQuery(<ExplainPage />);
    await userEvent.click(screen.getByRole("button", { name: "MED" }));
    await screen.findByText("tiny_gain");
    const values = ["Ensemble v2 probability (0–1)", "Ensemble v2 baseline", "Change from baseline"]
      .map(label => screen.getByText(label).closest(".kpi")?.querySelector(".kpi-val")?.textContent);
    expect(values).toEqual(expected);
    expect(valueFor("tiny_gain")).toBe("+0.0001");
    expect(valueFor("tiny_loss")).toBe("-0.0002");
    expect(valueFor("no_effect")).toBe("0.000");
    expect(valueFor("unknown")).toBe("—");
    const color = (feature: string) => screen.getByText(feature).closest(".contrib-row")!
      .querySelector<HTMLElement>(".contrib-val")!.style.color;
    expect(color("no_effect")).not.toBe(color("tiny_gain"));
    expect(color("no_effect")).not.toBe(color("tiny_loss"));
    const fills = container.querySelectorAll<HTMLElement>(".contrib-fill");
    expect([...fills].map(el => el.style.width)).toEqual(["50%", "100%", "0%", "0%"]);
    expect(fills[0].style.background).not.toBe(fills[1].style.background);
  });

  it("shows a missing SHAP value as a dash, never as 0.000, and keeps a real 0", async () => {
    stubExplainEndpoints({
      prediction: 0.611,
      base_value: 0.402,
      top_contributions: [
        { feature: "feature_null", value: 1, shap_value: null },
        { feature: "feature_absent", value: 2 },
        { feature: "feature_zero", value: 3, shap_value: 0 },
        { feature: "feature_positive", value: 4, shap_value: 0.21 },
      ],
    });
    const user = userEvent.setup();
    renderWithQuery(<ExplainPage />);

    await user.click(screen.getByRole("button", { name: "MED" }));

    await waitFor(() => expect(screen.getByText("feature_positive")).toBeInTheDocument(), { timeout: 3000 });
    expect(valueFor("feature_null")).toBe("—");
    expect(valueFor("feature_absent")).toBe("—");
    expect(valueFor("feature_zero")).toBe("0.000");
    expect(valueFor("feature_positive")).toBe("+0.210");
  });
});

describe("the waterfall belongs to the session that asked for it", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    seedSession(ANALYST, "tok-ana");
  });

  it("carries the session's Bearer, so a signed-in waterfall stays out of the shared PNG cache", async () => {
    const stub = stubExplainEndpoints();
    renderWithQuery(<ExplainPage />);
    await userEvent.click(screen.getByRole("button", { name: "MED" }));
    await waitFor(() => expect(URL.createObjectURL).toHaveBeenCalledTimes(1));

    const waterfall = callsOf(stub).find((c) => c.url === "/api/v1/predict/explain/waterfall")!;
    expect(waterfall.headers["Authorization"]).toBe("Bearer tok-ana");
  });

  it("makes no image, and shows no result, for an answer that arrives after a sign-out", async () => {
    const image = deferred<Response>();
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) =>
      String(input).includes("waterfall")
        ? image.promise
        : new Response(JSON.stringify(SERVER_EXPLANATION), { status: 200, headers: { "content-type": "application/json" } }),
    ) as unknown as typeof fetch;
    renderWithQuery(<ExplainPage />);
    await userEvent.click(screen.getByRole("button", { name: "MED" }));

    await act(async () => { await useAuth.getState().logout(); });
    await act(async () => {
      image.resolve(new Response(PNG, { status: 200, headers: { "content-type": "image/png" } }));
      await new Promise((r) => setTimeout(r, 30));
    });

    expect(URL.createObjectURL).not.toHaveBeenCalled();
    expect(screen.queryByAltText("SHAP waterfall")).toBeNull();
    expect(screen.queryByText("server_side_feature_a")).toBeNull();
  });

  it.each([
    ["Budget USD", "budget", "999", "1250.25"],
    ["CO2 t/y", "co2_reduction", "10001", "0"],
    ["Social (0-10)", "social_impact", "10.1", "0"],
    ["Duration mo.", "duration_months", "121", "120"],
  ])("blocks both requests for missing and out-of-bounds %s", async (label, key, invalid, valid) => {
    const stub = stubExplainEndpoints();
    renderWithQuery(<ExplainPage />);
    const user = userEvent.setup();
    const input = screen.getByLabelText(label);
    const submit = screen.getByRole("button", { name: "Explain" });
    for (const value of ["", invalid]) {
      fireEvent.change(input, { target: { value } });
      await user.click(submit);
      expect(callsOf(stub)).toHaveLength(0);
      expect(input).toBeInvalid();
    }
    fireEvent.change(input, { target: { value: valid } });
    expect(input).toBeValid();
    await user.click(submit);
    await screen.findByText("server_side_feature_a");
    expect(callsOf(stub)).toHaveLength(2);
    for (const call of callsOf(stub)) expect(call.body).toMatchObject({ [key]: Number(valid) });
  });

  it("discards the offline click and only sends a fresh pair after explicit submission", async () => {
    const stub = stubExplainEndpoints();
    const { queryClient } = renderWithQuery(<ExplainPage />);
    try {
      onlineManager.setOnline(false);
      await userEvent.click(screen.getByRole("button", { name: "MED" }));
    } finally {
      await act(async () => { onlineManager.setOnline(true); });
    }
    await waitFor(() => expect(queryClient.isMutating()).toBe(0));
    expect(callsOf(stub)).toHaveLength(0);
    expect(screen.getByRole("alert")).toHaveTextContent("offline");
    fireEvent.change(screen.getByLabelText("Budget USD"), { target: { value: "42000" } });
    await userEvent.click(screen.getByRole("button", { name: "Explain" }));
    await screen.findByText("server_side_feature_a");
    expect(callsOf(stub).map(c => c.body)).toEqual([
      expect.objectContaining({ budget: 42000 }), expect.objectContaining({ budget: 42000 }),
    ]);
  });

  it("withdraws the whole explanation on edit and revokes its image exactly once", async () => {
    const stub = stubExplainEndpoints();
    const { container, unmount } = renderWithQuery(<ExplainPage />);
    await userEvent.click(screen.getByRole("button", { name: "MED" }));
    await screen.findByAltText("SHAP waterfall");
    fireEvent.change(screen.getByLabelText("Budget USD"), { target: { value: "80000" } });
    expect(screen.queryByText("server_side_feature_a")).toBeNull();
    expect(screen.queryByAltText("SHAP waterfall")).toBeNull();
    expect(container.querySelector(".elapsed-pill")).toBeNull();
    expect(screen.queryByText("0.611")).toBeNull();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:test");
    expect(callsOf(stub)).toHaveLength(2);
    unmount();
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1);
  });

  it.each(["json", "image"])("ignores late %s after the user edits a pending explanation", async part => {
    const delayed = deferred<Response>();
    const normal = stubExplainEndpoints();
    const stub = vi.fn(async (url: RequestInfo | URL) =>
      String(url).includes("waterfall") === (part === "image") ? delayed.promise : normal(url));
    globalThis.fetch = stub as typeof fetch;
    const { queryClient } = renderWithQuery(<ExplainPage />);
    await userEvent.click(screen.getByRole("button", { name: "MED" }));
    await waitFor(() => expect(stub).toHaveBeenCalledTimes(2));
    fireEvent.change(screen.getByLabelText("CO2 t/y"), { target: { value: "0" } });
    await act(async () => delayed.resolve(await normal(part === "image" ? "waterfall" : "local")));
    await waitFor(() => expect(queryClient.isMutating()).toBe(0));
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    expect(screen.queryByText("server_side_feature_a")).toBeNull();
    expect(stub).toHaveBeenCalledTimes(2);
  });

  it("never relabels a previous explanation after another preset fails", async () => {
    stubExplainEndpoints();
    renderWithQuery(<ExplainPage />);
    await userEvent.click(screen.getByRole("button", { name: "MED" }));
    await screen.findByAltText("SHAP waterfall");
    stubStatus(500);
    await userEvent.click(screen.getByRole("button", { name: "BIG" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Explanation unavailable");
    expect(screen.queryByText("server_side_feature_a")).toBeNull();
    expect(screen.queryByAltText("SHAP waterfall")).toBeNull();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:test");
  });

  it("revokes its object URL when the page goes", async () => {
    stubExplainEndpoints();
    const { unmount } = renderWithQuery(<ExplainPage />);
    await userEvent.click(screen.getByRole("button", { name: "MED" }));
    await waitFor(() => expect(URL.createObjectURL).toHaveBeenCalledTimes(1));

    unmount();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:test");
  });
});

describe("bounded explanation pair", () => {
  it.each(["json headers", "png headers", "json body", "png body"])(
    "stops waiting for %s and accepts only a new pair", async part => {
      vi.useFakeTimers();
      const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
      const held = deferred<void>();
      const normal = stubExplainEndpoints();
      const stub = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
        const image = String(url).includes("waterfall");
        const response = await normal(url);
        if (JSON.parse(String(init?.body)).budget === 5000 && image === part.startsWith("png")) {
          // Deliberately ignore cancellation, including during a body read.
          if (part.endsWith("headers")) await held.promise;
          else if (image) {
            const bytes = await response.arrayBuffer();
            vi.spyOn(response, "arrayBuffer").mockReturnValue(held.promise.then(() => bytes));
          } else {
            vi.spyOn(response, "json").mockReturnValue(held.promise.then(() => ({
              ...SERVER_EXPLANATION, prediction: 0.99,
            })));
          }
        }
        return response;
      });
      globalThis.fetch = stub as typeof fetch;
      try {
        renderWithQuery(<ExplainPage />);
        fireEvent.click(screen.getByRole("button", { name: "WEAK" }));
        await advance(9999);
        expect(screen.getByRole("button", { name: "Computing..." })).toBeDisabled();
        expect(stub).toHaveBeenCalledTimes(2);
        expect(stub.mock.calls.every(([, options]) => options?.signal?.aborted === false)).toBe(true);
        await advance(51);
        expect(screen.getByRole("alert")).toHaveTextContent("Explanation timed out");
        expect(screen.getByRole("button", { name: "Explain" })).toBeEnabled();
        expect(stub.mock.calls.every(([, options]) => options?.signal?.aborted)).toBe(true);
        expect(screen.queryByText("server_side_feature_a")).toBeNull();
        expect(URL.createObjectURL).not.toHaveBeenCalled();
        await advance(20000);
        expect(stub).toHaveBeenCalledTimes(2);
        fireEvent.click(screen.getByRole("button", { name: "MED" }));
        await advance(50);
        expect(screen.getByText("server_side_feature_a")).toBeInTheDocument();
        held.resolve();
        await advance(50);
        expect(screen.queryByRole("alert")).toBeNull();
        expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
        expect(stub).toHaveBeenCalledTimes(4);
      } finally {
        held.resolve();
        vi.useRealTimers();
      }
    },
  );

  it.each(["edit", "preset", "unmount", "failed image"])(
    "cancels the unfinished request on %s", async reason => {
      const normal = stubExplainEndpoints();
      const held = deferred<void>();
      const stub = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
        if (JSON.parse(String(init?.body)).budget === 5000) {
          if (reason === "failed image" && String(url).includes("waterfall")) {
            return new Response(null, { status: 503 });
          }
          await held.promise;
        }
        return normal(url);
      });
      globalThis.fetch = stub as typeof fetch;
      const { unmount, queryClient } = renderWithQuery(<ExplainPage />);
      await userEvent.click(screen.getByRole("button", { name: "WEAK" }));
      await waitFor(() => expect(stub).toHaveBeenCalledTimes(2));
      if (reason === "edit") fireEvent.change(screen.getByLabelText("Budget USD"), { target: { value: "42000" } });
      if (reason === "preset") await userEvent.click(screen.getByRole("button", { name: "MED" }));
      if (reason === "unmount") unmount();
      if (reason === "failed image") expect(await screen.findByRole("alert")).toHaveTextContent("Explanation unavailable");
      const aborted = stub.mock.calls.slice(0, 2).every(([, options]) => options?.signal?.aborted);
      await act(async () => held.resolve());
      await waitFor(() => expect(queryClient.isMutating()).toBe(0));
      expect(aborted).toBe(true);
      expect(URL.createObjectURL).toHaveBeenCalledTimes(reason === "preset" ? 1 : 0);
      if (reason === "preset") expect(screen.getByText("server_side_feature_a")).toBeInTheDocument();
    },
  );
});

describe("full-precision random forest waterfall", () => {
  const format = "application/vnd.sora.waterfall+json";
  const features = [
    "budget", "co2_reduction", "social_impact", "duration_months", "budget_per_month",
    "co2_per_dollar", "efficiency_score", "year", "quarter",
  ].map((name, i) => ({ name, value: i, shap_value: [0.04, -0.2, 0.00001, -0.00001][i] ?? 0 }));
  const answer = { model_identity: "test:forest", base_value: 0.6, probability: 0.44, features };

  function serveForest(data: unknown, status = 200, range = false) {
    const headers = new Headers({ "content-type": format + "; charset=utf-8" });
    if (range) headers.set("Content-Range", "bytes 0-5/100");
    const http = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes("waterfall")) {
        expect(new Headers(init?.headers).get("accept")).toBe(format);
        return new Response(JSON.stringify(data), { status, headers });
      }
      return new Response(JSON.stringify(SERVER_EXPLANATION), { headers: { "content-type": "application/json" } });
    });
    globalThis.fetch = http as unknown as typeof fetch;
    return http;
  }

  it("uses only the forest's own baseline and effects and keeps small signed values distinct from zero", async () => {
    const http = serveForest(answer);
    renderWithQuery(<ExplainPage />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "MED" }));
    const list = await screen.findByRole("list", { name: /Random forest contributions/ });
    expect(http).toHaveBeenCalledTimes(2);
    expect(list.closest(".wf-body")).toHaveTextContent("0.600");
    expect(list.closest(".wf-body")).toHaveTextContent("0.440");
    expect(screen.getByText("0.611").closest(".explain-ensemble")).toBeInTheDocument();
    expect(Array.from(list.querySelectorAll("data"), el => el.textContent)).toEqual([
      "−0.200", "+0.040", "+0.00001", "−0.00001", ...Array(5).fill("0.000"),
    ]);
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    fireEvent.change(screen.getAllByRole("spinbutton")[0], { target: { value: "70000" } });
    expect(list).not.toBeInTheDocument();
    expect(screen.queryByText("0.611")).not.toBeInTheDocument();
  });

  it.each([
    { problem: "inconsistent sum", data: { ...answer, probability: 0.43 } },
    { problem: "missing attribution", data: { ...answer, features: features.slice(0, -1) } },
    { problem: "duplicated attribution", data: { ...answer, features: [...features.slice(0, -1), features[0]] } },
    { problem: "unknown feature", data: { ...answer, features: [{ ...features[0], name: "gdp" }, ...features.slice(1)] } },
    { problem: "coerced weight", data: { ...answer, features: [{ ...features[0], shap_value: "0.04" }, ...features.slice(1)] } },
    { problem: "missing identity", data: { ...answer, model_identity: " " } },
    { problem: "partial response", data: answer, status: 206 },
    { problem: "range in a 200 response", data: answer, range: true },
  ])("rejects $problem before rendering", async ({ data, status, range }) => {
    serveForest(data, status, range);
    await expect(explainApi.waterfall(REQUEST)).rejects.toThrow();
  });
});
