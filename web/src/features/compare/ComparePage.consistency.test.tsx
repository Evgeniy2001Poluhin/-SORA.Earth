import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { onlineManager } from "@tanstack/react-query";
import userEvent from "@testing-library/user-event";
vi.mock("@/api/mock", async (original) => ({...await original<typeof import("@/api/mock")>(), isMock: false}));
import { ComparePage } from "./ComparePage";
import { renderWithQuery } from "@/test/utils";

const answer = (score: number) => ({total_score:score,environment_score:score,social_score:score,economic_score:score,
 success_probability:60,risk_level:"Low",recommendations:[],region:"EU"});
const json = (body: unknown, status=200) => new Response(JSON.stringify(body),{status,headers:{"content-type":"application/json"}});
function pending() {
 const requests: {body: Record<string, unknown>; resolve: (response: Response) => void}[]=[];
 globalThis.fetch=vi.fn((_url,init)=>new Promise<Response>(resolve=>requests.push({body:JSON.parse(String(init?.body)),resolve}))) as typeof fetch;
 return requests;
}
async function finish(requests: ReturnType<typeof pending>, start=0, bStatus=200) {
 await waitFor(()=>expect(requests.length).toBe(start+2));
 await act(async()=>{requests[start].resolve(json(answer(60)));requests[start+1].resolve(json(answer(70),bStatus));});
}
async function difference() { await screen.findByText("Higher ESG index: Offshore Wind · Δ (B − A) +10.0"); }
beforeEach(()=>vi.restoreAllMocks());
describe("comparison run consistency",()=>{
 it.each([0, 1])("recovers from one stalled side %i without mixing comparison runs", async stalled => {
  vi.useFakeTimers();
  const requests = pending();
  const view = renderWithQuery(<ComparePage/>);
  const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const button = screen.getByRole("button", { name: "Run both" });
  try {
   await advance(50);
   expect(requests).toHaveLength(2);
   requests[1 - stalled].resolve(json(answer(81)));
   await advance(9_949);
   expect(button).toBeDisabled();
   await advance(51);
   expect(button).toBeEnabled();
   expect(screen.getByRole("alert", { name: stalled ? "Project B" : "Project A" }))
     .toHaveTextContent("Calculation timed out. Run both again.");
   expect(view.container.querySelector(".cmp-diff")).toBeNull();
   expect(view.container.querySelectorAll(".cmp-score")).toHaveLength(1);
   fireEvent.change(screen.getAllByLabelText("Category")[stalled], { target: { value: "Edited" } });
   expect(screen.queryByRole("alert")).toBeNull();
   expect(screen.getByText(/Inputs changed/)).toHaveAttribute("role", "status");
   await advance(20_000);
   expect(requests).toHaveLength(2);
   fireEvent.click(button);
   await advance(20);
   expect(requests).toHaveLength(4);
   expect(requests[2 + stalled].body.category).toBe("Edited");
   requests[2].resolve(json(answer(60)));
   requests[3].resolve(json(answer(70)));
   await advance(50);
   requests[stalled].resolve(json(answer(98)));
   await advance(50);
   expect(screen.getByText("Higher ESG index: Offshore Wind · Δ (B − A) +10.0")).toBeVisible();
   expect(screen.queryByRole("alert")).toBeNull();
   expect(requests).toHaveLength(4);
  } finally {
   view.unmount();
   requests.forEach(r => r.resolve(json({})));
   vi.useRealTimers();
  }
 });

 it("sends the displayed categories instead of silently defaulting both projects to solar",async()=>{
  const requests=pending();
  renderWithQuery(<ComparePage/>);
  await finish(requests);
  await difference();
  expect(requests.map(r=>r.body.category)).toEqual(["Solar Energy","Wind Energy"]);
  const [left,right]=screen.getAllByLabelText("Category");
  expect(left).toHaveValue("Solar Energy");
  expect(right).toHaveValue("Wind Energy");
  await userEvent.click(screen.getAllByRole("button",{name:"Reforest"})[0]);
  await userEvent.click(screen.getAllByRole("button",{name:"Water"})[1]);
  expect(left).toHaveValue("Reforestation");
  expect(right).toHaveValue("Water Treatment");
  expect(requests).toHaveLength(2);
  await userEvent.click(screen.getByRole("button",{name:"Run both"}));
  await finish(requests,2);
  expect(requests.slice(2).map(r=>r.body.category)).toEqual(["Reforestation","Water Treatment"]);
 });

 it("withdraws the comparison on a category edit and keeps an absent category explicit",async()=>{
  const requests=pending();
  const {container}=renderWithQuery(<ComparePage/>);
  await finish(requests);
  await difference();
  const [left,right]=screen.getAllByLabelText("Category");
  fireEvent.change(left,{target:{value:"Other"}});
  expect(container.querySelector(".cmp-diff")).toBeNull();
  fireEvent.change(right,{target:{value:""}});
  expect(requests).toHaveLength(2);
  await userEvent.click(screen.getByRole("button",{name:"Run both"}));
  await finish(requests,2);
  expect(requests[2].body.category).toBe("Other");
  expect(requests[3].body.category).toBeNull();
 });
 it("exposes valid numeric settings on both initial examples",async()=>{
  const requests=pending();
  renderWithQuery(<ComparePage/>);
  await finish(requests);
  await difference();
  const inputs=screen.getAllByRole("spinbutton");
  expect(inputs).toHaveLength(8);
  for(const input of inputs) expect(input).toBeValid();
 });

 it.each([
  ["Budget (USD)", "budget_usd", "150000.25"],
  ["CO2 (t/yr)", "co2_reduction_tons_per_year", "35.5"],
  ["Social (1-10)", "social_impact_score", "8.5"],
 ])("exposes valid numeric settings for %s and submits the same value",async(label,key,value)=>{
  const requests=pending();
  renderWithQuery(<ComparePage/>);
  await finish(requests);
  await difference();
  const input=screen.getAllByLabelText(label)[1];
  fireEvent.change(input,{target:{value}});
  expect(input).toBeValid();
  await userEvent.click(screen.getByRole("button",{name:"Run both"}));
  await finish(requests,2);
  expect(requests[3].body[key]).toBe(Number(value));
 });
 it("discards an offline pair and calculates only the inputs submitted after reconnect", async () => {
  const requests = pending();
  const { queryClient } = renderWithQuery(<ComparePage/>);
  await finish(requests);
  await difference();
  const run = () => screen.getByRole("button", {name: "Run both"});
  const budget = screen.getAllByLabelText("Budget (USD)")[0];
  fireEvent.change(budget, {target: {value: "250000"}});
  try {
   onlineManager.setOnline(false);
   await userEvent.click(run());
   expect(await screen.findByRole("alert")).toHaveTextContent("Comparison was not sent");
  } finally {
   await act(async () => { onlineManager.setOnline(true); });
  }
  await waitFor(() => expect(queryClient.isMutating()).toBe(0));
  expect(requests).toHaveLength(2);
  fireEvent.change(budget, {target: {value: "260000"}});
  await userEvent.click(run());
  await finish(requests, 2);
  await difference();
  expect(requests[2].body.budget_usd).toBe(260000);
 });
 it("withdraws the comparison when an input changes, without issuing new requests",async()=>{
  const requests=pending();const {container}=renderWithQuery(<ComparePage/>);await finish(requests);await difference();
  fireEvent.change(screen.getAllByLabelText("Budget (USD)")[0],{target:{value:"250000"}});
  expect(container.querySelector(".cmp-diff")).toBeNull();
  expect(screen.getByText(/Inputs changed/)).toBeVisible();expect(requests).toHaveLength(2);
 });
 it("requires a rerun even when edited inputs are changed back",async()=>{
  const requests=pending();const {container}=renderWithQuery(<ComparePage/>);await finish(requests);await difference();
  const input=screen.getAllByLabelText("Budget (USD)")[0];
  fireEvent.change(input,{target:{value:"250000"}});fireEvent.change(input,{target:{value:"150000"}});
  expect(container.querySelector(".cmp-diff")).toBeNull();expect(screen.getByText(/Inputs changed/)).toBeVisible();
 });
 it("does not label the old score with a new project name",async()=>{
  const requests=pending();const {container}=renderWithQuery(<ComparePage/>);await finish(requests);await difference();
  const names=container.querySelectorAll<HTMLInputElement>(".cmp-name");
  fireEvent.change(names[1],{target:{value:"Different project"}});
  expect(container.querySelector(".cmp-diff")).toBeNull();expect(container.textContent).not.toContain("Higher ESG index: Different project");
 });
 it("does not publish an in-flight answer for inputs edited while waiting",async()=>{
  const requests=pending();const {container}=renderWithQuery(<ComparePage/>);
  await waitFor(()=>expect(requests).toHaveLength(2));
  fireEvent.change(screen.getAllByLabelText("Budget (USD)")[1],{target:{value:"400000"}});
  await finish(requests);
  await waitFor(()=>expect(screen.queryAllByText("Running…")).toHaveLength(0));
  expect(container.querySelector(".cmp-diff")).toBeNull();expect(screen.getByText(/Inputs changed/)).toBeVisible();
 });
 it("does not combine an old success with a new partial failure",async()=>{
  const requests=pending();const {container}=renderWithQuery(<ComparePage/>);await finish(requests);await difference();
  await userEvent.click(screen.getByRole("button",{name:"Run both"}));await finish(requests,2,503);
  await waitFor(()=>expect(screen.queryAllByText("Running…")).toHaveLength(0));
  expect(container.querySelector(".cmp-diff")).toBeNull();expect(screen.getByRole("alert")).toHaveTextContent(/Calculation failed/);
  expect(requests).toHaveLength(4);
 });
 it.each([202, 206])("excludes unfinished HTTP %i calculations from a project pair", async status => {
  const requests = pending();
  const {container} = renderWithQuery(<ComparePage/>);
  await finish(requests, 0, status);
  await waitFor(() => expect(screen.queryAllByText("Running…")).toHaveLength(0));
  expect(container.querySelector(".cmp-diff")).toBeNull();
  expect(container.querySelector(".cmp-winner-badge")).toBeNull();
  expect(screen.getByRole("alert")).toHaveTextContent(/Calculation failed/);
  expect(requests).toHaveLength(2);
  await userEvent.click(screen.getByRole("button", {name: "Run both"}));
  await finish(requests, 2);
  await difference();
 });
 it("asks the reader to check history if a calculation unexpectedly reports a save", async () => {
  const requests = pending();
  const {container} = renderWithQuery(<ComparePage/>);
  await waitFor(() => expect(requests).toHaveLength(2));
  await act(async () => {
   requests[0].resolve(json(answer(60)));
   requests[1].resolve(json({...answer(70), saved: true, evaluation_id: 91}));
  });
  await waitFor(() => expect(screen.queryAllByText("Running…")).toHaveLength(0));
  expect(container.querySelector(".cmp-diff")).toBeNull();
  expect(screen.getByRole("alert")).toHaveTextContent(/check.*history/i);
  expect(screen.queryByText(/These are unsaved calculations/)).toBeNull();
  expect(requests).toHaveLength(2);
 });
 it("disables duplicate submissions until the entire pair settles",async()=>{
  const requests=pending();renderWithQuery(<ComparePage/>);await waitFor(()=>expect(requests).toHaveLength(2));
  expect(screen.getByRole("button",{name:"Run both"})).toBeDisabled();
  fireEvent.click(screen.getByRole("button",{name:"Run both"}));expect(requests).toHaveLength(2);
  await act(async()=>requests[0].resolve(json(answer(60))));
  expect(screen.getByRole("button",{name:"Run both"})).toBeDisabled();
  await act(async()=>requests[1].resolve(json(answer(70))));await difference();
  expect(screen.getByRole("button",{name:"Run both"})).toBeEnabled();
 });
 it.each([{}, {...answer(70),environment_score:null}, {...answer(70),total_score:"70"}])("refuses an incomplete or wrongly typed result without a fictitious difference",async bad=>{
  let calls=0;globalThis.fetch=vi.fn(async()=>json(++calls%2 ? answer(60):bad)) as typeof fetch;
  const {container}=renderWithQuery(<ComparePage/>);
  await waitFor(()=>expect(screen.queryAllByText("Running…")).toHaveLength(0));
  expect(container.querySelector(".cmp-diff")).toBeNull();expect(await screen.findByRole("alert")).toHaveTextContent(/incomplete|invalid/i);
 });
 it.each([["Budget (USD)",""],["Budget (USD)","999"],["CO2 (t/yr)","-1"],["CO2 (t/yr)",""],["Social (1-10)","11"],["Duration (mo)","121"],["Duration (mo)","1.5"]])("refuses invalid %s=%s before any new request",async(label,value)=>{
  const requests=pending();renderWithQuery(<ComparePage/>);await finish(requests);await difference();
  fireEvent.change(screen.getAllByLabelText(label)[0],{target:{value}});
  await userEvent.click(screen.getByRole("button",{name:"Run both"}));
  expect(screen.getByRole("alert")).toHaveTextContent("Check both projects");expect(requests).toHaveLength(2);
 });
 it.each(["total_score", "environment_score", "social_score", "economic_score", "success_probability"]
  .flatMap(field => [-0.001, 100.001].map(value => ({field, value}))))(
  "rejects $field outside the scale before rounding ($value)", async ({field, value}) => {
   const requests = pending();
   const {container} = renderWithQuery(<ComparePage/>);
   await waitFor(() => expect(requests).toHaveLength(2));
   await act(async () => {
    requests[0].resolve(json(answer(60)));
    requests[1].resolve(json({...answer(70), [field]: value}));
   });
   await waitFor(() => expect(screen.queryAllByText("Running…")).toHaveLength(0));
   expect(container.querySelector(".cmp-diff")).toBeNull();
   expect(container.querySelector(".cmp-winner-badge")).toBeNull();
   expect(container.querySelectorAll(".cmp-score")).toHaveLength(1);
   expect(screen.getByRole("alert")).toHaveTextContent(/incomplete|invalid/i);
   expect(requests).toHaveLength(2);
  },
 );

 it("accepts both endpoints of the score and probability scales on a fresh pair", async () => {
  const requests = pending();
  const {container} = renderWithQuery(<ComparePage/>);
  await finish(requests, 0, 503);
  await screen.findByRole("alert");
  await userEvent.click(screen.getByRole("button", {name: "Run both"}));
  await waitFor(() => expect(requests).toHaveLength(4));
  await act(async () => {
   requests[2].resolve(json({...answer(0), success_probability: 0, risk_level: "high"}));
   requests[3].resolve(json({...answer(100), success_probability: 100, risk_level: "LOW"}));
  });
  expect(await screen.findByText("Higher ESG index: Offshore Wind · Δ (B − A) +100.0")).toBeVisible();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(container.querySelector(".cmp-risk.high")).toHaveTextContent(/high risk/i);
  expect(container.querySelector(".cmp-risk.low")).toHaveTextContent(/low risk/i);
  expect(requests).toHaveLength(4);
 });
 it.each([
  {a: 60.01, b: 60.02, higher: "Offshore Wind", delta: "+0.01", side: 1},
  {a: 60.02, b: 60.01, higher: "Solar Farm", delta: "-0.01", side: 0},
 ])("shows hundredths and signed B minus A when $higher has a small advantage", async ({a, b, higher, delta, side}) => {
  const requests = pending();
  const {container} = renderWithQuery(<ComparePage/>);
  await waitFor(() => expect(requests).toHaveLength(2));
  await act(async () => {
   requests[0].resolve(json(answer(a)));
   requests[1].resolve(json(answer(b)));
  });
  await waitFor(() => expect(container.querySelector(".cmp-diff")).not.toBeNull());
  expect(Array.from(container.querySelectorAll(".cmp-score"), el => el.textContent)).toEqual([String(a), String(b)]);
  expect(container.querySelector(".cmp-diff-head")).toHaveTextContent(`Higher ESG index: ${higher} · Δ (B − A) ${delta}`);
  expect(container.querySelectorAll(".cmp-result")[side].querySelector(".cmp-winner-badge")).toHaveTextContent("0.01");
  expect(Array.from(container.querySelectorAll(".cmp-diff-axes b"), el => el.textContent)).toEqual(Array(4).fill(delta));
  expect(container.querySelectorAll(".cmp-result")[side].querySelector(".cmp-metric .tabular")).toHaveTextContent("60.02");
 });

 it("marks the selected example separately for each side and clears it on a manual edit", async () => {
  const requests=pending();
  const user=userEvent.setup();
  renderWithQuery(<ComparePage/>);
  await finish(requests);
  const a = within(screen.getByRole("region", {name: "Project A"}));
  const b = within(screen.getByRole("region", {name: "Project B"}));
  expect(a.getByRole("button", {name: "Solar", pressed: true})).toBeVisible();
  expect(b.getByRole("button", {name: "Wind", pressed: true})).toBeVisible();
  await user.click(a.getByRole("button", {name: "Water", pressed: false}));
  expect(a.getByRole("button", {name: "Water", pressed: true})).toBeVisible();
  expect(b.getByRole("button", {name: "Wind", pressed: true})).toBeVisible();
  fireEvent.change(a.getByLabelText("Project A name"), {target: {value:"Adjusted"}});
  expect(a.queryByRole("button", {pressed:true})).toBeNull();
  expect(requests).toHaveLength(2);
 });

 it("shows a neutral tie on the displayed scale even when raw inputs differ", async () => {
  const requests=pending();
  const {container}=renderWithQuery(<ComparePage/>);
  await waitFor(()=>expect(requests).toHaveLength(2));
  await act(async()=>{
   requests[0].resolve(json(answer(60.004)));
   requests[1].resolve(json(answer(60.003)));
  });
  expect(await screen.findByText("Tie on ESG index")).toBeVisible();
  expect(container.querySelector(".cmp-winner-badge")).toBeNull();
  expect(container.querySelectorAll(".cmp-diff-axes b.neutral")).toHaveLength(4);
  for (const axis of ["Environment", "Social", "Economic"]) {
   const meters=screen.getAllByRole("meter", {name:axis});
   expect(meters).toHaveLength(2);
   for(const meter of meters) {
    expect(meter).toHaveAttribute("aria-valuenow","60");
    expect(meter).toHaveAttribute("aria-valuemax","100");
    expect(meter.querySelector(".cmp-fill")).toHaveStyle({width:"60%"});
   }
  }
 });

 it("keeps the probability source and limitations specific to each project", async () => {
  const requests = pending();
  const {container} = renderWithQuery(<ComparePage/>);
  await waitFor(() => expect(requests).toHaveLength(2));
  const model = {status: "confirmed", identity: "seed:pair-123"};
  await act(async () => {
   requests[0].resolve(json({...answer(60), calculation_provenance: {model: {status: "not_applicable"}}}));
   requests[1].resolve(json({...answer(70), model_identity: model.identity, calculation_provenance: {model}}));
  });
  await waitFor(() => expect(container.querySelector(".cmp-diff")).not.toBeNull());
  const [a, b] = container.querySelectorAll(".cmp-result");
  expect(a).toHaveTextContent("Formula-based success probability · unvalidated");
  expect(a).not.toHaveTextContent(/seed:|administrative proxy/);
  expect(b).toHaveTextContent("ML success probability · unvalidated");
  expect(b).toHaveTextContent("seed:pair-123");
  expect(b).toHaveTextContent(/administrative proxy/);

  await userEvent.click(screen.getByRole("button", {name: "Run both"}));
  await waitFor(() => expect(requests).toHaveLength(4));
  await act(async () => {
   requests[2].resolve(json({...answer(65), model_identity: "seed:other", calculation_provenance: {model}}));
   requests[3].resolve(json(answer(71)));
  });
  await waitFor(() => expect(container.querySelector(".cmp-diff")).not.toBeNull());
  for (const card of container.querySelectorAll(".cmp-result")) {
   expect(card).toHaveTextContent("Success probability · unvalidated");
   expect(card).toHaveTextContent(/probability source could not be verified/);
   expect(card).not.toHaveTextContent(/seed:|administrative proxy|Formula-based/);
  }
  expect(requests).toHaveLength(4);
 });
 it("restores a valid comparison after rerunning the edited inputs",async()=>{
  const requests=pending();const {container}=renderWithQuery(<ComparePage/>);await finish(requests);await difference();
  fireEvent.change(screen.getAllByLabelText("Budget (USD)")[0],{target:{value:"250000"}});
  await userEvent.click(screen.getByRole("button",{name:"Run both"}));await finish(requests,2);await difference();
  expect(requests[2].body.budget_usd).toBe(250000);expect(container.querySelector(".cmp-diff")).not.toBeNull();
 });
});

it.each([450, 500])("explains the cap when A saves %i tonnes and B exceeds it", async amount => {
  const requests = pending();
  renderWithQuery(<ComparePage/>);
  await finish(requests);
  await difference();
  expect(screen.queryByText("How the score adds up")).toBeNull();
  const inputs = screen.getAllByLabelText("CO2 (t/yr)");
  fireEvent.change(inputs[0], { target: { value: String(amount) } });
  fireEvent.change(inputs[1], { target: { value: "1000" } });
  fireEvent.click(screen.getByRole("button", {name: "Run both"}));
  await waitFor(() => expect(requests.length).toBe(4));
  const result = {...answer(60), calculation_provenance:{
    schema_version:1, methodology:{id:"sora-esg-project-v1",calculation_kind:"project_formula_with_experimental_model",
      weights:{environment:.4,social:.3,economic:.3}},
    calculation_values:[{name:"duration_factor",value:1,unit:"multiplier",source:"SORA.Earth methodology",status:"known"}],
  }};
  await act(async () => {
    for (const r of requests.slice(2)) r.resolve(json({
      ...result, calculation_provenance: {
        ...result.calculation_provenance,
        inputs: [{name: "duration_months", value: r.body.project_duration_months, unit: "months"}],
      },
    }));
  });
  const note = await screen.findByRole("group", {name:"Submitted project inputs"});
  expect(note).toHaveTextContent(`${amount} → 1,000 t/yr`);
  expect(note).toHaveTextContent("caps the CO₂ input");
  expect(note).toHaveTextContent(`Values used (A → B) ${amount} → 500 t/yr`);
  expect(note).toHaveTextContent("A larger budget");
  expect(screen.getAllByText("How the score adds up")).toHaveLength(2);
  fireEvent.change(inputs[0], { target: { value: "200" } });
  expect(screen.queryByRole("group", {name:"Submitted project inputs"})).toBeNull();
  expect(screen.getAllByText("How the score adds up")).toHaveLength(1);
});
