import {test,expect,API,apiHeaders,getAdminToken,createSpecialist,uniqueName,SPECIALIST_PASSWORD,
 signInUI,saveThroughUI,saveButton,isSaveRequest,sessionToken,getRecord,getHistoryIds,apiLogin,pdfText} from './helpers';

test('linked variant preserves the original, reopens from history, and keeps PDF/access isolation',async({page,baseURL})=>{
 const admin=await getAdminToken(baseURL!);
 const owner=uniqueName('variant_a'),other=uniqueName('variant_b');
 await createSpecialist(baseURL!,admin,owner);await createSpecialist(baseURL!,admin,other);
 await signInUI(page,owner,SPECIALIST_PASSWORD,'/history');
 const token=(await sessionToken(page))!;
 const source=await saveThroughUI(page,'Оригинал — solar');
 const before=await getRecord(baseURL!,token,source);expect(before.status).toBe(200);
 // Use SPA navigation: repeated full reloads also charge all static assets
 // to the real 100/minute request budget; the limiter remains unchanged.
 await page.getByRole('navigation').getByRole('link',{name:'History',exact:true}).click();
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
 expect(saves).toHaveLength(1);
 expect(await getHistoryIds(baseURL!,token)).toEqual([child,source]);
 expect(await getRecord(baseURL!,token,source)).toEqual(before);
 const stored=await getRecord(baseURL!,token,child);expect(stored.body.source_evaluation_id).toBe(source);
 expect(stored.body.variant_of_evaluation_id).toBe(source);expect(stored.body.budget).toBe(175000);
 await page.getByRole('navigation').getByRole('link',{name:'History',exact:true}).click();await expect(page.locator('.hist-item')).toHaveCount(2);
 const row=page.locator('.hist-item',{hasText:'Вариант — larger budget'});await expect(row).toContainText(`Variant of #${source}`);await row.click();
 await expect(page.getByRole('region',{name:'Saved evaluation'})).toContainText(`Variant of evaluation #${source}`);
 const report=await page.request.get(`${API}/history/${child}/report.pdf`,{headers:apiHeaders(token)});
 expect(report.status()).toBe(200);const text=pdfText(await report.body());expect(text).toContain(`Variant of evaluation: ${source}`);
 await page.getByRole('link',{name:'Open original evaluation'}).click();
 await expect(page.getByRole('region',{name:'Saved evaluation'}).getByRole('heading',{level:2})).toHaveText('Оригинал — solar');
 const tokenB=await apiLogin(baseURL!,other,SPECIALIST_PASSWORD);
 expect((await getRecord(baseURL!,tokenB,child)).status).toBe(404);
 expect((await page.request.get(`${API}/history/${child}/report.pdf`,{headers:apiHeaders(tokenB)})).status()).toBe(404);
 expect((await page.request.get(`${API}/history/${child}/report.pdf`,{headers:apiHeaders()})).status()).toBe(401);
});
