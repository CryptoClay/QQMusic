"""Account welcome state, personal home shortcuts and passive server overview."""
import asyncio
import shutil
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Response
from pydantic import BaseModel, Field
from sqlalchemy import func, or_, select, text
from sqlalchemy.dialects.sqlite import insert
from sqlalchemy.ext.asyncio import AsyncSession

from app import playback_metrics
from app.api.community import PRIVATE, role_of
from app.auth import admin_user, current_user
from app.budgets import ACTIVE
from app.config import get_settings
from app.db import get_session
from app.models import CommunityPlaylist, DownloadItem, Job, MusicPreferences, MusicRequest, ResumeState, Track, User
from app.services import svc
from app.source_status import reason, snapshot

router = APIRouter(prefix="/api/experience", tags=["experience"])


PlaylistId = Annotated[str, Field(min_length=1, max_length=128)]


class ProfilePinsIn(BaseModel):
    initial: list[PlaylistId] = Field(default_factory=list, max_length=200)
    playlist_id: PlaylistId | None = None
    pinned: bool = False


@router.get("/profile/pins")
async def profile_pins(response: Response, user: User = Depends(current_user),
                       s: AsyncSession = Depends(get_session, scope="function")):
    response.headers.update(PRIVATE)
    prefs = await s.get(MusicPreferences, user.id)
    ids = prefs.data_json.get("profile_pins") if prefs else None
    return {"ids": ids or [], "initialized": ids is not None}


@router.put("/profile/pins")
async def update_profile_pins(body: ProfilePinsIn, response: Response, user: User = Depends(current_user),
                              s: AsyncSession = Depends(get_session, scope="function")):
    response.headers.update(PRIVATE)
    # Acquire the SQLite write lock before reading so parallel edits merge across devices.
    await s.execute(insert(MusicPreferences).values(user_id=user.id, data_json={})
                    .on_conflict_do_nothing(index_elements=["user_id"]))
    prefs = await s.get(MusicPreferences, user.id)
    data = prefs.data_json
    ids = list(dict.fromkeys(data.get("profile_pins", body.initial)))
    if body.playlist_id:
        if body.pinned and body.playlist_id not in ids:
            ids.insert(0, body.playlist_id)
        elif not body.pinned and body.playlist_id in ids:
            ids.remove(body.playlist_id)
    if "profile_pins" in data or body.initial or body.playlist_id:
        prefs.data_json = {**data, "profile_pins": ids}
    return {"ids": ids, "initialized": "profile_pins" in prefs.data_json}


@router.get("/home")
async def home(response: Response, user: User = Depends(current_user),
               s: AsyncSession = Depends(get_session, scope="function")):
    response.headers.update(PRIVATE)
    preferences = await s.get(MusicPreferences, user.id)
    resume = await s.scalar(select(ResumeState).where(ResumeState.user_id == user.id)
                            .order_by(ResumeState.updated_at.desc()).limit(1))
    playlists = [p for p in await s.scalars(select(CommunityPlaylist).where(
        CommunityPlaylist.archived.is_(False), or_(CommunityPlaylist.owner_id == user.id,
        func.json_extract(CommunityPlaylist.members_json, f'$."{user.id}"').in_(("editor", "listener"))))
        .order_by(CommunityPlaylist.updated_at.desc(), CommunityPlaylist.id.desc()).limit(6)) if role_of(p, user)]
    return {"welcome_done": bool(preferences and preferences.data_json.get("welcome_done")),
            "pinned_playlist_ids": list((preferences.data_json if preferences else {}).get("profile_pins", []))[:12],
            "resume": {"device": resume.device, "updated_at": resume.updated_at, **resume.data_json} if resume else None,
            "playlists": [{"id": p.id, "name": p.name, "count": len(p.items_json)} for p in playlists[:6]],
            "requests_pending": await s.scalar(select(func.count()).select_from(MusicRequest).where(
                MusicRequest.user_id == user.id, MusicRequest.status.in_(("pending", "preparing"))))}


@router.put("/welcome")
async def complete_welcome(response: Response, user: User = Depends(current_user),
                           s: AsyncSession = Depends(get_session, scope="function")):
    response.headers.update(PRIVATE)
    # JSON update preserves sound preferences, including concurrent edits from another browser.
    await s.execute(insert(MusicPreferences).values(user_id=user.id, data_json={"welcome_done": True})
                    .on_conflict_do_update(index_elements=["user_id"], set_={
                        "data_json": func.json_set(MusicPreferences.data_json, "$.welcome_done", text("json('true')"))}))
    return {"ok": True}


@router.get("/server/audio-sample")
async def audio_sample(response: Response, user: User = Depends(admin_user),
                       s: AsyncSession = Depends(get_session, scope="function")):
    from app.api.library_care import safe_path

    response.headers.update(PRIVATE)
    rows = (await s.execute(select(Track.nd_song_id, Track.path).where(
        Track.nd_song_id.is_not(None)).order_by(Track.id.desc()).limit(50))).all()
    for nd_id, path in rows:
        try:
            if await asyncio.to_thread(safe_path(path).is_file):
                return {"ref": f"nd:{nd_id}", "status": "ready"}
        except (HTTPException, ValueError, OSError):
            continue
    return {"ref": None, "status": "missing_files" if rows else "empty"}


@router.get("/server")
async def server(response: Response, user: User = Depends(admin_user),
                 s: AsyncSession = Depends(get_session, scope="function")):
    from app.api.system import navidrome_check

    response.headers.update(PRIVATE)
    cfg = get_settings()
    def disks():
        result = []
        for name, path in (("Музыка", cfg.library_dir), ("База и настройки", cfg.data_dir)):
            try:
                disk = shutil.disk_usage(path)
                result.append({"name": name, "total": disk.total, "used": disk.used, "free": disk.free})
            except OSError:
                result.append({"name": name, "total": None, "used": None, "free": None})
        return result
    counts = dict((await s.execute(select(DownloadItem.status, func.count()).group_by(DownloadItem.status))).all())
    jobs = dict((await s.execute(select(Job.status, func.count()).group_by(Job.status))).all())
    failures = list(await s.scalars(select(DownloadItem).where(DownloadItem.status == "failed")
                                    .order_by(DownloadItem.updated_at.desc(), DownloadItem.id.desc()).limit(10)))
    disk_info, navidrome = await asyncio.gather(asyncio.to_thread(disks), navidrome_check())
    return {"disks": disk_info, "navidrome": navidrome == "ok", "navidrome_check": navidrome, "downloads": counts, "jobs": jobs,
            "active": sum(counts.get(status, 0) for status in ACTIVE),
            "playback": playback_metrics.previous_day(),
            "sources": [{"name": name, **snapshot(name)} for name in svc.providers],
            "failures": [{"id": item.id, "provider": item.provider, "reason": reason(item.error or ""), "updated_at": item.updated_at} for item in failures]}
