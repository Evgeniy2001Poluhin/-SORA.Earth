import {beforeEach,describe,expect,it,vi} from "vitest";
import {act,screen,waitFor,within} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {MemoryRouter,useNavigate} from "react-router-dom";
vi.mock("@/api/mock",async original=>({...await original<typeof import("@/api/mock")>(),isMock:false}));
vi.mock("@/components/ModelBadge",()=>({ModelBadge:()=>null}));
vi.mock("@/app/OnboardingTour",()=>({default:()=>null}));
import {EvaluatePage} from "./EvaluatePage";
import {reportApi} from "@/api/endpoints/report";
import {SPECIALIST_A,deferred,jsonResponse,renderWithQuery,routeFetch,seedSession} from "@/test/utils";
import {session} from "@/lib/session";
const row=(id:number)=>({id,name:'Synthetic saved '+id,budget:250000,co2_reduction:120,social_impact:7,duration_months:24,total_score:60,
 environment_score:60,social_score:60,economic_score:60,success_probability:60,risk_level:'Medium',region:'Europe',created_at:'2026-12-03T10:00:00Z'});
function Harness(){const nav=useNavigate();return <><button onClick={()=>nav('/evaluate?snapshot=8')}>Open another record</button><EvaluatePage/></>;}
function render(){return renderWithQuery(<MemoryRouter initialEntries={['/evaluate?snapshot=7']}><Harness/></MemoryRouter>);}
beforeEach(()=>{
 vi.restoreAllMocks();seedSession(SPECIALIST_A,'synthetic-token');
 routeFetch([['GET','/api/v1/history/7',()=>jsonResponse(row(7))],['GET','/api/v1/history/8',()=>jsonResponse(row(8))]],()=>jsonResponse({}));
 Object.defineProperty(URL,'createObjectURL',{configurable:true,value:vi.fn(()=>'blob:synthetic-pdf')});
 Object.defineProperty(URL,'revokeObjectURL',{configurable:true,value:vi.fn()});
 vi.spyOn(HTMLAnchorElement.prototype,'click').mockImplementation(()=>{});
});
async function start(){await userEvent.click(await screen.findByRole('button',{name:'Download saved PDF'}));}
async function settle(file:ReturnType<typeof deferred<Blob>>){await act(async()=>{file.resolve(new Blob(['%PDF-1.4 synthetic']));await Promise.resolve();});}
describe('saved report lifetime',()=>{
 it.each(["cancel", "timeout"])("allows a fresh download after %s and ignores a late PDF", async reason => {
  vi.useFakeTimers();
  const first = deferred<Blob>();
  const fresh = deferred<Blob>();
  const load = vi.spyOn(reportApi, "savedPdf").mockReturnValueOnce(first.promise).mockReturnValueOnce(fresh.promise);
  const { unmount } = render();
  const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const button = (name: string) => screen.getByRole("button", { name });
  try {
   await advance(100);
   act(() => button("Download saved PDF").click());
   await advance(59_999);
   expect(button("Preparing report…")).toBeDisabled();
   if (reason === "cancel") {
    act(() => button("Cancel download").click());
    expect(screen.getByText("PDF download cancelled.")).toHaveAttribute("role", "status");
   } else {
    await advance(5);
    expect(screen.getByText(/PDF download timed out/)).toHaveAttribute("role", "alert");
   }
   expect(load.mock.calls[0][1]?.signal?.aborted).toBe(true);
   expect(load).toHaveBeenCalledTimes(1);
   expect(button("Download saved PDF")).toBeEnabled();
   act(() => button("Download saved PDF").click());
   await settle(first);
   await advance(50);
   expect(URL.createObjectURL).not.toHaveBeenCalled();
   expect(button("Preparing report…")).toBeDisabled();
   expect(screen.queryByText(/PDF download (cancelled|timed out)/)).toBeNull();
   expect(load.mock.calls[1][1]?.signal?.aborted).toBe(false);
   await settle(fresh);
   expect(button("Download saved PDF")).toBeEnabled();
   expect(HTMLAnchorElement.prototype.click).toHaveBeenCalledTimes(1);
   expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1);
   expect(load).toHaveBeenCalledTimes(2);
  } finally {
   unmount();
   vi.useRealTimers();
  }
 });

 it('does not download after closing the card, even when transport ignores abort',async()=>{
  const file=deferred<Blob>();vi.spyOn(reportApi,'savedPdf').mockReturnValue(file.promise);render();await start();
  const card=screen.getByRole('region',{name:'Saved evaluation'});await userEvent.click(within(card).getByRole('button',{name:'Close'}));
  await settle(file);expect(URL.createObjectURL).not.toHaveBeenCalled();expect(HTMLAnchorElement.prototype.click).not.toHaveBeenCalled();
 });
 it('aborts the request when moving to another saved record and suppresses its late error',async()=>{
  const file=deferred<Blob>();const download=vi.spyOn(reportApi,'savedPdf').mockReturnValue(file.promise);render();await start();
  await userEvent.click(screen.getByRole('button',{name:'Open another record'}));await screen.findByText('Synthetic saved 8');
  const options=download.mock.calls[0][1] as {signal?:AbortSignal}|undefined;expect(options?.signal?.aborted).toBe(true);
  await act(async()=>{file.reject(new Error('old record failed'));await Promise.resolve();});
  expect(screen.queryByText(/Could not download/)).not.toBeInTheDocument();expect(screen.getByRole('button',{name:'Download saved PDF'})).toBeEnabled();
 });
 it('checks session identity again before creating a download URL',async()=>{
  const file=deferred<Blob>();vi.spyOn(reportApi,'savedPdf').mockReturnValue(file.promise);render();await start();session.advance();
  await settle(file);expect(URL.createObjectURL).not.toHaveBeenCalled();
 });
 it('downloads the valid current record once and releases its URL',async()=>{
  const file=deferred<Blob>();const download=vi.spyOn(reportApi,'savedPdf').mockReturnValue(file.promise);render();await start();
  await userEvent.click(screen.getByRole('button',{name:'Preparing report…'}));expect(download).toHaveBeenCalledTimes(1);
  await settle(file);await waitFor(()=>expect(HTMLAnchorElement.prototype.click).toHaveBeenCalledTimes(1));
  expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:synthetic-pdf');
 });
});
