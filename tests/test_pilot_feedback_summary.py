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
    if filename == 'feedback.csv' and records and 'scenario' not in records[0]:
        columns = [field for field in columns if field not in {'scenario', 'session_kind', 'project_kind'}]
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


def comparison_rows(*, session='specialist', project='synthetic'):
    return [dict(row, scenario='comparison-v1', session_kind=session, project_kind=project)
            for code in ('P01', 'P02', 'P03') for row in recorded_steps(code)]


def test_comparison_help_does_not_change_original_pdf_success_or_time(tmp_path):
    rows = comparison_rows()
    rows[4].update(completed_without_help='false', hints_count=1)
    rows[5].update(step_result='failed', completed_without_help='false')
    rows[6].update(step_result='failed', completed_without_help='false')
    result = run(evidence(tmp_path, 'feedback.csv', rows), GUIDE / 'issues.csv')
    report = summary(result)
    assert report['core_chain_completed_without_help'] == 3
    assert report['core_completed_median_step_seconds'] == 80
    assert report['scenario'] == 'comparison-v1'
    assert report['session_kind'] == 'specialist' and report['project_kind'] == 'synthetic'
    assert report['comparison'] == {
        'linked_variant_completed': 3, 'conclusion_saved': 2, 'comparison_pdf_verified': 2,
        'chain_completed': 2, 'chain_completed_without_help': 2,
    }
    assert report['participants_all_steps_completed'] == 2
    assert 'P01' not in result.stdout and 'Keep this observation private' not in result.stdout


def test_original_pdf_failure_still_fails_core_in_comparison_round(tmp_path):
    rows = comparison_rows(project='real')
    rows[3].update(step_result='failed', completed_without_help='false')
    report = summary(run(evidence(tmp_path, 'feedback.csv', rows), GUIDE / 'issues.csv'))
    assert report['project_kind'] == 'real'
    assert report['status'] == 'criteria_not_met'
    assert report['core_chain_completed'] == 2 and report['comparison']['chain_completed'] == 3


def test_rehearsals_never_count_as_specialists_or_pass_acceptance(tmp_path):
    rows = comparison_rows(session='rehearsal')
    report = summary(run(evidence(tmp_path, 'feedback.csv', rows), GUIDE / 'issues.csv', '--invited', '0'))
    assert report['status'] == 'awaiting_participants'
    assert report['rehearsals'] == 3 and report['started'] == 0
    assert report['core_independent_fraction_of_started'] is None
    assert report['comparison'] is None


@pytest.mark.parametrize(('field', 'value'), [
    ('scenario', ''), ('scenario', 'other'), ('session_kind', 'rehearsal'),
    ('session_kind', ''), ('project_kind', 'real'), ('project_kind', 'unknown'),
    ('step_result', ''),
])
def test_mixed_or_ambiguous_round_rejected_without_leaking_evidence(tmp_path, field, value):
    rows = comparison_rows()
    rows[-1][field] = value
    result = run(evidence(tmp_path, 'feedback.csv', rows), GUIDE / 'issues.csv')
    assert result.returncode == 2 and not result.stdout
    assert 'feedback.csv:' in result.stderr and 'Keep this observation private' not in result.stderr


def test_old_template_keeps_its_own_step_five_and_unknown_origin(tmp_path):
    rows = recorded_steps('P01')
    rows[4].update(step_result='failed', completed_without_help='false')
    report = summary(run(evidence(tmp_path, 'feedback.csv', rows), GUIDE / 'issues.csv'))
    assert report['scenario'] == 'original-v1' and report['comparison'] is None
    assert report['session_kind'] is None and report['project_kind'] is None
    assert report['core_chain_completed'] == 0


def test_partial_round_metadata_header_is_rejected(tmp_path):
    rows = comparison_rows()
    path = evidence(tmp_path, 'feedback.csv', rows)
    # Remove the entire column so a row-length error cannot mask the missing metadata.
    with path.open(encoding='utf-8-sig', newline='') as stream:
        table = list(csv.reader(stream))
    index = table[0].index('project_kind')
    with path.open('w', encoding='utf-8', newline='') as stream:
        csv.writer(stream).writerows(row[:index] + row[index + 1:] for row in table)
    result = run(path, GUIDE / 'issues.csv')
    assert result.returncode == 2 and not result.stdout
    assert 'incomplete round metadata header' in result.stderr


def test_interrupted_sessions_count_as_started_but_cannot_pass(tmp_path):
    rows = []
    for code in ('P01', 'P02', 'P03'):
        steps = recorded_steps(code)
        rows.append(dict(steps[0], scenario='comparison-v1', session_kind='specialist',
                         project_kind='synthetic'))
        rows.append(dict(steps[2], scenario='comparison-v1', session_kind='specialist',
                         project_kind='synthetic', step_result='skipped', completed_without_help='',
                         elapsed_seconds='', observation='Session interrupted'))
    report = summary(run(evidence(tmp_path, 'feedback.csv', rows), GUIDE / 'issues.csv'))
    assert report['started'] == 3
    assert report['core_chain_completed'] == 0
    assert report['status'] == 'incomplete_observations'


@pytest.mark.parametrize('assisted_step', [5, 6, 7])
def test_comparison_help_affects_only_the_independent_comparison_total(tmp_path, assisted_step):
    rows = comparison_rows()
    rows[assisted_step - 1].update(completed_without_help='false', hints_count=1)
    report = summary(run(evidence(tmp_path, 'feedback.csv', rows), GUIDE / 'issues.csv'))
    assert report['core_chain_completed_without_help'] == 3
    assert report['comparison']['chain_completed'] == 3
    assert report['comparison']['chain_completed_without_help'] == 2
