"""Explicit operator entrypoint; no default connection and no HTTP endpoint."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import sys
import uuid
import sqlalchemy as sa
from sqlalchemy.orm import sessionmaker
from app.services.pilot_owner_exit import owner_data_exit, verify_owner_data_exit, ExitRefused


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':'), allow_nan=False).encode()


def confirmation(envelope):
    return hashlib.sha256(canonical(envelope)).hexdigest()


def _pairs(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ExitRefused('duplicate JSON key')
        result[key] = value
    return result


def read_plan(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as handle:
        info = os.fstat(handle.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_mode & 0o077 or info.st_uid != os.getuid():
            raise ExitRefused('plan must be a private regular file owned by the operator')
        raw = handle.read(1024 * 1024 + 1)
    if len(raw) > 1024 * 1024:
        raise ExitRefused('plan too large')
    return json.loads(raw, object_pairs_hook=_pairs,
                      parse_constant=lambda _: (_ for _ in ()).throw(ExitRefused('non-finite JSON')))


def write_plan(path, value):
    # Never overwrite an earlier reviewed plan, or follow a symlink.
    raw = canonical(value) + b'\n'
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, 'wb') as handle:
        handle.write(raw)
        handle.flush()
        os.fsync(handle.fileno())


def parser():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--database-env', required=True, help='Name of environment variable holding the pilot connection URL')
    p.add_argument('--expected-database', required=True, choices=['sora_pilot', 'sora_exit_synthetic'])
    sub = p.add_subparsers(dest='operation', required=True)
    plan = sub.add_parser('plan')
    plan.add_argument('--actor', required=True, type=uuid.UUID)
    plan.add_argument('--owner', required=True, type=uuid.UUID)
    plan.add_argument('--out', required=True, type=Path)
    for name in ('apply', 'verify'):
        command = sub.add_parser(name)
        command.add_argument('--plan', required=True, type=Path)
        command.add_argument('--confirm-sha', required=True)
        command.add_argument('--confirm-owner', required=True, type=uuid.UUID)
    return p


def execute(args):
    # Check human confirmation before opening any database connection.
    envelope = None
    if args.operation in ('apply', 'verify'):
        envelope = read_plan(args.plan)
        if not isinstance(envelope, dict) or set(envelope) != {'target', 'plan'}:
            raise ExitRefused('invalid plan envelope')
        if not re.fullmatch('[0-9a-f]{64}', args.confirm_sha) or args.confirm_sha != confirmation(envelope):
            raise ExitRefused('confirmation SHA does not match the reviewed file')
        if not isinstance(envelope['plan'], dict):
            raise ExitRefused('invalid plan')
        if envelope['plan'].get('owner_id') != str(args.confirm_owner):
            raise ExitRefused('confirmation owner does not match the reviewed file')
    if not re.fullmatch('[A-Z][A-Z0-9_]*', args.database_env):
        raise ExitRefused('invalid environment variable name')
    raw = os.environ.get(args.database_env)
    if not raw:
        raise ExitRefused('explicit database URL required')
    url = sa.engine.make_url(raw)
    if url.drivername != 'postgresql+psycopg' or url.database != args.expected_database or not url.host or url.query:
        raise ExitRefused('only the explicitly named pilot PostgreSQL is supported')
    target = {'host': url.host, 'port': url.port or 5432, 'database': url.database}
    if envelope is not None and envelope['target'] != target:
        raise ExitRefused('connection does not match the reviewed target')
    engine = sa.create_engine(url, connect_args={'connect_timeout': 5}, hide_parameters=True)
    try:
        with engine.connect() as connection:
            if connection.execute(sa.text('SELECT current_database()')).scalar_one() != args.expected_database:
                raise ExitRefused('server database identity mismatch')
        factory = sessionmaker(bind=engine)
        if envelope is None:
            plan = owner_data_exit(factory, actor_id=args.actor, owner_id=args.owner)
            envelope = {'target': target, 'plan': plan}
            write_plan(args.out, envelope)
            return {'operation': 'plan', 'confirmation_sha256': confirmation(envelope),
                    'counts': {k: len(v) for k, v in plan['ids'].items()}, 'written': str(args.out), 'applied': False}
        if args.operation == 'verify':
            return verify_owner_data_exit(factory, expected_plan=envelope['plan'])
        return owner_data_exit(factory, actor_id=envelope['plan']['actor_id'],
                               owner_id=args.confirm_owner, expected_plan=envelope['plan'])
    finally:
        engine.dispose()


def main(argv=None):
    args = parser().parse_args(argv)
    try:
        result = execute(args)
    except sa.exc.SQLAlchemyError:
        print(json.dumps({'status': 'database_error', 'applied': 'unknown' if args.operation in ('apply', 'verify') else False,
                          'requires_review': args.operation in ('apply', 'verify'), 'retry': False}), file=sys.stderr)
        return 3
    except (ExitRefused, OSError, ValueError, TypeError):
        # Never echo URL, connection errors, credentials or plan contents.
        print(json.dumps({'status': 'refused', 'applied': 'unknown' if args.operation == 'verify' else False}), file=sys.stderr)
        return 2
    print(json.dumps(result, sort_keys=True))
    return 4 if result.get('requires_review') else 0


if __name__ == '__main__':
    raise SystemExit(main())
