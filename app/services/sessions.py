"""Private Co-Pilot history in the account database.

Legacy SQLite conversations have no verified owner. Never open or import them.
"""
from __future__ import annotations

import time
from uuid import UUID, uuid4

import sqlalchemy as sa

from app import database as db
from app.database import CopilotChat as Chat, CopilotTurn as Turn


class ChatNotFound(Exception):
    """Missing and inaccessible chats have the same external behaviour."""


def _owned(owner: UUID, sid: str):
    return sa.and_(Chat.owner_user_id == owner, Chat.id == sid)


def _summary(chat: Chat) -> dict:
    return dict(id=chat.id, title=chat.title, created_at=chat.created_at, updated_at=chat.updated_at)


def list_sessions(owner: UUID, limit: int = 50) -> list[dict]:
    query = (
        sa.select(Chat).where(Chat.owner_user_id == owner)
        .order_by(Chat.updated_at.desc(), Chat.id.desc()).limit(limit)
    )
    with db.SessionLocal() as session:
        return [_summary(chat) for chat in session.scalars(query)]


def check_session(owner: UUID, sid: str) -> None:
    with db.SessionLocal() as session:
        if session.scalar(sa.select(Chat.id).where(_owned(owner, sid))) is None:
            raise ChatNotFound


def get_session(owner: UUID, sid: str) -> dict:
    # Read the header and its messages from a single owner-scoped snapshot.
    query = sa.select(Chat, Turn).join(Turn).where(_owned(owner, sid)).order_by(Turn.turn_no)
    with db.SessionLocal() as session:
        rows = session.execute(query).all()
        if not rows:
            raise ChatNotFound
        messages = []
        for _, turn in rows:
            for role, content in (("user", turn.question), ("assistant", turn.answer)):
                messages.append({
                    "id": f"{sid}-{turn.turn_no}-{role}",
                    "role": role, "content": content, "created_at": turn.created_at,
                    "citations": turn.citations if role == "assistant" else [],
                })
        return {**_summary(rows[0][0]), "messages": messages}


def append_turn(
    owner: UUID, sid: str | None, question: str, answer: str, citations: list[str],
) -> str:
    """Create only for an absent ID. Recheck ownership after slow inference."""
    now = time.time_ns() // 1_000_000
    with db.SessionLocal.begin() as session:
        if sid is None:
            sid = uuid4().hex
            number = 1
            session.add(Chat(
                id=sid, owner_user_id=owner, title=question[:60], turn_count=number,
                created_at=now, updated_at=now,
            ))
            session.flush()
        else:
            # Also serializes concurrent replies, even with identical timestamps.
            number = session.scalar(
                sa.update(Chat).where(_owned(owner, sid))
                .values(updated_at=now, turn_count=Chat.turn_count + 1)
                .returning(Chat.turn_count)
            )
            if number is None:
                raise ChatNotFound
        session.add(Turn(
            chat_id=sid, turn_no=number, question=question, answer=answer,
            citations=citations, created_at=now,
        ))
    return sid


def delete_session(owner: UUID, sid: str) -> None:
    with db.SessionLocal.begin() as session:
        deleted = session.scalar(sa.delete(Chat).where(_owned(owner, sid)).returning(Chat.id))
        if deleted is None:
            raise ChatNotFound
        # PostgreSQL cascades the delete. SQLite can have FK enforcement disabled.
        if session.get_bind().dialect.name == "sqlite":
            session.execute(sa.delete(Turn).where(Turn.chat_id == deleted))
