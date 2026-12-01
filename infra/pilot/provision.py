"""One-time creation in the new isolated pilot DB; never reset existing users."""
import json
import os
import sys
from pathlib import Path
from urllib.parse import urlparse


def check_target(url):
    parsed = urlparse(url)
    if (parsed.scheme != 'postgresql+psycopg' or parsed.hostname != 'pilot-pg'
            or parsed.path != '/sora_pilot' or parsed.username != 'pilot'
            or parsed.port != 5432):
        raise ValueError('refusing non-pilot database')


def main():
    check_target(os.environ.get('DATABASE_URL', ''))
    sys.path.insert(0, '/app')
    from sqlalchemy import func, select
    from app import accounts
    from app.database import SessionLocal, User
    from app.passwords import _hash_password
    credentials = json.loads(Path('/pilot/accounts.json').read_text())
    assert len(credentials['specialists']) == 5
    with SessionLocal() as session:
        if session.scalar(select(func.count()).select_from(User)) != 0:
            raise RuntimeError('refusing an already provisioned database; inspect state, do not reset')
        accounts.bootstrap(session, credentials['bootstrap'], _hash_password)
        for item in credentials['specialists']:
            accounts.create_user(session, username=item['username'], password=item['password'],
                                 role='specialist', created_by=None, hash_password=_hash_password)
    print('Created five pilot specialists; no credentials printed.')


if __name__ == '__main__':
    main()
