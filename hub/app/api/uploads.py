"""Uploads of own audio files from the phone (FR-5): stream to staging → edit tags → import into an album."""

from __future__ import annotations

import asyncio
import json
import logging
import mimetypes
import shutil
import uuid
from pathlib import Path
from typing import Literal

from fastapi import APIRouter, Depends, File, Form, HTTPException, Query, UploadFile
from fastapi.responses import FileResponse, Response
from pydantic import BaseModel, Field, ValidationError
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.schemas import UploadCommitIn, UploadCommitOut, UploadOut
from app.auth import admin_user, current_user
from app.community import message
from app.config import get_settings
from app.db import get_session, session_scope
from app.events import bus
from app.jobs.downloads import enqueue_scan
from app.jobs.queue import notify
from app.library import probe, tagger
from app.library.catalog_link import require_free_catalog_link, validate_catalog_link
from app.library.importer import ImportSpec, begin_library_write, import_file
from app.library.owned import find_existing
from app.matching.normalize import fingerprint, normalize_artist
from app.models import Album, Upload, UploadSubmission, User, UserPolicy

log = logging.getLogger(__name__)
router = APIRouter(prefix="/api/uploads", tags=["uploads"])

CHUNK = 1024 * 1024
COVER_LIMIT = 12 * CHUNK
NO_STORE = {"Cache-Control": "private, no-store"}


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
    if u.status == "pending_review":
        raise HTTPException(409, "Файл ожидает проверки")
    if u.status == "imported":
        raise HTTPException(409, "Файл уже импортирован в библиотеку")
    _abs(u).unlink(missing_ok=True)
    u.status = "discarded"
    return {"ok": True}


@router.post("/review")
async def review_uploads(body: UploadCommitIn, user: User = Depends(current_user),
                         s: AsyncSession = Depends(get_session, scope="function")):
    return await _review_uploads(body, user, s)


async def _review_uploads(body, user, s):
    selected = await s.get(Album, body.album.album_id) if body.album.album_id else None
    title = selected.title if selected else body.album.title
    album_artist = selected.album_artist if selected else body.album.album_artist
    suggested = None
    if body.album.mode == "new" and title and album_artist:
        rows = await s.scalars(select(Album).where(func.lower(Album.title) == func.lower(title.strip())).limit(30))
        suggested = next((a for a in rows if normalize_artist(a.album_artist).latin
                          == normalize_artist(album_artist).latin and (not body.album.year or a.year == body.album.year)), None)
    seen = {}
    tracks = []
    for i, tr in enumerate(body.tracks):
        u = await _own(s, user, tr.upload_id)
        tags = u.probed_tags_json or {}
        duration = tags.get("duration_s")
        prior = await find_existing(s, artist=tr.artist, title=tr.title,
                                    duration_s=round(duration) if duration else None,
                                    deezer_track_id=tr.catalog_ref[3:] if tr.catalog_ref else None)
        key = (fingerprint(tr.artist, tr.title), tr.catalog_ref)
        duplicate = (
            {"title": prior.title, "artist": prior.artist, "album_id": prior.album_id,
             "duration_s": prior.duration_s, "track_no": None}
            if prior else seen.get(key)
        )
        tracks.append({"id": u.id, "title": tr.title, "artist": tr.artist, "track_no": tr.track_no or i + 1,
                       "disc_no": tr.disc_no or 1, "duplicate": duplicate is not None, "duplicate_of": duplicate,
                       "filename": u.orig_name, "duration_s": duration})
        seen.setdefault(key, {"title": tr.title, "artist": tr.artist, "album_id": None,
                              "duration_s": duration, "track_no": tr.track_no or i + 1})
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
    if user.is_admin:
        cover_bytes = await cover.read() if cover is not None else None
        return await _publish(body, cover_bytes, user, s)

    cover_bytes = await cover.read(COVER_LIMIT + 1) if cover is not None else None
    if cover_bytes and len(cover_bytes) > COVER_LIMIT:
        raise HTTPException(413, "Обложка больше 12 МБ")

    if body.cover_from_upload_id and not cover_bytes:
        cover_upload = await _own(s, user, body.cover_from_upload_id)
        cover_bytes = await asyncio.to_thread(tagger.read_cover, _abs(cover_upload))
        if cover_bytes and len(cover_bytes) > COVER_LIMIT:
            raise HTTPException(413, "Обложка больше 12 МБ")
    body.cover_from_upload_id = None
    await begin_library_write(s)
    uploads = [await _own(s, user, tr.upload_id) for tr in body.tracks]
    if any(u.status != "uploaded" or not _abs(u).is_file() for u in uploads):
        raise HTTPException(409, "Один из файлов уже обработан или отсутствует")
    if body.album.mode == "existing":
        if not await s.get(Album, body.album.album_id or 0):
            raise HTTPException(404, "Альбом не найден")
    elif not (body.album.title or "").strip() or not (body.album.album_artist or "").strip():
        raise HTTPException(400, "Укажите название и исполнителя альбома")
    pending = await s.scalar(select(func.count()).select_from(UploadSubmission).where(
        UploadSubmission.user_id == user.id, UploadSubmission.status == "pending"))
    if pending >= 20:
        raise HTTPException(429, "Не более 20 заявок на проверке")
    submission = UploadSubmission(user_id=user.id, payload=body.model_dump(), cover=cover_bytes)
    s.add(submission)
    for u in uploads:
        u.status = "pending_review"
    await s.flush()
    return UploadCommitOut(imported=0, submission_id=submission.id)


async def _publish(body, cover_bytes, user, s, submission=None):
    state = "pending_review" if submission else "uploaded"
    uploads = {tr.upload_id: await _own(s, user, tr.upload_id) for tr in body.tracks}
    links: dict[int, str] = {}
    for tr in body.tracks:
        u = uploads[tr.upload_id]
        if tr.catalog_ref and u.status == state:
            links[tr.upload_id] = await validate_catalog_link(
                tr.catalog_ref, tr.artist, tr.title, (u.probed_tags_json or {}).get("duration_s"),
            )
    if len(set(links.values())) != len(links):
        raise HTTPException(422, "Привяжите только один из файлов к каждой записи каталога")
    await begin_library_write(s)
    if submission:
        await s.refresh(submission, attribute_names=["status"])
        if submission.status != "pending":
            raise HTTPException(409, "Заявка уже рассмотрена")
    for u in uploads.values():
        await s.refresh(u, attribute_names=["status"])
    if not any(u.status == state for u in uploads.values()):
        raise HTTPException(409, "Выбранные файлы уже обработаны или удалены")
    for upload_id, track_id in links.items():
        if uploads[upload_id].status != state:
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

    if not cover_bytes and body.cover_from_upload_id:
        cu = await _own(s, user, body.cover_from_upload_id)
        cover_bytes = await asyncio.to_thread(tagger.read_cover, _abs(cu))

    imported = 0
    linked = set()
    for i, tr in enumerate(body.tracks):
        u = uploads[tr.upload_id]
        if u.status != state:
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
    if submission:
        if not imported:
            raise HTTPException(422, "Не удалось импортировать файлы заявки")
        submission.status, submission.album_id, submission.imported = "published", album.id, imported
        submission.cover = None
        if imported < len(body.tracks):
            submission.note = f"Опубликовано {imported} из {len(body.tracks)} треков"
        await message(s, user.id, f"Заявка №{submission.id} опубликована. {submission.note}".strip(),
                      f"/library/album/{album.id}")
    await enqueue_scan(s)
    await s.commit()
    if linked:
        from app.listen import invalidate_choices
        await invalidate_choices(linked)
    notify()
    bus.publish(user.id, "library", {"kind": "imported", "album_id": album.id})
    return UploadCommitOut(album_id=album.id, imported=imported)


def submission_out(row):
    return {"id": row.id, "status": row.status, "note": row.note, "created_at": row.created_at,
            "album_id": row.album_id, "imported": row.imported, "count": len(row.payload["tracks"]),
            "title": row.payload["album"].get("title") or row.payload["tracks"][0]["title"]}


@router.get("/submissions")
async def submissions(response: Response, user: User = Depends(current_user),
                      s: AsyncSession = Depends(get_session, scope="function")):
    response.headers.update(NO_STORE)
    rows = await s.scalars(select(UploadSubmission).where(UploadSubmission.user_id == user.id)
                           .order_by(UploadSubmission.id.desc()).limit(50))
    return [submission_out(row) for row in rows]


@router.get("/submissions/{submission_id}/draft")
async def rejected_draft(submission_id: int, response: Response, user: User = Depends(current_user),
                         s: AsyncSession = Depends(get_session, scope="function")):
    response.headers.update(NO_STORE)
    row = await s.get(UploadSubmission, submission_id)
    if row is None or row.user_id != user.id:
        raise HTTPException(404, "Заявка не найдена")
    if row.status != "rejected":
        raise HTTPException(409, "Исправить можно отклонённую заявку")
    payload = UploadCommitIn.model_validate(row.payload)
    uploads = []
    for track in payload.tracks:
        u = await _own(s, user, track.upload_id)
        if u.status != "uploaded" or not _abs(u).is_file():
            raise HTTPException(409, "Файл уже отправлен на проверку, опубликован или удалён")
        uploads.append(upload_out(u))
    return {"payload": payload, "uploads": uploads}


@router.get("/moderation")
async def moderation(response: Response, status: Literal["pending", "published", "rejected"] = "pending",
                     before: int | None = Query(default=None, gt=0),
                     admin: User = Depends(admin_user), s: AsyncSession = Depends(get_session, scope="function")):
    response.headers.update(NO_STORE)
    stmt = select(UploadSubmission, User.nd_username).join(User).where(UploadSubmission.status == status)
    if before:
        stmt = stmt.where(UploadSubmission.id < before)
    rows = (await s.execute(stmt.order_by(UploadSubmission.id.desc()).limit(31))).all()
    return {"items": [{**submission_out(row), "username": name} for row, name in rows[:30]],
            "next": rows[29][0].id if len(rows) > 30 else None}


async def submission_for(s, submission_id):
    row = await s.get(UploadSubmission, submission_id)
    if row is None:
        raise HTTPException(404, "Заявка не найдена")
    return row


@router.get("/moderation/{submission_id}")
async def moderation_details(submission_id: int, response: Response, admin: User = Depends(admin_user),
                             s: AsyncSession = Depends(get_session, scope="function")):
    response.headers.update(NO_STORE)
    row = await submission_for(s, submission_id)
    author = await s.get(User, row.user_id)
    summary = await _review_uploads(UploadCommitIn.model_validate(row.payload), author, s)
    return {**summary, "submission_id": row.id}


@router.get("/moderation/{submission_id}/audio/{upload_id}")
async def moderation_audio(submission_id: int, upload_id: int, admin: User = Depends(admin_user),
                           s: AsyncSession = Depends(get_session, scope="function")):
    row = await submission_for(s, submission_id)
    if row.status != "pending" or not any(track["upload_id"] == upload_id for track in row.payload["tracks"]):
        raise HTTPException(404, "Файл недоступен")
    author = await s.get(User, row.user_id)
    upload_row = await _own(s, author, upload_id)
    path = _abs(upload_row)
    if upload_row.status != "pending_review" or not path.is_file():
        raise HTTPException(404, "Файл недоступен")
    media_type = mimetypes.guess_type(upload_row.orig_name)[0] or "application/octet-stream"
    return FileResponse(path, media_type=media_type if media_type.startswith("audio/") else "application/octet-stream",
                        headers={**NO_STORE, "X-Content-Type-Options": "nosniff"})


class ModerationDecision(BaseModel):
    decision: Literal["publish", "reject"]
    note: str = Field(default="", max_length=500)


@router.post("/moderation/{submission_id}")
async def moderate(submission_id: int, body: ModerationDecision, admin: User = Depends(admin_user),
                   s: AsyncSession = Depends(get_session, scope="function")):
    row = await submission_for(s, submission_id)
    if row.status != "pending":
        raise HTTPException(409, "Заявка уже рассмотрена")
    author = await s.get(User, row.user_id)
    payload = UploadCommitIn.model_validate(row.payload)
    if body.decision == "publish":
        await s.refresh(row, attribute_names=["cover"])
        return await _publish(payload, row.cover, author, s, row)
    note = body.note.strip()
    if not note:
        raise HTTPException(422, "Укажите причину отклонения")
    await begin_library_write(s)
    await s.refresh(row, attribute_names=["status"])
    if row.status != "pending":
        raise HTTPException(409, "Заявка уже рассмотрена")
    row.status, row.note, row.cover = "rejected", note, None
    for track in payload.tracks:
        u = await _own(s, author, track.upload_id)
        if u.status == "pending_review":
            u.status = "uploaded"
            if _abs(u).is_file():
                _abs(u).touch(exist_ok=True)
    await message(s, author.id, f"Заявка №{row.id} отклонена. {note}", "/upload")
    return {"ok": True}


async def cleanup_uploads():
    async with session_scope() as s:
        await begin_library_write(s)
        protected = set(await s.scalars(select(Upload.staging_path).where(Upload.status == "pending_review")))
        return await asyncio.to_thread(purge_stale_uploads, protected=protected)


def purge_stale_uploads(days: int = 7, *, protected: set[str] = frozenset()) -> int:
    """Remove staged upload files never committed (called by the daily housekeeping)."""
    import time

    root = get_settings().staging_dir / "uploads"
    if not root.is_dir():
        return 0
    cutoff = time.time() - days * 86400
    n = 0
    for p in root.rglob("*"):
        if str(p.relative_to(root.parent)).replace("\\", "/") in protected:
            continue
        if p.is_file() and p.stat().st_mtime < cutoff:
            p.unlink(missing_ok=True)
            n += 1
    shutil.rmtree(root / "_tmp", ignore_errors=True)
    return n
