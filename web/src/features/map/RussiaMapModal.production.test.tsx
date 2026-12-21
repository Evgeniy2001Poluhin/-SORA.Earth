import { fireEvent, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { expect, it, vi } from "vitest";
import { jsonResponse, renderWithQuery, routeFetch } from "@/test/utils";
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
