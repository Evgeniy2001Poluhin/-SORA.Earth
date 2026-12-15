#!/usr/bin/env python3
"""Summarize a synthetic pilot round without emitting participant notes or identifiers."""

import argparse
import csv
import json
import re
import sys
from dataclasses import dataclass
from datetime import date
from pathlib import Path
from statistics import median

STEPS = frozenset(range(1, 8))
CORE_STEPS = (1, 3, 4, 5)
FEEDBACK_FIELDS = frozenset({
    'participant_code', 'role', 'release_sha', 'utc_date', 'step',
    'completed_without_help', 'elapsed_seconds', 'hints_count', 'observation',
})
EVIDENCE_FIELDS = {'step_result', 'probability_understood'}
ISSUE_FIELDS = frozenset({
    'issue_id', 'participant_code', 'step', 'severity', 'reproduction', 'expected',
    'observed', 'decision', 'owner', 'status',
})
BLOCKING_SEVERITIES = {'blocker', 'critical'}


@dataclass(frozen=True)
class Step:
    completed: bool | None
    independent: bool
    attempted: bool | None
    elapsed: int | None
    probability_understood: bool | None


def records(path, required, optional=()):
    with path.open(encoding='utf-8-sig', newline='') as stream:
        reader = csv.DictReader(stream, strict=True)
        fields = reader.fieldnames or []
        if len(set(fields)) != len(fields) or not required <= set(fields) <= required.union(optional):
            raise ValueError(f'{path.name}: unexpected CSV header')
        for row in reader:
            location = f'{path.name}:{reader.line_num}'
            if None in row or any(value is None for value in row.values()):
                raise ValueError(f'{location}: wrong number of columns')
            yield location, {key: value.strip() for key, value in row.items()}


def nonnegative(value, location, field):
    if not value:
        return None
    if not re.fullmatch(r'[0-9]+', value):
        raise ValueError(f'{location}: {field} must be a non-negative integer')
    return int(value)


def flag(value, location, field):
    value = value.lower()
    if not value:
        return None
    if value not in {'true', 'false'}:
        raise ValueError(f'{location}: {field} must be true, false or empty')
    return value == 'true'


def read_feedback(path):
    people = {}
    releases = set()
    for loc, row in records(path, FEEDBACK_FIELDS, EVIDENCE_FIELDS):
        code, release = row['participant_code'], row['release_sha'].lower()
        number = nonnegative(row['step'], loc, 'step')
        if not code or number not in STEPS:
            raise ValueError(f'{loc}: a participant code and step 1–7 are required')
        if not re.fullmatch(r'[0-9a-f]{40}', release):
            raise ValueError(f'{loc}: release_sha must be a full Git SHA')
        try:
            utc_date = date.fromisoformat(row['utc_date'])
        except ValueError:
            raise ValueError(f'{loc}: utc_date must be YYYY-MM-DD') from None
        if utc_date.isoformat() != row['utc_date']:
            raise ValueError(f'{loc}: utc_date must be YYYY-MM-DD')
        steps = people.setdefault(code, {})
        if number in steps:
            raise ValueError(f'{loc}: duplicate participant step')

        outcome = row.get('step_result', '').lower()
        if outcome not in {'', 'completed', 'failed', 'skipped'}:
            raise ValueError(f'{loc}: invalid step_result')
        independent = flag(row['completed_without_help'], loc, 'completed_without_help')
        elapsed = nonnegative(row['elapsed_seconds'], loc, 'elapsed_seconds')
        hints = nonnegative(row['hints_count'], loc, 'hints_count')
        understood = flag(row.get('probability_understood', ''), loc, 'probability_understood')
        if understood is not None and (number != 2 or outcome == 'skipped'):
            raise ValueError(f'{loc}: record probability_understood only for an attempted step 2')
        if independent and (outcome in {'failed', 'skipped'} or hints is None or hints > 0):
            raise ValueError(f'{loc}: independent completion requires zero hints and a completed step')
        if outcome == 'completed' and independent is None:
            raise ValueError(f'{loc}: completed steps must record whether help was used')
        if outcome == 'skipped' and not row['observation']:
            raise ValueError(f'{loc}: record the reason for a skipped step')

        # Legacy rows can prove independent completion, but false alone used to
        # conflate completion with help, failure and a step that was not tried.
        completed = (outcome == 'completed') if outcome else (True if independent else None)
        attempted = (outcome != 'skipped') if outcome else (True if independent else None)
        steps[number] = Step(completed, bool(independent), attempted, elapsed, understood)
        releases.add(release)
    return people, releases


def read_issues(path):
    identifiers = set()
    open_count = blockers = 0
    for loc, row in records(path, ISSUE_FIELDS):
        identifier, severity, status = row['issue_id'], row['severity'].lower(), row['status'].lower()
        if not identifier or identifier in identifiers:
            raise ValueError(f'{loc}: issue_id must be present and unique')
        if severity not in BLOCKING_SEVERITIES | {'major', 'minor'}:
            raise ValueError(f'{loc}: invalid severity')
        if status not in {'open', 'in_progress', 'deferred', 'closed'}:
            raise ValueError(f'{loc}: invalid status')
        identifiers.add(identifier)
        if status != 'closed':
            open_count += 1
            blockers += int(severity in BLOCKING_SEVERITIES)
    return open_count, blockers


def summarize(feedback, issues, invited):
    people, releases = read_feedback(feedback)
    open_count, blockers = read_issues(issues)
    started = len(people)
    if invited is not None and invited < started:
        raise ValueError('invited must be at least the number of started participants')

    completed_all = fully_observed = attempted_all = independent_chains = completed_chains = understood = 0
    probability_recorded = 0
    chain_totals = []
    for steps in people.values():
        fully_observed += int(steps.keys() == STEPS and all(step.attempted is not None for step in steps.values()))
        attempted_all += int(steps.keys() == STEPS and all(step.attempted for step in steps.values()))
        completed_all += int(steps.keys() == STEPS and all(step.completed for step in steps.values()))
        understood += int(2 in steps and steps[2].probability_understood is True)
        probability_recorded += int(2 in steps and steps[2].probability_understood is not None)
        if all(n in steps and steps[n].completed for n in CORE_STEPS):
            completed_chains += 1
            independent_chains += int(all(steps[n].independent for n in CORE_STEPS))
            durations = [steps[n].elapsed for n in CORE_STEPS]
            if all(seconds is not None for seconds in durations):
                chain_totals.append(sum(durations))

    threshold_met = bool(started and independent_chains * 5 >= started * 4)
    if blockers:
        status = 'blocked_by_open_issue'
    elif not started:
        status = 'awaiting_participants'
    elif len(releases) != 1:
        status = 'mixed_releases'
    elif fully_observed < started or probability_recorded < started or started < 3:
        status = 'incomplete_observations'
    elif threshold_met and attempted_all == started and understood == started:
        status = 'criteria_met_for_owner_review'
    else:
        status = 'criteria_not_met'
    return {
        'status': status, 'release_sha': next(iter(releases)) if len(releases) == 1 else None,
        'invited': invited, 'started': started, 'participants_all_steps_observed': fully_observed,
        'participants_all_steps_attempted': attempted_all, 'participants_all_steps_completed': completed_all,
        'core_chain_completed': completed_chains, 'core_chain_completed_without_help': independent_chains,
        'core_independent_fraction_of_started': independent_chains / started if started else None,
        'core_independent_threshold_met': threshold_met, 'core_completed_with_recorded_time': len(chain_totals),
        'core_completed_median_step_seconds': median(chain_totals) if chain_totals else None,
        'participants_probability_limit_recorded': probability_recorded,
        'participants_understood_probability_limit': understood, 'open_issues': open_count,
        'open_blockers': blockers,
    }


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('feedback', type=Path)
    parser.add_argument('issues', type=Path)
    parser.add_argument('--invited', type=int)
    args = parser.parse_args(argv)
    try:
        result = summarize(args.feedback, args.issues, args.invited)
    except (ValueError, csv.Error, OSError) as exc:
        print(f'Invalid pilot evidence: {exc}', file=sys.stderr)
        return 2
    print(json.dumps(result, indent=2))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
