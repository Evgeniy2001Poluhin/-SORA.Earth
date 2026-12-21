import {
  test, expect,
  getAdminToken, createSpecialist, uniqueName, SPECIALIST_PASSWORD, signInUI,
  fillEvaluationForm, projectNameInput, saveButton, isSaveRequest, getHistoryIds, sessionToken, SAVE_URL,
} from './helpers';

/**
 * Scenario 6: a 503 on save says "Save not confirmed", keeps the session and
 * is not retried; once the service answers again, the save succeeds.
 */
test('error handling: a 503 on save is reported, keeps the session and is not retried', async ({ page, baseURL }) => {
  const adminToken = await getAdminToken(baseURL!);
  const userA = uniqueName('spec_a');
  await createSpecialist(baseURL!, adminToken, userA);

  await page.clock.install();
  await signInUI(page, userA, SPECIALIST_PASSWORD, '/history');
  const tokenA = (await sessionToken(page))!;
  await page.goto('/evaluate');
  await fillEvaluationForm(page, 'Error Handling Test');

  const saveRequests: string[] = [];
  page.on('request', (req) => { if (isSaveRequest(req)) saveRequests.push(req.url()); });

  const retryAfterSeconds = 5;
  // Route and wait registered before the click.
  await page.route(SAVE_URL, (route) => route.fulfill({
    status: 503,
    contentType: 'application/json',
    headers: { 'Retry-After': String(retryAfterSeconds) },
    body: JSON.stringify({ detail: 'The evaluation could not be saved' }),
  }));
  const failed = page.waitForResponse((r) => isSaveRequest(r.request()));
  await saveButton(page).click();
  expect((await failed).status()).toBe(503);

  await expect(page.locator('.ev-save-problem')).toHaveText('Save not confirmed. Check your history before saving again.');
  await expect(page.locator('.ev-save-ok')).toHaveCount(0);

  // Keep the 503 route active past Retry-After. A delayed automatic POST must
  // be counted before the user can click again, even on a fast machine.
  await page.clock.runFor((retryAfterSeconds + 1) * 1000);

  // The session is kept.
  expect((await sessionToken(page)) === tokenA, 'a 503 must preserve the original session').toBe(true);
  await expect(page.locator('.shell-user')).toHaveText(`${userA} · specialist`);
  await expect(page.locator('.session-notice')).toHaveCount(0);

  expect(await getHistoryIds(baseURL!, tokenA)).toEqual([]);
  expect(saveRequests).toHaveLength(1);

  // With the service answering again, the same form saves for real.
  await page.unroute(SAVE_URL);
  const saved = page.waitForResponse((r) => isSaveRequest(r.request()));
  await saveButton(page).click();
  const res = await saved;
  expect(res.status()).toBe(201);
  const body = await res.json();
  expect(body.saved).toBe(true);
  expect(Number.isSafeInteger(body.evaluation_id) && body.evaluation_id > 0).toBe(true);
  const confirmation = page.locator('.ev-save-ok');
  await expect(confirmation).toHaveText(
    `Saved as evaluation #${body.evaluation_id}. Open saved evaluation · View history`,
  );
  await expect(confirmation.getByRole('link', { name: 'Open saved evaluation', exact: true }))
    .toHaveAttribute('href', `/evaluate?snapshot=${body.evaluation_id}`);
  await expect(confirmation.getByRole('link', { name: 'View history', exact: true }))
    .toHaveAttribute('href', '/history');
  await expect(page.locator('.ev-save-problem')).toHaveCount(0);
  expect(saveRequests).toHaveLength(2);
  expect(await getHistoryIds(baseURL!, tokenA)).toEqual([body.evaluation_id]);

  await test.step('a failed second save cannot keep the earlier confirmation visible', async () => {
    await projectNameInput(page).fill('Edited project');
    await page.route(SAVE_URL, route => route.fulfill({ status: 503, json: { detail: 'Unavailable' } }));
    const rejected = page.waitForResponse(r => isSaveRequest(r.request()));
    await saveButton(page).click();
    expect((await rejected).status()).toBe(503);
    await expect(page.locator('.ev-save-problem')).toHaveText('Save not confirmed. Check your history before saving again.');
    // Check immediately, including announcements outside the result card.
    expect(await page.getByText(/Saved as evaluation #/).count()).toBe(0);
    await expect(projectNameInput(page)).toHaveValue('Edited project');
    await page.clock.runFor((retryAfterSeconds + 1) * 1000);
    expect(saveRequests).toHaveLength(3);
    expect(await getHistoryIds(baseURL!, tokenA)).toEqual([body.evaluation_id]);
  });

  await test.step('a committed save with a lost reply is checked once from the draft', async () => {
    await page.unroute(SAVE_URL);
    await projectNameInput(page).fill('Saved with lost reply');
    // Let the real server commit once, but withhold its receipt from the browser.
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let notify!: (value: { status: number, id: number }) => void;
    const committed = new Promise<{ status: number, id: number }>(resolve => { notify = resolve; });
    await page.route(SAVE_URL, async route => {
      const receipt = await route.fetch({ maxRetries: 0, maxRedirects: 0 });
      const data = await receipt.json();
      notify({ status: receipt.status(), id: data.evaluation_id });
      await held;
      // The deadline may already have aborted this request.
      await route.fulfill({ response: receipt }).catch(() => undefined);
    });
    try {
      await saveButton(page).click();
      const { status, id } = await committed;
      expect(status).toBe(201);
      expect(Number.isSafeInteger(id) && id > 0 && id !== body.evaluation_id).toBe(true);
      await projectNameInput(page).fill('Edited while waiting');
      await page.clock.runFor(10_200);
      await expect(page.locator('.ev-save-problem')).toContainText('Save not confirmed. The reply timed out.');
      await expect(confirmation).toHaveCount(0);
      await page.getByRole('button', { name: 'Check recent history' }).click();
      await expect(page.getByRole('status', { name: 'Recent history' }))
        .toContainText(`#${id} · Saved with lost reply`);
      await expect(projectNameInput(page)).toHaveValue('Edited while waiting');
      expect((await getHistoryIds(baseURL!, tokenA)).sort()).toEqual([body.evaluation_id, id].sort());
    } finally {
      release();
    }
    await page.clock.runFor(1_000);
    await expect(confirmation).toHaveCount(0);
    expect(saveRequests).toHaveLength(4);
  });
});
