import {
  test, expect, API, apiHeaders, getAdminToken, createSpecialist, uniqueName,
  SPECIALIST_PASSWORD, signInUI, sessionToken, pdfText,
} from './helpers';

test('country references match both saved snapshots on desktop, mobile and in the PDF', async ({page, baseURL}) => {
  const owner = uniqueName('ref');
  await createSpecialist(baseURL!, await getAdminToken(baseURL!), owner);
  await signInUI(page, owner, SPECIALIST_PASSWORD, '/history');
  const token = (await sessionToken(page))!;

  const originalName = 'Солнечная электростанция промышленной площадки, очередь А-117';
  const variantName = 'Солнечная электростанция промышленной площадки, очередь Б-218';
  const save = async (name: string, region: string, original?: number) => {
    const response = await page.request.post(API + '/evaluate?save=true' + (original ? '&variant_of=' + original : ''), {
      headers: apiHeaders(token, true),
      data: {name, region, budget: 250000, co2_reduction: 210,
        social_impact: 8, duration_months: original ? 49 : 24, category: 'Solar Energy'},
    });
    expect(response.status()).toBe(201);
    const saved = await response.json();
    const recorded = (key: string) => {
      const entries = saved.calculation_provenance.calculation_values.filter(
        (entry: {name: string}) => entry.name === key,
      );
      expect(entries).toHaveLength(1);
      return entries[0];
    };
    const factors = recorded('regional_factors').value;
    expect(Object.keys(factors).sort()).toEqual(['eco_mult', 'env_mult', 'soc_mult']);
    const duration = recorded('duration_factor').value;
    expect(duration).toBe(original ? 0.9 : 1);
    const item = recorded('co2_per_capita');
    expect(typeof item?.value).toBe('number');
    expect(item.unit).toBe('tCO2e/person/year');
    expect(saved.calculation_provenance.location.benchmark_country).toBe(region);
    return {id: saved.evaluation_id, duration, co2: [item.value, item.unit].join(' ')};
  };
  const original = await save(originalName, 'Germany');
  const variant = await save(variantName, 'France', original.id);
  expect(variant.co2).not.toBe(original.co2);
  const durationCheck = `Duration multiplier changed from ${original.duration} to ${variant.duration}.`;
  await page.goto('/compare/saved/' + variant.id);
  const link = page.getByRole('link', {name: 'Review reference changes'});
  const table = page.getByRole('table', {name: 'Reference changes'});
  const row = table.getByRole('row', {name: /CO₂ per capita · Value/});
  const download = page.getByRole('button', {name: 'Download comparison PDF', exact: true});
  const readBrief = async () => {
    const downloaded = page.waitForEvent('download');
    await download.click();
    const stream = await (await downloaded).createReadStream();
    const chunks: Buffer[] = [];
    for await (const chunk of stream!) chunks.push(Buffer.from(chunk));
    return pdfText(Buffer.concat(chunks)).replace(/\s+/gu, ' ');
  };

  for (const viewport of [{width: 1280, height: 900}, {width: 390, height: 844}]) {
    await page.setViewportSize(viewport);
    for (const [name, id] of [[originalName, original.id], [variantName, variant.id]] as const) {
      const record = page.getByRole('link', {name, exact: true});
      await expect(record).toBeVisible();
      await expect(record).toHaveAttribute('href', '/evaluate?snapshot=' + id);
    }
    await expect(page.getByText(durationCheck, {exact: true})).toBeVisible();
    await link.click();
    await expect(row).toBeInViewport();
    await expect(table.getByRole('row', {name: /Benchmark country/}).getByRole('cell')).toHaveText(['Germany', 'France']);
    await expect(row.getByRole('cell')).toHaveText([original.co2, variant.co2]);
    expect(await table.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await test.step(`reference PDF at ${viewport.width}px`, async () => {
      expect(page.viewportSize()).toEqual(viewport);
      const text = await readBrief();
      expect(text).toContain(originalName);
      expect(text).toContain(variantName);
      expect(text).toContain('Benchmark country Germany France');
      expect(text).toContain('Duration 24 months 49 months');
      expect(text).toContain(durationCheck);
      expect(text).toContain(['CO₂ per capita · Value', original.co2, variant.co2].join(' '));
      expect(text).toContain('These differences alone do not establish why a score changed.');
    });
  }

  // A second writer updates the stored conclusion while this tab still shows no note.
  const path = API + '/history/' + variant.id + '/comparison';
  const revised = 'Сверить период справочных данных';
  const write = await page.request.put(path + '-note', {
    headers: apiHeaders(token, true), data: {note: revised, previous_note: null},
  });
  expect(write.status()).toBe(200);
  let downloads = 0;
  page.on('download', () => { downloads += 1; });
  const refused = page.waitForResponse(r => new URL(r.url()).pathname === path + '.pdf');
  await download.click();
  expect((await refused).status()).toBe(409);
  await expect(page.getByRole('alert')).toContainText('Reload the comparison');
  await expect(download).toBeDisabled();
  expect(downloads).toBe(0);
  await page.getByRole('button', {name: 'Reload comparison', exact: true}).click();
  await expect(page.getByLabel('Specialist conclusion', {exact: true})).toHaveValue(revised);
  expect(await readBrief()).toContain(revised);
  expect(downloads).toBe(1);

  await test.step('review two conflicting writes from a second tab without losing or publishing the draft', async () => {
    const other = await page.context().newPage();
    try {
      await other.addInitScript(value => sessionStorage.setItem('sora.token', value), token);
      await other.goto('/compare/saved/' + variant.id);
      const note = page.getByLabel('Specialist conclusion', {exact: true});
      const theirs = other.getByLabel('Specialist conclusion', {exact: true});
      await expect(theirs).toHaveValue(revised);
      const draft = 'Черновик для обсуждения';
      await note.fill(draft);
      const current = page.url();
      let prompt = "";
      page.once('dialog', async dialog => {
        prompt = dialog.type();
        await dialog.dismiss();
      });
      await page.getByRole('link', {name: originalName, exact: true}).click();
      expect(prompt).toBe('confirm');
      expect(page.url()).toBe(current);
      await expect(note).toHaveValue(draft);
      const versions = ['Сверить источники по регионам', 'Проверить период и единицы CO₂'];
      const writes: string[] = [];
      page.on('request', r => {
        if (r.method() === 'PUT' && new URL(r.url()).pathname === path + '-note') {
          writes.push(r.postDataJSON().previous_note);
        }
      });
      const saveNote = async (target: typeof page, status: number) => {
        const response = target.waitForResponse(r => r.request().method() === 'PUT'
          && new URL(r.url()).pathname === path + '-note');
        await target.getByRole('button', {name: 'Save conclusion', exact: true}).click();
        expect((await response).status()).toBe(status);
      };
      for (const [index, version] of versions.entries()) {
        await theirs.fill(version);
        await saveNote(other, 200);
        await expect(other.getByText('Conclusion saved.', {exact: true})).toBeVisible();
        await saveNote(page, 409);
        await expect(download).toBeDisabled();
        await page.getByRole('button', {name: 'Review saved conclusion'}).click();
        const panel = page.getByRole('region', {name: 'Saved conclusion from server'});
        await expect(panel).toContainText(version);
        expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
        await expect(note).toHaveValue(draft);
        await expect(download).toBeDisabled();
        await panel.getByRole('button', {name: index === 0 ? 'Keep my draft' : 'Use saved conclusion'}).click();
        await expect(note).toHaveValue(index === 0 ? draft : version);
        if (index === 0) await expect(download).toBeDisabled();
      }
      expect(downloads).toBe(1);
      await expect(download).toBeEnabled();
      const resolved = await readBrief();
      expect(resolved).toContain(versions[1]);
      expect(resolved).not.toContain(draft);
      expect(writes).toEqual([revised, versions[0]]);
      expect(downloads).toBe(2);
    } finally {
      await other.close();
    }
  });

  await test.step('a missing negation must never become an affirmative decision in a PDF', async () => {
    const editor = page.getByLabel('Specialist conclusion', {exact: true});
    const saveButton = page.getByRole('button', {name: 'Save conclusion', exact: true});
    const unsafe = '❌ Согласовать проект';
    await editor.fill(unsafe);
    await saveButton.click();
    await expect(page.getByText('Conclusion saved.', {exact: true})).toBeVisible();
    const blocked = page.waitForResponse(r => new URL(r.url()).pathname === path + '.pdf');
    await download.click();
    expect((await blocked).status()).toBe(422);
    await expect(page.getByRole('alert')).toContainText(/font cannot display.*saved conclusion.*Replace.*save/);
    await expect(editor).toHaveValue(unsafe);
    expect(downloads).toBe(2);

    const words = 'Не согласовывать. Проверить CO₂ ≥ 5 т/год.';
    await editor.fill(words);
    await saveButton.click();
    await expect(page.getByText('Conclusion saved.', {exact: true})).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);
    await test.step('a cut-off report with the right revision must not start a download', async () => {
      // Remove only the trailer from one real response. Preserve the revision
      // so refusing a stale conclusion cannot accidentally satisfy this check.
      const pdf = (url: URL) => url.pathname === path + '.pdf';
      let cutLength = 0;
      await page.route(pdf, async route => {
        const response = await route.fetch({ maxRedirects: 0 });
        expect(response.status()).toBe(200);
        const revision = response.headers()['x-sora-comparison-revision'];
        expect(revision).toMatch(/^[a-f0-9]{64}$/);
        expect(revision).toBe(route.request().headers()['x-sora-comparison-revision']);
        const body = await response.body();
        expect(body.subarray(0, 5).toString()).toBe('%PDF-');
        cutLength = body.lastIndexOf('startxref');
        expect(cutLength).toBeGreaterThan(5);
        await route.fulfill({
          status: 200, contentType: 'application/pdf', body: body.subarray(0, cutLength),
          headers: { 'X-Sora-Comparison-Revision': revision, 'Cache-Control': 'no-store' },
        });
      }, { times: 1 });
      const received = page.waitForResponse(r => pdf(new URL(r.url())));
      await download.click();
      const cut = await received;
      expect(cut.status()).toBe(200);
      // Chromium may omit the body from DevTools when fetch consumes it as a Blob.
      expect(cut.headers()['content-length']).toBe(String(cutLength));
      expect(cut.headers()['x-sora-comparison-revision']).toBe(cut.request().headers()['x-sora-comparison-revision']);
      await expect(page.getByRole('alert')).toContainText('Could not download the saved report');
      await expect(download).toBeEnabled();
      await expect(editor).toHaveValue(words);
      expect(downloads).toBe(2);
    });

    expect(await readBrief()).toContain(words);
    await expect(page.getByRole('alert')).toHaveCount(0);
    expect(downloads).toBe(3);
  });

  await test.step('a damaged comparison must not expose a decision or editor', async () => {
    await page.route(url => url.pathname === path, async route => {
      const response = await route.fetch({ maxRedirects: 0 });
      expect(response.status()).toBe(200);
      const pair = await response.json();
      expect(pair.original.id).toBe(original.id);
      expect(pair.variant.id).toBe(variant.id);
      expect(pair.evidence.scores.length).toBeGreaterThan(0);
      delete pair.evidence.scores;
      await route.fulfill({ json: pair, headers: { 'Cache-Control': 'no-store' } });
    }, { times: 1 });
    await page.reload();
    await expect(page.getByRole('alert')).toHaveText('Saved comparison unavailable.');
    await expect(page.getByRole('region', {name: 'Decision summary'})).toHaveCount(0);
    await expect(page.getByLabel('Specialist conclusion', {exact: true})).toHaveCount(0);
    await expect(page.getByText(originalName, {exact: true})).toHaveCount(0);
    await expect(download).toHaveCount(0);
    expect(downloads).toBe(3);
  });
});
