"""Exercise the pilot round report through its CLI using fictional observations."""

import csv
import json
from pathlib import Path
import subprocess
import sys

import pytest

ROOT = Path(__file__).resolve().parents[1]
GUIDE = ROOT / 'docs' / 'pilot'
CLI = ROOT / 'scripts' / 'summarize_pilot_feedback.py'
RELEASE = 'a' * 40


def recorded_steps(code):
    return [dict(participant_code=code, role='specialist', release_sha=RELEASE, utc_date='2026-12-16',
                 step=step, completed_without_help='true', elapsed_seconds=step * 10, hints_count=0,
                 observation='Keep this observation private', step_result='completed',
                 probability_understood='true' if step == 2 else '') for step in range(1, 8)]


def evidence(tmp_path, filename, records, *, legacy=False):
    columns = (GUIDE / filename).read_text().splitlines()[0].split(',')
    if legacy:
        columns = [field for field in columns if field not in {'step_result', 'probability_understood'}]
    path = tmp_path / filename
    with path.open('w', encoding='utf-8-sig', newline='') as stream:
        writer = csv.DictWriter(stream, fieldnames=columns, extrasaction='ignore')
        writer.writeheader()
        writer.writerows(records)
    return path


def run(feedback, issues, *args):
    return subprocess.run([sys.executable, str(CLI), str(feedback), str(issues), *args],
                          capture_output=True, text=True, timeout=5)


def summary(result):
    assert result.returncode == 0, result.stderr
    return json.loads(result.stdout)


def test_empty_templates_report_no_real_sessions():
    result = summary(run(GUIDE / 'feedback.csv', GUIDE / 'issues.csv'))
    assert result['status'] == 'awaiting_participants'
    assert result['started'] == 0 and result['core_independent_fraction_of_started'] is None
    assert result['core_completed_median_step_seconds'] is None and result['invited'] is None


def test_four_of_five_complete_the_chain_independently(tmp_path):
    records = [row for person in ('P01', 'P02', 'P03', 'P04', 'P05') for row in recorded_steps(person)]
    helped = next(row for row in records if row['participant_code'] == 'P05' and row['step'] == 4)
    helped.update(completed_without_help='false', hints_count=1, elapsed_seconds=55)
    result = run(evidence(tmp_path, 'feedback.csv', records), evidence(tmp_path, 'issues.csv', []), '--invited', '6')
    report = summary(result)
    assert report['status'] == 'criteria_met_for_owner_review'
    assert report['invited'] == 6 and report['started'] == 5
    assert report['core_chain_completed'] == 5 and report['core_chain_completed_without_help'] == 4
    assert report['core_independent_fraction_of_started'] == 0.8
    assert report['core_completed_median_step_seconds'] == 130
    assert 'P05' not in result.stdout and 'Keep this observation private' not in result.stdout


@pytest.mark.parametrize(('change', 'status'), [
    ('missing', 'incomplete_observations'), ('mixed', 'mixed_releases'),
    ('probability', 'criteria_not_met'), ('open_blocker', 'blocked_by_open_issue'),
])
def test_incomplete_or_blocked_round_cannot_pass(tmp_path, change, status):
    records = [row for person in ('P01', 'P02', 'P03') for row in recorded_steps(person)]
    issues = []
    if change == 'missing':
        records.pop()
    elif change == 'mixed':
        records[-1]['release_sha'] = 'b' * 40
    elif change == 'probability':
        records[1]['probability_understood'] = 'false'
    else:
        issues.append(dict(issue_id='I01', severity='blocker', status='deferred'))
    report = summary(run(evidence(tmp_path, 'feedback.csv', records), evidence(tmp_path, 'issues.csv', issues)))
    assert report['status'] == status
    assert report['started'] == 3


def test_legacy_false_never_means_completed_with_help(tmp_path):
    records = recorded_steps('P01')
    records[0]['completed_without_help'] = 'false'
    report = summary(run(evidence(tmp_path, 'feedback.csv', records, legacy=True), GUIDE / 'issues.csv'))
    assert report['status'] == 'incomplete_observations'
    assert report['core_chain_completed'] == 0


@pytest.mark.parametrize('bad_entry', ['duplicate', 'contradictory', 'unexpected_boolean'])
def test_invalid_evidence_fails_without_emitting_notes(tmp_path, bad_entry):
    records = recorded_steps('P01')
    if bad_entry == 'duplicate':
        records.append(records[0])
    elif bad_entry == 'contradictory':
        records[0]['hints_count'] = 1
    else:
        records[0]['completed_without_help'] = 'maybe'
    result = run(evidence(tmp_path, 'feedback.csv', records), GUIDE / 'issues.csv')
    assert result.returncode == 2 and not result.stdout
    assert 'feedback.csv:' in result.stderr and 'Keep this observation private' not in result.stderr
