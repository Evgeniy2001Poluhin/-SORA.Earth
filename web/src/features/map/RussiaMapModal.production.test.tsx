import { act, fireEvent, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { expect, it, vi } from "vitest";
import { deferred, jsonResponse, renderWithQuery, routeFetch } from "@/test/utils";
import { esgColor } from "./regionScale";
import RussiaMapModal from "./RussiaMapModal";

vi.mock("./RussiaMap", () => ({ default: () => null }));

const row = { code:"RU-MOW", score_kind:"structural", score_vintage:"2024",
  esg:{ score:82.6, e_score:74, s_score:80, g_score:94 }, sources_used:["example"] };
const reply = { count:1, source:"db-esg-v1-asyncpg", regions:[row] };
const path = "/api/v1/map/russia";
const ui = (open: boolean) => <MemoryRouter><RussiaMapModal open={open} onClose={vi.fn()} /></MemoryRouter>;
function selectMoscow() {
  const search = screen.getByRole("textbox", {name:"Поиск региона или столицы"});
  fireEvent.change(search, {target:{value:"Москва"}});
  fireEvent.keyDown(search, {key:"Enter"});
  return within(screen.getByRole("complementary"));
}

it("reads only on opening and shows a real zero in the selected region", async () => {
  const stub = routeFetch([["GET", path, () => jsonResponse({ ...reply, source:"db-esg-v2-sqlalchemy",
    regions:[{ ...row, esg:{...row.esg, score:0} }] })]]);
  const view = renderWithQuery(ui(false));
  expect(stub).not.toHaveBeenCalled();
  view.rerender(ui(true));
  const card = selectMoscow();
  await card.findByText("0.0");
  expect(stub).toHaveBeenCalledTimes(1);
});

it.each([
  ["HTTP 206", () => jsonResponse(reply, 206)],
  ["Content-Range", () => new Response(JSON.stringify(reply), {headers:{"Content-Range":"bytes 1-12/300"}})],
  ["count", () => jsonResponse({...reply, count:2})],
  ["duplicate", () => jsonResponse({...reply, count:2, regions:[row,row]})],
  ["unknown source", () => jsonResponse({...reply, source:"unverified"})],
  ["mock row in db", () => jsonResponse({...reply, regions:[{...row, score_kind:"mock"}]})],
  ["invalid component", () => jsonResponse({...reply, regions:[{...row, esg:{...row.esg,g_score:null}}]})],
  ["invalid date", () => jsonResponse({...reply, regions:[{...row, updated_at:"yesterday"}]})],
  ["ambiguous source", () => jsonResponse({...reply, regions:[{...row, sources_used:["rosstat", "rosstat "]}]})],
  ["source shape", () => jsonResponse({...reply, regions:[{...row, sources_used:"abc"}]})],
  ["transport", () => jsonResponse({detail:"private diagnostics"}, 503)],
] as const)("keeps geography without ESG for %s and recovers on one explicit retry", async (_, failure) => {
  let tries = 0;
  routeFetch([["GET", path, () => ++tries === 1 ? failure() : jsonResponse(reply)]]);
  renderWithQuery(ui(true));
  const card = selectMoscow();
  const retry = await screen.findByRole("button", {name:"Повторить загрузку ESG"});
  expect(card.getByText("RU-MOW")).toBeVisible();
  expect(card.queryByText("82.6")).toBeNull();
  expect(screen.queryByText(/private diagnostics/)).toBeNull();
  expect(card.getByRole("link")).toHaveAttribute("href", "/region/RU-MOW");
  fireEvent.click(retry);
  await card.findByText("82.6");
  expect(tries).toBe(2);
  expect(retry).not.toBeInTheDocument();
});

it("does not paint or present fallback numbers as regional measurements", async () => {
  routeFetch([["GET", path, () => jsonResponse({ ...reply, source:"mock-esg-v1-fallback",
    regions:[{ ...row, score_kind:"mock" }] })]]);
  renderWithQuery(ui(true));
  const card = selectMoscow();
  await screen.findByText(/Демонстрационные баллы скрыты/);
  expect(card.queryByText("82.6")).toBeNull();
  expect(card.getByText("RU-MOW")).toBeVisible();
});

it("prefers an exact capital or region over substrings and never substitutes another district", async () => {
  routeFetch([["GET", path, () => jsonResponse(reply)]]);
  renderWithQuery(ui(true));
  const search = screen.getByRole("textbox", {name:"Поиск региона или столицы"});
  const look = (value: string) => {
    fireEvent.change(search, {target:{value}});
    fireEvent.keyDown(search, {key:"Enter"});
  };
  look("омск");
  expect(screen.getByText("RU-OMS")).toBeVisible();
  expect(screen.getByText("Показано 1 из 85")).toBeVisible();
  fireEvent.click(screen.getByRole("button", {name:"СФО"}));
  look(" Омская область ");
  expect(screen.getByText("Нет совпадений")).toBeVisible();
  expect(screen.queryByRole("complementary")).toBeNull();
  fireEvent.click(screen.getByRole("button", {name:"СФО"}));
  look("ТОМСК");
  expect(screen.getByText("RU-TOM")).toBeVisible();
  fireEvent.click(screen.getByRole("button", {name:"Закрыть карточку региона"}));
  look("омс");
  expect(screen.queryByRole("complementary")).toBeNull();
  look("Омская область");
  expect(screen.getByText("RU-OMS")).toBeVisible();
  look("Москва");
  await screen.findByText("82.6");
});

it("labels the discrete scale separately from missing scores and counts visible regions only", async () => {
  routeFetch([["GET", path, () => jsonResponse(reply)]]);
  renderWithQuery(ui(true));
  expect(screen.queryByRole("group", {name:"Шкала ESG"})).toBeNull();
  fireEvent.click(screen.getByRole("button", {name:"ESG"}));
  const scale = within(screen.getByRole("group", {name:"Шкала ESG"}));
  expect(scale.queryByText("С баллом 0 из 85")).toBeNull();
  await scale.findByText("С баллом 1 из 85");
  expect(scale.getByText("Нет балла")).toBeVisible();
  for (const boundary of [0, 50, 60, 70, 80, 100]) expect(scale.getByText(String(boundary))).toBeVisible();
  selectMoscow();
  expect(scale.getByText("С баллом 1 из 1")).toBeVisible();
  fireEvent.change(screen.getByRole("textbox"), { target: {value:"Омск"} });
  expect(scale.getByText("С баллом 0 из 1")).toBeVisible();
  fireEvent.change(screen.getByRole("textbox"), { target: {value:"zzz"} });
  expect(screen.queryByRole("group", {name:"Шкала ESG"})).toBeNull();
  fireEvent.change(screen.getByRole("textbox"), { target: {value:""} });
  fireEvent.click(screen.getByRole("button", {name:"Население"}));
  expect(screen.queryByRole("group", {name:"Шкала ESG"})).toBeNull();
});

it.each([
  [undefined, "#808890"], [-1, "#808890"], [101, "#808890"], [NaN, "#808890"],
  [0, "#E4504A"], [49.99, "#E4504A"], [50, "#E4954A"], [59.99, "#E4954A"],
  [60, "#E4C04A"], [69.99, "#E4C04A"], [70, "#7BC678"], [79.99, "#7BC678"],
  [80, "#2FE0A6"], [100, "#2FE0A6"],
] as const)("uses the correct colour at %s", (value, color) => {
  expect(esgColor(value)).toBe(color);
});

it("returns to the same search after the focused region card closes without ESG data", async () => {
  routeFetch([["GET", path, () => jsonResponse({}, 503)]]);
  renderWithQuery(ui(true));
  await screen.findByRole("button", {name:"Повторить загрузку ESG"});
  const card = selectMoscow();
  const close = card.getByRole("button", {name:"Закрыть карточку региона"});
  close.focus();
  fireEvent.click(close);
  expect(screen.queryByRole("complementary")).toBeNull();
  const input = screen.getByRole("textbox");
  expect(input).toHaveValue("Москва");
  expect(input).toHaveFocus();
  expect(screen.getByRole("dialog")).toBeVisible();
});

it("recovers both Tab directions if the focused control disappears inside the dialog", async () => {
  routeFetch([["GET", path, () => jsonResponse(reply)]]);
  renderWithQuery(ui(true));
  const first = screen.getByRole("textbox");
  const last = screen.getByRole("button", {name:"ДФО"});
  // jsdom has no layout. Model two visible tab stops.
  for (const control of [first, last]) {
    Object.defineProperty(control, "getClientRects", {value: () => [control.getBoundingClientRect()]});
  }
  first.blur();
  fireEvent.keyDown(document.body, {key:"Tab"});
  expect(first).toHaveFocus();
  first.blur();
  fireEvent.keyDown(document.body, {key:"Tab", shiftKey:true});
  expect(last).toHaveFocus();
  fireEvent.keyDown(last, {key:"Tab"});
  expect(first).toHaveFocus();
  fireEvent.keyDown(first, {key:"Tab", shiftKey:true});
  expect(last).toHaveFocus();
});

it("finds a capital with and without ё and resets an empty district filter", async () => {
  routeFetch([["GET", path, () => jsonResponse(reply)]]);
  renderWithQuery(ui(true));
  const search = screen.getByRole("textbox");
  for (const value of ["Орёл", " ОРЕЛ "]) {
    fireEvent.change(search, {target:{value}});
    fireEvent.keyDown(search, {key:"Enter"});
    expect(screen.getByText("RU-ORL")).toBeVisible();
  }
  fireEvent.click(screen.getByRole("button", {name:"ЦФО"}));
  expect(screen.queryByRole("complementary")).toBeNull();
  fireEvent.click(screen.getByRole("button", {name:"Сбросить фильтры"}));
  expect(search).toHaveValue("");
  expect(search).toHaveFocus();
  expect(screen.getByText("Показано 85 из 85")).toBeVisible();
  expect(screen.queryByRole("complementary")).toBeNull();
});

it("recovers from all districts disabled without clearing the chosen scale or reloading scores", async () => {
  const request = routeFetch([["GET", path, () => jsonResponse(reply)]]);
  renderWithQuery(ui(true));
  fireEvent.click(screen.getByRole("button", {name:"ESG"}));
  await screen.findByText("С баллом 1 из 85");
  for (const district of ["ЦФО", "СЗФО", "ЮФО", "СКФО", "ПФО", "УФО", "СФО", "ДФО"]) {
    fireEvent.click(screen.getByRole("button", {name:district}));
  }
  expect(screen.getByText("Нет совпадений")).toBeVisible();
  fireEvent.click(screen.getByRole("button", {name:"Сбросить фильтры"}));
  expect(screen.getByText("С баллом 1 из 85")).toBeVisible();
  expect(request).toHaveBeenCalledTimes(1);
});

it("distinguishes an unavailable layer from measured coverage and missing sources", async () => {
  let tries = 0;
  routeFetch([["GET", path, () => ++tries === 1 ? jsonResponse({}, 503) :
    jsonResponse({ ...reply, regions:[{...row, sources_used:[]}] })]]);
  renderWithQuery(ui(true));
  const card = selectMoscow();
  fireEvent.click(screen.getByRole("button", {name:"ESG"}));
  const retry = await screen.findByRole("button", {name:"Повторить загрузку ESG"});
  expect(screen.queryByRole("group", {name:"Шкала ESG"})).toBeNull();
  expect(screen.queryByText(/С баллом/)).toBeNull();
  fireEvent.click(retry);
  await screen.findByText("С баллом 1 из 1");
  expect(card.getByText("82.6")).toBeVisible();
  expect(card.getByText("Источники оценки не указаны.")).toBeVisible();
  expect(card.queryByText("Источников использовано")).toBeNull();
  expect(card.getByText("13 149 803")).toBeVisible();
  expect(tries).toBe(2);
});

it("focuses the compact card immediately and leaves the next search to the user", async () => {
  routeFetch([["GET", path, () => jsonResponse(reply)]]);
  renderWithQuery(ui(true));
  const search = screen.getByRole("textbox");
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  try {
    for (const [capital, code] of [["Нальчик", "RU-KB"], ["Черкесск", "RU-KC"]]) {
      fireEvent.change(search, {target:{value:capital}});
      fireEvent.keyDown(search, {key:"Enter"});
      const card = screen.getByRole("complementary");
      expect(card).toHaveTextContent(code);
      expect(card).toHaveFocus();
      search.focus();
      await act(async () => { await new Promise(resolve => requestAnimationFrame(resolve)); });
      expect(search).toHaveFocus();
    }
  } finally {
    vi.unstubAllGlobals();
  }
});

it.each(["headers", "body"])("bounds regional %s and keeps the selected region through recovery", async stage => {
  vi.useFakeTimers();
  const headers = deferred<Response>();
  const json = deferred<unknown>();
  let signal: AbortSignal | undefined;
  let attempts = 0;
  routeFetch([["GET", path, ({ init }) => {
    if (++attempts > 1) return jsonResponse(reply);
    signal = init.signal ?? undefined;
    if (stage === "headers") return headers.promise;
    const response = jsonResponse({});
    vi.spyOn(response, "json").mockReturnValue(json.promise);
    return response;
  }]]);
  const view = renderWithQuery(ui(true));
  const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  try {
    const card = selectMoscow();
    await advance(9_999);
    expect(screen.getByText("Загрузка показателей ESG…")).toBeVisible();
    expect(signal?.aborted).toBe(false);
    await advance(51);
    expect(signal?.aborted).toBe(true);
    expect(screen.getByText(/Время ожидания показателей ESG истекло/)).toBeVisible();
    expect(card.getByRole("link")).toHaveAttribute("href", "/region/RU-MOW");
    expect(card.queryByText("82.6")).toBeNull();
    await advance(30_000);
    expect(attempts).toBe(1);
    fireEvent.click(screen.getByRole("button", { name: "Повторить загрузку ESG" }));
    await advance(50);
    expect(card.getByText("82.6")).toBeVisible();
    headers.resolve(jsonResponse({ ...reply, regions: [] }));
    json.resolve({ ...reply, regions: [] });
    await advance(50);
    expect(attempts).toBe(2);
    expect(card.getByText("82.6")).toBeVisible();
    expect(screen.getByRole("textbox", { name: "Поиск региона или столицы" })).toHaveValue("Москва");
  } finally {
    view.unmount();
    headers.resolve(jsonResponse({}));
    json.resolve({});
    vi.useRealTimers();
  }
});
