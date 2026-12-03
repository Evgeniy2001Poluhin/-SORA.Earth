"""Manual exact-ref runs must execute integration; skipped is never green."""
import ast
import json
import os
from pathlib import Path
import subprocess
import sys

import pytest
import yaml

WORKFLOW = Path(__file__).resolve().parents[1] / '.github/workflows/ci.yml'


def event_condition(condition, event, ref):
    # Interpret only the condition's existing Boolean/equality subset. No eval,
    # calls, arbitrary attributes or reads from the test process environment.
    source = condition.replace('github.event_name', 'event_name').replace('github.ref', 'ref').replace('||', ' or ').replace('&&', ' and ').strip()
    tree = ast.parse(source, mode='eval')
    def visit(node):
        if isinstance(node, ast.Expression): return visit(node.body)
        if isinstance(node, ast.Constant): return node.value
        if isinstance(node, ast.Name): return {'event_name': event, 'ref': ref, 'true': True, 'false': False}[node.id]
        if isinstance(node, ast.BoolOp) and isinstance(node.op, (ast.And, ast.Or)):
            values = [bool(visit(v)) for v in node.values]
            return all(values) if isinstance(node.op, ast.And) else any(values)
        if isinstance(node, ast.Compare) and len(node.ops) == 1 and isinstance(node.ops[0], ast.Eq):
            return visit(node.left) == visit(node.comparators[0])
        raise ValueError('unsupported condition node')
    return bool(visit(tree))


@pytest.mark.parametrize('event,ref,expected', [
    ('workflow_dispatch', 'refs/heads/codex/closed-pilot-release', True),
    ('pull_request', 'refs/pull/1/merge', True),
    ('push', 'refs/heads/main', True),
    ('push', 'refs/heads/another-branch', False),
    ('schedule', 'refs/heads/main', False),
])
def test_integration_event_matrix(event, ref, expected):
    job = yaml.safe_load(WORKFLOW.read_text())['jobs']['integration-tests']
    assert event_condition(job['if'], event, ref) is expected
    assert set(job['needs']) == {'backend-tests', 'frontend-checks'}


def test_condition_oracle_does_not_count_an_inert_dispatch_mention():
    assert not event_condition("github.event_name == 'workflow_dispatch' && false", 'workflow_dispatch', 'x')


@pytest.mark.parametrize('integration_result,expected_exit', [('success', 0), ('skipped', 1), ('failure', 1)])
def test_required_gate_still_refuses_incomplete_integration(integration_result, expected_exit):
    job = yaml.safe_load(WORKFLOW.read_text())['jobs']['required-checks']
    assert 'integration-tests' in job['needs']
    run = next(s['run'] for s in job['steps'] if s.get('name') == 'Every job must have succeeded')
    lines = run.strip().splitlines()
    assert lines[0] == "python3 - <<'PY'" and lines[-1] == 'PY'
    results = {name: {'result': 'success'} for name in job['needs']}
    results['integration-tests']['result'] = integration_result
    p = subprocess.run([sys.executable, '-I', '-c', '\n'.join(lines[1:-1])],
                       env={'PATH': os.defpath, 'RESULTS': json.dumps(results)}, capture_output=True, text=True, timeout=5)
    assert p.returncode == expected_exit, p.stdout + p.stderr
