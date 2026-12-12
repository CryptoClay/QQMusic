"""Public playlist discovery, upload reviews and track repair history."""

import sqlalchemy as sa
from alembic import op

revision = "1e68fd984c22"
down_revision = "e5b3a71c40d8"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("community_playlists", sa.Column("category", sa.String(20), nullable=False, server_default="general"))
    op.add_column("community_playlists", sa.Column("discovery_text", sa.Text(), nullable=False, server_default=""))
    op.add_column("community_playlists", sa.Column("published_at", sa.DateTime))
    conn = op.get_bind()
    conn.execute(sa.text("update community_playlists set published_at=updated_at where published=1"))
    rows = conn.execute(sa.text("select id, name, description from community_playlists")).all()
    if rows:
        conn.execute(sa.text("update community_playlists set discovery_text=:query where id=:id"),
                     [{"id": row.id, "query": (row.name + "\n" + row.description).casefold()} for row in rows])
    op.create_table("track_report_fixes", sa.Column("id", sa.Integer, primary_key=True),
                    sa.Column("report_id", sa.Integer, sa.ForeignKey("track_reports.id", ondelete="CASCADE"), nullable=False),
                    sa.Column("admin_id", sa.Integer, sa.ForeignKey("users.id", ondelete="SET NULL")),
                    sa.Column("undone_by", sa.Integer, sa.ForeignKey("users.id", ondelete="SET NULL")),
                    sa.Column("changes", sa.JSON, nullable=False),
                    sa.Column("created_at", sa.DateTime, nullable=False), sa.Column("undone_at", sa.DateTime))
    op.create_index("ix_track_report_fixes_report_id", "track_report_fixes", ["report_id"])
    op.create_table("upload_submissions", sa.Column("id", sa.Integer, primary_key=True),
                    sa.Column("user_id", sa.Integer, sa.ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
                    sa.Column("payload", sa.JSON, nullable=False), sa.Column("cover", sa.LargeBinary),
                    sa.Column("status", sa.String(20), nullable=False), sa.Column("note", sa.Text, nullable=False),
                    sa.Column("album_id", sa.Integer, sa.ForeignKey("albums.id", ondelete="SET NULL")),
                    sa.Column("imported", sa.Integer, nullable=False), sa.Column("created_at", sa.DateTime, nullable=False))
    op.create_index("ix_upload_submissions_user_id", "upload_submissions", ["user_id"])
    op.create_index("ix_upload_submissions_status", "upload_submissions", ["status"])


def downgrade():
    op.drop_table("upload_submissions")
    op.drop_table("track_report_fixes")
    op.drop_column("community_playlists", "published_at")
    op.drop_column("community_playlists", "discovery_text")
    op.drop_column("community_playlists", "category")
