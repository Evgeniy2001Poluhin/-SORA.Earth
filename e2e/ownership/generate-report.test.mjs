// Exercise the real report CLI against mutated copies of an offline inventory.
// The fixture contains no browser state or user data.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('.', import.meta.url));
const inventory = JSON.parse(execFileSync(process.execPath, [
  'node_modules/@playwright/test/cli.js', 'test', '--list', '--reporter=json',
], {cwd: root, encoding: 'utf8', env: {...process.env, E2E_CLOSED_PILOT: '0', SORA_E2E_RUN_ID: 'fixture'}}));
assert.equal(inventory.config.metadata.soraRun, 'fixture');
assert.equal(inventory.config.metadata.soraClosedPilot, '0');
// Manual fixtures have no runner. The launch-specific cases set their own ID.
delete inventory.config.metadata.soraRun;
function discovered(suite) {
  return [...(suite.specs ?? []), ...(suite.suites ?? []).flatMap(discovered)];
}
const specs = discovered(inventory);
assert.ok(specs.length >= 2);
const stats = {expected: specs.flatMap(spec => spec.tests).length, skipped: 0, unexpected: 0, flaky: 0};
for (const spec of specs) {
  spec.ok = true;
  for (const row of spec.tests) {
    row.status = 'expected';
    row.results = [{status: 'passed', duration: 10, retry: 0, errors: []}];
  }
}

function isolationAttempt(rows) {
  return rows.find(s => s.file === '03-isolation.spec.ts' && s.title.startsWith('isolation:')).tests[0].results[0];
}
isolationAttempt(specs).steps = [
  {title: 'owner downloads exactly the saved CSV from the history page', duration: 10},
  {title: 'after switching accounts the browser downloads only the CSV header', duration: 11},
];

function variantSteps(rows, mode) {
  const variants = rows.filter(s => s.file === '07-variants.spec.ts');
  assert.equal(variants.length, 2);
  for (const spec of variants) {
    spec.tests[0].results[0].steps = ['history', 'evaluation'].map(screen => ({
      title: 'pilot banner: ' + screen + ' ' + mode, duration: 1,
    }));
  }
  return variants;
}
variantSteps(specs, 'standard');

function referenceAttempt(rows) {
  return rows.find(s => s.file === '08-reference-changes.spec.ts').tests[0].results[0];
}
referenceAttempt(specs).steps = [1280, 390].map(width => ({
  title: 'reference PDF at ' + width + 'px', duration: 1,
}));

function generate(t, report, {run, exit, begin = false, flag = '0'} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sora-report-test-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  mkdirSync(join(dir, 'test-results'));
  // Simulate a previous successful run in the same working directory.
  writeFileSync(join(dir, 'e2e-ownership-report.json'), JSON.stringify({verification: {passed: true}}));
  if (report !== undefined) {
    writeFileSync(join(dir, 'test-results/results.json'),
      typeof report === 'string' ? report : JSON.stringify({stats, ...report}));
  }
  const env = {...process.env, E2E_CLOSED_PILOT: flag, SORA_E2E_RUN_ID: run, SORA_E2E_RUNNER_EXIT: exit};
  const result = spawnSync(process.execPath, [
    '--experimental-strip-types', join(root, 'generate-report.ts'),
    ...(begin ? ['--begin'] : []),
  ], {cwd: dir, env, encoding: 'utf8'});
  const artifact = JSON.parse(readFileSync(join(dir, 'e2e-ownership-report.json'), 'utf8'));
  return {status: result.status, ...artifact, diagnostics: result.stdout + result.stderr};
}

test('complete run is accepted independently of order and nesting', t => {
  const report = {config: inventory.config, errors: [], suites: [{suites: [{specs: [...specs].reverse()}]}]};
  const result = generate(t, report);
  assert.equal(result.status, 0);
  assert.match(result.commit_sha, /^[0-9a-f]{40}$/);
  assert.equal(result.commit_sha, inventory.config.metadata.soraCommit);
  assert.deepEqual(result.verification, {passed: true, issues: []});
  assert.equal(result.summary.passed, specs.flatMap(spec => spec.tests).length);
});

for (const [name, mutate, reason] of [
  ['filtered run', rows => rows.pop(), 'Missing required tests'],
  ['duplicate masks omission', rows => { rows[1] = rows[0]; }, 'Unexpected or duplicate'],
  ['skipped', (_, row) => { row.status = row.results[0].status = 'skipped'; }, 'one passing attempt'],
  ['retry hides a failure', (_, row) => {
    row.status = 'flaky';
    row.results.unshift({status: 'failed', duration: 5});
  }, 'one passing attempt'],
  ['pruned retry', (_, row) => { row.results[0].retry = 1; }, 'one passing attempt'],
  ['attempt with errors', (_, row) => { row.results[0].errors.push({message: 'failure'}); }, 'one passing attempt'],
  ['attempt with error', (_, row) => { row.results[0].error = {message: 'failure'}; }, 'one passing attempt'],
  ['failed spec', rows => { rows[0].ok = false; }, 'one passing attempt'],
  ['runner failure', (_, row, errors) => errors.push({message: 'after suite'}), 'runner errors'],
  ['unexpected project', (_, row) => { row.projectName = 'other'; }, 'Unexpected or duplicate'],
  ['empty report', rows => { rows.length = 0; }, 'No test results'],
]) {
  test(name + ' fails while retaining diagnostics', t => {
    const rows = structuredClone(specs);
    const errors = [];
    mutate(rows, rows[0].tests[0], errors);
    const result = generate(t, {config: inventory.config, errors, suites: [{specs: rows}]});
    assert.equal(result.status, 1);
    assert.equal(result.verification.passed, false);
    assert.ok(result.verification.issues.some(issue => issue.includes(reason)));
  });
}

for (const recorded of [undefined, '0'.repeat(40)]) {
  test('missing or stale test revision cannot certify the checkout: ' + recorded, t => {
    const config = {metadata: {soraCommit: recorded}};
    const result = generate(t, {config, errors: [], suites: [{specs}]});
    assert.equal(result.status, 1);
    assert.equal(result.verification.passed, false);
    assert.equal(result.commit_sha, recorded ?? 'unknown');
    assert.ok(result.verification.issues.some(issue => issue.includes('revision')));
  });
}

for (const [name, raw] of [
  ['missing', undefined],
  ['truncated', '{"suites": ['],
  ['malformed', {suites: [{specs: [null]}]}],
]) {
  test(name + ' input replaces stale success with a failed report', t => {
    const result = generate(t, raw);
    assert.equal(result.status, 1);
    assert.equal(result.verification.passed, false);
    assert.equal(result.commit_sha, 'unknown');
    assert.equal(result.summary.total, 0);
    assert.deepEqual(result.scenarios, []);
  });
}

test('contradictory runner counts cannot certify a passing suite', t => {
  const result = generate(t, {config: inventory.config, errors: [], suites: [{specs}], stats: {...stats, flaky: 1}});
  assert.equal(result.status, 1);
  assert.equal(result.verification.passed, false);
  assert.match(result.verification.issues.join(' '), /counts/);
});

function sameRevision(run) {
  return {
    config: {metadata: {...inventory.config.metadata, soraRun: run}},
    errors: [], suites: [{specs}],
  };
}

for (const [label, change] of [
  ['both steps missing', r => { delete r.steps; }],
  ['owner download missing', r => r.steps.shift()],
  ['second download missing', r => r.steps.pop()],
  ['duplicate instead of account switch', r => { r.steps[1] = r.steps[0]; }],
  ['reversed accounts', r => r.steps.reverse()],
  ['failed second download', r => { r.steps[1].error = {message: 'private CSV cell'}; }],
  ['unfinished step', r => { r.steps[0].duration = -1; }],
]) {
  test('CSV evidence rejects ' + label + ' despite passing totals', t => {
    const report = structuredClone(sameRevision('csv-check'));
    change(isolationAttempt(report.suites[0].specs));
    const result = generate(t, report, {run: 'csv-check', exit: '0'});
    assert.equal(result.status, 1);
    assert.equal(result.verification.passed, false);
    assert.match(result.verification.issues.join(' '), /CSV/);
    assert.ok(!JSON.stringify(result).includes('private CSV cell'));
  });
}

test('begin invalidates previous success before local setup can fail', t => {
  const result = generate(t, sameRevision('previous'), {run: 'current', begin: true});
  assert.equal(result.status, 0);
  assert.equal(result.verification.passed, false);
  assert.equal(result.summary.total, 0);
  assert.equal(result.run_id, 'current');
  assert.equal(result.expected_build_mode, 'standard');
  assert.equal(result.verified_build_mode, null);
});

test('same revision and matching run with clean exit can certify the suite', t => {
  const result = generate(t, sameRevision('current'), {run: 'current', exit: '0'});
  assert.equal(result.status, 0);
  assert.equal(result.verification.passed, true);
  assert.equal(result.run_id, 'current');
});

for (const [name, recorded, run, exit] of [
  ['old input', 'previous', 'current', '0'],
  ['unmarked input', undefined, 'current', '0'],
  ['manual recheck without identity', 'current', undefined, undefined],
  ['failed runner', 'current', 'current', '2'],
  ['interrupted runner', 'current', 'current', undefined],
]) {
  test('same revision rejects ' + name, t => {
    const result = generate(t, sameRevision(recorded), {run, exit});
    assert.equal(result.status, 1);
    assert.equal(result.verification.passed, false);
    assert.ok(result.verification.issues.some(issue => issue.includes('Playwright run')));
  });
}

test('failed save keeps assertion text out of the compact report', t => {
  const rows = structuredClone(specs);
  const revoked = rows.find(row => row.file.endsWith('05-revocation.spec.ts'));
  const marker = 'synthetic-session-marker';
  const failure = {message: 'Unexpected authorization header: Bearer ' + marker};
  revoked.ok = false;
  const row = revoked.tests[0];
  row.status = 'unexpected';
  Object.assign(row.results[0], {status: 'failed', error: failure, errors: [failure]});
  const result = generate(t, {
    config: inventory.config, errors: [], suites: [{specs: rows}],
    stats: {...stats, expected: stats.expected - 1, unexpected: 1},
  });
  assert.equal(result.status, 1);
  assert.equal(result.verification.passed, false);
  assert.equal(result.summary.failed, 1);
  assert.equal(result.scenarios.find(s => s.file === revoked.file).status, 'failed');
  assert.equal(JSON.stringify(result).includes(marker), false);
});

for (const field of ['title', 'file', 'revision', 'status', 'duration']) {
  test('untrusted ' + field + ' cannot reach the release summary or console', t => {
    const marker = 'synthetic-private-value';
    const report = structuredClone(sameRevision('identity-check'));
    const spec = report.suites[0].specs[0];
    if (field === 'revision') report.config.metadata.soraCommit = marker;
    else if (field === 'title' || field === 'file') spec[field] = marker;
    else spec.tests[0].results[0][field] = marker;

    const result = generate(t, report, {run: 'identity-check', exit: '0'});
    assert.equal(result.status, 1);
    assert.equal(result.verification.passed, false);
    assert.ok(!JSON.stringify(result).includes(marker));
  });
}

for (const [flag, mode] of [['0', 'standard'], ['1', 'closed_pilot']]) {
  test('build mode matches the browser evidence for ' + mode, t => {
    const report = structuredClone(sameRevision('mode'));
    report.config.metadata.soraClosedPilot = flag;
    variantSteps(report.suites[0].specs, mode);
    const result = generate(t, report, {flag, run: 'mode', exit: '0'});
    assert.equal(result.status, 0);
    assert.equal(result.expected_build_mode, mode);
    assert.equal(result.verified_build_mode, mode);
  });
}

for (const [name, run, exit] of [
  ['no runner identity or exit', undefined, undefined],
  ['blank identity', '   ', '0'],
  ['missing exit', 'pilot-run', undefined],
  ['failed runner', 'pilot-run', '2'],
]) {
  test('closed pilot cannot certify ' + name, t => {
    const report = structuredClone(sameRevision(run));
    report.config.metadata.soraClosedPilot = '1';
    variantSteps(report.suites[0].specs, 'closed_pilot');
    const result = generate(t, report, {flag: '1', run, exit});
    assert.equal(result.status, 1);
    assert.equal(result.verification.passed, false);
    assert.match(result.verification.issues.join(' '), /Playwright run/);
    assert.equal(result.verified_build_mode, null);
  });
}

for (const [name, change] of [
  ['missing flag', meta => { delete meta.soraClosedPilot; }],
  ['opposite flag', meta => { meta.soraClosedPilot = '0'; }],
  ['boolean flag', meta => { meta.soraClosedPilot = true; }],
  ['missing mobile checks', (_, mobile) => { delete mobile.steps; }],
  ['failed desktop check', (_, _mobile, desktop) => { desktop.steps[1].error = {message: 'fixture'}; }],
  ['extra opposite mode', (_, mobile) => {
    mobile.steps.push({title: 'pilot banner: history standard', duration: 1});
  }],
  ['reversed checks', (_, mobile) => mobile.steps.reverse()],
  ['unfinished check', (_, mobile) => { mobile.steps[0].duration = -1; }],
  ['ordinary banner evidence', (_, mobile) => { mobile.steps[0].title = 'pilot banner: history standard'; }],
]) {
  test('build mode rejects ' + name + ' with matching SHA and run', t => {
    const report = structuredClone(sameRevision('mode'));
    report.config.metadata.soraClosedPilot = '1';
    const rows = variantSteps(report.suites[0].specs, 'closed_pilot');
    const attempt = width => rows.find(r => r.title.includes(width + 'px')).tests[0].results[0];
    change(report.config.metadata, attempt(390), attempt(1280));
    const result = generate(t, report, {flag: '1', run: 'mode', exit: '0'});
    assert.equal(result.status, 1);
    assert.equal(result.verification.passed, false);
    assert.match(result.verification.issues.join(' '), /build mode|banner/);
    assert.equal(result.verified_build_mode, null);
  });
}

for (const [name, change] of [
  ['mobile only', steps => steps.shift()],
  ['desktop only', steps => steps.pop()],
  ['duplicate desktop', steps => { steps[1] = steps[0]; }],
  ['failed desktop', steps => { steps[0].error = {message: 'fixture'}; }],
  ['unrecorded mobile duration', steps => { delete steps[1].duration; }],
]) {
  test('reference PDF rejects ' + name + ' despite matching checks elsewhere', t => {
    const report = structuredClone(sameRevision('reference'));
    const rows = report.suites[0].specs;
    report.config.metadata.soraClosedPilot = '1';
    variantSteps(rows, 'closed_pilot');
    const steps = referenceAttempt(rows).steps;
    isolationAttempt(rows).steps.push(...structuredClone(steps));
    change(steps);
    const result = generate(t, report, {flag: '1', run: 'reference', exit: '0'});
    assert.equal(result.status, 1);
    assert.equal(result.verification.passed, false);
    assert.match(result.verification.issues.join(' '), /reference PDF/);
    assert.equal(result.verified_build_mode, null);
  });
}
