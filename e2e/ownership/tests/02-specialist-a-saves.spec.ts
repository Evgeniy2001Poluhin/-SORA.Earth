import {
  test, expect, apiHeaders, API,
  getAdminToken, createSpecialist, uniqueName, SPECIALIST_PASSWORD, signInUI, signOutUI,
  downloadCsv, readCsv, fillEvaluationForm, saveButton, isCalculateRequest, isSaveRequest, getHistory, getHistoryIds, getRecord, sessionToken, pdfText,
} from './helpers';

/**
 * Scenario 2: specialist A saves once even on a double-click, and the record
 * opens from History after signing out and in again.
 */
test('specialist A: double-click saves exactly once; the record reopens after a new sign-in', async ({ page, baseURL }) => {
  const adminToken = await getAdminToken(baseURL!);
  const username = uniqueName('spec_a');
  await createSpecialist(baseURL!, adminToken, username);
  const allBefore = await getHistoryIds(baseURL!, adminToken);

  // This journey includes full reloads. Revalidating every bundle used to
  // exhaust the request budget and leave History without its stylesheet.
  const refusedAssets: string[] = [];
  page.on('response', response => {
    const path = new URL(response.url()).pathname;
    if (path.startsWith('/assets/') && response.status() === 429) refusedAssets.push(path);
  });

  await signInUI(page, username, SPECIALIST_PASSWORD, '/history');
  const tokenA = (await sessionToken(page))!;
  expect(await getHistoryIds(baseURL!, tokenA)).toEqual([]);

  await test.step('the unsaved comparison matches both calculations and their signed difference', async () => {
    const results = ['Solar Farm', 'Offshore Wind'].map(name =>
      page.waitForResponse(r => isCalculateRequest(r.request()) && r.request().postDataJSON().project_name === name));
    await page.getByRole('navigation').getByRole('link', { name: 'Compare', exact: true }).click();
    const pair = await Promise.all(results);
    const scores: number[] = [];
    for (const [index, response] of pair.entries()) {
      expect(response.status()).toBe(200);
      const result = await response.json();
      expect(result).toMatchObject({ saved: false, evaluation_id: null });
      expect(result.calculation_provenance.model).toMatchObject({ status: 'confirmed', identity: result.model_identity });
      expect(result.model_identity).toMatch(/^(seed|active):.+$/);
      const card = page.locator('.cmp-result').nth(index);
      await expect(card.locator('.cmp-estimate')).toContainText(result.model_identity);
      await expect(card.locator('.cmp-estimate')).toContainText('ML success probability · unvalidated');
      expect(Number(await card.locator('.cmp-score').textContent())).toEqual(result.total_score);
      scores.push(result.total_score);
    }
    const signedDelta = Number((scores[1] - scores[0]).toFixed(2));
    const total = page.locator('.cmp-diff-axes > div').filter({ hasText: 'Total' }).locator('b');
    await expect(total).toBeVisible();
    expect(Number(await total.textContent())).toBe(signedDelta);
    if (signedDelta === 0) {
      await expect(page.locator('.cmp-diff-head')).toContainText('Tie on ESG index');
    } else {
      const higher = pair[signedDelta > 0 ? 1 : 0].request().postDataJSON().project_name;
      await expect(page.locator('.cmp-diff-head')).toContainText('Higher ESG index: ' + higher);
    }
    const original = page.viewportSize()!;
    for (const viewport of [{ width: 390, height: 844 }, original]) {
      await page.setViewportSize(viewport);
      await expect(page.locator('.cmp-estimate')).toHaveCount(2);
      expect(await page.locator('.cmp-page').evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    }
    expect(await getHistoryIds(baseURL!, tokenA)).toEqual([]);
  });

  await test.step('the unsaved screening stays consistent after Compare and does not create a record', async () => {
    const original = page.viewportSize()!;
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole('navigation').getByRole('link', { name: 'Compliance', exact: true }).click();
    const screenExample = async () => {
      const response = page.waitForResponse(r =>
        r.request().method() === 'POST' && new URL(r.url()).pathname === API + '/compliance/csrd');
      await page.getByRole('button', { name: 'Run CSRD/ESRS check' }).click();
      const reply = await response;
      expect(reply.status()).toBe(200);
      const data = await reply.json();
      const report = page.getByRole('heading', { name: 'Screening result' }).locator('..');
      await expect(report).toBeVisible();
      await expect(report).toContainText(data.project_name);
      await expect(report.locator('.big-score')).toContainText(String(data.overall_readiness));
      await expect(report).toContainText('Below threshold');
      expect(data.audit_ready).toBe(false);
      await expect(report.getByText('Which assessment covers water risks at this site?', { exact: true }).first()).toBeVisible();
      // The Compare stylesheet used to add padding and a border to this
      // report only when the user arrived from that screen.
      const bounds = await report.boundingBox();
      const contents = await report.locator('.overall').boundingBox();
      expect(bounds).not.toBeNull();
      expect(contents).not.toBeNull();
      return [contents!.x - bounds!.x, bounds!.width - contents!.width];
    };
    const afterCompare = await screenExample();
    await page.reload();
    expect(await screenExample()).toEqual(afterCompare);
    await page.setViewportSize(original);
    expect(await getHistoryIds(baseURL!, tokenA)).toEqual([]);
  });

  await page.goto('/evaluate');
  // Consecutive ones exposed extra spaces in the extracted PDF title.
  const projectName = `SpecialistA-Project-111${Date.now()}`;
  await fillEvaluationForm(page, projectName);
  // Previously the saved card showed 0 t/yr, 7.9 and a rounded budget.
  // Check the same inputs through both reports and a fresh authenticated read.
  await page.getByLabel('Budget (USD)', { exact: true }).fill('12345.6789');
  await page.getByLabel('CO₂ Reduction (t/yr)', { exact: true }).fill('0.25');
  await page.getByLabel('Social Impact (1–10)', { exact: true }).fill('7.875');

  const saveRequests: string[] = [];
  page.on('request', (req) => { if (isSaveRequest(req)) saveRequests.push(req.url()); });
  const saved = page.waitForResponse((r) => isSaveRequest(r.request()));

  const explained = page.waitForResponse(r =>
    r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/v1/predict/explain');

  // A real double-click on the one "Calculate and save" button.
  await saveButton(page).dblclick();
  const res = await saved;
  expect(res.status()).toBe(201);
  const body = await res.json();
  expect(body.saved).toBe(true);
  await expect(page.locator('.ev-score')).toHaveText(String(body.total_score));
  expect(Number.isFinite(body.success_probability)).toBe(true);
  await expect(page.locator('.ev-prob .big')).toHaveText(body.success_probability + '%');
  const evalId: number = body.evaluation_id;
  expect(Number.isSafeInteger(evalId) && evalId > 0).toBe(true);
  const model = body.calculation_provenance.model;
  expect(model.status).toBe('confirmed');
  expect(model.identity).toMatch(/^(seed|active):.+$/);
  expect(body.model_identity).toBe(model.identity);
  await expect(page.getByLabel('Calculation model', { exact: true })).toContainText(model.identity);
  await expect(page.locator('.ev-save-ok')).toContainText(`Saved as evaluation #${evalId}.`);

  await expect(page.getByRole('link', { name: 'Open saved evaluation', exact: true }))
    .toHaveAttribute('href', `/evaluate?snapshot=${evalId}`);

  await test.step('the nine visible forest contributions explain this saved estimate', async () => {
    const response = await explained;
    expect(response.status()).toBe(200);
    expect(response.headers()['cache-control']).toBe('private, no-store');
    expect(response.request().postDataJSON()).toEqual(res.request().postDataJSON());
    const explanation = await response.json();
    expect(explanation.model_identity).toBe(model.identity);
    expect(explanation.probability).toBe(body.success_probability);
    expect(explanation.base_value).toBeGreaterThanOrEqual(0);
    expect(explanation.base_value).toBeLessThanOrEqual(1);
    const rows: { feature: string; shap_value: number; value: number }[] = explanation.explanation;
    const names = ['budget', 'co2_reduction', 'social_impact', 'duration_months',
      'budget_per_month', 'co2_per_dollar', 'efficiency_score', 'year', 'quarter'];
    expect(rows.map(row => row.feature).sort()).toEqual(names.sort());
    const total = rows.reduce((sum, row) => sum + row.shap_value, explanation.base_value as number);
    // API rounding in percentage points, including the pre-rounding tolerance.
    expect(Math.abs(total * 100 - body.success_probability)).toBeLessThanOrEqual(0.00551 + 1e-12);

    const panel = page.getByRole('region', { name: 'SHAP · Feature contributions' });
    await expect(panel).toContainText(model.identity);
    const headline = await panel.locator('.shap-head').innerText();
    expect(Number(headline.match(/f\(x\) = ([\d.]+)%/)?.[1])).toBe(body.success_probability);
    expect(Number(headline.match(/E\[f\(X\)\] = ([\d.]+)%/)?.[1])).toBeCloseTo(explanation.base_value * 100, 8);
    await expect(panel).toContainText("largest absolute contribution");
    await expect(panel.locator('.shap-row')).toHaveCount(names.length);
    for (const row of rows) {
      expect(Number.isFinite(row.value) && Number.isFinite(row.shap_value)).toBe(true);
      const chartRow = panel.locator(`[data-feature="${row.feature}"]`);
      await expect(chartRow.locator('.shap-label b')).toBeVisible();
      const input = chartRow.locator('.shap-label .mono');
      await expect(input).toHaveText(row.value.toFixed(4));
      expect(Number(await input.innerText())).toBe(row.value === 0 ? 0 : row.value);
      const effect = await chartRow.locator('.shap-val').innerText();
      expect(effect).toMatch(/^[+-]?\d+\.\d+ pp$/);
      const points = Number(effect.slice(0, -3));
      expect(Math.sign(points)).toBe(Math.sign(row.shap_value) || 0);
      expect(Math.abs(points - row.shap_value * 100)).toBeLessThanOrEqual(1e-12);
    }
    const original = page.viewportSize()!;
    for (const viewport of [{ width: 390, height: 844 }, original]) {
      await page.setViewportSize(viewport);
      expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
      expect(await panel.locator('.shap-val').evaluateAll(nodes =>
        nodes.every(el => {
          const label = el.getBoundingClientRect();
          const bar = el.closest('.shap-row')!.querySelector('.shap-track')!.getBoundingClientRect();
          return label.width <= el.parentElement!.clientWidth && bar.right <= label.left;
        }))).toBe(true);
    }
  });

  await test.step('the printed summary identifies this exact saved calculation', async () => {
    const opened = page.context().waitForEvent('page');
    await page.getByRole('button', { name: 'Print summary', exact: true }).click();
    const preview = await opened;
    try {
      await expect(preview.locator('h1')).toHaveText(projectName);
      await expect(preview.locator('.record')).toContainText(`Saved evaluation #${evalId}`);
      const bytes = await preview.pdf({
        path: test.info().outputPath('saved-summary.pdf'),
        format: 'A4', printBackground: true,
        margin: { top: '12mm', bottom: '12mm', left: '12mm', right: '12mm' },
      });
      const printed = pdfText(bytes).replace(/\s+/gu, ' ');
      expect(printed).toContain(`Saved evaluation #${evalId}`);
      expect(printed).toContain('Download saved PDF');
      expect(printed).not.toContain('Unsaved calculation');
      expect(printed).toContain(projectName);
      expect(printed).toContain('12,345.6789');
      expect(printed).toContain('0.25 t/yr');
      expect(printed).toContain('7.875 / 10');
      const score = printed.match(/([\d.]+)\s*\/ 100 · ESG SCORE/i);
      expect(Number(score?.[1])).toBe(body.total_score);
      const percentage = printed.match(/ESG score ·\s*([\d.]+)% success probability \(unvalidated model estimate\)/i);
      expect(Number(percentage?.[1])).toBe(body.success_probability);
      expect(printed).toContain(body.calculation_provenance.methodology.id);
      expect(printed).toContain(body.calculation_provenance.location.benchmark_country);
      expect(printed).toContain(model.identity);
      expect(printed).toContain('administrative proxy');
    } finally {
      await preview.close();
    }
  });

  // Give a second request every chance to appear, then count.
  await page.waitForTimeout(1500);
  expect(saveRequests).toHaveLength(1);

  // Exactly one new row in the whole table, and it is this id, owned by A.
  const allAfter = await getHistoryIds(baseURL!, adminToken);
  expect(allAfter.filter((id) => !allBefore.includes(id))).toEqual([evalId]);
  const mine = await getHistory(baseURL!, tokenA);
  expect(mine.map((r) => r.id)).toEqual([evalId]);
  expect(mine[0].name).toBe(projectName);
  expect(mine[0]).toMatchObject({ budget: 12345.6789, co2_reduction: 0.25, social_impact: 7.875 });

  // History lists exactly one row.
  await page.goto('/history');
  await expect(page.locator('.hist-item')).toHaveCount(1);
  expect(refusedAssets).toEqual([]);

  await signOutUI(page);
  await signInUI(page, username, SPECIALIST_PASSWORD, '/history');

  // The single row opens the saved record by its id.
  await expect(page.locator('.hist-item')).toHaveCount(1);
  await expect(page.locator('.hist-item')).toContainText(`Evaluation #${evalId}`);
  await expect(page.locator('.hist-item')).toContainText('$12,345.6789');
  const scoreCell = page.locator('.hist-item [data-label="ESG score"]');
  await expect(scoreCell).toHaveText(/^\d+(?:\.\d+)?$/);
  expect(Number(await scoreCell.textContent())).toBe(body.total_score);
  await expect(page.locator('.hist-estimate')).toHaveText(body.success_probability + '%');
  const csv = await test.step('the specialist downloads the full CSV after signing in again', async () => {
    await expect(page.getByRole('button', { name: 'Export CSV (all)', exact: true }))
      .toHaveAccessibleDescription(/Success Probability.*unvalidated.*0–100/);
    const records = readCsv(await downloadCsv(page));
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ ID: String(evalId), Name: projectName });
    return records[0];
  });
  await page.locator('.hist-item').click();
  await page.waitForURL((u) => u.pathname === '/evaluate' && u.searchParams.get('snapshot') === String(evalId));
  const card = page.getByRole('region', { name: 'Saved evaluation' });
  await expect(card.getByRole('heading', { level: 3, name: `Saved evaluation #${evalId}`, exact: true })).toBeVisible();
  await expect(card.getByRole('heading', { level: 2 })).toHaveText(projectName);
  await expect(card.getByRole('alert')).toHaveCount(0);

  // The card reads the stored evidence, not current model/reference settings.
  const detail = await getRecord(baseURL!, (await sessionToken(page))!, evalId);
  expect(detail.status).toBe(200);
  expect(detail.body).toMatchObject({ budget: 12345.6789, co2_reduction: 0.25, social_impact: 7.875 });
  const values = card.locator('.ev-snapshot-grid .v');
  for (const value of ['$12,345.6789', '0.25', '7.875']) {
    expect(await values.allTextContents()).toContain(value);
  }
  await test.step('the saved percentage and each numeric CSV field match the persisted record', async () => {
    expect(detail.body.success_probability).toBe(body.success_probability);
    const percent = (await values.allTextContents()).filter(v => /^[\d.]+%$/.test(v));
    expect(percent).toHaveLength(1);
    expect(Number(percent[0].slice(0, -1))).toBe(body.success_probability);
    const fields = {
      Budget: 'budget', 'CO2 Reduction': 'co2_reduction', 'Social Impact': 'social_impact',
      'Duration (months)': 'duration_months', 'ESG Score': 'total_score', Environment: 'environment_score',
      Social: 'social_score', Economic: 'economic_score', 'Success Probability': 'success_probability',
    };
    for (const [heading, key] of Object.entries(fields)) {
      expect(csv[heading], heading).toMatch(/\S/);
      expect(Number.isFinite(detail.body[key]), key).toBe(true);
      expect(Number(csv[heading]), heading).toBe(detail.body[key]);
    }
    expect(csv['Risk Level']).toBe(detail.body.risk_level);
    expect(csv.Region).toBe(detail.body.region);
  });
  const provenance = detail.body.calculation_provenance;
  expect(provenance.schema_version).toBe(1);
  const evidence = card.getByRole('region', { name: 'Calculation provenance' });
  await expect(evidence).toContainText(provenance.methodology.id);
  await expect(evidence).toContainText(String(provenance.inputs.find((i: any) => i.name === 'budget').value));
  await expect(evidence).toContainText(provenance.location.benchmark_country);
  expect(provenance.model).toEqual(model);
  await expect(evidence).toContainText(model.identity);

  await test.step('the saved PDF names the same model after a fresh login', async () => {
    const ready = page.waitForEvent('download');
    await card.getByRole('button', { name: 'Download saved PDF', exact: true }).click();
    const download = await ready;
    expect(await download.failure()).toBeNull();
    expect(download.suggestedFilename()).toBe(`SORA_Evaluation_${evalId}.pdf`);
    const stream = await download.createReadStream();
    expect(stream).not.toBeNull();
    const chunks: Buffer[] = [];
    for await (const chunk of stream!) chunks.push(Buffer.from(chunk));
    const text = pdfText(Buffer.concat(chunks));
    expect(text).toContain(`Evaluation ID: ${evalId}`);
    expect(text).toContain(model.identity);
    expect(text).toContain('Budget (USD): 12345.6789');
    expect(text).toContain('CO2 reduction (t/year): 0.25');
    expect(text).toContain('Social impact: 7.875');
    const pdfPercentage = text.match(/Success probability \(%\):\s*([\d.]+)(?=\s|$)/);
    expect(Number(pdfPercentage?.[1])).toBe(body.success_probability);
    expect(text).toContain('unvalidated');
    expect(saveRequests).toHaveLength(1);
  });
  expect(refusedAssets).toEqual([]);
});
