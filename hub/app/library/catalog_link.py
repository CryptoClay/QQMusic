"""Validate catalog identity before a library file can serve a catalog reference."""
import asyncio

from fastapi import HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import select

from app.catalog.deezer import CatalogNotFound
from app.config import get_settings
from app.matching.normalize import fingerprint, normalize_title
from app.matching.select import version_kind
from app.models import Track
from app.services import svc


class CatalogLinkIn(BaseModel):
    catalog_ref: str | None = Field(pattern=r"^dz:\d{1,32}$")


async def validate_catalog_link(ref: str, artist: str, title: str, duration: float | None) -> str:
    track_id = ref.split(":", 1)[1]
    if svc.deezer is None:
        raise HTTPException(503, "Каталог сейчас недоступен")
    try:
        async with asyncio.timeout(8):
            entry = await svc.deezer.get_track(track_id)
    except CatalogNotFound as error:
        raise HTTPException(404, "Запись не найдена в каталоге") from error
    except Exception as error:
        raise HTTPException(503, "Не удалось проверить запись в каталоге") from error
    if (fingerprint(artist, title) != fingerprint(entry.artist, entry.title)
            or version_kind(normalize_title(title).version) != version_kind(normalize_title(entry.title).version)
            or not duration or not entry.duration_s or abs(duration - entry.duration_s) > 8):
        raise HTTPException(422, "Для привязки должны совпадать исполнитель, название, версия и длительность")
    return entry.id


async def require_free_catalog_link(s, track_id: str, *, except_id: int | None = None) -> None:
    stmt = select(Track).where(Track.deezer_track_id == track_id)
    if except_id is not None:
        stmt = stmt.where(Track.id != except_id)
    root = get_settings().library_dir
    if any((root / match.path).is_file() for match in await s.scalars(stmt)):
        raise HTTPException(409, "К этой записи каталога уже привязан файл из библиотеки")
