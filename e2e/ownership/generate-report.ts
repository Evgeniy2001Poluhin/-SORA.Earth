/**
 * Produce the ownership report and reject partial or retried runs.
 * Run from e2e/ownership with node --experimental-strip-types generate-report.ts.
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

interface PwResult { status: string; duration: number; error?: { message?: string } }
interface PwTest { projectName: string; expectedStatus: string; status: string; results: PwResult[] }
interface PwSpec { id: string; title: string; file: string; tests: PwTest[] }
interface PwSuite { specs?: PwSpec[]; suites?: PwSuite[] }
interface PwReport {
  suites: PwSuite[];
  errors: unknown[];
  config?: {metadata?: {soraCommit?: string}};
}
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

function verify(raw: PwReport, actual: Entry[]): string[] {
  const issues: string[] = [];
  if (!Array.isArray(raw.errors) || raw.errors.length) issues.push('Missing or nonempty runner errors list.');
  if (!actual.length) issues.push('No test results.');
  const listed = inventory();
  const recorded = raw.config?.metadata?.soraCommit;
  if (!recorded || !/^[0-9a-f]{40}$/.test(recorded) || recorded !== listed.config?.metadata?.soraCommit) {
    issues.push('Missing test revision or checkout changed after Playwright started.');
  }
  const expected = entries(listed);
  const remaining = new Set(expected.map(key));
  if (!remaining.size || remaining.size !== expected.length) issues.push('Empty or ambiguous test inventory.');
  for (const entry of actual) {
    const {spec, test} = entry;
    if (!remaining.delete(key(entry))) issues.push('Unexpected or duplicate test: ' + spec.file);
    if (test.expectedStatus !== 'passed' || test.status !== 'expected' ||
        test.results.length !== 1 || test.results[0].status !== 'passed') {
      issues.push('Expected one passing attempt: ' + spec.file);
    }
  }
  if (remaining.size) issues.push('Missing required tests: ' + remaining.size);
  return issues;
}

function main(): void {
  const reportPath = 'test-results/results.json';
  if (!existsSync(reportPath)) {
    console.error(`Playwright JSON report not found at ${reportPath}.`);
    process.exit(1);
  }
  const raw: PwReport = JSON.parse(readFileSync(reportPath, 'utf-8'));
  const actual = entries(raw);
  const scenarios = actual.map(({spec, test}) => {
    const last = test.results.at(-1);
    return {
      file: spec.file,
      name: spec.title,
      status: test.results.length > 1 ? 'retried' : last?.status ?? 'skipped',
      duration_ms: test.results.reduce((sum, r) => sum + r.duration, 0),
      error: last?.error?.message,
    };
  });

  let issues: string[];
  try {
    issues = verify(raw, actual);
  } catch {
    issues = ['Could not verify the Playwright inventory.'];
  }
  const count = (s: string) => scenarios.filter((x) => x.status === s).length;
  const summary = {
    total: scenarios.length,
    passed: count('passed'),
    failed: scenarios.length - count('passed') - count('skipped'),
    skipped: count('skipped'),
  };
  const artifact = {
    timestamp: new Date().toISOString(),
    commit_sha: raw.config?.metadata?.soraCommit ?? 'unknown',
    node_version: process.version,
    playwright_version: playwrightVersion(),
    scenarios,
    summary,
    verification: {passed: issues.length === 0, issues},
  };
  writeFileSync('e2e-ownership-report.json', JSON.stringify(artifact, null, 2));
  console.log('E2E ownership report: e2e-ownership-report.json');
  console.log(`  Total: ${summary.total}, Passed: ${summary.passed}, Failed: ${summary.failed}, Skipped: ${summary.skipped}`);
  if (issues.length) {
    console.error(issues.join('\n'));
    process.exitCode = 1;
  }
}

main();
