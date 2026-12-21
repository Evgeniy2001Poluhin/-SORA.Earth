import {test,expect,API,apiHeaders,getAdminToken,createSpecialist,uniqueName,SPECIALIST_PASSWORD,
 signInUI,saveThroughUI,saveButton,isSaveRequest,sessionToken,getRecord,getHistoryIds,apiLogin,pdfText} from './helpers';

for (const viewport of [{width:1280,height:900},{width:390,height:844}]) {
test(`linked variant journey ${viewport.width}px: UTC history, browser PDF and access isolation`,async({page,baseURL})=>{
 await page.setViewportSize(viewport);
 const admin=await getAdminToken(baseURL!);
 const owner=uniqueName('variant_a'),other=uniqueName('variant_b');
 await createSpecialist(baseURL!,admin,owner);await createSpecialist(baseURL!,admin,other);
 await signInUI(page,owner,SPECIALIST_PASSWORD,'/history');
 const banner=page.getByRole('complementary',{name:'Условия закрытого пилота'});
 const closedPilot=process.env.E2E_CLOSED_PILOT==='1';
 const mode=closedPilot?'closed_pilot':'standard';
 const checkPilotBanner=(screen:'history'|'evaluation')=>test.step('pilot banner: '+screen+' '+mode,async()=>{
  if(closedPilot){
   await expect(banner).toBeVisible();
   await expect(banner).toContainText('Вводите вымышленные данные. Модельная вероятность экспериментальная.');
  }else{
   await expect(banner).toHaveCount(0);
  }
 });
 await checkPilotBanner('history');
 const token=(await sessionToken(page))!;
 const source=await saveThroughUI(page,'Оригинал — solar');
 await checkPilotBanner('evaluation');
 const before=await getRecord(baseURL!,token,source);expect(before.status).toBe(200);
 // Use SPA navigation: repeated full reloads also charge all static assets
 // to the real 100/minute request budget; the limiter remains unchanged.
 await page.getByRole('navigation').getByRole('link',{name:'History',exact:true}).click();
 // Filter by the server's captured UTC save day, not the runner's local date.
 const savedDay=before.body.saved_at_utc.slice(0,10);
 const dateFrom=page.getByLabel('Saved from (UTC)',{exact:true});
 const dateTo=page.getByLabel('Saved through (UTC)',{exact:true});
 const savedDayResponse=page.waitForResponse(r=>{
  const url=new URL(r.url());
  return url.pathname===`${API}/history`&&url.searchParams.get('date_from')===savedDay&&url.searchParams.get('date_to')===savedDay;
 });
 await dateFrom.fill(savedDay);await dateTo.fill(savedDay);
 const dayResponse=await savedDayResponse;expect(dayResponse.status()).toBe(200);
 const day=await dayResponse.json();expect(day.total,'UTC saved-day response must include the saved evaluation').toBe(1);
 expect(day.items.map((item:{id:number})=>item.id)).toEqual([source]);
 await expect(page.locator('.hist-item')).toHaveCount(1);
 await dateFrom.fill('9999-12-31');await dateTo.fill('9999-12-31');
 await expect(page.locator('.hist-item')).toHaveCount(0);
 await expect(page.locator('.cr-empty')).toBeVisible();
 await page.getByRole('button',{name:'Reset',exact:true}).click();
 await expect(page.locator('.hist-item')).toHaveCount(1);
 await test.step("literal region filter and keyboard return to the same evaluation", async () => {
  const region = page.getByLabel('Filter by region', {exact:true});
  const item = page.locator('.hist-item');
  const filter = async (value: string, ids: number[]) => {
   const response = page.waitForResponse(r => {
    const url = new URL(r.url());
    return url.pathname === API + '/history' && url.searchParams.get('region') === value;
   });
   await region.fill(value);
   const result = await response;
   expect(result.status()).toBe(200);
   const payload = await result.json();
   expect(payload.total).toBe(ids.length);
   expect(payload.items.map((row: {id:number}) => row.id)).toEqual(ids);
   await expect(item).toHaveCount(ids.length);
  };
  expect(before.body.region).toBe('Europe');
  await filter('%', []);
  await expect(page.locator('.cr-empty')).toBeVisible();
  await filter('uRo', [source]);
  await expect(item).toContainText('Evaluation #' + source);
  await item.press('Enter');
  await expect(page.getByRole('region', {name:'Saved evaluation'})).toContainText('Оригинал — solar');
  await page.goBack();
  await expect(region).toHaveValue('uRo');
  await expect(item).toBeFocused();
  await expect(item).toContainText('Evaluation #' + source);
  await expect(item).toBeInViewport();
  await page.getByRole('button',{name:'Reset',exact:true}).click();
  await expect(region).toHaveValue('');
  await expect(item).toHaveCount(1);
  expect(await getHistoryIds(baseURL!,token)).toEqual([source]);
 });
 await test.step("history values fit without sideways scrolling",async()=>{
  const table=page.locator('.hist-table');
  const item=table.locator('.hist-item');
  const cells=item.locator(':scope > div');
  await expect(cells).toHaveCount(7);
  expect(await table.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
  expect(await cells.evaluateAll(elements=>elements.every(c=>{
   const box=c.getBoundingClientRect();
   return box.width>0 && box.height>0 && c.scrollWidth<=c.clientWidth+1 &&
     box.left>=0 && box.right<=c.ownerDocument.documentElement.clientWidth+1;
  }))).toBe(true);
  if(viewport.width===390){
   await expect(table.locator('.hist-head')).toBeHidden();
   const estimate=item.locator('.hist-estimate');
   await expect(estimate).toHaveAttribute('data-label',/unvalidated/i);
   expect(await estimate.evaluate(el=>el.ownerDocument.defaultView?.getComputedStyle(el,'::before').content)).toMatch(/unvalidated/i);
  }else{
   await expect(table.locator('.hist-head')).toBeVisible();
  }
 });
 await page.locator('.hist-item',{hasText:'Оригинал — solar'}).click();
 await page.getByRole('button',{name:'Create linked variant'}).click();
 await expect(page.getByRole('region',{name:'Variant source'})).toContainText(`evaluation #${source}`);
 await expect(page.locator('#ev-country-value')).toHaveText('Germany');
 await page.getByLabel('Project name',{exact:true}).fill('Вариант — larger budget');
 await page.getByLabel('Budget (USD)',{exact:true}).fill('175000');
 const saves:string[]=[];page.on('request',req=>{if(isSaveRequest(req))saves.push(req.url());});
 const response=page.waitForResponse(r=>isSaveRequest(r.request()));
 await saveButton(page).dblclick();const res=await response;expect(res.status()).toBe(201);
 const body=await res.json();expect(body.variant_of_evaluation_id).toBe(source);const child=body.evaluation_id;
 await expect(page.locator('.ev-save-ok')).toContainText(`Saved as evaluation #${child}.`);
 // An edited draft must not suggest that the new amount was saved.
 const calculations:string[]=[];
 page.on('request',req=>{
  if(req.method()==='POST'&&new URL(req.url()).pathname===`${API}/evaluate`) calculations.push(req.url());
 });
 const changed=page.getByRole('status',{name:'Draft changes'});
 const budget=page.getByLabel('Budget (USD)',{exact:true});
 await expect(changed).toHaveCount(0);
 await budget.fill('190000');
 await expect(changed).toBeVisible();
 await expect(changed).toContainText('Calculate again to apply changes to budget.');
 await expect(page.locator('.ev-save-ok')).toContainText(`Earlier inputs · Saved as evaluation #${child}.`);
 await budget.fill('175000');
 await expect(changed).toHaveCount(0);
 await expect(page.locator('.ev-save-ok')).not.toContainText('Earlier inputs');
 expect(calculations, 'Editing and restoring the budget must not recalculate or save').toEqual([]);
 expect(saves).toHaveLength(1);
 expect(await getHistoryIds(baseURL!,token)).toEqual([child,source]);
 expect(await getRecord(baseURL!,token,source)).toEqual(before);
 const stored=await getRecord(baseURL!,token,child);expect(stored.body.source_evaluation_id).toBe(source);
 expect(stored.body.variant_of_evaluation_id).toBe(source);expect(stored.body.budget).toBe(175000);
 await page.getByRole('navigation').getByRole('link',{name:'History',exact:true}).click();await expect(page.locator('.hist-item')).toHaveCount(2);
 const row=page.locator('.hist-item',{hasText:'Вариант — larger budget'});await expect(row).toContainText(`Variant of #${source}`);await row.click();
 await expect(page.getByRole('region',{name:'Saved evaluation'})).toContainText(`Variant of evaluation #${source}`);
 // The download must come from the visible card's button. A direct API GET
 // would pass even if the click handler were missing or selected the original.
 const card=page.getByRole('region',{name:'Saved evaluation'});
 const {environment,social,economic}=stored.body.calculation_provenance.methodology.weights;
 expect([environment,social,economic].every(Number.isFinite)).toBe(true);
 const weights=`Environment ${environment} · Social ${social} · Economic ${economic}`;
 await expect(card.getByRole('region',{name:'Calculation provenance'}).getByText(weights,{exact:true})).toBeVisible();
 const reports:string[]=[];
 page.on('request',req=>{
  const url=new URL(req.url());
  if(url.pathname.endsWith('/report.pdf')) reports.push(url.pathname);
 });
 const downloadReady=page.waitForEvent('download');
 await card.getByRole('button',{name:'Download saved PDF',exact:true}).click();
 const download=await downloadReady;expect(await download.failure()).toBeNull();
 expect(download.suggestedFilename()).toBe(`SORA_Evaluation_${child}.pdf`);
 const stream=await download.createReadStream();expect(stream).not.toBeNull();
 const chunks:Buffer[]=[];for await(const chunk of stream!) chunks.push(Buffer.from(chunk));
 const bytes=Buffer.concat(chunks);expect(bytes.subarray(0,5).toString('latin1')).toBe('%PDF-');
 const text=pdfText(bytes);
 expect(text,'Downloaded PDF must name the opened saved evaluation').toContain(`Evaluation ID: ${child}`);
 expect(text).toContain('Project: Вариант — larger budget');
 expect(text).toContain(`Variant of evaluation: ${source}`);
 expect(text).toContain(`Methodology: ${stored.body.calculation_provenance.methodology.id}`);
 expect(text.replace(/\s+/gu,' ')).toContain('ESG weights: '+weights);
 expect(text).toContain('unvalidated estimate');
 const score=text.match(/Total ESG score: ([0-9]+(?:\.[0-9]+)?)\b/);
 expect(score).not.toBeNull();expect(Number(score![1])).toBe(stored.body.total_score);
 expect(reports).toEqual([`${API}/history/${child}/report.pdf`]);
 expect(calculations).toEqual([]); // Reading a saved report must not recalculate or save.
 expect(await getHistoryIds(baseURL!,token),'PDF download must not create another saved evaluation').toEqual([child,source]);
 expect(await getRecord(baseURL!,token,source)).toEqual(before);
 expect(await getRecord(baseURL!,token,child)).toEqual(stored);
 const conclusion = "Сверить сокращение CO2 с паспортом проекта.";
 const seeStoredComparison = async (downloadBrief = false) => {
  await page.getByRole('link',{name:'Compare with original',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Saved comparison'})).toBeVisible();
  const inputs = page.getByRole('table',{name:'Changed inputs'});
  const budget = inputs.getByRole('row',{name:/Budget/}).getByRole('cell');
  await expect(budget).toHaveText([
   Number(before.body.budget).toLocaleString('en-US') + ' USD',
   Number(stored.body.budget).toLocaleString('en-US') + ' USD',
  ]);
  const scores = page.getByRole('table',{name:'ESG scores'});
  const total = scores.getByRole('row',{name:/Total ESG index/}).getByRole('cell');
  const change = stored.body.total_score - before.body.total_score;
  await expect(total).toHaveText([
   before.body.total_score.toFixed(2), stored.body.total_score.toFixed(2),
   Math.abs(change) < 0.005 ? '0.00' : (change > 0 ? '+' : '') + change.toFixed(2),
  ]);
  expect(await inputs.evaluate(table => table.scrollWidth <= table.clientWidth)).toBe(true);
  const summary = page.getByRole('region', {name: 'Decision summary'});
  await expect(summary).toContainText('Total ESG index');
  await expect(summary.getByRole('heading', {name: 'Checks before deciding'})).toBeVisible();
  const note = summary.getByLabel('Specialist conclusion');
  if (downloadBrief) {
   await note.fill(conclusion);
   await expect(page.getByRole('button', {name: 'Download comparison PDF'})).toBeDisabled();
   const written = page.waitForResponse(r => r.request().method() === 'PUT'
    && new URL(r.url()).pathname === API + '/history/' + child + '/comparison-note');
   await summary.getByRole('button', {name: 'Save conclusion', exact: true}).click();
   expect((await written).status()).toBe(200);
   await expect(summary.getByRole('status')).toHaveText('Conclusion saved.');
   const briefResponse = page.waitForResponse(r => new URL(r.url()).pathname === API + '/history/' + child + '/comparison.pdf');
   const briefDownload = page.waitForEvent('download');
   await page.getByRole('button', {name: 'Download comparison PDF', exact: true}).click();
   expect((await briefResponse).status()).toBe(200);
   const brief = await briefDownload;
   expect(await brief.failure()).toBeNull();
   expect(brief.suggestedFilename()).toBe('SORA_Comparison_' + child + '.pdf');
   const briefStream = await brief.createReadStream();
   expect(briefStream).not.toBeNull();
   const briefChunks: Buffer[] = [];
   for await (const chunk of briefStream!) briefChunks.push(Buffer.from(chunk));
   const briefText = pdfText(Buffer.concat(briefChunks));
   expect(briefText).toContain(before.body.name);
   expect(briefText).toContain(stored.body.name);
   for (const record of [before.body, stored.body]) {
    const savedUTC = new Date(record.saved_at_utc).toISOString().slice(0, 19).replace('T', ' ');
    expect(briefText).toContain('Saved ' + savedUTC + ' UTC');
   }
   expect(briefText).toContain('Specialist conclusion');
   expect(briefText).toContain(conclusion);
   expect(briefText).toContain(Number(before.body.budget).toLocaleString('en-US') + ' USD');
   expect(briefText).toContain(Number(stored.body.budget).toLocaleString('en-US') + ' USD');
  }
  await expect(note).toHaveValue(conclusion);
  await page.getByRole('link',{name:'Вариант — larger budget',exact:true}).click();
 };
 await seeStoredComparison(true);
 await seeStoredComparison();
 expect(calculations, 'Opening the comparison and reopening it must not calculate or save').toEqual([]);
 expect(await getHistoryIds(baseURL!,token)).toEqual([child,source]);
 expect(await getRecord(baseURL!,token,source)).toEqual(before);
 expect(await getRecord(baseURL!,token,child)).toEqual(stored);
 await page.getByRole('link',{name:'Open original evaluation'}).click();
 await expect(page.getByRole('region',{name:'Saved evaluation'}).getByRole('heading',{level:2})).toHaveText('Оригинал — solar');
 const tokenB=await apiLogin(baseURL!,other,SPECIALIST_PASSWORD);
 expect((await getRecord(baseURL!,tokenB,child)).status).toBe(404);
 expect((await page.request.get(`${API}/history/${child}/report.pdf`,{headers:apiHeaders(tokenB)})).status()).toBe(404);
 expect((await page.request.get(`${API}/history/${child}/report.pdf`,{headers:apiHeaders()})).status()).toBe(401);
 if(viewport.width===1280){
  const otherPage=await page.context().newPage();
  try {
   await otherPage.addInitScript(token=>sessionStorage.setItem('sora.token',token),tokenB);
   const detailReads:string[]=[];
   otherPage.on('request',request=>{
    const path=new URL(request.url()).pathname;
    if(path.startsWith(API+'/history/')) detailReads.push(path);
   });
   const rejected=otherPage.waitForResponse(r=>new URL(r.url()).pathname===`${API}/history/${child}/comparison`);
   await otherPage.goto('/compare/saved/'+child);
   expect((await rejected).status()).toBe(404);
   await expect(otherPage.getByRole('alert')).toHaveText('Saved comparison unavailable.');
   await expect(otherPage.getByRole('table',{name:'ESG scores'})).toHaveCount(0);
   expect(detailReads).toEqual([`${API}/history/${child}/comparison`]);
  } finally {
   await otherPage.close();
  }
 }
});

}
