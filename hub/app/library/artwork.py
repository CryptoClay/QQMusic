"""Stable artwork URLs for tracks shared by the library and recommendation APIs."""

from urllib.parse import quote


def cover_url(cover_id: str | None, size: int = 300) -> str | None:
    return f"/api/nd/cover/{quote(cover_id, safe='')}?size={size}" if cover_id else None


def song_cover_url(song_id: str | None, size: int = 300) -> str | None:
    return cover_url(f"mf-{song_id}", size) if song_id else None
