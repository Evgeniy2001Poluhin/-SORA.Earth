# Local closed-pilot rehearsal

This configuration is for a synthetic local rehearsal and an owner's preview.
It is not the public pilot environment and must not hold participants' private
projects. Provenance, linked variants and MSI status can be verified together
without changing main or production.

## Prerequisites

Use a dedicated checkout without dotenv overrides, Python3.11 with the project
requirements and pypdf, Node22, web/E2E dependencies, Chromium for Playwright,
and native PostgreSQL tools (`initdb`, `pg_ctl`, `createdb`, `psql`). Bash and
lsof are required. No package installer or PostgreSQL service manager is
invoked by native mode. Missing npm/Chromium prerequisites may be installed by
the existing launcher unless the browser-install step is explicitly skipped.

Seed models must be materialized from their trusted source. E2E_MODELS_DIR
selects the core seed directory. It does not remap every legacy optional model
loader: stacking-v2 still uses checkout-relative files and is outside this
workflow's acceptance. A working core ESG workflow does not establish that
every ML endpoint works or is scientifically validated.

## Automated rehearsal

From the candidate checkout (replace prerequisite paths):

```sh
E2E_PG_MODE=native \
E2E_CLOSED_PILOT=1 \
E2E_VENV=/absolute/path/to/venv \
E2E_MODELS_DIR=/absolute/path/to/materialized/models \
E2E_BACKEND_PORT=18867 \
bash e2e/ownership/run-local.sh
```

This creates a NEW private temporary cluster/database, runs Alembic and the
existing development-account bootstrap, builds the real production SPA and
runs the ownership browser suite with retries disabled. PostgreSQL has no TCP listener;
its Unix socket sits in the private run directory. HTTP binds127.0.0.1 only,
and readiness confirms the listener belongs to this run's backend PID.
When adding browser checks that need more sign-ins, use a fresh synthetic
instance if the shared login quota is already consumed by the standard suite.
A 429 at sign-in leaves that scenario unverified.
Port8000, invalid values and occupied backend ports are refused.

Keep `E2E_CLOSED_PILOT=1` for the automated run and the owner preview.
Omitting it selects the standard interface. For a completed rehearsal check
`e2e/ownership/e2e-ownership-report.json` for the current commit, the run ID,
`verification.passed=true` and `verified_build_mode=closed_pilot`. A preview
alone produces no new verification report.

The runtime path is printed. Logs, PostgreSQL version and ownership.json are
saved there. Startup hooks and the scheduler are disabled, core runtime state
uses the run directory, and application/build/migration environments are
constructed from a small allowlist. SORA_OFFLINE=1 is an application setting,
not an OS network sandbox. Cloud/API credential environment variables are not
inherited by the app. Repository dotenv overrides are refused in native mode.

## Owner preview

Use the same command with E2E_SERVE_ONLY=1. The foreground launcher prints a
loopback URL and stays open until stopped. Ctrl-C (or TERM to that launcher)
stops only its own backend and PostgreSQL. Do not expose the port externally:
the existing --dev bootstrap uses published development credentials.

E2E_SKIP_BROWSER_INSTALL=1 is useful when the matching Chromium is already
installed; it does not skip browser tests in automated mode. Serve-only mode
does not run Playwright. E2E_READY_SECONDS is bounded1..600.

## Failure diagnosis and cleanup

- Never reuse port8000 or stop a process to make a port free. Choose another
  allowed port or investigate the existing listener separately.
- Build/migration/backend logs are in the printed private run directory.
  Review/sanitize an excerpt before sending it to Qwen; its output is a draft.
- A test/build/start failure remains nonzero after cleanup. Unconfirmed native
  service cleanup returns3. An incomplete run is not a pass.
- Cluster files and logs remain for diagnosis after services stop. Each new
  invocation creates another isolated database; it does not resume saved preview
  history. Confirm the recorded backend stopped and pg_ctl -D <runtime>/pgdata
  status reports no server before removing that run directory.
- No real backup is restored. Retained synthetic cluster files are not backup
  evidence. Real pilot retention/recovery requires the selected environment,
  a concrete release artifact and a separate verified recovery procedure.

## Acceptance boundaries

The rehearsal covers calculation, atomic save, source/variant history, immutable
PDF, foreign/anonymous refusals, session switching, revocation and503 handling.
It does not prove public availability, real-user usability, production cutover,
restore RTO, model accuracy or scientific coverage. Use the existing pilot
README and feedback templates for actual3–5specialist sessions after the
operator/environment are chosen.
