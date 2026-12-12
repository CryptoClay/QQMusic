"""Music requests, persistent inbox and revision-checked collaborative playlists."""
from datetime import timedelta
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Response
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, model_validator
from sqlalchemy import and_, func, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth import admin_user, current_user, user_navidrome
from app.community import community_changed, message, reconcile_requests
from app.db import get_session
from app.jobs.downloads import create_items
from app.jobs.queue import enqueue, notify
from app.models import CommunityPlaylist, DownloadBatch, InboxMessage, MusicRequest, ShareLink, Track, TrackReport, TrackReportFix, User, utcnow
from app.providers.base import TrackQuery

router = APIRouter(prefix="/api/community", tags=["community"])
Text = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=512)]
Ref = Annotated[str, Field(max_length=200, pattern=r"^(?:nd|dz|hm|mb):[A-Za-z0-9_.-]+$")]
PRIVATE = {"Cache-Control": "private, no-store", "Vary": "Cookie"}


class RequestIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    artist: Text
    title: Text
    ref: Ref | None = None
    kind: Literal["track", "album"] = "track"

    @model_validator(mode="after")
    def album_ref(self):
        if self.kind == "album" and (not self.ref or not self.ref.startswith(("dz:", "hm:"))):
            raise ValueError("Album request requires a catalog album ref")
        return self


class Decision(BaseModel):
    action: Literal["approve", "reject"]
    note: str = Field(default="", max_length=1000)


def request_out(row, username=""):
    return {"id": row.id, "user_id": row.user_id, "username": username, "kind": row.kind,
            "artist": row.artist, "title": row.title, "ref": row.ref, "status": row.status,
            "note": row.note, "batch_id": row.batch_id, "created_at": row.created_at, "updated_at": row.updated_at}


@router.get("/requests")
async def requests(response: Response, user: User = Depends(current_user),
                   s: AsyncSession = Depends(get_session, scope="function")):
    await reconcile_requests(s)
    response.headers.update(PRIVATE)
    stmt = select(MusicRequest, User.nd_username).join(User, User.id == MusicRequest.user_id)
    if not user.is_admin:
        stmt = stmt.where(MusicRequest.user_id == user.id)
    rows = (await s.execute(stmt.order_by(MusicRequest.updated_at.desc(), MusicRequest.id.desc()).limit(200))).all()
    return [request_out(r, name) for r, name in rows]


@router.post("/requests")
async def new_request(body: RequestIn, user: User = Depends(current_user),
                      s: AsyncSession = Depends(get_session, scope="function")):
    await s.execute(update(User).where(User.id == user.id).values(last_seen_at=User.last_seen_at))
    previous = await s.scalar(select(MusicRequest).where(MusicRequest.user_id == user.id,
        MusicRequest.artist == body.artist, MusicRequest.title == body.title, MusicRequest.kind == body.kind,
        MusicRequest.status.in_(("pending", "preparing"))))
    if previous:
        return request_out(previous, user.nd_username)
    count = await s.scalar(select(func.count()).select_from(MusicRequest).where(
        MusicRequest.user_id == user.id, MusicRequest.created_at >= utcnow() - timedelta(days=1)))
    if count >= 50:
        raise HTTPException(429, "Не более 50 заявок в сутки")
    row = MusicRequest(user_id=user.id, **body.model_dump())
    s.add(row)
    await s.flush()
    for admin in await s.scalars(select(User.id).where(User.is_admin.is_(True), User.id != user.id)):
        await message(s, admin, f"Новая заявка: {body.artist} — {body.title}")
    await s.commit()
    community_changed(user.id)
    return request_out(row, user.nd_username)


@router.post("/requests/{request_id}/decision")
async def decide(request_id: int, body: Decision, user: User = Depends(admin_user),
                 s: AsyncSession = Depends(get_session, scope="function")):
    changed = await s.execute(update(MusicRequest).where(MusicRequest.id == request_id,
        MusicRequest.status.in_(("pending", "failed"))).values(status="preparing" if body.action == "approve" else "rejected",
        note=body.note, updated_at=utcnow()).returning(MusicRequest.id))
    if changed.first() is None:
        raise HTTPException(409, "Заявка уже обработана или не найдена")
    row = await s.get(MusicRequest, request_id, populate_existing=True)
    if body.action == "approve":
        if row.ref and row.ref.startswith("nd:"):
            track = await s.scalar(select(Track).where(Track.nd_song_id == row.ref[3:]))
            if not track:
                raise HTTPException(404, "Трек больше не доступен в библиотеке")
            row.status = "ready"
        else:
            batch = DownloadBatch(user_id=row.user_id, origin="request", title=f"{row.artist} — {row.title}")
            s.add(batch)
            await s.flush()
            row.batch_id = batch.id
            if row.kind == "album":
                await enqueue(s, "expand_batch", {"batch_id": batch.id, "album_refs": [row.ref], "track_refs": []})
            else:
                meta = {"track_ref": row.ref} if row.ref else {}
                if row.ref and row.ref.startswith("dz:"):
                    meta["deezer_track_id"] = row.ref[3:]
                await create_items(s, batch, [(TrackQuery(artist=row.artist, title=row.title), meta, None)])
    await message(s, row.user_id, f"Заявка: {row.artist} — {row.title}. " +
                  ("Музыка доступна" if row.status == "ready" else "Принята в загрузку" if body.action == "approve" else "Отклонена"))
    await s.commit()
    notify()
    community_changed(row.user_id)
    return request_out(row)


@router.delete("/requests/{request_id}")
async def cancel_request(request_id: int, user: User = Depends(current_user),
                         s: AsyncSession = Depends(get_session, scope="function")):
    changed = await s.execute(update(MusicRequest).where(MusicRequest.id == request_id,
        MusicRequest.user_id == user.id, MusicRequest.status == "pending").values(status="cancelled", updated_at=utcnow()))
    if not changed.rowcount:
        raise HTTPException(409, "Можно отменить только свою необработанную заявку")
    return {"ok": True}


@router.get("/inbox")
async def inbox(response: Response, user: User = Depends(current_user),
                s: AsyncSession = Depends(get_session, scope="function")):
    await reconcile_requests(s)
    response.headers.update(PRIVATE)
    rows = list(await s.scalars(select(InboxMessage).where(InboxMessage.user_id == user.id)
                               .order_by(InboxMessage.id.desc()).limit(100)))
    return {"unread": await s.scalar(select(func.count()).select_from(InboxMessage).where(
        InboxMessage.user_id == user.id, InboxMessage.read_at.is_(None))),
        "messages": [{"id": r.id, "text": r.text, "target": r.target, "created_at": r.created_at,
                      "read": r.read_at is not None} for r in rows]}


@router.post("/inbox/read")
async def read_inbox(ids: list[int], user: User = Depends(current_user),
                     s: AsyncSession = Depends(get_session, scope="function")):
    if len(ids) > 100:
        raise HTTPException(422, "Не более 100 уведомлений")
    stmt = update(InboxMessage).where(InboxMessage.user_id == user.id)
    if ids:
        stmt = stmt.where(InboxMessage.id.in_(ids))
    await s.execute(stmt.values(read_at=utcnow()))
    return {"ok": True}


class ReportIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    ref: Ref
    title: Text
    artist: Text
    reason: Literal["playback", "version", "artwork", "metadata"]


class ReportDecision(BaseModel):
    status: Literal["open", "fixed", "dismissed"]


@router.post("/track-reports")
async def report_track(body: ReportIn, user: User = Depends(current_user),
                       s: AsyncSession = Depends(get_session, scope="function")):
    await s.execute(update(User).where(User.id == user.id).values(last_seen_at=User.last_seen_at))
    same = await s.scalar(select(TrackReport.id).where(TrackReport.user_id == user.id,
        TrackReport.ref == body.ref, TrackReport.reason == body.reason, TrackReport.status == "open").limit(1))
    if same is not None:
        return {"id": same}
    recent = await s.scalar(select(func.count()).select_from(TrackReport).where(
        TrackReport.user_id == user.id, TrackReport.created_at >= utcnow() - timedelta(days=1)))
    if recent >= 20:
        raise HTTPException(429, "Достигнут дневной лимит сообщений о треках")
    row = TrackReport(user_id=user.id, **body.model_dump())
    s.add(row)
    await s.flush()
    return {"id": row.id}


@router.get("/track-reports")
async def track_reports(response: Response, status: Literal["open", "fixed", "dismissed"] = "open",
                        before: int | None = Query(default=None, gt=0), user: User = Depends(admin_user),
                        s: AsyncSession = Depends(get_session, scope="function")):
    response.headers.update(PRIVATE)
    stmt = select(TrackReport).where(TrackReport.status == status)
    if before is not None:
        stmt = stmt.where(TrackReport.id < before)
    rows = (await s.scalars(stmt.order_by(TrackReport.id.desc()).limit(51))).all()
    return {"items": [{"id": row.id, "ref": row.ref, "artist": row.artist, "title": row.title,
                       "reason": row.reason, "status": row.status, "created_at": row.created_at} for row in rows[:50]],
            "next": rows[49].id if len(rows) > 50 else None}


@router.patch("/track-reports/{report_id}")
async def review_track_report(report_id: int, body: ReportDecision, user: User = Depends(admin_user),
                              s: AsyncSession = Depends(get_session, scope="function")):
    report = await report_for(s, report_id)
    report.status = body.status
    return {"ok": True}


async def report_for(s, report_id):
    report = await s.get(TrackReport, report_id)
    if report is None:
        raise HTTPException(404, "Сообщение не найдено")
    return report


class ReportFixIn(BaseModel):
    track_id: int = Field(gt=0)


@router.get("/track-reports/{report_id}/fixes")
async def track_report_fixes(report_id: int, response: Response, user: User = Depends(admin_user),
                             s: AsyncSession = Depends(get_session, scope="function")):
    response.headers.update(PRIVATE)
    report = await report_for(s, report_id)
    ns, key = report.ref.split(":", 1)
    field = Track.nd_song_id if ns == "nd" else Track.deezer_track_id
    bound = (await s.execute(select(Track.id, Track.album_id, Track.artist, Track.title)
             .where(field == key).limit(20))).mappings().all() if ns in ("nd", "dz") else []
    fixes = (await s.scalars(select(TrackReportFix).where(TrackReportFix.report_id == report_id)
                             .order_by(TrackReportFix.id.desc()).limit(30))).all()
    return {"bound": [dict(row) for row in bound], "fixes": [
        {"id": fix.id, "changes": fix.changes, "created_at": fix.created_at, "undone_at": fix.undone_at}
        for fix in fixes]}


@router.post("/track-reports/{report_id}/fixes")
async def fix_track_report(report_id: int, body: ReportFixIn, user: User = Depends(admin_user),
                           s: AsyncSession = Depends(get_session, scope="function")):
    from app.api.library_care import safe_path
    from app.library.catalog_link import validate_catalog_link
    from app.library.importer import begin_library_write
    from app.listen import invalidate_choices

    report = await report_for(s, report_id)
    if not report.ref.startswith("dz:"):
        raise HTTPException(422, "Можно исправить привязку только записи Deezer")
    track = await s.get(Track, body.track_id)
    if not track:
        raise HTTPException(404, "Трек не найден")
    meta = track.artist, track.title, track.duration_s
    key = await validate_catalog_link(report.ref, *meta)
    await begin_library_write(s)
    await s.refresh(track)
    await s.refresh(report)
    if (track.artist, track.title, track.duration_s) != meta:
        raise HTTPException(409, "Данные трека изменились. Повторите проверку")
    if not safe_path(track.path).is_file():
        raise HTTPException(404, "Файл трека отсутствует")
    prior = list(await s.scalars(select(Track).where(Track.deezer_track_id == key, Track.id != track.id)))
    if not prior and track.deezer_track_id == key:
        raise HTTPException(409, "Этот файл уже привязан")
    changes = [{"track_id": row.id, "title": row.title, "before": key, "after": None} for row in prior]
    changes.append({"track_id": track.id, "title": track.title, "before": track.deezer_track_id, "after": key})
    refs = {f"dz:{value}" for value in (key, track.deezer_track_id) if value}
    for row in prior:
        row.deezer_track_id = None
    track.deezer_track_id = key
    s.add(TrackReportFix(report_id=report.id, admin_id=user.id, changes=changes))
    report.status = "fixed"
    await s.commit()
    await invalidate_choices(refs)
    return {"ok": True}


@router.post("/track-reports/{report_id}/fixes/{fix_id}/undo")
async def undo_track_fix(report_id: int, fix_id: int, user: User = Depends(admin_user),
                         s: AsyncSession = Depends(get_session, scope="function")):
    from app.library.importer import begin_library_write
    from app.listen import invalidate_choices

    await begin_library_write(s)
    fix = await s.get(TrackReportFix, fix_id)
    if not fix or fix.report_id != report_id:
        raise HTTPException(404, "Исправление не найдено")
    if fix.undone_at:
        raise HTTPException(409, "Исправление уже отменено")
    ids = {change["track_id"] for change in fix.changes}
    keys = {change[field] for change in fix.changes for field in ("before", "after") if change[field]}
    rows = {row.id: row for row in await s.scalars(select(Track).where(Track.id.in_(ids)))}
    conflicts = await s.scalar(select(Track.id).where(Track.deezer_track_id.in_(keys), Track.id.not_in(ids)).limit(1))
    if conflicts is not None or any(change["track_id"] not in rows or
           rows[change["track_id"]].deezer_track_id != change["after"] for change in fix.changes):
        raise HTTPException(409, "Привязки изменились после исправления")
    for change in fix.changes:
        rows[change["track_id"]].deezer_track_id = change["before"]
    fix.undone_at, fix.undone_by = utcnow(), user.id
    report = await report_for(s, report_id)
    report.status = "open"
    await s.commit()
    await invalidate_choices({f"dz:{key}" for key in keys})
    return {"ok": True}


class SongIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    ref: Ref
    title: Text
    artist: Text
    duration_s: int | None = Field(default=None, ge=0, le=86400)


class CollectionIn(BaseModel):
    name: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=200)]
    nd_playlist_id: str | None = Field(default=None, max_length=100)


PlaylistCategory = Literal["general", "rock", "rap", "pop", "electronic", "mood"]


class CollectionPatch(BaseModel):
    model_config = ConfigDict(extra="forbid")
    revision: int = Field(ge=1)
    name: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=200)] | None = None
    items: list[SongIn] | None = Field(default=None, max_length=500)
    username: str | None = Field(default=None, min_length=1, max_length=128)
    role: Literal["listener", "editor", "remove"] = "listener"
    archived: bool | None = None
    published: bool | None = None
    description: str | None = Field(default=None, max_length=1000)
    category: PlaylistCategory | None = None


def role_of(collection, user):
    return "owner" if collection.owner_id == user.id else (collection.members_json or {}).get(str(user.id))


async def collection_for(s, collection_id, user):
    row = await s.get(CommunityPlaylist, collection_id)
    if not row or not role_of(row, user):
        raise HTTPException(404, "Совместный плейлист не найден")
    return row


async def collection_out(s, row, user):
    ids = {row.owner_id, *(int(k) for k in row.members_json)}
    names = dict((await s.execute(select(User.id, User.nd_username).where(User.id.in_(ids)))).all())
    return {"id": row.id, "name": row.name, "owner_id": row.owner_id, "role": role_of(row, user),
            "revision": row.revision, "archived": row.archived, "items": row.items_json,
            "published": row.published, "description": row.description, "category": row.category,
            "updated_at": row.updated_at,
            "members": [{"id": uid, "username": names.get(uid, "Удалённый аккаунт"),
                         "role": "owner" if uid == row.owner_id else row.members_json[str(uid)]} for uid in sorted(ids)]}


@router.get("/playlists")
async def collections(response: Response, archived: bool = False, user: User = Depends(current_user),
                      s: AsyncSession = Depends(get_session, scope="function")):
    response.headers.update(PRIVATE)
    rows = await s.scalars(select(CommunityPlaylist).where(CommunityPlaylist.archived == archived)
                           .order_by(CommunityPlaylist.updated_at.desc()))
    return [await collection_out(s, row, user) for row in rows if role_of(row, user)]


@router.post("/playlists")
async def new_collection(body: CollectionIn, user: User = Depends(current_user),
                         s: AsyncSession = Depends(get_session, scope="function")):
    await s.execute(update(User).where(User.id == user.id).values(last_seen_at=User.last_seen_at))
    count = await s.scalar(select(func.count()).select_from(CommunityPlaylist).where(CommunityPlaylist.owner_id == user.id))
    if count >= 100:
        raise HTTPException(409, "Не более 100 совместных плейлистов")
    items = []
    if body.nd_playlist_id:
        nd = user_navidrome(user)
        try:
            source = await nd.get_playlist(body.nd_playlist_id)
        finally:
            await nd.aclose()
        if source.get("owner") != user.nd_username:
            raise HTTPException(403, "Можно перенести только свой плейлист")
        if len(source.get("entry", [])) > 500:
            raise HTTPException(422, "Не более 500 треков")
        items = [SongIn(ref="nd:" + t["id"], title=t.get("title") or "Трек", artist=t.get("artist") or "Неизвестный исполнитель",
                        duration_s=t.get("duration")).model_dump() for t in source.get("entry", [])]
    row = CommunityPlaylist(owner_id=user.id, name=body.name, items_json=items, discovery_text=body.name.casefold())
    s.add(row)
    await s.flush()
    return await collection_out(s, row, user)


@router.get("/published-playlists")
async def published_playlists(response: Response, before: int | None = Query(default=None, gt=0),
                              q: str = Query(default="", max_length=200), category: PlaylistCategory | None = None,
                              limit: int = Query(default=30, ge=1, le=30), user: User = Depends(current_user),
                              s: AsyncSession = Depends(get_session, scope="function")):
    response.headers.update(PRIVATE)
    stmt = select(CommunityPlaylist).where(CommunityPlaylist.published.is_(True),
                                           CommunityPlaylist.archived.is_(False))
    published_at = func.coalesce(CommunityPlaylist.published_at, CommunityPlaylist.updated_at)
    if before is not None:
        cutoff = await s.scalar(select(published_at).where(CommunityPlaylist.id == before))
        if cutoff is None:
            raise HTTPException(404, "Страница подборок больше недоступна")
        stmt = stmt.where(or_(published_at < cutoff, and_(published_at == cutoff, CommunityPlaylist.id < before)))
    for term in q.casefold().split():
        stmt = stmt.where(CommunityPlaylist.discovery_text.contains(term, autoescape=True))
    if category:
        stmt = stmt.where(CommunityPlaylist.category == category)
    rows = (await s.scalars(stmt.order_by(published_at.desc(), CommunityPlaylist.id.desc()).limit(limit + 1))).all()
    return {"items": [{"id": row.id, "name": row.name, "description": row.description,
                       "category": row.category, "track_count": len(row.items_json)} for row in rows[:limit]],
            "next": rows[limit - 1].id if len(rows) > limit else None}


@router.post("/published-playlists/{collection_id}/save")
async def save_public_playlist(collection_id: int, user: User = Depends(current_user),
                               s: AsyncSession = Depends(get_session, scope="function")):
    await s.execute(update(User).where(User.id == user.id).values(last_seen_at=User.last_seen_at))
    source = await s.get(CommunityPlaylist, collection_id)
    if not source or not source.published or source.archived:
        raise HTTPException(404, "Подборка недоступна")
    if source.owner_id == user.id:
        return {"id": source.id}
    saved = await s.scalar(select(CommunityPlaylist).where(CommunityPlaylist.owner_id == user.id,
                          CommunityPlaylist.saved_from_id == source.id, CommunityPlaylist.archived.is_(False)).limit(1))
    if saved:
        return {"id": saved.id}
    count = await s.scalar(select(func.count()).select_from(CommunityPlaylist).where(CommunityPlaylist.owner_id == user.id))
    if count >= 100:
        raise HTTPException(409, "Не более 100 совместных плейлистов")
    row = CommunityPlaylist(owner_id=user.id, name=source.name, description=source.description,
                            items_json=source.items_json, saved_from_id=source.id,
                            category=source.category, discovery_text=source.discovery_text)
    s.add(row)
    await s.flush()
    return {"id": row.id}


@router.get("/playlists/{collection_id}")
async def get_collection(collection_id: int, response: Response, user: User = Depends(current_user),
                         s: AsyncSession = Depends(get_session, scope="function")):
    response.headers.update(PRIVATE)
    row = await s.get(CommunityPlaylist, collection_id)
    if row and role_of(row, user):
        return await collection_out(s, row, user)
    if not row or not row.published or row.archived:
        raise HTTPException(404, "Плейлист не найден")
    return {"id": row.id, "name": row.name, "revision": row.revision, "archived": False,
            "published": True, "description": row.description, "category": row.category, "items": row.items_json,
            "members": [], "owner_id": None, "role": "listener", "public_view": True}


@router.patch("/playlists/{collection_id}")
async def patch_collection(collection_id: int, body: CollectionPatch, user: User = Depends(current_user),
                           s: AsyncSession = Depends(get_session, scope="function")):
    row = await collection_for(s, collection_id, user)
    role = role_of(row, user)
    owner_only = any(value is not None for value in (body.username, body.archived, body.published, body.description, body.category))
    if role == "listener" or (owner_only and role != "owner"):
        raise HTTPException(403, "Недостаточно прав для изменения плейлиста")
    if row.archived and not (role == "owner" and body.archived is False):
        raise HTTPException(409, "Сначала восстановите плейлист из архива")
    values = {"revision": row.revision + 1, "updated_at": utcnow()}
    if body.name is not None:
        values["name"] = body.name
    if body.items is not None:
        values["items_json"] = [t.model_dump() for t in body.items]
    if body.published is not None:
        if body.published and not values.get("items_json", row.items_json):
            raise HTTPException(422, "Добавьте хотя бы один трек в подборку")
        values["published"] = body.published
        if body.published and not row.published:
            values["published_at"] = values["updated_at"]
    elif body.items == []:
        values["published"] = False
    if body.description is not None:
        values["description"] = body.description.strip()
    if body.name is not None or body.description is not None:
        values["discovery_text"] = f'{values.get("name", row.name)}\n{values.get("description", row.description)}'.casefold()
    if body.category is not None:
        values["category"] = body.category
    if body.archived is not None:
        values["archived"] = body.archived
        if body.archived:
            values["published"] = False
    invited = None
    if body.username is not None:
        invited = await s.scalar(select(User).where(User.nd_username == body.username.strip()))
        if not invited or invited.id == row.owner_id:
            raise HTTPException(404, "Участник не найден или уже является владельцем")
        members = dict(row.members_json)
        if body.role == "remove":
            members.pop(str(invited.id), None)
        else:
            members[str(invited.id)] = body.role
        if len(members) > 50:
            raise HTTPException(422, "Не более 50 участников")
        values["members_json"] = members
    changed = await s.execute(update(CommunityPlaylist).where(CommunityPlaylist.id == row.id,
        CommunityPlaylist.revision == body.revision).values(**values), execution_options={"synchronize_session": False})
    if not changed.rowcount:
        raise HTTPException(409, "Плейлист изменился. Обновите страницу перед сохранением")
    if invited:
        await message(s, invited.id, f"Доступ к плейлисту «{row.name}» изменён: {body.role}", f"/community-playlist/{row.id}")
    if body.archived:
        await s.execute(update(ShareLink).where(ShareLink.collection_id == row.id).values(revoked=True))
    await s.refresh(row)
    await s.commit()
    for uid in {row.owner_id, *(int(k) for k in row.members_json)}:
        community_changed(uid)
    return await collection_out(s, row, user)
