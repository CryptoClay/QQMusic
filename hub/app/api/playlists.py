import asyncio
import hashlib
import json
import os
import secrets
import tempfile
import time
from pathlib import Path
from urllib.parse import quote

from fastapi import APIRouter, Depends, File, HTTPException, UploadFile
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field
from sqlalchemy import delete as delete_rows, func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app import listen
from app.api.downloads import create_batch
from app.api.medialib import nd_call, songs_out
from app.api.schemas import DownloadIn, PlaylistAddIn, PlaylistCreateIn, PlaylistOut, PlaylistPageOut, PlaylistRemoveIn
from app.auth import current_user, user_navidrome
from app.budgets import queue_budget
from app.catalog.deezer import CatalogNotFound
from app.config import get_settings
from app.db import get_session, session_scope
from app.jobs.downloads import create_items, item_ref, meta_from_catalog, query_from_track
from app.jobs.queue import enqueue, handler, notify
from app.library.tagger import prepare_cover
from app.models import DownloadBatch, DownloadItem, Job, PendingPlaylistAdd, PlayEvent, Track, User
from app.providers.base import Candidate, TrackQuery
from app.security import decrypt, encrypt
from app.services import svc

router = APIRouter(prefix="/api/playlists", tags=["playlists"])


def cover_path(user: User, playlist_id: str) -> Path:
    digest = hashlib.sha256(playlist_id.encode()).hexdigest()
    return get_settings().data_dir / "playlist-covers" / str(user.id) / f"{digest}.jpg"


def pl_out(p: dict, user: User | None = None) -> PlaylistOut:
    cover = None
    if user and p.get("owner") in (None, user.nd_username):
        path = cover_path(user, p["id"])
        try:
            cover = f"/api/playlists/{quote(p['id'], safe='')}/cover?v={path.stat().st_mtime_ns}"
        except FileNotFoundError:
            pass
    return PlaylistOut(id=p["id"], name=p.get("name", ""), song_count=p.get("songCount", 0),
                       duration_s=p.get("duration", 0), cover_art=p.get("coverArt"), cover_url=cover)


@router.get("", response_model=list[PlaylistOut])
async def list_playlists(recent: bool = False, user: User = Depends(current_user),
                         s: AsyncSession = Depends(get_session, scope="function")):
    playlists = owned_playlists(await nd_call(user, lambda nd: nd.get_playlists()), user)
    result = [pl_out(p, user) for p in playlists]
    if recent and result:
        rows = await s.execute(select(PlayEvent.context, func.max(PlayEvent.ts)).where(
            PlayEvent.user_id == user.id, PlayEvent.kind == "start", PlayEvent.context.like("playlist:%"),
        ).group_by(PlayEvent.context))
        played = dict(rows.tuples().all())
        for playlist in result:
            playlist.last_played_at = played.get(f"playlist:{playlist.id}")
    return result


@router.post("", response_model=PlaylistOut)
async def create_playlist(body: PlaylistCreateIn, user: User = Depends(current_user)):
    if not body.name.strip():
        raise HTTPException(400, "Введите название")
    nd = user_navidrome(user)
    try:
        p = await nd.create_playlist(body.name.strip())
    finally:
        await nd.aclose()
    return pl_out(p)


_playlist_lock = asyncio.Lock()
_save_catalog = "save_catalog_to_playlists"
_undo_delay_s = 20


class SaveTrackIn(BaseModel):
    ref: str = Field(min_length=1, max_length=512)
    playlist_ids: list[str] = Field(min_length=1, max_length=100)


class UndoSaveIn(BaseModel):
    token: str = Field(min_length=1, max_length=32_768)


def owned_playlists(playlists: list[dict], user: User) -> list[dict]:
    return [p for p in playlists if p.get("owner") in (None, user.nd_username)]


def song_ids(playlist: dict) -> list[str]:
    return [entry["id"] for entry in playlist.get("entry") or []]


def fingerprint(ids: list[str]) -> str:
    return hashlib.sha256(json.dumps(ids, separators=(",", ":")).encode()).hexdigest()


async def local_ids(s: AsyncSession, ref: str) -> list[str]:
    if ref.startswith("nd:") and ref[3:]:
        return [ref[3:]]
    if ref.startswith("dz:") and ref[3:].isdigit():
        return list((await s.scalars(select(Track.nd_song_id).where(
            Track.deezer_track_id == ref[3:], Track.nd_song_id.is_not(None),
        ).order_by(Track.id))).unique())
    if not listen.is_file_ref(ref):
        raise HTTPException(400, "Этот трек нельзя добавить в личный плейлист")
    return []


async def pending_destinations(s: AsyncSession, user: User, ref: str) -> set[str]:
    jobs = await s.scalars(select(Job.payload_json).where(
        Job.kind == _save_catalog, Job.status.in_(("queued", "running")),
        func.json_extract(Job.payload_json, "$.user_id") == user.id,
        func.json_extract(Job.payload_json, "$.ref") == ref,
    ))
    pending = {pid for payload in jobs for pid in payload["playlist_ids"]}
    additions = await s.execute(select(PendingPlaylistAdd.playlist_id, DownloadItem).join(
        DownloadItem, DownloadItem.id == PendingPlaylistAdd.download_item_id,
    ).where(PendingPlaylistAdd.user_id == user.id, DownloadItem.status.not_in(("failed", "cancelled"))))
    pending.update(pid for pid, item in additions if item_ref(item) == ref)
    return pending


@router.get("/track-memberships")
async def track_memberships(ref: str, user: User = Depends(current_user),
                            s: AsyncSession = Depends(get_session, scope="function")):
    ids = set(await local_ids(s, ref))
    pending = await pending_destinations(s, user, ref)
    limit = asyncio.Semaphore(6)

    async def membership(p: dict) -> dict:
        contains = False
        if ids and p.get("songCount") != 0:
            async with limit:
                try:
                    detail = await nd_call(user, lambda nd: nd.get_playlist(p["id"]))
                    contains = bool(ids.intersection(song_ids(detail))) if detail.get("id") else None
                except HTTPException:
                    contains = None
        return {**pl_out(p, user).model_dump(), "contains": contains, "pending": p["id"] in pending}

    playlists = owned_playlists(await nd_call(user, lambda nd: nd.get_playlists()), user)
    return await asyncio.gather(*(membership(p) for p in playlists))


@router.post("/save-track")
async def save_track(body: SaveTrackIn, user: User = Depends(current_user),
                     s: AsyncSession = Depends(get_session, scope="function")):
    async with _playlist_lock:
        ids = await local_ids(s, body.ref)
        owned = {p["id"] for p in owned_playlists(await nd_call(user, lambda nd: nd.get_playlists()), user)}
        targets = list(dict.fromkeys(body.playlist_ids))
        if not owned.issuperset(targets):
            raise HTTPException(403, "Можно сохранять треки только в свои плейлисты")
        pending = await pending_destinations(s, user, body.ref)
        targets = [pid for pid in targets if pid not in pending]
        result = {"added": 0, "queued": 0, "failed": [], "undo": None}
        undo = {"user": user.id, "expires": time.time() + 120}
        if ids:
            additions = []
            for pid in targets:
                try:
                    async def append(nd):
                        playlist = await nd.get_playlist(pid)
                        if not playlist.get("id"):
                            raise HTTPException(404, "Плейлист не найден")
                        current = song_ids(playlist)
                        if set(ids).intersection(current):
                            return None
                        await nd.update_playlist(pid, add=ids[:1])
                        return [pid, len(current), fingerprint(current + ids[:1])]

                    added = await nd_call(user, append)
                except HTTPException:
                    result["failed"].append(pid)
                    continue
                if added:
                    additions.append(added)
            result["added"] = len(additions)
            if additions:
                result["undo"] = encrypt(json.dumps({**undo, "entries": additions}))
        elif targets:
            save_id = secrets.token_urlsafe(16)
            job = await enqueue(s, _save_catalog, {
                "user_id": user.id, "ref": body.ref, "playlist_ids": targets, "save_id": save_id,
            }, delay_s=_undo_delay_s)
            await s.commit()
            notify()
            result["queued"] = len(targets)
            result["undo"] = encrypt(json.dumps({**undo, "job": job.id, "save_id": save_id}))
        return result


@handler(_save_catalog)
async def save_catalog_to_playlists(job: Job) -> None:
    payload = job.payload_json
    async with session_scope() as s:
        user = await s.get(User, payload["user_id"])
        if user is None:
            return
        title = f"playlist-save:{payload['save_id']}"
        previous = await s.scalar(select(DownloadBatch.id).where(
            DownloadBatch.user_id == user.id, DownloadBatch.origin == _save_catalog, DownloadBatch.title == title,
        ))
        if previous is not None:
            return
        owned = {p["id"] for p in owned_playlists(await nd_call(user, lambda nd: nd.get_playlists()), user)}
        targets = [pid for pid in payload["playlist_ids"] if pid in owned]
        if targets:
            await create_batch(s, user, DownloadIn(track_refs=[payload["ref"]]),
                               origin=_save_catalog, title=title, playlist_ids=targets)
    notify()


@router.post("/undo-save")
async def undo_save(body: UndoSaveIn, user: User = Depends(current_user),
                    s: AsyncSession = Depends(get_session, scope="function")):
    try:
        undo = json.loads(decrypt(body.token))
        if undo["user"] != user.id or undo["expires"] < time.time():
            raise ValueError
    except (RuntimeError, ValueError, KeyError) as e:
        raise HTTPException(400, "Действие больше нельзя отменить") from e

    if "job" in undo:
        job = (await s.execute(delete_rows(Job).where(
            Job.id == undo["job"], Job.kind == _save_catalog, Job.status == "queued", Job.attempts == 0,
            func.json_extract(Job.payload_json, "$.user_id") == user.id,
            func.json_extract(Job.payload_json, "$.save_id") == undo["save_id"],
        ).returning(Job.payload_json))).scalar_one_or_none()
        if job is None:
            raise HTTPException(409, "Сохранение уже запущено")
        return {"undone": len(job["playlist_ids"]), "failed": 0}

    undone = 0
    async with _playlist_lock:
        for pid, index, expected in undo["entries"]:
            async def remove_added(nd):
                playlist = await nd.get_playlist(pid)
                if playlist.get("owner") not in (None, user.nd_username):
                    return False
                if fingerprint(song_ids(playlist)) != expected:
                    return False
                await nd.update_playlist(pid, remove_indexes=[index])
                return True

            try:
                undone += int(await nd_call(user, remove_added))
            except HTTPException:
                continue
    return {"undone": undone, "failed": len(undo["entries"]) - undone}


class SaveCollectionIn(BaseModel):
    refs: list[str] = Field(min_length=1, max_length=5000)
    playlist_id: str | None = None
    name: str | None = Field(default=None, max_length=200)


async def collection_entry(ref: str) -> tuple[TrackQuery, dict, Candidate | None]:
    if ref.startswith("dz:") and ref[3:].isdigit() and svc.deezer is not None:
        try:
            track = await svc.deezer.get_track(ref[3:])
        except CatalogNotFound as e:
            raise HTTPException(404, "Один из треков больше не найден в каталоге") from e
        return query_from_track(track), meta_from_catalog(track), None
    candidate = None
    if listen.is_file_ref(ref):
        candidate = await listen.file_candidate(ref)
    elif ref.startswith("hm:") and ref[3:].isdigit():
        try:
            candidate = (await listen.choose(ref, full_only=True)).candidate
        except listen.ListenError as e:
            raise HTTPException(e.status, "Один из треков недоступен у источника") from e
    if candidate is not None:
        query = TrackQuery(artist=candidate.artist, title=candidate.title, duration_s=candidate.duration_s,
                           explicit=candidate.explicit)
        return query, {"track_ref": ref}, candidate
    raise HTTPException(400, "Источник одного из треков не позволяет сохранить его в плейлист")


async def playlist_for_edit(nd, playlist_id: str, user: User) -> dict:
    playlist = await nd.get_playlist(playlist_id)
    if not playlist.get("id"):
        raise HTTPException(404, "Плейлист не найден")
    if playlist.get("owner") not in (None, user.nd_username):
        raise HTTPException(403, "Этот плейлист принадлежит другому пользователю")
    return playlist


@router.post("/save-collection")
async def save_collection(body: SaveCollectionIn, user: User = Depends(current_user),
                          s: AsyncSession = Depends(get_session, scope="function")):
    name = (body.name or "").strip()
    if bool(body.playlist_id) == bool(name):
        raise HTTPException(400, "Выберите плейлист или введите название нового")
    if any(not ref or len(ref) > 512 or ref.startswith("nd:") and not ref[3:] for ref in body.refs):
        raise HTTPException(400, "Некорректный трек")
    remote = list(dict.fromkeys(ref for ref in body.refs if not ref.startswith("nd:")))
    if len(remote) > 200:
        raise HTTPException(400, "За раз можно сохранить до 200 треков из внешних источников")
    limit = asyncio.Semaphore(6)

    async def resolve(ref: str):
        async with limit:
            return await collection_entry(ref)

    resolved = dict(zip(remote, await asyncio.gather(*(resolve(ref) for ref in remote)), strict=True))
    async with _playlist_lock:
        async def store(nd):
            songs = [ref[3:] for ref in body.refs] if not remote else []
            if body.playlist_id:
                await playlist_for_edit(nd, body.playlist_id, user)
                if songs:
                    await nd.update_playlist(body.playlist_id, add=songs, form=True)
                return body.playlist_id
            created = await nd.create_playlist(name, songs, form=True)
            if not created.get("id"):
                raise HTTPException(502, "Не удалось создать плейлист")
            return created["id"]

        queued = sum(ref in resolved for ref in body.refs)
        if queued:
            await queue_budget(s, user.id, queued)
        elif body.playlist_id:
            # Serialize with a pending download inserting tracks back into this playlist.
            await s.execute(update(PendingPlaylistAdd).where(PendingPlaylistAdd.id == -1).values(position=0))
        pid = await nd_call(user, store)
        if remote:
            batch = DownloadBatch(user_id=user.id, origin="playlist-collection", target_playlist_id=pid)
            s.add(batch)
            await s.flush()
            for position, ref in enumerate(body.refs):
                if ref in resolved:
                    await create_items(s, batch, [resolved[ref]], start_position=position)
                else:
                    item = DownloadItem(batch_id=batch.id, user_id=user.id, status="done",
                                        query_json={"playlist_song_id": ref[3:]})
                    s.add(item)
                    await s.flush()
                    s.add(PendingPlaylistAdd(playlist_id=pid, user_id=user.id,
                                             download_item_id=item.id, position=position))
            await s.commit()
            notify()
    return {"playlist_id": pid, "queued": queued}


class PlaylistEditIn(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=200)
    order: list[int] | None = Field(default=None, max_length=10_000)
    order_version: str | None = None


@router.patch("/{playlist_id}")
async def edit_playlist(playlist_id: str, body: PlaylistEditIn, user: User = Depends(current_user),
                        s: AsyncSession = Depends(get_session, scope="function")):
    name = body.name.strip() if body.name is not None else None
    if name == "":
        raise HTTPException(400, "Введите название")

    async def apply(nd):
        playlist = await playlist_for_edit(nd, playlist_id, user)
        ids = song_ids(playlist)
        if body.order is not None:
            if body.order_version != fingerprint(ids):
                raise HTTPException(409, "Список треков изменился. Откройте редактирование заново")
            if len(set(body.order)) != len(body.order) or any(i < 0 or i >= len(ids) for i in body.order):
                raise HTTPException(400, "Некорректный порядок треков")
            await nd.replace_playlist_songs(playlist_id, [ids[i] for i in body.order])
        if name is not None and name != playlist.get("name"):
            await nd.update_playlist(playlist_id, name=name)

    async with _playlist_lock:
        if body.order is not None:
            # Take the same SQLite write lock as process_playlist_adds before reading the order.
            await s.execute(update(PendingPlaylistAdd).where(PendingPlaylistAdd.id == -1).values(position=0))
        await nd_call(user, apply)
    return {"ok": True}


@router.get("/{playlist_id}/cover")
async def playlist_cover(playlist_id: str, user: User = Depends(current_user)):
    path = cover_path(user, playlist_id)
    if not path.is_file():
        raise HTTPException(404, "Обложка не найдена")
    return FileResponse(path, media_type="image/jpeg", headers={"Cache-Control": "private, no-store"})


@router.put("/{playlist_id}/cover")
async def upload_playlist_cover(playlist_id: str, file: UploadFile = File(...),
                                user: User = Depends(current_user)):
    max_size = 5 * 1024 * 1024
    image = await file.read(max_size + 1)
    if len(image) > max_size:
        raise HTTPException(413, "Изображение должно быть не больше 5 МБ")
    try:
        prepared = await asyncio.to_thread(prepare_cover, image, 512)
    except ValueError as e:
        raise HTTPException(400, "Не удалось открыть изображение") from e
    async with _playlist_lock:
        await nd_call(user, lambda nd: playlist_for_edit(nd, playlist_id, user))
        path = cover_path(user, playlist_id)
        path.parent.mkdir(parents=True, exist_ok=True)
        temp = None
        try:
            with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as out:
                temp = Path(out.name)
                out.write(prepared)
            os.replace(temp, path)
        finally:
            if temp is not None:
                temp.unlink(missing_ok=True)
    return {"ok": True}


@router.post("/{playlist_id}/add")
async def add(playlist_id: str, body: PlaylistAddIn, user: User = Depends(current_user),
              s: AsyncSession = Depends(get_session, scope="function")):
    ids = list(body.song_ids)
    if body.library_track_ids:
        rows = (await s.execute(select(Track.id, Track.nd_song_id).where(Track.id.in_(body.library_track_ids)))).all()
        by_id = dict(rows)
        ids += [by_id[i] for i in body.library_track_ids if by_id.get(i)]
    if not ids:
        raise HTTPException(400, "Эти треки ещё не появились в Navidrome")
    async with _playlist_lock:
        nd = user_navidrome(user)
        try:
            await nd.update_playlist(playlist_id, add=ids)
        finally:
            await nd.aclose()
    return {"ok": True, "added": len(ids)}


@router.get("/{playlist_id}", response_model=PlaylistPageOut)
async def get_playlist(playlist_id: str, user: User = Depends(current_user),
                       s: AsyncSession = Depends(get_session, scope="function")):
    p = await nd_call(user, lambda nd: nd.get_playlist(playlist_id), not_found="Плейлист не найден")
    if not p.get("id"):
        raise HTTPException(404, "Плейлист не найден")
    return PlaylistPageOut(**pl_out(p, user).model_dump(), order_version=fingerprint(song_ids(p)),
                           tracks=await songs_out(s, p.get("entry") or []))


@router.post("/{playlist_id}/remove")
async def remove(playlist_id: str, body: PlaylistRemoveIn, user: User = Depends(current_user)):
    """Takes songs out by their positions (a song may be in a playlist twice)."""
    async with _playlist_lock:
        await nd_call(user, lambda nd: nd.update_playlist(playlist_id, remove_indexes=sorted(set(body.indexes))),
                      not_found="Плейлист не найден")
    return {"ok": True}


@router.delete("/{playlist_id}")
async def delete(playlist_id: str, user: User = Depends(current_user)):
    async with _playlist_lock:
        await nd_call(user, lambda nd: nd.delete_playlist(playlist_id), not_found="Плейлист не найден")
        cover_path(user, playlist_id).unlink(missing_ok=True)
    return {"ok": True}
