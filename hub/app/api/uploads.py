"""Uploads of own audio files from the phone (FR-5): stream to staging → edit tags → import into an album."""

from __future__ import annotations

import asyncio
import json
import logging
import shutil
import uuid
from pathlib import Path

from fastapi import APIRouter, Depends, File, Form, HTTPException, UploadFile
from fastapi.responses import Response
from pydantic import ValidationError
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.schemas import UploadCommitIn, UploadCommitOut, UploadOut
from app.auth import current_user
from app.config import get_settings
from app.db import get_session
from app.events import bus
from app.jobs.downloads import enqueue_scan
from app.jobs.queue import notify
from app.library import probe, tagger
from app.library.catalog_link import require_free_catalog_link, validate_catalog_link
from app.library.importer import ImportSpec, begin_library_write, import_file
from app.library.owned import find_existing
from app.matching.normalize import fingerprint, normalize_artist
from app.models import Album, Upload, User, UserPolicy

log = logging.getLogger(__name__)
router = APIRouter(prefix="/api/uploads", tags=["uploads"])

CHUNK = 1024 * 1024


def upload_out(u: Upload) -> UploadOut:
    return UploadOut(id=u.id, orig_name=u.orig_name, size=u.size, status=u.status, tags=u.probed_tags_json or {},
                     error=u.error, created_at=u.created_at)


def _upload_dir(user_id: int) -> Path:
    d = get_settings().staging_dir / "uploads" / str(user_id)
    d.mkdir(parents=True, exist_ok=True)
    return d


def _abs(u: Upload) -> Path:
    return get_settings().staging_dir / Path(u.staging_path)


def _copy_limited(src, dest: Path, limit: int) -> int:
    n = 0
    with dest.open("wb") as out:
        while chunk := src.read(CHUNK):
            n += len(chunk)
            if n > limit:
                raise ValueError("too large")
            out.write(chunk)
    return n


async def upload_io(fn, *args):
    """Let a file operation close its descriptor before cancellation cleans up paths."""
    task = asyncio.create_task(asyncio.to_thread(fn, *args))
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:
        try:
            await task
        except Exception:
            pass
        raise


@router.post("", response_model=list[UploadOut])
async def upload(files: list[UploadFile] = File(...), user: User = Depends(current_user),
                 s: AsyncSession = Depends(get_session, scope="function")):
    cfg = get_settings().cfg.uploads
    limit = cfg.max_file_mb * 1024 * 1024
    policy = await s.get(UserPolicy, user.id)
    if policy and policy.upload_mb:
        limit = min(limit, policy.upload_mb * 1024 * 1024)
    out = []
    created = []
    try:
        for f in files:
            name = Path(f.filename or "file").name
            ext = name.rsplit(".", 1)[-1].lower() if "." in name else ""
            if ext not in cfg.extensions:
                raise HTTPException(415, f"Формат не поддерживается: {name}")
            rel = Path("uploads") / str(user.id) / f"{uuid.uuid4().hex}.{ext}"
            dest = get_settings().staging_dir / rel
            created.append(dest)
            _upload_dir(user.id)
            try:
                size = await upload_io(_copy_limited, f.file, dest, limit)
            except ValueError:
                dest.unlink(missing_ok=True)
                raise HTTPException(413, f"Файл больше {limit // (1024 * 1024)} МБ: {name}") from None
            try:
                tags = await upload_io(tagger.read_tags, dest)
            except Exception as e:
                dest.unlink(missing_ok=True)
                raise HTTPException(400, f"Не удалось прочитать файл {name}: {e}") from e
            if not tags.get("title"):
                tags["title"] = name.rsplit(".", 1)[0]
            from app.budgets import storage_budget
            try:
                await storage_budget(s, user.id, size)
            except HTTPException:
                dest.unlink(missing_ok=True)
                raise
            u = Upload(user_id=user.id, staging_path=rel.as_posix(), orig_name=name, size=size,
                       probed_tags_json=json.loads(json.dumps(tags, default=str)))
            s.add(u)
            await s.flush()
            out.append(upload_out(u))
    except BaseException:
        # The session rolls back the entire multipart batch. Remove every file
        # from this attempt too, including earlier successful parts.
        for path in created:
            await asyncio.to_thread(path.unlink, missing_ok=True)
        raise

    return out


@router.get("", response_model=list[UploadOut])
async def list_uploads(status: str | None = "uploaded", user: User = Depends(current_user),
                       s: AsyncSession = Depends(get_session, scope="function")):
    stmt = select(Upload).where(Upload.user_id == user.id)
    if status:
        stmt = stmt.where(Upload.status == status)
    return [upload_out(u) for u in (await s.execute(stmt.order_by(Upload.id.desc()).limit(200))).scalars()]


async def _own(s: AsyncSession, user: User, upload_id: int) -> Upload:
    u = await s.get(Upload, upload_id)
    if u is None or u.user_id != user.id:
        raise HTTPException(404, "Файл не найден")
    return u


@router.get("/{upload_id}/cover")
async def cover(upload_id: int, user: User = Depends(current_user), s: AsyncSession = Depends(get_session, scope="function")):
    u = await _own(s, user, upload_id)
    p = _abs(u)
    data = await asyncio.to_thread(tagger.read_cover, p) if p.is_file() else None
    if not data:
        raise HTTPException(404, "Нет обложки")
    return Response(data, media_type="image/jpeg")


@router.delete("/{upload_id}")
async def remove(upload_id: int, user: User = Depends(current_user), s: AsyncSession = Depends(get_session, scope="function")):
    await begin_library_write(s)
    u = await _own(s, user, upload_id)
    if u.status == "imported":
        raise HTTPException(409, "Файл уже импортирован в библиотеку")
    _abs(u).unlink(missing_ok=True)
    u.status = "discarded"
    return {"ok": True}


@router.post("/review")
async def review_uploads(body: UploadCommitIn, user: User = Depends(current_user),
                         s: AsyncSession = Depends(get_session, scope="function")):
    selected = await s.get(Album, body.album.album_id) if body.album.album_id else None
    title = selected.title if selected else body.album.title
    album_artist = selected.album_artist if selected else body.album.album_artist
    suggested = None
    if body.album.mode == "new" and title and album_artist:
        rows = await s.scalars(select(Album).where(func.lower(Album.title) == func.lower(title.strip())).limit(30))
        suggested = next((a for a in rows if normalize_artist(a.album_artist).latin
                          == normalize_artist(album_artist).latin and (not body.album.year or a.year == body.album.year)), None)
    seen = set()
    tracks = []
    for i, tr in enumerate(body.tracks):
        u = await _own(s, user, tr.upload_id)
        tags = u.probed_tags_json or {}
        duration = tags.get("duration_s")
        prior = await find_existing(s, artist=tr.artist, title=tr.title,
                                    duration_s=round(duration) if duration else None,
                                    deezer_track_id=tr.catalog_ref[3:] if tr.catalog_ref else None)
        key = (fingerprint(tr.artist, tr.title), tr.catalog_ref)
        tracks.append({"id": u.id, "title": tr.title, "artist": tr.artist, "track_no": tr.track_no or i + 1,
                       "disc_no": tr.disc_no or 1, "duplicate": bool(prior or key in seen)})
        seen.add(key)
    return {"album": title, "album_artist": album_artist, "year": selected.year if selected else body.album.year,
            "genre": selected.genre if selected else body.album.genre,
            "release_type": selected.release_type if selected else body.album.release_type, "tracks": tracks,
            "suggestion": {"id": suggested.id, "title": suggested.title, "album_artist": suggested.album_artist}
            if suggested else None}


@router.post("/commit", response_model=UploadCommitOut)
async def commit(payload: str = Form(...), cover: UploadFile | None = File(None), user: User = Depends(current_user),
                 s: AsyncSession = Depends(get_session, scope="function")):
    try:
        body = UploadCommitIn.model_validate_json(payload)
    except ValidationError as e:
        raise HTTPException(422, f"Неверные данные формы: {e.errors()[:3]}") from e
    if not body.tracks:
        raise HTTPException(400, "Не выбраны файлы")

    if len({tr.upload_id for tr in body.tracks}) != len(body.tracks):
        raise HTTPException(422, "Один файл указан несколько раз")
    uploads = {tr.upload_id: await _own(s, user, tr.upload_id) for tr in body.tracks}
    links: dict[int, str] = {}
    for tr in body.tracks:
        u = uploads[tr.upload_id]
        if tr.catalog_ref and u.status == "uploaded":
            links[tr.upload_id] = await validate_catalog_link(
                tr.catalog_ref, tr.artist, tr.title, (u.probed_tags_json or {}).get("duration_s"),
            )
    if len(set(links.values())) != len(links):
        raise HTTPException(422, "Привяжите только один из файлов к каждой записи каталога")
    await begin_library_write(s)
    for u in uploads.values():
        await s.refresh(u, attribute_names=["status"])
    if not any(u.status == "uploaded" for u in uploads.values()):
        raise HTTPException(409, "Выбранные файлы уже обработаны или удалены")
    for upload_id, track_id in links.items():
        if uploads[upload_id].status != "uploaded":
            continue
        await require_free_catalog_link(s, track_id)

    if body.album.mode == "existing":
        album = await s.get(Album, body.album.album_id or 0)
        if album is None:
            raise HTTPException(404, "Альбом не найден")
    else:
        if not body.album.title or not body.album.album_artist:
            raise HTTPException(400, "Укажите название и исполнителя альбома")
        album = Album(uid=str(uuid.uuid4()), title=body.album.title.strip(),
                      album_artist=body.album.album_artist.strip(), year=body.album.year, genre=body.album.genre,
                      release_type=body.album.release_type or "album", created_by=user.id)
        s.add(album)
        await s.flush()

    cover_bytes: bytes | None = await cover.read() if cover is not None else None
    if not cover_bytes and body.cover_from_upload_id:
        cu = await _own(s, user, body.cover_from_upload_id)
        cover_bytes = await asyncio.to_thread(tagger.read_cover, _abs(cu))

    imported = 0
    linked = set()
    for i, tr in enumerate(body.tracks):
        u = uploads[tr.upload_id]
        if u.status != "uploaded":
            continue
        src = _abs(u)
        if not src.is_file():
            u.status, u.error = "failed", "файл пропал из staging"
            continue
        try:
            info = await probe.probe(src)
        except Exception as e:
            log.warning("probe failed for upload %s: %r", u.id, e)
            info = None
        spec = ImportSpec(
            artist=tr.artist.strip() or album.album_artist,
            title=tr.title.strip() or u.orig_name,
            album_id=album.id,
            track_no=tr.track_no or (i + 1),
            disc_no=tr.disc_no or 1,
            genre=tr.genre or album.genre,
            explicit=tr.explicit,
            cover=cover_bytes if i == 0 or cover_bytes else None,
            source="upload",
            source_url=u.orig_name,
            deezer_track_id=links.get(tr.upload_id),
            duration_s=round(info.duration_s) if info and info.duration_s else None,
            bitrate_kbps=info.bitrate_kbps if info else None,
            codec=info.codec if info else None,
            added_by=user.id,
        )
        try:
            track = await import_file(s, src, spec)
        except Exception as e:
            log.exception("upload import failed")
            u.status, u.error = "failed", str(e)[:500]
            continue
        u.status, u.track_id = "imported", track.id
        if track.deezer_track_id:
            linked.add(f"dz:{track.deezer_track_id}")
        imported += 1
    await enqueue_scan(s)
    await s.commit()
    if linked:
        from app.listen import invalidate_choices
        await invalidate_choices(linked)
    notify()
    bus.publish(user.id, "library", {"kind": "imported", "album_id": album.id})
    return UploadCommitOut(album_id=album.id, imported=imported)


def purge_stale_uploads(days: int = 7) -> int:
    """Remove staged upload files never committed (called by the daily housekeeping)."""
    import time

    root = get_settings().staging_dir / "uploads"
    if not root.is_dir():
        return 0
    cutoff = time.time() - days * 86400
    n = 0
    for p in root.rglob("*"):
        if p.is_file() and p.stat().st_mtime < cutoff:
            p.unlink(missing_ok=True)
            n += 1
    shutil.rmtree(root / "_tmp", ignore_errors=True)
    return n
