# E2E Ownership Tests

Browser-based end-to-end tests for SORA.Earth accounts and project ownership.

## What it tests

Ten browser tests cover eight workflows for account isolation and saved evaluations.

1. **Anonymous**: Calculate works, save requires auth
2. **Specialist A** saves once on double-click, sees nine contributions to the same model estimate on desktop and mobile, and reopens the record after signing in again.
3. **Isolation**: Specialist B cannot access A's records; admin can, with audit
4. **Context switch**: A→B clears all A's data, stops in-flight requests
5. **Revocation**: Blocking A invalidates their session immediately
6. **Error handling**: 503 shows error, keeps session, no auto-retry
7. **Linked variants**: a new owned record keeps its original unchanged; UTC history filters include the saved day and reset from an empty future day; desktop/mobile download buttons produce the actual variant PDF with its stored score/provenance, without recalculation or another save; foreign and anonymous access is refused
8. **Reference changes** compare both countries' recorded benchmarks with the desktop and mobile table and the downloaded comparison PDF.

The history CSV requires the API and SPA to agree on `X-Sora-CSV-Bytes`.
Deploy the API side first when updating them separately. The header counts
UTF-8 bytes before transport compression, including the header row and final
newline. Test 03 compares this count and the downloaded bytes with each
account's API response. Missing or inconsistent sizes block the download.
This check detects truncation, including loss of whole rows. It cannot
detect substitutions of equal length or omissions in the original query.

## Running locally

Use only a disposable local stack with synthetic accounts. These tests create
users, save records and revoke an account: never point them at production or a
shared user database. A green run verifies the technical workflow, not a pilot
with real specialists or validation of the experimental probability.


```bash
bash e2e/ownership/run-local.sh
```

It starts a disposable PostgreSQL 16 container (`sora-e2e-integration`,
127.0.0.1:15433), runs migrations and `bootstrap_users.py --dev`, builds the
SPA with `VITE_API_BASE=/api/v1`, serves it with uvicorn on 127.0.0.1:18765
(`REDIS_URL` unset), runs every spec with retries 0, writes the report, and
removes everything it started. `E2E_VENV` names the Python venv (it needs
`requirements.txt` and `pypdf==5.1.0`).

Each person in a scenario sends its own `X-Real-IP`: the per-address rate
limit counts SPA assets too, and one loopback address is refused with 429
part-way through the suite. The setup helper signs in as the development
administrator once per worker on each target to stay within the account
limit. The helper keeps its token in memory. All browser logins still run
independently, including the administrator's audited read.

## Running in CI

The `e2e-ownership` job runs these tests against:
- PostgreSQL 16 service container
- Backend with alembic migrations + bootstrap_users.py
- Production-built SPA served by uvicorn

## Structure

```
e2e/ownership/
├── tests/
│   ├── helpers.ts              # Shared utilities (admin API, sign-in, etc.)
│   ├── 01-anonymous.spec.ts    # Anonymous user scenario
│   ├── 02-specialist-a-saves.spec.ts
│   ├── 03-isolation.spec.ts    # isolation + the saved-PDF test
│   ├── 04-context-switch.spec.ts
│   ├── 05-revocation.spec.ts
│   ├── 06-error-handling.spec.ts
│   ├── 07-variants.spec.ts
│   └── 08-reference-changes.spec.ts
├── pdf_text.py                 # pypdf text extraction for the PDF test
├── generate-report.ts          # node --experimental-strip-types generate-report.ts
├── playwright.config.ts
├── package.json
└── tsconfig.json
```

## Report artifact

After tests run, `generate-report.ts` writes `e2e-ownership-report.json`.
It runs local Playwright discovery with `--list` to check the exact scenarios
and projects without opening a browser. Playwright records the Git revision
at startup. A missing revision or a mismatch with the checkout at report time
fails verification. Use a clean checkout for release evidence because a commit
identifier cannot attest to uncommitted edits.

The local script marks the summary incomplete before starting the stack. Both
the script and CI bind the JSON to a single run ID and require Playwright to
exit successfully. An older JSON from the same commit cannot certify a new
run. Keep the summary produced by the runner. Manually generating a summary
without its run ID and exit result will reject a runner-bound JSON.
Closed-pilot verification always requires a nonblank run ID and runner exit
code 0. Only standard-mode diagnostics can use an unbound manual run.

CI builds the standard SPA with `E2E_CLOSED_PILOT=0`. For the closed pilot,
run `E2E_CLOSED_PILOT=1 bash e2e/ownership/run-local.sh` from the repo root.
The same flag drives the build, Playwright and the report. Scenario 07 checks
the banner on History and again after saving on Evaluate at 1280 and 390 px.
The pilot requires the warning text and the standard build requires the
banner to be absent. The report records the requested `expected_build_mode`.
Use `verified_build_mode` only after verification passes. It stays null for
incomplete or rejected runs, including older results without mode evidence.
A verified mode describes the tested UI only. It cannot certify a deployment
or validate the model with real projects.

Each scenario must pass on attempt zero with no additional attempts or errors.
Scenario 03 must record both CSV download steps once, in order, within the
same isolation attempt. A missing, failed or unfinished step invalidates
the report even when the totals show ten passes. The browser test compares
the downloaded bytes with the API. The summary checks the recorded steps
without copying CSV contents.

Scenario 08 downloads the comparison PDF at both 1280 and 390 px. At each
width it checks both names, benchmark countries, recorded emissions values
and units, project durations, the duration multiplier change and the limit
on causal interpretation. Both steps must pass in the same attempt, in
that order. A previous report with just one download cannot certify this check.

On failure the summary uses the local test inventory for file names and
titles. Unknown tests receive a generic label. Invalid durations fail the
check. Keep the raw Playwright output private because it can contain request
details and assertion messages.
Missing, duplicate, skipped or retried scenarios and inconsistent counts
fail the command. Missing or broken input replaces an older success with a
failed summary. Read `verification.passed` and `verification.issues` alongside
the counts. A filtered run is useful for debugging and cannot certify the suite.

Run `node --test generate-report.test.mjs` in this directory to check the report
command against synthetic results. It requires the installed Playwright package.
The example below abbreviates the scenario list.

```json
{
  "timestamp": "2026-10-28T...",
  "commit_sha": "abc123...",
  "expected_build_mode": "standard",
  "verified_build_mode": "standard",
  "node_version": "v22.x.x",
  "playwright_version": "^1.50.0",
  "scenarios": [
    {"name": "anonymous: ...", "status": "passed", "duration_ms": 1234},
    ...
  ],
  "summary": {"total": 10, "passed": 10, "failed": 0, "skipped": 0},
  "verification": {"passed": true, "issues": []}
}
```

The ownership job uploads only `e2e-ownership-report.json`, including on
failure. A missing summary fails the upload. Raw runner output, traces,
screenshots, video and the backend log stay on the disposable runner.
To inspect a failure, reproduce the scenario locally using synthetic data.
Keep local traces private.

## Data

Synthetic only:
- Usernames: `specialist_a`, `specialist_b`
- Projects: `SpecialistA-Project-{timestamp}`, etc.
- Values: budget=100000, co2=150, social_impact=7, duration=24

## External local test stack

If an operator already prepared an isolated migrated PostgreSQL instance and
real-API SPA/backend, run the suite against its loopback URL:

```bash
cd e2e/ownership
BASE_URL=http://127.0.0.1:18866 E2E_PYTHON=/path/to/venv/bin/python npm test
```

The URL above is an example, not a claim that a server is running. Confirm the
listening PID belongs to your test launcher, record the source SHA and database
name, and use Node22 with the lockfile's Playwright/browser revision. Do not
reuse an occupied port or connect to a different backend just because it is
healthy. Stop only the processes and remove only the disposable resources you
created. Startup jobs/model training were disabled in the December1 local
rehearsal; the saved PDF was parsed with pypdf, not searched as compressed bytes.

Scenario7 follows the SPA navigation links. Repeated full document reloads
unnecessarily redownload static assets and can spend the real100/minute request
budget during a synthetic workflow; the application rate limiter is not disabled.

## Native PostgreSQL / owner preview

E2E_PG_MODE=native uses a new private Unix-socket cluster instead of Docker.
E2E_BACKEND_PORT selects the loopback HTTP port; port8000 is refused.
E2E_SERVE_ONLY=1 keeps the synthetic preview open until Ctrl-C instead of running
Playwright. Local launcher startup hooks are disabled and its app/build/migration
commands use an allowlisted environment.
See [local rehearsal operation and limitations](../../docs/pilot/LOCAL_PILOT_REHEARSAL.md).
