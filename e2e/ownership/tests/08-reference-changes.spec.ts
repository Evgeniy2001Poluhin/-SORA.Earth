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
        social_impact: 8, duration_months: 24, category: 'Solar Energy'},
    });
    expect(response.status()).toBe(201);
    const saved = await response.json();
    const item = saved.calculation_provenance.calculation_values.find(
      (entry: {name: string}) => entry.name === 'co2_per_capita',
    );
    expect(typeof item?.value).toBe('number');
    expect(item.unit).toBe('tCO2e/person/year');
    expect(saved.calculation_provenance.location.benchmark_country).toBe(region);
    return {id: saved.evaluation_id, co2: [item.value, item.unit].join(' ')};
  };
  const original = await save(originalName, 'Germany');
  const variant = await save(variantName, 'France', original.id);
  expect(variant.co2).not.toBe(original.co2);
  await page.goto('/compare/saved/' + variant.id);
  const link = page.getByRole('link', {name: 'Review reference changes'});
  const table = page.getByRole('table', {name: 'Reference changes'});
  const row = table.getByRole('row', {name: /CO₂ per capita · Value/});
  for (const viewport of [{width: 1280, height: 900}, {width: 390, height: 844}]) {
    await page.setViewportSize(viewport);
    for (const [name, id] of [[originalName, original.id], [variantName, variant.id]] as const) {
      const record = page.getByRole('link', {name, exact: true});
      await expect(record).toBeVisible();
      await expect(record).toHaveAttribute('href', '/evaluate?snapshot=' + id);
    }
    await link.click();
    await expect(row).toBeInViewport();
    await expect(table.getByRole('row', {name: /Benchmark country/}).getByRole('cell')).toHaveText(['Germany', 'France']);
    await expect(row.getByRole('cell')).toHaveText([original.co2, variant.co2]);
    expect(await table.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  }

  const download = page.getByRole('button', {name: 'Download comparison PDF', exact: true});
  const readBrief = async () => {
    const downloaded = page.waitForEvent('download');
    await download.click();
    const stream = await (await downloaded).createReadStream();
    const chunks: Buffer[] = [];
    for await (const chunk of stream!) chunks.push(Buffer.from(chunk));
    return pdfText(Buffer.concat(chunks)).replace(/\s+/gu, ' ');
  };
  const text = await readBrief();
  expect(text).toContain(originalName);
  expect(text).toContain(variantName);
  expect(text).toContain('Benchmark country Germany France');
  expect(text).toContain(['CO₂ per capita · Value', original.co2, variant.co2].join(' '));
  expect(text).toContain('These differences alone do not establish why a score changed.');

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
});
