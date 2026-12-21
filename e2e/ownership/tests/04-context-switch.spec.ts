import type { Request } from '@playwright/test';
import {
  test, expect,
  getAdminToken, createSpecialist, uniqueName, SPECIALIST_PASSWORD, signInUI, signOutUI,
  saveThroughUI, projectNameInput, isCalculateRequest, isSaveRequest, getHistoryIds, sessionToken,
} from './helpers';

/**
 * Scenario 4: signing out ends A's What-If sweep, and after switching to B
 * none of A's form values, results or history are on screen.
 */
test('context switch: sign-out stops A\'s sweep; B sees none of A\'s form, result or history', async ({ page, baseURL }) => {
  const adminToken = await getAdminToken(baseURL!);
  const userA = uniqueName('spec_a');
  const userB = uniqueName('spec_b');
  await createSpecialist(baseURL!, adminToken, userA);
  await createSpecialist(baseURL!, adminToken, userB);

  await signInUI(page, userA, SPECIALIST_PASSWORD, '/history');
  const nameA = `SpecialistA-Unique-${Date.now()}`;
  const [saved] = await Promise.all([
    page.waitForResponse(response => isSaveRequest(response.request())),
    saveThroughUI(page, nameA),
  ]);
  const assessment = await saved.json();
  await expect(page.locator('.ev-result h2')).toHaveText(nameA);

  await test.step('the simulation matches the response and leaves one saved assessment', async () => {
    await page.getByRole('button', { name: 'Monte Carlo', exact: true }).click();
    const [response] = await Promise.all([
      page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/v1/evaluate/monte-carlo'),
      page.getByRole('button', { name: 'Run 100', exact: true }).click(),
    ]);
    expect(response.status()).toBe(200);
    const run = await response.json();
    expect(response.request().postDataJSON()).toEqual({ ...saved.request().postDataJSON(), n: 100 });
    expect(run).toMatchObject({ requested: 100, n: 100, failed: 0 });
    expect(run.min).toBeGreaterThanOrEqual(0);
    expect(run.max).toBeLessThanOrEqual(100);
    expect(run.mean).toBeGreaterThanOrEqual(run.min);
    expect(run.mean).toBeLessThanOrEqual(run.max);
    await expect(page.locator('.mc-stats .val')).toHaveText([
      '100', run.mean.toFixed(1), run.stdev.toFixed(2), run.p10.toFixed(1), run.p50.toFixed(1), run.p90.toFixed(1),
    ]);
    await expect(page.getByText('How the score moves when inputs are perturbed, not a forecast interval.')).toBeVisible();
    await expect(page.getByText(/Synthetic demo distribution/)).toHaveCount(0);
    await test.step('histogram labels account for every returned simulation', async () => {
      const bars = page.getByRole('group', { name: 'Simulations by ESG score' }).getByRole('img');
      const labels = await bars.evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-label')));
      const nonzero = labels.filter(label => !label?.endsWith('· 0 simulations'));
      const counts = nonzero.map(label => Number(label?.match(/· (\d+) simulations?$/)?.[1]));
      expect(counts).toEqual(run.histogram.counts.filter((count: number) => count > 0));
      expect(counts.reduce((sum, count) => sum + count, 0)).toEqual(run.n);
      expect(nonzero[0]).toContain(run.min.toFixed(2));
      expect(nonzero.at(-1)).toContain(run.max.toFixed(2));
      await expect(page.locator('.mc-bar.in').first()).toBeVisible();
    });
    expect(await getHistoryIds(baseURL!, (await sessionToken(page))!)).toEqual([assessment.evaluation_id]);
  });

  await test.step('larger simulation sizes use the saved inputs and leave history unchanged', async () => {
    const initial = saved.request().postDataJSON();
    for (const n of [500, 1000, 2000]) {
      await test.step(`Run ${n} and compare the distribution with the server`, async () => {
        const [response] = await Promise.all([
          page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/v1/evaluate/monte-carlo'),
          page.getByRole('button', { name: 'Run ' + n, exact: true }).click(),
        ]);
        expect(response.request().postDataJSON()).toEqual({ ...initial, n });
        expect(response.status()).toBe(200);
        const run = await response.json();
        expect(run).toMatchObject({ requested: n, n, failed: 0 });
        expect(run.histogram.counts.reduce((sum: number, count: number) => sum + count, 0)).toBe(n);
        await expect(page.locator('.mc-stats .val')).toHaveText([
          String(n), run.mean.toFixed(1), run.stdev.toFixed(2), run.p10.toFixed(1), run.p50.toFixed(1), run.p90.toFixed(1),
        ]);
      });
    }
    expect(await getHistoryIds(baseURL!, (await sessionToken(page))!)).toEqual([assessment.evaluation_id]);
  });

  await test.step('the country ranking matches the returned scores without saving another evaluation', async () => {
    const [response] = await Promise.all([
      page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/v1/evaluate/ranking'),
      page.getByRole('button', { name: 'Country Ranking', exact: true }).click(),
    ]);
    expect(response.status()).toBe(200);
    const { count, ranking } = await response.json();
    expect(count).toBeGreaterThan(0);
    expect(ranking).toHaveLength(count);
    await test.step('all supported countries occur once and the original country matches the saved project', async () => {
      const catalogue = await page.request.get('/api/v1/countries');
      expect(catalogue.status()).toBe(200);
      const names = Object.keys(await catalogue.json()).sort();
      expect(ranking.map((r: { country: string }) => r.country).sort()).toEqual(names);
      const original = saved.request().postDataJSON().country;
      expect(names).toContain(original);
      expect(ranking.find((r: { country: string }) => r.country === original)).toMatchObject({
        total_score: assessment.total_score,
        environment_score: assessment.environment_score,
        social_score: assessment.social_score,
        economic_score: assessment.economic_score,
        risk_level: assessment.risk_level,
        success_probability: assessment.success_probability,
      });
    });
    const ranked = ranking.filter((r: { error?: string }) => r.error == null);
    expect(ranked.length).toBeGreaterThan(0);
    let previous = 100;
    for (const row of ranked) {
      expect(row.total_score).toBeGreaterThanOrEqual(0);
      expect(row.total_score).toBeLessThanOrEqual(previous);
      previous = row.total_score;
    }
    await expect(page.locator('.cr-summary')).toContainText(`${ranked.length} of ${count} countries scored.`);
    const visible = ranked.slice(0, 15);
    await expect(page.locator('.cr-row .cr-name')).toHaveText(visible.map((r: { country: string }) => r.country));
    const scores = await page.locator('.cr-row .cr-score').allTextContents();
    expect(scores.every(text => /^\d+(?:\.\d+)?$/.test(text))).toBe(true);
    expect(scores.map(Number)).toEqual(visible.map((r: { total_score: number }) => r.total_score));
    expect(await getHistoryIds(baseURL!, (await sessionToken(page))!)).toEqual([assessment.evaluation_id]);
  });

  // What-If is a tab of the result card (WhatIf.tsx), not a page of its own.
  const voteCard = page.getByRole('region', { name: 'RandomForest tree vote' });
  await test.step('all four effects agree with the saved baseline and the returned scenario scores', async () => {
    const [response, voteResponse] = await Promise.all([
      page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/v1/what-if'),
      page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/v1/predict/uncertainty'),
      page.getByRole('button', { name: 'What-If', exact: true }).click(),
    ]);
    await expect(page.getByRole('heading', { level: 2, name: 'What-If Sensitivity' })).toBeVisible();
    expect(response.status()).toBe(200);
    await test.step('tree votes belong to the saved inputs and model and show their own mean', async () => {
      expect(voteResponse.status()).toBe(200);
      const project = saved.request().postDataJSON();
      expect(voteResponse.request().postDataJSON()).toEqual({
        budget: project.budget_usd,
        co2_reduction: project.co2_reduction_tons_per_year,
        social_impact: project.social_impact_score,
        duration_months: project.project_duration_months,
      });
      const vote = await voteResponse.json();
      expect(vote.model_identity).toBe(assessment.model_identity);
      expect(vote.probability).toBe(assessment.success_probability);
      const { votes_for: votes, n_trees: count, std } = vote.tree_distribution;
      await expect(voteCard).toContainText(assessment.model_identity);
      await expect(voteCard).toContainText(`${votes} of ${count} trees vote positive (score ≥ 50%)`);
      const agreement = std < 0.1 ? 'HIGH' : std < 0.2 ? 'MEDIUM' : 'LOW';
      await expect(voteCard).toContainText(agreement + ' TREE AGREEMENT');
      await expect(voteCard).toContainText('Agreement among trees does not establish project success.');
      const mean = vote.prediction.mean;
      expect(mean).toBeGreaterThanOrEqual(0);
      expect(mean).toBeLessThanOrEqual(1);
      const displayed = voteCard.getByText(/^[<>]?[\d.]+%$/);
      await expect(displayed).toBeVisible();
      if (mean > 0 && mean < 0.0001) await expect(displayed).toHaveText('<0.01%');
      else if (mean > 0.9999 && mean < 1) await expect(displayed).toHaveText('>99.99%');
      else {
        const number = Number((await displayed.innerText()).slice(0, -1));
        expect(number).toBe(Number((mean * 100).toFixed(2)));
      }
    });
    const { base, variations } = await response.json();
    expect(base.total_score).toBe(assessment.total_score);
    const rows = page.locator('.wi-row');
    await expect(rows).toHaveCount(4);
    for (const [key, label] of Object.entries({
      budget: 'Budget', co2_reduction: 'CO2', social_impact: 'Social', duration_months: 'Duration',
    })) {
      const scenario = variations[key];
      const delta = scenario.new_score - assessment.total_score;
      expect(scenario.score_change).toBeCloseTo(delta, 8);
      const row = rows.filter({ has: page.locator('.wi-lbl', { hasText: label }) });
      await expect(row.locator('.wi-val')).toHaveText((delta >= 0 ? '+' : '') + delta.toFixed(2));
    }
  });

  await test.step('all twelve annual CO2 points match unsaved responses for the same project', async () => {
    const points: Request[] = [];
    const capture = (req: Request) => {
      if (req.method() === 'POST' && new URL(req.url()).pathname === '/api/v1/evaluate') points.push(req);
    };
    const project = saved.request().postDataJSON();
    await page.getByRole('button', { name: 'CO2 (t/yr)', exact: true }).click();
    page.on('request', capture);
    try {
      await page.getByRole('button', { name: 'Run sweep', exact: true }).click();
      await page.getByText('View 12 values', { exact: true }).click();
      const table = page.getByRole('table', { name: 'Sweep results' });
      await expect(table.getByRole('columnheader').first()).toHaveText('CO2 (t/yr)');
      const rows = table.locator('tbody tr');
      await expect(rows).toHaveCount(12);
      expect(points).toHaveLength(12);
      for (const [i, request] of points.entries()) {
        const input = 50 + 750 * i / 11;
        expect(isCalculateRequest(request)).toBe(true);
        expect(request.postDataJSON()).toEqual({ ...project, co2_reduction_tons_per_year: input });
        const response = await request.response();
        expect(response?.status()).toBe(200);
        const point = await response!.json();
        expect(point.saved).toBe(false);
        expect(point.evaluation_id).toBeNull();
        expect(point.model_identity).toBe(assessment.model_identity);
        expect(point.total_score).toBeGreaterThanOrEqual(0);
        expect(point.total_score).toBeLessThanOrEqual(100);
        const row = rows.nth(i);
        await expect(row.getByRole('rowheader')).toHaveText(Number(input.toFixed(2)) + ' t/yr');
        await expect(row.getByRole('cell')).toHaveText(String(point.total_score));
      }
      const ticks = page.locator('.wi-sweep .recharts-xAxis-tick-labels .recharts-cartesian-axis-tick-value');
      await expect(ticks.first()).toHaveText('50 t/yr');
      await expect(ticks.last()).toHaveText('800 t/yr');
      expect(await getHistoryIds(baseURL!, (await sessionToken(page))!)).toEqual([assessment.evaluation_id]);
      expect(points).toHaveLength(12);
    } finally {
      page.off('request', capture);
    }
    await page.getByRole('button', { name: 'Budget (USD)', exact: true }).click();
    await expect(page.locator('.wi-sweep')).toHaveCount(0);
  });

  let heldAndAborted = 0;
  // Each sweep point is a real POST /evaluate, held 1.5 s on its way out so
  // the twelve-point sweep is still running when A signs out. Nothing is
  // mocked. A point the page aborts while it is held cannot be continued;
  // that is the expected outcome for it, not an error of the test.
  // Playwright removes function matchers by identity. User B must not
  // inherit the delay imposed on A's sweep.
  const sweepUrl = (url: URL) => url.pathname === '/api/v1/evaluate' && !url.searchParams.has('save');
  await page.route(sweepUrl, async (route) => {
    await new Promise((r) => setTimeout(r, 1500));
    try {
      await route.continue();
    } catch {
      heldAndAborted += 1;
    }
  });

  let signedOut = false;
  let sweepSentBefore = 0;
  const sweepAfter: string[] = [];
  const authorizedAfter: string[] = [];
  const failedAfter: string[] = [];
  page.on('requestfailed', (req) => { if (signedOut && isCalculateRequest(req)) failedAfter.push(req.url()); });
  page.on('request', (req) => {
    if (!signedOut) {
      if (isCalculateRequest(req)) sweepSentBefore += 1;
      return;
    }
    if (isCalculateRequest(req)) sweepAfter.push(req.url());
    if (req.headers()['authorization'] !== undefined) authorizedAfter.push(req.url());
  });

  const firstPoint = page.waitForResponse((r) => isCalculateRequest(r.request()));
  await page.getByRole('button', { name: 'Run sweep', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Sweeping…', exact: true })).toBeVisible();
  expect((await firstPoint).status()).toBe(200);
  // The second point is out and held: the loop cannot send a third until it
  // returns, so everything observed from here on was sent after sign-out.
  await expect.poll(() => sweepSentBefore).toBe(2);

  signedOut = true;
  await signOutUI(page);
  expect(sweepSentBefore).toBe(2); // two of twelve points: cut short, not finished

  // Long enough for several more held sweep points, had the loop gone on.
  await page.waitForTimeout(3000);
  expect(sweepAfter).toEqual([]);
  expect(authorizedAfter).toEqual([]);
  // The held second point was aborted by the sign-out, not answered.
  expect(failedAfter).toHaveLength(1);
  expect(heldAndAborted).toBeLessThanOrEqual(1);
  await page.unroute(sweepUrl);

  // The anonymous page that remains holds nothing of A's.
  expect(page.url()).toMatch(/\/evaluate$/);
  await expect(projectNameInput(page)).toHaveValue('Solar Farm');
  await expect(page.locator('.ev-empty h4')).toHaveText('No evaluation yet');
  await expect(page.getByText(nameA)).toHaveCount(0);
  await expect(voteCard).toHaveCount(0);

  // B: history, form and result card carry nothing of A's.
  await signInUI(page, userB, SPECIALIST_PASSWORD, '/history');
  const tokenB = (await sessionToken(page))!;
  await expect(page.locator('.cr-empty')).toHaveText('No evaluations match the current filters.');
  await expect(page.locator('.hist-item')).toHaveCount(0);
  await expect(page.getByText(nameA)).toHaveCount(0);
  expect(await getHistoryIds(baseURL!, tokenB)).toEqual([]);

  await page.getByRole('navigation').getByRole('link', { name: 'Evaluate', exact: true }).click();
  await page.waitForURL((u) => u.pathname === '/evaluate');
  await expect(projectNameInput(page)).toHaveValue('Solar Farm');
  await expect(page.locator('.ev-empty h4')).toHaveText('No evaluation yet');
  await expect(page.getByRole('button', { name: 'What-If', exact: true })).toHaveCount(0);
  await expect(page.locator('.ev-save-ok')).toHaveCount(0);
  await expect(voteCard).toHaveCount(0);
  await expect(page.getByText(nameA)).toHaveCount(0);
});
