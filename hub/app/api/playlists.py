import asyncio
import hashlib
import json
import secrets
import time

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import delete as delete_rows, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app import listen
from app.api.downloads import create_batch
from app.api.medialib import nd_call, songs_out
from app.api.schemas import DownloadIn, PlaylistAddIn, PlaylistCreateIn, PlaylistOut, PlaylistPageOut, PlaylistRemoveIn
from app.auth import current_user, user_navidrome
from app.db import get_session, session_scope
from app.jobs.downloads import item_ref
from app.jobs.queue import enqueue, handler, notify
from app.models import DownloadBatch, DownloadItem, Job, PendingPlaylistAdd, PlayEvent, Track, User
from app.security import decrypt, encrypt

router = APIRouter(prefix="/api/playlists", tags=["playlists"])


def pl_out(p: dict) -> PlaylistOut:
    return PlaylistOut(id=p["id"], name=p.get("name", ""), song_count=p.get("songCount", 0),
                       duration_s=p.get("duration", 0), cover_art=p.get("coverArt"))


@router.get("", response_model=list[PlaylistOut])
async def list_playlists(recent: bool = False, user: User = Depends(current_user),
                         s: AsyncSession = Depends(get_session, scope="function")):
    playlists = owned_playlists(await nd_call(user, lambda nd: nd.get_playlists()), user)
    result = [pl_out(p) for p in playlists]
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
        return {**pl_out(p).model_dump(), "contains": contains, "pending": p["id"] in pending}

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
    return PlaylistPageOut(**pl_out(p).model_dump(), tracks=await songs_out(s, p.get("entry") or []))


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
    return {"ok": True}
