"""Account-owned Co-Pilot history. Leave the legacy unowned SQLite file untouched."""

import sqlalchemy as sa
from alembic import op

revision = "a6c8d359ef21"
down_revision = "f1c22edb743a"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "copilot_chats",
        sa.Column("id", sa.String(32), primary_key=True),
        sa.Column("owner_user_id", sa.Uuid(as_uuid=True), nullable=False),
        sa.Column("title", sa.String(60), nullable=False),
        sa.Column("created_at", sa.BigInteger(), nullable=False),
        sa.Column("updated_at", sa.BigInteger(), nullable=False),
        sa.Column("turn_count", sa.Integer(), nullable=False),
        sa.ForeignKeyConstraint(
            ["owner_user_id"], ["users.id"], name="fk_copilot_chats_owner", ondelete="RESTRICT",
        ),
    )
    op.create_index(
        "ix_copilot_chats_owner_updated", "copilot_chats", ["owner_user_id", "updated_at", "id"],
    )
    op.create_table(
        "copilot_turns",
        sa.Column("chat_id", sa.String(32), primary_key=True),
        sa.Column("turn_no", sa.Integer(), primary_key=True),
        sa.Column("question", sa.Text(), nullable=False),
        sa.Column("answer", sa.Text(), nullable=False),
        sa.Column("citations", sa.JSON(), nullable=False),
        sa.Column("created_at", sa.BigInteger(), nullable=False),
        sa.ForeignKeyConstraint(
            ["chat_id"], ["copilot_chats.id"], name="fk_copilot_turns_chat", ondelete="CASCADE",
        ),
    )


def downgrade():
    connection = op.get_bind()
    if connection.dialect.name == "postgresql":
        op.execute("LOCK TABLE copilot_chats, copilot_turns IN ACCESS EXCLUSIVE MODE")
    if connection.scalar(sa.text("SELECT 1 FROM copilot_chats LIMIT 1")) or connection.scalar(
        sa.text("SELECT 1 FROM copilot_turns LIMIT 1")
    ):
        raise RuntimeError("Refusing to drop saved Co-Pilot conversations")
    op.drop_table("copilot_turns")
    op.drop_table("copilot_chats")
