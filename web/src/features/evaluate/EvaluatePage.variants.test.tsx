import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
vi.mock("@/api/mock", async (original) => ({...await original<typeof import("@/api/mock")>(), isMock:false}));
vi.mock("@/components/ModelBadge", () => ({ ModelBadge: () => null }));
vi.mock("@/app/OnboardingTour", () => ({ default: () => null }));
import { EvaluatePage } from "./EvaluatePage";
import { evaluateApi, confirmSaved } from "@/api/endpoints/evaluate";
import { useAuth } from "@/store/auth";
import { session, SessionChangedError } from "@/lib/session";
import { callsOf } from "@/test/http";
import { ADMIN, SPECIALIST_A, jsonResponse, renderWithQuery, routeFetch, seedSession } from "@/test/utils";
const ROW = {id:7,name:"Peat restoration",budget:250000,co2_reduction:410,social_impact:6,duration_months:30,
 total_score:64.2,environment_score:70.1,social_score:58.3,economic_score:61.9,success_probability:57.5,
 recommendation:null,risk_level:"MED",region:"Europe",created_at:"2026-10-20T08:00:00Z",owner_user_id:SPECIALIST_A.user_id,
 calculation_provenance:{schema_version:1,methodology:{id:"sora-esg-project-v1",calculation_kind:"project_formula_with_experimental_model",weights:{}},
 location:{country:"Germany",region:"Europe"},inputs:[{name:"category",value:"Wind Energy",unit:"category"}],
 calculation_values:[],model:{status:"unknown"},response_context:{used_in_score:false,values:{}}}};
function serve(row: unknown = ROW, requestedId = 7) {
 return routeFetch([["GET","/api/v1/history/" + requestedId,()=>jsonResponse(row)],
 ["GET","/api/v1/countries",()=>jsonResponse({Germany:"Europe",Sweden:"Europe"})],
 ["POST","/api/v1/evaluate",()=>jsonResponse({})],
 ["POST",/\/api\/v1\/evaluate\?save=true/,({url})=>jsonResponse({
   total_score:60,environment_score:55,social_score:65,economic_score:60,success_probability:60,risk_level:"Medium",
   recommendations:[],region:"Europe",saved:true,evaluation_id:8,
   variant_of_evaluation_id: url.endsWith("&variant_of=7") ? 7 : null,
 },201)]],()=>jsonResponse({}));
}
function render(path = "/evaluate?snapshot=7") { return renderWithQuery(<MemoryRouter initialEntries={[path]}><EvaluatePage/></MemoryRouter>); }
// The source is loaded asynchronously; allow bounded cold-render time when
// this file runs beside the ownership/history suites, rather than a 1s default.
async function link() { await userEvent.click(await screen.findByRole("button",{name:"Create linked variant"},{timeout:5000})); }
beforeEach(()=>{vi.restoreAllMocks();seedSession(SPECIALIST_A,"tok-a");});
describe("reusing a macro assessment", () => {
  const snapshot = {
    ...ROW.calculation_provenance,
    methodology: { id: "sora-esg-macro-v1", calculation_kind: "macro_formula", weights: {} },
    model: { status: "not_applicable" },
    inputs: [...ROW.calculation_provenance.inputs, { name: "renewable_share", value: 31, unit: "%" }],
  };
  it.each([true, false])("explains the formula switch before reuse and in the form (linked %s)", async linked => {
    const stub = serve({ ...ROW, calculation_provenance: snapshot });
    render();
    await screen.findByText("Peat restoration");
    expect(screen.getByText(/Only project fields can be reused/)).toBeVisible();
    if (linked) await link();
    else await userEvent.click(screen.getByRole("button", { name: "Use these inputs in the form" }));
    const notice = screen.getByRole("note", { name: "Calculation method change" });
    expect(notice).toHaveTextContent("The form uses the project formula and omits the original macro indicators.");
    expect(notice).toHaveTextContent("The two scores are not directly comparable.");
    expect(callsOf(stub).filter(c => c.method === "POST")).toHaveLength(0);
    await userEvent.click(screen.getByRole("button", { name: "Calculate and save" }));
    await screen.findByText(/Saved as evaluation #8/);
    const saves = callsOf(stub).filter(call => call.url.includes("save=true"));
    expect(saves).toHaveLength(1);
    expect(saves[0].url).toBe("/api/v1/evaluate?save=true" + (linked ? "&variant_of=7" : ""));
    expect(saves[0].body).toMatchObject({ budget_usd: 250000, country: "Germany" });
    expect(saves[0].body).not.toHaveProperty("renewable_share");
    if (linked) {
      await userEvent.click(screen.getByRole("button", { name: "Save independently" }));
      expect(notice).toBeVisible();
    }
    await userEvent.click(screen.getByRole("button", { name: "Wind Farm" }));
    expect(screen.queryByRole("note", { name: "Calculation method change" })).toBeNull();
  });
  it.each([ROW.calculation_provenance, { ...snapshot, schema_version: 2 }])(
    "does not infer a macro source from a project or unknown schema", async provenance => {
      serve({ ...ROW, calculation_provenance: provenance });
      render();
      await link();
      expect(screen.queryByRole("note", { name: "Calculation method change" })).toBeNull();
    },
  );
});

describe("linked variants",()=>{
 it("restores recorded country/category, sends the link in the query and saves once on double click",async()=>{
  const stub=serve();render();await link();
  expect(screen.getByRole("region",{name:"Variant source"})).toHaveTextContent("evaluation #7");
  expect(screen.getByRole("region",{name:"Variant source"})).toHaveTextContent("Wind Energy");
  expect(document.getElementById("ev-country-value")).toHaveTextContent("Germany");
  await userEvent.dblClick(screen.getByRole("button",{name:"Calculate and save"}));
  await screen.findByText(/Saved as evaluation #8/);
  const posts=callsOf(stub).filter(c=>c.method==="POST" && c.url.includes("save=true"));expect(posts).toHaveLength(1);
  expect(posts[0].url).toBe("/api/v1/evaluate?save=true&variant_of=7");
  expect(posts[0].body).toMatchObject({category:"Wind Energy",country:"Germany",budget_usd:250000});
  expect(posts[0].body).not.toHaveProperty("variant_of");
 });
 it.each([false, true])("refuses a ranged save acknowledgement even with matching ids (linked %s)", async linked => {
  const response = jsonResponse({
   saved: true, evaluation_id: 8, total_score: 60, variant_of_evaluation_id: linked ? 7 : null,
  }, 201);
  response.headers.set("Content-Range", "bytes 0-127/512");
  const read = vi.spyOn(response, "json");
  const path = "/api/v1/evaluate?save=true" + (linked ? "&variant_of=7" : "");
  const stub = routeFetch([
   ["GET", "/api/v1/history/7", () => jsonResponse(ROW)],
   ["GET", "/api/v1/countries", () => jsonResponse({ Germany: "Europe" })],
   ["POST", path, () => response],
  ], () => jsonResponse({}));
  render(linked ? "/evaluate?snapshot=7" : "/evaluate");
  if (linked) await link();
  await userEvent.click(screen.getByRole("button", { name: "Calculate and save" }));
  await waitFor(() => expect(callsOf(stub).filter(c => c.url === path)).toHaveLength(1));
  expect(await screen.findByText(/Save not confirmed. Check your history/)).toHaveAttribute("role", "alert");
  expect(screen.queryByText(/Saved as evaluation/)).toBeNull();
  expect(screen.queryByRole("link", { name: "Compare with original" })).toBeNull();
  expect(read).not.toHaveBeenCalled();
  expect(response.bodyUsed).toBe(true);
  expect(callsOf(stub).filter(c => c.method === "POST")).toHaveLength(1);
 });
 it("loads the fictional solar example without sending or linking an evaluation", async () => {
  const stub = serve();
  render();
  await link();

  await userEvent.click(screen.getByRole("button", { name: "Pilot solar example" }));
  expect(screen.queryByRole("region", { name: "Variant source" })).not.toBeInTheDocument();
  expect(screen.getByLabelText("Project name")).toHaveValue("Пилот — солнечная станция");
  expect(screen.getByLabelText("Budget (USD)")).toHaveValue(100000);
  expect(callsOf(stub).filter(call => call.method === "POST")).toHaveLength(0);

  await userEvent.click(screen.getByRole("button", { name: "Calculate and save" }));
  await screen.findByText(/Saved as evaluation #8/);
  const saves = callsOf(stub).filter(call => call.method === "POST" && call.url.includes("save=true"));
  expect(saves).toHaveLength(1);
  expect(saves[0].url).toBe("/api/v1/evaluate?save=true");
  expect(saves[0].body).toMatchObject({
    project_name: "Пилот — солнечная станция",
    country: "Germany",
    category: "Solar Energy",
    budget_usd: 100000,
    co2_reduction_tons_per_year: 150,
    social_impact_score: 7,
    project_duration_months: 24,
  });
 });
 it.each([
  ["Solar Energy", "Solar Energy"],
  ["Wind Farm", "Wind Energy"],
  ["Reforestation", "Reforestation"],
  ["Water Treatment", "Water Treatment"],
  ["EV Infrastructure", "EV Infrastructure"],
  ["Waste Recycling", "Waste Recycling"],
  ["Pilot solar example", "Solar Energy"],
 ])("uses the category of %s on calculate and save", async (example, category) => {
  const stub = serve();
  renderWithQuery(<MemoryRouter><EvaluatePage /></MemoryRouter>);

  await userEvent.click(screen.getByRole("button", { name: example }));
  expect(callsOf(stub).filter(call => call.method === "POST")).toHaveLength(0);

  await userEvent.click(screen.getByRole("button", { name: "Calculate" }));
  const calculation = callsOf(stub).find(call => call.method === "POST" && call.url === "/api/v1/evaluate");
  expect(calculation?.body).toMatchObject({ category });
  expect(screen.getByLabelText("Category")).toHaveValue(category);
  expect(callsOf(stub).some(call => call.url.includes("save=true"))).toBe(false);

  const saveButton = screen.getByRole("button", { name: "Calculate and save" });
  await waitFor(() => expect(saveButton).toBeEnabled());
  await userEvent.click(saveButton);
  await screen.findByText(/Saved as evaluation #8/);
  const saves = callsOf(stub).filter(call => call.method === "POST" && call.url === "/api/v1/evaluate?save=true");
  expect(saves).toHaveLength(1);
  expect(saves[0].body).toMatchObject({ category });
 });
 it("saves from the keyboard after selecting an original",async()=>{
  const stub=serve();render();await link();const button=screen.getByRole("button",{name:"Calculate and save"});button.focus();
  await userEvent.keyboard("{Enter}");await screen.findByText(/Saved as evaluation #8/);
  expect(callsOf(stub).filter(c=>c.method==="POST" && c.url.includes("save=true"))).toHaveLength(1);
 });
 it("can detach before saving",async()=>{
  const stub=serve();render();await link();await userEvent.click(screen.getByRole("button",{name:"Save independently"}));
  expect(screen.queryByRole("region",{name:"Variant source"})).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("button",{name:"Calculate and save"}));await screen.findByText(/Saved as evaluation #8/);
  expect(callsOf(stub).find(c=>c.method==="POST")?.url).toBe("/api/v1/evaluate?save=true");
 });
 it("does not invent a country for a legacy source",async()=>{
  serve({...ROW,calculation_provenance:null});render();await link();
  expect(screen.getByRole("region",{name:"Variant source"})).toHaveTextContent("Country was not recorded");
  expect(screen.getByRole("button",{name:"Calculate and save"})).toBeDisabled();
 });
 it("does not offer an admin a link to another owner's record",async()=>{
  seedSession(ADMIN,"tok-admin");serve();render();await screen.findByText("Peat restoration");
  expect(screen.queryByRole("button",{name:"Create linked variant"})).not.toBeInTheDocument();
 });
 it("clears the selected original on account change",async()=>{
  serve();render();await link();await act(async()=>{ await useAuth.getState().logout(); });
  await waitFor(()=>expect(screen.queryByRole("region",{name:"Variant source"})).not.toBeInTheDocument());
 });
 it.each([7, null, 9, 8, "7", 0])("shows the original link only when available: %j",async source=>{
  serve({...ROW,id:8,variant_of_evaluation_id:7,source_evaluation_id:source}, 8);
  render("/evaluate?snapshot=8");
  await screen.findByText("Peat restoration");
  if (source === 7) {
    expect(screen.getByRole("link", { name: "Open original evaluation" })).toHaveAttribute("href", "/evaluate?snapshot=7");
    expect(screen.getByRole("link", { name: "Compare with original" })).toHaveAttribute("href", "/compare/saved/8");
  } else {
    expect(screen.queryByRole("link", { name: "Open original evaluation" })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Compare with original" })).not.toBeInTheDocument();
    expect(screen.getByText(/Original link is unavailable/)).toBeInTheDocument();
  }
 });
 it("offers neither original nor comparison when the recorded provenance disagrees", async () => {
  const stub = serve({
    ...ROW, id: 8, variant_of_evaluation_id: 7, source_evaluation_id: 7,
    calculation_provenance: { ...ROW.calculation_provenance, variant_of: {evaluation_id: 9} },
  }, 8);
  render("/evaluate?snapshot=8");
  await screen.findByText("Peat restoration");
  expect(screen.queryByRole("link", {name: "Open original evaluation"})).not.toBeInTheDocument();
  expect(screen.queryByRole("link", {name: "Compare with original"})).not.toBeInTheDocument();
  expect(screen.getByText(/Original link is unavailable/)).toBeVisible();
  expect(callsOf(stub).filter(c => c.url.includes("/history/")).map(c => c.url)).toEqual(["/api/v1/history/8"]);
 });
 it.each([
   ["self-reference", 7, {evaluation_id: 7, variant_of_evaluation_id: 7}],
   ["unrequested original", undefined, {evaluation_id: 8, variant_of_evaluation_id: 7}],
   ["conflicting snapshot", 7, {evaluation_id: 8, variant_of_evaluation_id: 7,
     calculation_provenance: {variant_of: {evaluation_id: 9}}}],
   ["snapshot on independent save", undefined, {evaluation_id: 8, variant_of_evaluation_id: null,
     calculation_provenance: {variant_of: {evaluation_id: 7}}}],
 ] as const)("does not announce a save with %s", (_, expected, response) => {
   expect(() => confirmSaved(201, {...response, saved: true}, expected)).toThrow(/not confirmed/);
 });
 it.each([undefined,null,6])("does not confirm a save with an unconfirmed parent %s",source=>{
  expect(()=>confirmSaved(201,{saved:true,evaluation_id:8,variant_of_evaluation_id:source},7)).toThrow(/not confirmed/);
 });
 it("rejects a complete save when the session changes while reading its body", async () => {
  const data = { saved: true, evaluation_id: 8, variant_of_evaluation_id: 7 };
  const response = jsonResponse(data, 201);
  vi.spyOn(response, "json").mockImplementation(async () => {
   session.advance();
   return data;
  });
  const stub = routeFetch([["POST", "/api/v1/evaluate?save=true&variant_of=7", () => response]]);
  await expect(evaluateApi.save({
   project_name: "Example", country: "Germany", budget_usd: 1000, co2_reduction_tons_per_year: 5,
   social_impact_score: 1, project_duration_months: 12,
  }, { variantOf: 7 })).rejects.toBeInstanceOf(SessionChangedError);
  expect(stub).toHaveBeenCalledOnce();
 });
 it("refuses an invalid source before issuing a request",async()=>{
  const stub=serve();await expect(evaluateApi.save({project_name:"x",country:"Germany",budget_usd:1,co2_reduction_tons_per_year:1,social_impact_score:1,project_duration_months:1},{variantOf:-1})).rejects.toThrow(/Invalid source/);
  expect(callsOf(stub)).toHaveLength(0);
 });
});
