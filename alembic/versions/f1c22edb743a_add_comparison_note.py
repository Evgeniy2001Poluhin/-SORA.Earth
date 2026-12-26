"""Store an optional specialist conclusion on a saved variant."""

import sqlalchemy as sa
from alembic import op

revision = "f1c22edb743a"
down_revision = "d7f2c8a9e431"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("evaluations", sa.Column("comparison_note", sa.String(240), nullable=True))


def downgrade():
    op.drop_column("evaluations", "comparison_note")
