"""Add immutable calculation provenance to saved evaluations.

Existing rows stay null. Their provenance cannot be inferred honestly from the
models and reference tables that happen to be current during this migration.
"""
import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql


revision = "c6e4a91d2b70"
down_revision = "ab38fbd20f71"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column(
        "evaluations",
        sa.Column(
            "calculation_provenance",
            sa.JSON().with_variant(postgresql.JSONB(), "postgresql"),
            nullable=True,
        ),
    )


def downgrade():
    op.drop_column("evaluations", "calculation_provenance")
