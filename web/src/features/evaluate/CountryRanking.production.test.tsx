/**
 * CountryRanking against the production path (#218).
 *
 * `CountryRanking.test.tsx` covers the same component in mock mode and is
 * legitimate: the canned payload's shape is a real contract. What it cannot
 * see is the branch that actually runs on the deployed site — which is how
 * production served invented numbers for weeks with a green suite (#216).
 *
 * So this file forces `isMock: false`, stubs the transport, and asserts the
 * real branch: the request that goes out, the payload that comes back
 * unaltered, and — the part that matters most — that a failing API surfaces
 * a failure and never a number.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen } from "@testing-library/react";

// Production mode for this file only. Hoisted above the imports below, which
// read `isMock` through the endpoint module.
vi.mock("@/api/mock", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/mock")>();
  return { ...actual, isMock: false };
});

import CountryRanking from "./CountryRanking";
import { evaluateApi } from "@/api/endpoints/evaluate";
import { isMock } from "@/api/mock";
import { renderWithQuery } from "@/test/utils";
import { callsOf, scoreLikeNumbersIn, stubJson, stubStatus, stubTransportError } from "@/test/http";

const REQUEST = {
  project_name: "Wind Park",
  country: "Germany",
  budget_usd: 220000,
  co2_reduction_tons_per_year: 300,
  social_impact_score: 7,
  project_duration_months: 18,
};

/** Deliberately unlike the mock's output, so a test passing on canned data
 *  instead of this payload is visible rather than plausible. */
const SERVER_RANKING = {
  count: 2,
  ranking: [
    { country: "Narnia", region: "EU", total_score: 11.5, success_probability: 12.5 },
    { country: "Atlantis", region: "EU", total_score: 10.25, success_probability: 11 },
  ],
};

describe("the guard on these tests", () => {
  it("really is in production mode", () => {
    // Without this the assertions below would be describing the mock again.
    expect(isMock).toBe(false);
  });
});

describe("CountryRanking on the production path", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("asks the ranking endpoint rather than answering from canned data", async () => {
    const fetchStub = stubJson(SERVER_RANKING);

    await evaluateApi.ranking(REQUEST);

    const [call] = callsOf(fetchStub);
    expect(call.url).toBe("/api/v1/evaluate/ranking");
    expect(call.method).toBe("POST");
    expect(call.body).toMatchObject({ country: "Germany", budget_usd: 220000 });
  });

  it("returns what the server sent, unaltered", async () => {
    stubJson(SERVER_RANKING);

    const data = await evaluateApi.ranking(REQUEST);

    expect(data).toEqual(SERVER_RANKING);
    expect(data.ranking.map((r) => r.country)).toEqual(["Narnia", "Atlantis"]);
  });

  it("renders the server's rows, not the mock's countries", async () => {
    stubJson(SERVER_RANKING);
    const data = await evaluateApi.ranking(REQUEST);

    renderWithQuery(
      <CountryRanking data={data} status="success" currentCountry="Narnia" onPickCountry={vi.fn()} />,
    );

    expect(screen.getByText("Narnia")).toBeInTheDocument();
    expect(screen.queryByText("Germany")).not.toBeInTheDocument();
  });

  it("a 500 rejects instead of producing a ranking", async () => {
    stubStatus(500);
    await expect(evaluateApi.ranking(REQUEST)).rejects.toThrow(/500/);
  });

  it("a dropped connection rejects instead of producing a ranking", async () => {
    stubTransportError();
    await expect(evaluateApi.ranking(REQUEST)).rejects.toThrow();
  });

  it("the rejection carries no number a caller could render as a score", async () => {
    stubStatus(503);

    const error = await evaluateApi.ranking(REQUEST).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(Error);
    expect(scoreLikeNumbersIn({ ...(error as Error) })).toEqual([]);
  });

  it("an empty answer stays empty rather than being filled in", async () => {
    stubJson({});

    const data = await evaluateApi.ranking(REQUEST);

    expect(data).toEqual({});
    expect(scoreLikeNumbersIn(data)).toEqual([]);
  });

  it.each([27, 1, 0, -1, 2.5, "2", null, true])("rejects a conflicting country count %j", async count => {
    stubJson({ ...SERVER_RANKING, count });
    const data = await evaluateApi.ranking(REQUEST);
    const retry = vi.fn();
    renderWithQuery(
      <CountryRanking data={data} status="success" currentCountry="Narnia" onPickCountry={vi.fn()} onRetry={retry} />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent(/country count/i);
    expect(screen.queryByText(/countries scored/)).toBeNull();
    expect(screen.queryByText("Narnia")).toBeNull();
    screen.getByRole("button", { name: "Retry country ranking" }).click();
    expect(retry).toHaveBeenCalledOnce();
  });

  it.each([
    { country: "New Zealand", total_score: 3 },
    { country: " new  ZEALAND ", total_score: 90 },
    { country: "NEW ZEALAND", error: "No score" },
  ])("detects repeated countries even after the visible rows or in errors %#", async duplicate => {
    const ranking = [
      { country: "New Zealand", total_score: 92 },
      ...Array.from({ length: 15 }, (_, i) => ({ country: `Country ${i + 1}`, total_score: 80 - i })),
      duplicate,
    ];
    stubJson({ count: ranking.length, ranking });
    const data = await evaluateApi.ranking(REQUEST);
    renderWithQuery(
      <CountryRanking data={data} status="success" currentCountry="Narnia" onPickCountry={vi.fn()} />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent(/more than once/i);
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByText(/countries scored/)).toBeNull();
  });

  it("still ranks distinct countries when a legacy response omits count", async () => {
    stubJson({ ranking: SERVER_RANKING.ranking });
    const data = await evaluateApi.ranking(REQUEST);
    renderWithQuery(
      <CountryRanking data={data} status="success" currentCountry="Narnia" onPickCountry={vi.fn()} />,
    );
    expect(screen.getByText("2 of 2 countries scored.")).toBeVisible();
    expect(screen.getAllByRole("button")).toHaveLength(2);
  });

  it("distinguishes scored countries from attempted countries and the display limit", async () => {
    stubJson({
      count: 20,
      ranking: [
        ...Array.from({ length: 18 }, (_, i) => ({ country: `Country ${i + 1}`, total_score: 18 - i })),
        { country: "First unavailable", error: "No score" },
        { country: "Second unavailable", error: "No score" },
      ],
    });
    const data = await evaluateApi.ranking(REQUEST);
    renderWithQuery(
      <CountryRanking data={data} status="success" currentCountry="Country 1" onPickCountry={vi.fn()} />,
    );

    expect(screen.getByText("18 of 20 countries scored. Showing the top 15.")).toBeInTheDocument();
    expect(screen.getAllByRole("button")).toHaveLength(15);
    expect(screen.queryByText("First unavailable")).not.toBeInTheDocument();
  });

  it("sorts by raw score before the top 15 cutoff, preserving ties and the original response", async () => {
    const middle = Array.from({ length: 11 }, (_, i) => ({ country: `Middle ${i + 1}`, total_score: 97 - i }));
    const ranking = [
      { country: "First tie", total_score: 80 },
      { country: "Unavailable", error: "No score" },
      { country: "Close lower", total_score: 86.11 },
      ...middle,
      { country: "Second tie", total_score: 80 },
      { country: "Close higher", total_score: 86.12 },
      { country: "Leader", total_score: 99.9 },
    ];
    stubJson({ count: ranking.length, ranking });
    const data = await evaluateApi.ranking(REQUEST);
    const onPick = vi.fn();
    renderWithQuery(
      <CountryRanking data={data} status="success" currentCountry="First tie" onPickCountry={onPick} />,
    );

    const rows = screen.getAllByRole("button");
    expect(rows.map(row => row.querySelector(".cr-name")?.textContent)).toEqual([
      "Leader", ...middle.map(row => row.country), "Close higher", "Close lower", "First tie",
    ]);
    expect(screen.getByText(/16 of 17 countries scored/)).toBeVisible();
    expect(data.ranking).toEqual(ranking);
    rows[0].click();
    expect(onPick).toHaveBeenCalledWith("Leader");
  });

  it("keeps only successful scores in range and uses a fixed 0–100 scale", async () => {
    stubJson({
      count: 6,
      ranking: [
        { country: "Above", total_score: 100.001 },
        { country: "Maximum", total_score: 100 },
        { country: "Failed", total_score: 92, error: "No score" },
        { country: "Middle", total_score: 54.5 },
        { country: "Minimum", total_score: 0 },
        { country: "Below", total_score: -0.001 },
      ],
    });
    const data = await evaluateApi.ranking(REQUEST);
    const onPick = vi.fn();
    renderWithQuery(
      <CountryRanking data={data} status="success" currentCountry="Middle" onPickCountry={onPick} />,
    );
    expect(screen.getByText("3 of 6 countries scored.")).toBeVisible();
    const rows = screen.getAllByRole("button");
    expect(rows.map(row => row.querySelector(".cr-name")?.textContent)).toEqual(["Maximum", "Middle", "Minimum"]);
    expect(rows.map(row => row.querySelector<HTMLElement>(".cr-fill")?.style.width)).toEqual(["100%", "54.5%", "0%"]);
    rows[2].click();
    expect(onPick).toHaveBeenCalledWith("Minimum");
  });

  it("makes a ranking with only out-of-range scores retryable", () => {
    const onRetry = vi.fn();
    const data = { count: 2, ranking: [{ country: "Above", total_score: 101 }, { country: "Below", total_score: -1 }] };
    renderWithQuery(
      <CountryRanking data={data} status="success" currentCountry="Above" onPickCountry={vi.fn()} onRetry={onRetry} />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent("0 of 2 countries scored.");
    screen.getByRole("button", { name: "Retry country ranking" }).click();
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it("distinguishes an invalid component from a missing component in ranking details", () => {
    const row = { country: "Test", total_score: 55, environment_score: 101, economic_score: 0 };
    renderWithQuery(
      <CountryRanking data={{ count: 1, ranking: [row] }} status="success" currentCountry="Test" onPickCountry={vi.fn()} />,
    );
    expect(screen.getByRole("button", { name: /Test/ })).toHaveAttribute(
      "title", "Environment Invalid score · Social — · Economic 0.0",
    );
  });

  it("states the attempted count after every country has failed to score", async () => {
    stubJson({ count: 1, ranking: [{ country: "Sweden", error: "No score" }] });
    const data = await evaluateApi.ranking(REQUEST);
    renderWithQuery(
      <CountryRanking data={data} status="success" currentCountry="Sweden" onPickCountry={vi.fn()} />,
    );

    expect(screen.getByRole("alert")).toHaveTextContent("No country scores were returned. 0 of 1 countries scored.");
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("renders no score when the request failed and there is no data", () => {
    // The component's own half of the contract: absent data must render as
    // an empty state, never as a number that looks measured.
    renderWithQuery(
      <CountryRanking data={undefined} status="error" currentCountry="Germany" onPickCountry={vi.fn()} />,
    );

    expect(screen.getByRole("alert")).toHaveTextContent("Country ranking is unavailable.");
    expect(screen.queryByText("Narnia")).not.toBeInTheDocument();
    expect(document.body.textContent ?? "").not.toMatch(/\d+\.\d/);
  });
});

describe("CountryRanking's loading state on the production path", () => {
  it("states no country count while the request is in flight", () => {
    // The old text was "Running 27 evaluations...": a number typed into the
    // string, not one the server had sent. Nothing about the count is known
    // until the response arrives, so the loading text carries no digits.
    const { container } = renderWithQuery(
      <CountryRanking data={undefined} status="pending" currentCountry="Germany" onPickCountry={vi.fn()} />,
    );

    expect(screen.getByText("Scoring countries...")).toBeInTheDocument();
    expect(container.textContent ?? "").not.toMatch(/\d/);
  });

  it("a real score still renders once the server has answered", async () => {
    stubJson(SERVER_RANKING);
    const data = await evaluateApi.ranking(REQUEST);

    renderWithQuery(
      <CountryRanking data={data} status="success" currentCountry="Narnia" onPickCountry={vi.fn()} />,
    );

    expect(screen.queryByText("Scoring countries...")).not.toBeInTheDocument();
    expect(screen.getByText("11.5")).toBeInTheDocument();
    expect(screen.getByText("10.25")).toBeInTheDocument();
  });
});
