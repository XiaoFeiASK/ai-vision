"""Serialize work admission with Space archive."""

import sqlalchemy as sa
from alembic import op

revision = "014"
down_revision = "013"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "agentlens_space_admission_cancel",
        sa.Column("space_uuid", sa.String(64), primary_key=True),
        sa.Column("operation_id", sa.String(64), primary_key=True),
    )
    op.create_table(
        "agentlens_space_admission",
        sa.Column("space_uuid", sa.String(64), primary_key=True),
        sa.Column("archived", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column("seal_id", sa.String(64), nullable=True),
    )


def downgrade() -> None:
    op.drop_table("agentlens_space_admission")
    op.drop_table("agentlens_space_admission_cancel")
