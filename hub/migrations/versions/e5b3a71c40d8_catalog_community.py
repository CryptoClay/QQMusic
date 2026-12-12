"""Reports and opt-in playlist publication."""
from alembic import op
import sqlalchemy as sa

revision = "e5b3a71c40d8"
down_revision = "a2e6b9f143cd"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("community_playlists", sa.Column("published", sa.Boolean(), server_default=sa.false(), nullable=False))
    op.add_column("community_playlists", sa.Column("description", sa.Text(), server_default="", nullable=False))
    op.execute("ALTER TABLE community_playlists ADD COLUMN saved_from_id INTEGER REFERENCES community_playlists(id) ON DELETE SET NULL")
    op.create_table(
        "track_reports",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("user_id", sa.Integer(), sa.ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
        sa.Column("ref", sa.String(200), nullable=False),
        sa.Column("artist", sa.String(512), nullable=False),
        sa.Column("title", sa.String(512), nullable=False),
        sa.Column("reason", sa.String(20), nullable=False),
        sa.Column("status", sa.String(20), nullable=False),
        sa.Column("created_at", sa.DateTime(), nullable=False),
    )
    op.create_index("ix_track_reports_user_id", "track_reports", ["user_id"])
    op.create_index("ix_track_reports_status", "track_reports", ["status"])


def downgrade():
    op.drop_table("track_reports")
    op.drop_column("community_playlists", "saved_from_id")
    op.drop_column("community_playlists", "description")
    op.drop_column("community_playlists", "published")
