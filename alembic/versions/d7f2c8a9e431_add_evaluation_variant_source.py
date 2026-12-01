"""Link a saved variant to its own original without changing either score."""
import sqlalchemy as sa
from alembic import op

revision = "d7f2c8a9e431"
down_revision = "c6e4a91d2b70"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("evaluations", sa.Column("source_evaluation_id", sa.Integer(), nullable=True))
    op.create_foreign_key("fk_evaluations_variant_source", "evaluations", "evaluations",
                          ["source_evaluation_id"], ["id"], ondelete="SET NULL")
    op.create_index("ix_evaluations_source_evaluation_id", "evaluations", ["source_evaluation_id"])


def downgrade():
    op.drop_index("ix_evaluations_source_evaluation_id", table_name="evaluations")
    op.drop_constraint("fk_evaluations_variant_source", "evaluations", type_="foreignkey")
    op.drop_column("evaluations", "source_evaluation_id")
