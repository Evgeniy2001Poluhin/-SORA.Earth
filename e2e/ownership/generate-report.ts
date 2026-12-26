/**
 * Produce the ownership report and reject partial or retried runs.
 * Run from e2e/ownership with node --experimental-strip-types generate-report.ts.
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

interface PwStep { title: string; duration: number; error?: unknown }
interface PwResult {
  steps?: PwStep[];
  status: string;
  duration: number;
  retry: number;
  errors: unknown[];
  error?: unknown;
}
interface PwTest { projectName: string; expectedStatus: string; status: string; results: PwResult[] }
interface PwSpec { ok: boolean; id: string; title: string; file: string; tests: PwTest[] }
interface PwSuite { specs?: PwSpec[]; suites?: PwSuite[] }
interface PwReport {
  suites: PwSuite[];
  stats: {expected: number; skipped: number; unexpected: number; flaky: number};
  errors: unknown[];
  config?: {metadata?: {soraCommit?: string; soraRun?: string; soraClosedPilot?: string}};
}
const pilotFlag = process.env.E2E_CLOSED_PILOT ?? '0';
const expectedBuildMode = pilotFlag === '1' ? 'closed_pilot' : pilotFlag === '0' ? 'standard' : null;

interface Entry { spec: PwSpec; test: PwTest }

function playwrightVersion(): string {
  const path = 'node_modules/@playwright/test/package.json';
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf-8')).version : 'unknown';
}

function entries(report: PwReport | PwSuite): Entry[] {
  const rows: Entry[] = [];
  for (const suite of report.suites ?? []) {
    for (const spec of suite.specs ?? []) {
      for (const test of spec.tests) rows.push({spec, test});
    }
    rows.push(...entries(suite));
  }
  return rows;
}

// Discover tests without running them. Never take the expected count or
// identities from the execution report itself. A filtered run can look green.
function inventory(): PwReport {
  const root = fileURLToPath(new URL('.', import.meta.url));
  const stdout = execFileSync(process.execPath, [
    'node_modules/@playwright/test/cli.js', 'test', '--list', '--forbid-only', '--reporter=json',
  ], {cwd: root, encoding: 'utf-8'});
  const listed: PwReport = JSON.parse(stdout);
  if (listed.errors.length) throw new Error('Playwright discovery reported errors.');
  return listed;
}

function key({spec, test}: Entry): string {
  return JSON.stringify([spec.id, test.projectName, spec.file, spec.title]);
}

// Only the isolation scenario runs both downloads. Never count a similarly
// named step in another test, or piece together two different attempts.
const csvSteps = [
  'owner downloads exactly the saved CSV from the history page',
  'after switching accounts the browser downloads only the CSV header',
];

function orderedStepsPassed(cases: Entry[], expected: string[], matches: (title: string) => boolean): boolean {
  if (cases.length !== 1 || cases[0].test.results.length !== 1) return false;
  const steps = cases[0].test.results[0].steps;
  if (!Array.isArray(steps)) return false;
  const evidence = steps.filter(step => typeof step?.title === 'string' && matches(step.title));
  return evidence.length === expected.length && evidence.every((step, index) =>
    step.title === expected[index] && step.error === undefined && validDuration(step.duration));
}

function csvDownloadsPassed(actual: Entry[]): boolean {
  const cases = actual.filter(({spec}) =>
    spec.file === '03-isolation.spec.ts' && spec.title.startsWith('isolation:'));
  return orderedStepsPassed(cases, csvSteps, title => csvSteps.includes(title));
}

// Check both screens in each viewport. Include contradictory steps in the
// count so a mix of ordinary and pilot assertions cannot pass.
function bannerChecksPassed(actual: Entry[], mode: string): boolean {
  const required = ['pilot banner: history ' + mode, 'pilot banner: evaluation ' + mode];
  return [1280, 390].every(width => {
    const cases = actual.filter(({spec}) => spec.file === '07-variants.spec.ts' &&
      spec.title.startsWith('linked variant journey ' + width + 'px:'));
    return orderedStepsPassed(cases, required, title => title.startsWith('pilot banner:'));
  });
}

function validDuration(value: number): boolean {
  return Number.isFinite(value) && value >= 0;
}

function verify(raw: PwReport, actual: Entry[]) {
  const issues: string[] = [];
  if (!Array.isArray(raw.errors) || raw.errors.length) issues.push('Missing or nonempty runner errors list.');
  if (!actual.length) issues.push('No test results.');
  if (!csvDownloadsPassed(actual)) issues.push('Missing or invalid account isolation CSV download steps.');
  const references = actual.filter(({spec}) => spec.file === '08-reference-changes.spec.ts'
    && spec.title.startsWith('country references match both saved snapshots'));
  if (!orderedStepsPassed(references, ['reference PDF at 1280px', 'reference PDF at 390px'],
    title => title.startsWith('reference PDF at '))) {
    issues.push('Missing or invalid reference PDF checks at 1280 and 390 px.');
  }
  if (!expectedBuildMode || raw.config?.metadata?.soraClosedPilot !== pilotFlag) {
    issues.push('Missing or mismatched build mode.');
  } else if (!bannerChecksPassed(actual, expectedBuildMode)) {
    issues.push('Missing or invalid pilot banner checks.');
  }
  if (raw.stats?.expected !== actual.length || raw.stats.skipped !== 0 ||
      raw.stats.unexpected !== 0 || raw.stats.flaky !== 0) {
    issues.push('Runner counts do not confirm a complete clean run.');
  }
  // A previous invocation can have exactly the same SHA and test IDs.
  const run = process.env.SORA_E2E_RUN_ID;
  const exit = process.env.SORA_E2E_RUNNER_EXIT;
  if (raw.config?.metadata?.soraRun !== run) {
    issues.push('Results belong to a different Playwright run.');
  }
  const requireRunner = expectedBuildMode === 'closed_pilot' || run !== undefined || exit !== undefined;
  if (requireRunner && (!run?.trim() || exit !== '0')) {
    issues.push('Missing Playwright run ID or unsuccessful runner exit.');
  }
  const listed = inventory();
  const recorded = raw.config?.metadata?.soraCommit;
  if (!recorded || !/^[0-9a-f]{40}$/.test(recorded) || recorded !== listed.config?.metadata?.soraCommit) {
    issues.push('Missing test revision or checkout changed after Playwright started.');
  }
  const expected = entries(listed);
  const known = new Map(expected.map(entry => [key(entry), entry.spec]));
  const remaining = new Set(known.keys());
  if (!remaining.size || remaining.size !== expected.length) issues.push('Empty or ambiguous test inventory.');
  for (const entry of actual) {
    const {spec, test} = entry;
    if (!remaining.delete(key(entry))) issues.push('Unexpected or duplicate test.');
    const first = test.results[0];
    if (spec.ok !== true || test.expectedStatus !== 'passed' || test.status !== 'expected' ||
        test.results.length !== 1 || first.status !== 'passed' || first.retry !== 0 ||
        !validDuration(first.duration) || first.error !== undefined ||
        !Array.isArray(first.errors) || first.errors.length !== 0) {
      issues.push('Expected one passing attempt: ' + (known.get(key(entry))?.file ?? 'unknown'));
    }
  }
  if (remaining.size) issues.push('Missing required tests: ' + remaining.size);
  return {issues, known};
}

function evaluate(raw: PwReport) {
  const actual = entries(raw);
  let verified: ReturnType<typeof verify>;
  try {
    verified = verify(raw, actual);
  } catch {
    return {scenarios: [], issues: ['Could not verify the Playwright inventory.'], commit: 'unknown'};
  }

  // A rejected input is still published as a diagnostic summary. Take names
  // from local discovery and never echo arbitrary strings from the JSON.
  const scenarios = actual.map(entry => {
    const spec = verified.known.get(key(entry));
    const {results} = entry.test;
    const last = results.at(-1);
    const status = last?.status ?? 'skipped';
    const valid = spec && results.every(r => validDuration(r.duration)) &&
      ['passed', 'failed', 'skipped', 'timedOut', 'interrupted'].includes(status);
    return {
      file: spec?.file ?? 'unknown',
      name: spec?.title ?? 'Unknown test',
      status: !valid ? 'failed' : results.length > 1 || (last?.retry ?? 0) > 0 ? 'retried' : status,
      duration_ms: valid ? results.reduce((sum, r) => sum + r.duration, 0) : 0,
      error: last?.error === undefined ? undefined : 'Playwright reported an error.',
    };
  });

  const recorded = raw.config?.metadata?.soraCommit;
  const commit = typeof recorded === 'string' && /^[0-9a-f]{40}$/.test(recorded) ? recorded : 'unknown';
  return {scenarios, issues: verified.issues, commit};
}

function readRun(): ReturnType<typeof evaluate> {
  try {
    return evaluate(JSON.parse(readFileSync('test-results/results.json', 'utf-8')));
  } catch {
    // Replace any prior success even when the runner never finished writing JSON.
    return {scenarios: [], issues: ['Missing or invalid Playwright results.'], commit: 'unknown'};
  }
}

function main(): void {
  const starting = process.argv[2] === '--begin';
  const {scenarios, issues, commit} = starting
    ? {scenarios: [], issues: ['Playwright run has not completed.'], commit: 'unknown'}
    : readRun();
  const count = (s: string) => scenarios.filter((x) => x.status === s).length;
  const summary = {
    total: scenarios.length,
    passed: count('passed'),
    failed: scenarios.length - count('passed') - count('skipped'),
    skipped: count('skipped'),
  };
  const artifact = {
    timestamp: new Date().toISOString(),
    commit_sha: commit,
    run_id: process.env.SORA_E2E_RUN_ID,
    expected_build_mode: expectedBuildMode,
    verified_build_mode: issues.length === 0 ? expectedBuildMode : null,
    node_version: process.version,
    playwright_version: playwrightVersion(),
    scenarios,
    summary,
    verification: {passed: issues.length === 0, issues},
  };
  writeFileSync('e2e-ownership-report.json', JSON.stringify(artifact, null, 2));
  if (starting) return;
  console.log('E2E ownership report: e2e-ownership-report.json');
  console.log(`  Total: ${summary.total}, Passed: ${summary.passed}, Failed: ${summary.failed}, Skipped: ${summary.skipped}`);
  if (issues.length) {
    console.error(issues.join('\n'));
    process.exitCode = 1;
  }
}

main();
