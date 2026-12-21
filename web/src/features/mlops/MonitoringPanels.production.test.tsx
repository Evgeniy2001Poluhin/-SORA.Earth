import { afterEach, describe, expect, it, vi } from "vitest";
import { onlineManager } from "@tanstack/react-query";
import userEvent from "@testing-library/user-event";
import { act, cleanup, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { ADMIN, jsonResponse, renderWithQuery, routeFetch, SPECIALIST_A } from "@/test/utils";
import { useAuth } from "@/store/auth";
import { RetrainLogPanel } from "./RetrainLogPanel";
import { FeatureImportancePanel } from "./FeatureImportancePanel";
import { SchedulerPanel } from "./SchedulerPanel";

vi.mock("@/api/mock", async (original) => ({
  ...(await original<typeof import("@/api/mock")>()), isMock: false,
}));

const realFetch = globalThis.fetch;
const snapshot = {model_version:"active:example", fell_back:false};
const entry = { id:1, status:"success", trigger_source:"scheduled", model_version:"v3", duration_sec:0,
  started_at:"2026-07-26T01:00:00Z", metrics_json:'{"accuracy":0}' };
const status = {running:true, enabled:true, jobs:[], jobs_count:0, source:"scheduler_container", retrain_history_count:0};
afterEach(() => {
  cleanup();
  useAuth.setState({user:null});
  globalThis.fetch = realFetch;
});

describe("Monitoring panels with real queries and synthetic HTTP replies", () => {
  it.each([null, SPECIALIST_A])("does not fetch administrator logs for %j", user => {
    useAuth.setState({ user });
    const fetch = routeFetch([]);
    renderWithQuery(<MemoryRouter><RetrainLogPanel/></MemoryRouter>);
    expect(fetch).not.toHaveBeenCalled();
    if (!user) expect(screen.getByRole("link")).toHaveAttribute("href", "/login?next=%2Fmlops");
  });

  it.each([{}, {items:[null], total:1}, {items:[entry], total:0}])("rejects incomplete admin history", async data => {
    useAuth.setState({user: ADMIN});
    routeFetch([["GET", /admin\/retrain-log$/, () => jsonResponse(data)]]);
    renderWithQuery(<MemoryRouter><RetrainLogPanel/></MemoryRouter>);
    expect(await screen.findByText("Retrain log unavailable")).toBeVisible();
  });

  it("counts paginated records using the total and accepts nullable fields and malformed metrics", async () => {
    useAuth.setState({user: ADMIN});
    const items = [entry, {...entry,id:2,duration_sec:null,metrics_json:"null"},
      {...entry,id:3,metrics_json:'{"accuracy":"0.9"}'}];
    routeFetch([["GET", /admin\/retrain-log$/, () => jsonResponse({items,total:42})]]);
    renderWithQuery(<MemoryRouter><RetrainLogPanel/></MemoryRouter>);
    expect(await screen.findByText("Showing 3 of 42 log entries")).toBeVisible();
    expect(screen.getByText("0.000")).toBeVisible();
    expect(screen.getAllByText("0.0s")).toHaveLength(2);
    expect(screen.queryByText("0.900")).toBeNull();
  });

  it("explains the model ranking and displays a real zero importance", async () => {
    routeFetch([["GET", /feature-importance$/, () => jsonResponse({...snapshot, features:[
      {name:"budget", importance:0}, {name:"social_impact", importance:.9999} ]})]]);
    renderWithQuery(<FeatureImportancePanel snapshot={snapshot}/>);
    expect(await screen.findByText("0.00%")).toBeVisible();
    expect(screen.getByText("99.99%")).toBeVisible();
    expect(screen.getByText("Social impact")).toBeVisible();
  });

  it.each([{}, {...snapshot, features:[null]}, {...snapshot, features:[{name:"budget", importance:-1}]},
    {...snapshot, features:[{name:"budget", importance:.2}]},
    {...snapshot, features:[{name:"a",importance:.5},{name:"a",importance:.5}]},
    {...snapshot,model_version:"active:other",features:[{name:"a",importance:1}]}])("withholds unverified ranks", async data => {
    routeFetch([["GET", /feature-importance$/, () => jsonResponse(data)]]);
    renderWithQuery(<FeatureImportancePanel snapshot={snapshot}/>);
    expect(await screen.findByText("Feature importance unavailable")).toBeVisible();
    expect(screen.queryByText("100.00%")).toBeNull();
  });

  it.each([{duration_sec:-4}, {job_name:{not:"text"}}, {started_at:1}])("rejects a corrupt scheduler row", async change => {
    useAuth.setState({user:SPECIALIST_A});
    routeFetch([["GET", /scheduler\/status$/, () => jsonResponse(status)],
      ["GET", /retrain\/history$/, () => jsonResponse([{...entry,...change}])]]);
    renderWithQuery(<SchedulerPanel/>);
    expect(await screen.findByText("Run history unavailable")).toBeVisible();
  });

  it("does not promote a string flag or a fractional scheduler count", async () => {
    useAuth.setState({user:SPECIALIST_A});
    routeFetch([["GET", /scheduler\/status$/, () => jsonResponse({...status,enabled:"false",jobs_count:3,retrain_history_count:.5})],
      ["GET", /retrain\/history$/, () => jsonResponse([])]]);
    const {container} = renderWithQuery(<SchedulerPanel/>);
    await waitFor(() => expect(container.textContent).toContain("RUNNING"));
    expect(container.textContent).not.toContain("YES");
    expect(container.textContent).not.toContain("0.5");
    expect(container.querySelectorAll(".kpi-val")[1].textContent).toBe("—");
  });
});

it("does not fetch an old administrative log after the user becomes anonymous", async () => {
  useAuth.setState({user:ADMIN});
  const fetch = routeFetch([["GET", /admin\/retrain-log$/, () => jsonResponse({items:[entry], total:1})]]);
  const {queryClient} = renderWithQuery(<MemoryRouter><RetrainLogPanel/></MemoryRouter>);
  expect(await screen.findByText("Showing 1 of 1 log entries")).toBeVisible();
  await act(async () => { useAuth.setState({user:null}); });
  await act(async () => { await queryClient.refetchQueries(); });
  expect(screen.queryByText("Showing 1 of 1 log entries")).toBeNull();
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.each(["Trigger retrain", "Refresh ESG"])("never queues %s for a future connection", async action => {
  useAuth.setState({user:ADMIN});
  const fetch = routeFetch([["GET", /scheduler\/status$/, () => jsonResponse(status)],
    ["GET", /retrain\/history$/, () => jsonResponse([])]], () => jsonResponse({status:"success"}));
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
  renderWithQuery(<SchedulerPanel/>);
  await screen.findByText("RUNNING");
  const button = screen.getByRole("button", {name:action});
  const posts = () => fetch.mock.calls.filter(([,init]) => init?.method==="POST");
  try {
    onlineManager.setOnline(false);
    await userEvent.click(button);
    await act(async () => { onlineManager.setOnline(true); });
    expect(posts()).toHaveLength(0);
    expect(screen.getByRole("status")).toHaveTextContent("offline");
    await userEvent.click(button);
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(screen.getByRole("status")).toHaveTextContent("completed");
  } finally {
    onlineManager.setOnline(true);
    confirm.mockRestore();
  }
});
