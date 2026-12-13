"""Revocable links to catalog recordings or snapshotted library files."""
import asyncio
import mimetypes
import re
from datetime import timedelta
from html import escape
from typing import Literal

import httpx
from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.responses import FileResponse, HTMLResponse
from pydantic import BaseModel, Field
from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app import listen
from app.api.community import PRIVATE, collection_for, role_of
from app.api.library_care import safe_path
from app.api.listen import media_response
from app.auth import current_user, user_navidrome
from app.catalog.deezer import CatalogNotFound, DeezerError
from app.catalog.models import CatalogTrack
from app.config import get_settings
from app.db import get_session
from app.library import tagger
from app.library.importer import album_reldir
from app.models import Album, CommunityPlaylist, ShareLink, Track, User, utcnow
from app.security import decrypt, encrypt, hash_token, new_token
from app.services import svc
from app.web_guard import origin_of

router = APIRouter(tags=["sharing"])
SHARE_HEADERS = {"Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer"}
CATALOG_TRACK_REF = re.compile(r"(?:dz|hm):[0-9]{1,20}")


async def shared_catalog_track(ref: str) -> CatalogTrack | listen.Choice:
    if ref.startswith("hm:"):
        try:
            return await listen.choose(ref, full_only=True)
        except listen.ListenError as error:
            raise HTTPException(error.status, "Запись из Hitmoz временно недоступна") from error
    if svc.deezer is None:
        raise HTTPException(503, "Каталог временно недоступен")
    try:
        return await svc.deezer.get_track(ref.split(":", 1)[1])
    except CatalogNotFound as error:
        raise HTTPException(404, "Трек не найден в каталоге") from error
    except (DeezerError, httpx.HTTPError, TimeoutError) as error:
        raise HTTPException(502, "Каталог временно недоступен") from error


class ShareIn(BaseModel):
    kind: Literal["track", "collection", "nd-playlist"]
    id: str = Field(min_length=1, max_length=100)
    access: Literal["public", "members"] = "public"
    hours: int = Field(default=168, ge=1, le=720)


@router.post("/api/community/shares")
async def create_share(body: ShareIn, user: User = Depends(current_user),
                       s: AsyncSession = Depends(get_session, scope="function")):
    collection_id = None
    if body.kind == "collection":
        if not body.id.isdecimal():
            raise HTTPException(422, "Некорректный плейлист")
        collection = await collection_for(s, int(body.id), user)
        if collection.owner_id != user.id or collection.archived:
            raise HTTPException(403, "Ссылкой управляет владелец действующего плейлиста")
        collection_id = collection.id
        refs = [t["ref"] for t in collection.items_json]
        name = collection.name
    elif body.kind == "nd-playlist":
        nd = user_navidrome(user)
        try:
            source = await nd.get_playlist(body.id)
        finally:
            await nd.aclose()
        if source.get("owner") != user.nd_username:
            raise HTTPException(403, "Можно поделиться только своим плейлистом")
        refs = ["nd:" + t["id"] for t in source.get("entry", [])]
        name = source.get("name") or "Плейлист"
    else:
        refs = [body.id if ":" in body.id else "nd:" + body.id]
        name = "Трек"
    if body.access == "members" and collection_id is None:
        raise HTTPException(422, "Доступ участникам возможен только для совместного плейлиста")
    if not 1 <= len(refs) <= 500:
        raise HTTPException(422, "В ссылке должно быть от 1 до 500 треков")
    tracks = []
    for ref in refs:
        catalog_share = body.kind == "track" and CATALOG_TRACK_REF.fullmatch(ref)
        track = None
        if ref.startswith(("nd:", "dz:")):
            column = Track.nd_song_id if ref.startswith("nd:") else Track.deezer_track_id
            track = await s.scalar(select(Track).where(column == ref.split(":", 1)[1]).order_by(Track.id))
        elif not catalog_share:
            raise HTTPException(409, "Сначала добавьте все треки в локальную библиотеку")
        if not track or not safe_path(track.path).is_file():
            if catalog_share:
                catalog_track = await shared_catalog_track(ref)
                tracks.append(ref)
                name = f"{catalog_track.artist} — {catalog_track.title}"
                continue
            raise HTTPException(409, "Один из файлов недоступен. Сначала скачайте и проверьте треки")
        # UUID, never a recyclable SQLite integer id or a client-supplied path.
        tracks.append(track.uid)
        if body.kind == "track":
            name = f"{track.artist} — {track.title}"
    await s.execute(update(User).where(User.id == user.id).values(last_seen_at=User.last_seen_at))
    count = await s.scalar(select(func.count()).select_from(ShareLink).where(ShareLink.owner_id == user.id))
    if count >= 1000:
        raise HTTPException(409, "Достигнут лимит истории общих ссылок: 1000 записей")
    token, digest = new_token()
    row = ShareLink(owner_id=user.id, token_hash=digest, token_enc=encrypt(token), name=name[:200], access=body.access,
                    collection_id=collection_id, tracks_json=tracks, expires_at=utcnow() + timedelta(hours=body.hours))
    s.add(row)
    await s.flush()
    return {"id": row.id, "url": "/#/s/" + token,
            "preview_url": "/s/" + token if body.kind == "track" and row.access == "public" else None,
            "expires_at": row.expires_at,
            "access": row.access, "track_count": len(tracks)}


@router.get("/api/community/shares")
async def own_shares(response: Response, user: User = Depends(current_user),
                     s: AsyncSession = Depends(get_session, scope="function")):
    response.headers.update(PRIVATE)
    rows = await s.scalars(select(ShareLink).where(ShareLink.owner_id == user.id).order_by(ShareLink.id.desc()).limit(200))
    return [{"id": r.id, "name": r.name, "access": r.access, "expires_at": r.expires_at,
             "url": "/#/s/" + decrypt(r.token_enc) if r.token_enc and not r.revoked and r.expires_at > utcnow() else None,
             "revoked": r.revoked, "expired": r.expires_at <= utcnow(), "track_count": len(r.tracks_json)} for r in rows]


@router.delete("/api/community/shares/{share_id}")
async def revoke(share_id: int, user: User = Depends(current_user),
                  s: AsyncSession = Depends(get_session, scope="function")):
    result = await s.execute(update(ShareLink).where(ShareLink.id == share_id, ShareLink.owner_id == user.id).values(revoked=True))
    if not result.rowcount:
        raise HTTPException(404, "Ссылка не найдена")
    return {"ok": True}


async def optional_user(request: Request, response: Response,
                        s: AsyncSession = Depends(get_session, scope="function")):
    try:
        return await current_user(request, response, s)
    except HTTPException as exc:
        if exc.status_code != 401:
            raise
        return None


def share_error(status: int, code: str, message: str) -> HTTPException:
    return HTTPException(status, message, headers={"X-QQMusic-Share-Error": code, "Cache-Control": "private, no-store"})


async def available_link(s, token, user):
    if not re.fullmatch(r"[A-Za-z0-9_-]{32,100}", token):
        raise share_error(404, "share_missing", "Ссылка не найдена")
    row = await s.scalar(select(ShareLink).where(ShareLink.token_hash == hash_token(token)))
    if not row:
        raise share_error(404, "share_missing", "Ссылка не найдена")
    if row.revoked:
        raise share_error(404, "share_revoked", "Ссылка отозвана")
    if row.expires_at <= utcnow():
        raise share_error(404, "share_expired", "Срок действия ссылки истёк")
    if row.access == "members":
        collection = await s.get(CommunityPlaylist, row.collection_id) if row.collection_id else None
        if not user or not collection or collection.archived or not role_of(collection, user):
            raise share_error(403, "share_members", "Ссылка доступна только участникам плейлиста")
    return row


def catalog_share_ref(row: ShareLink) -> str | None:
    if row.access == "public" and len(row.tracks_json) == 1 and CATALOG_TRACK_REF.fullmatch(row.tracks_json[0]):
        return row.tracks_json[0]
    return None


@router.get("/api/public/{token}")
async def public_info(token: str, response: Response, user: User | None = Depends(optional_user),
                      s: AsyncSession = Depends(get_session, scope="function")):
    row = await available_link(s, token, user)
    response.headers.update(PRIVATE | {"Referrer-Policy": "no-referrer"})
    info = {"name": row.name, "access": row.access, "expires_at": row.expires_at}
    if ref := catalog_share_ref(row):
        track = await shared_catalog_track(ref)
        return {**info, "tracks": [{"uid": "catalog", "title": track.title, "artist": track.artist,
                                  "duration_s": track.duration_s, "available": True,
                                  "stream_url": f"/api/public/{token}/audio/catalog"}]}
    tracks = {t.uid: t for t in await s.scalars(select(Track).where(Track.uid.in_(row.tracks_json)))}
    cover = f"/api/public/{token}/cover" if row.access == "public" and len(row.tracks_json) == 1 else None
    return {**info, "tracks": [{"uid": uid, "title": tracks[uid].title if uid in tracks else "Файл недоступен",
                        "artist": tracks[uid].artist if uid in tracks else "",
                        "duration_s": tracks[uid].duration_s if uid in tracks else None,
                        "available": uid in tracks and safe_path(tracks[uid].path).is_file(),
                        "stream_url": f"/api/public/{token}/audio/{uid}", "cover_url": cover} for uid in row.tracks_json]}


@router.head("/api/public/{token}/audio/{uid}", include_in_schema=False)
@router.get("/api/public/{token}/audio/{uid}")
async def public_audio(token: str, uid: str, request: Request, user: User | None = Depends(optional_user),
                       s: AsyncSession = Depends(get_session, scope="function")):
    row = await available_link(s, token, user)
    if ref := catalog_share_ref(row):
        # The token fixes the recording. The public route never accepts a caller's catalog ref.
        if uid not in ("catalog", "preview"):
            raise HTTPException(404, "Трек не входит в эту ссылку")
        try:
            media = await listen.open_media(ref, request.headers.get("range"), full_only=True)
        except listen.ListenError as error:
            raise share_error(error.status, error.code or "share_audio_unavailable",
                              "Полная версия трека недоступна. Попробуйте позже.") from error
        if request.method == "HEAD" and media.path is None:
            if media.close:
                await media.close()
            return Response(status_code=media.status, headers=SHARE_HEADERS | media.headers, media_type=media.media_type)
        return media_response(media, SHARE_HEADERS)
    if uid not in row.tracks_json:
        raise HTTPException(404, "Трек не входит в эту ссылку")
    track = await s.scalar(select(Track).where(Track.uid == uid))
    if not track or not safe_path(track.path).is_file():
        raise HTTPException(404, "Файл больше не доступен")
    path = safe_path(track.path)
    return FileResponse(path, media_type=mimetypes.guess_type(path.name)[0] or "application/octet-stream",
                        headers=PRIVATE | {"Referrer-Policy": "no-referrer"})


async def preview_track(s: AsyncSession, row: ShareLink):
    if row.access != "public" or len(row.tracks_json) != 1:
        return None
    track = await s.scalar(select(Track).where(Track.uid == row.tracks_json[0]))
    return track if track and safe_path(track.path).is_file() else None


@router.get("/s/{token}", include_in_schema=False)
async def link_preview(token: str, request: Request,
                       s: AsyncSession = Depends(get_session, scope="function")):
    try:
        link = await available_link(s, token, None)
        catalog_ref = catalog_share_ref(link)
        track = await preview_track(s, link) if catalog_ref is None else None
    except HTTPException as error:
        if error.status_code not in (403, 404):
            raise
        track = None
        catalog_ref = None
    static = get_settings().static_dir
    index = static / "index.html"
    if not index.is_file():
        raise HTTPException(503, "Веб-приложение недоступно")
    shell = await asyncio.to_thread(index.read_text, encoding="utf-8")
    if track is None and catalog_ref is None:
        return HTMLResponse(shell, headers=SHARE_HEADERS)

    origin = origin_of(get_settings().public_hub_url or str(request.base_url))
    if origin is None:
        return HTMLResponse(shell, headers=SHARE_HEADERS)
    title = f"{track.title} — {track.artist}" if track else link.name
    image = f"{origin}/api/public/{token}/cover" if track else f"{origin}/icons/icon-512.png"
    fields = {
        "og:type": "music.song",
        "og:site_name": "QQMusic",
        "og:url": f"{origin}/s/{token}",
        "og:title": title,
        "og:description": "Слушать в QQMusic",
        "og:image": image,
        "og:image:alt": f"Обложка «{track.title}»" if track else "QQMusic",
    }
    meta = [f'<meta property="{name}" content="{escape(value, quote=True)}">' for name, value in fields.items()]
    meta.append('<meta name="twitter:card" content="summary">')
    meta.append('<meta name="referrer" content="no-referrer">')
    shell = shell.replace("<title>QQMusic</title>", f"<title>{escape(title)} · QQMusic</title>", 1)
    return HTMLResponse(shell.replace("</head>", "\n".join(meta) + "\n</head>", 1), headers=SHARE_HEADERS)


@router.head("/api/public/{token}/cover", include_in_schema=False)
@router.get("/api/public/{token}/cover")
async def public_cover(token: str, s: AsyncSession = Depends(get_session, scope="function")):
    link = await available_link(s, token, None)
    track = await preview_track(s, link)
    if track is None:
        raise HTTPException(404, "Обложка недоступна")
    album = await s.get(Album, track.album_id) if track.album_id else None

    def cover_bytes():
        album_cover = safe_path(str(album_reldir(album) / "cover.jpg")) if album else None
        try:
            data = album_cover.read_bytes() if album_cover and album_cover.is_file() else tagger.read_cover(safe_path(track.path))
            return tagger.prepare_cover(data, max_px=512) if data else None
        except (OSError, ValueError):
            return None

    data = await asyncio.to_thread(cover_bytes)
    if data:
        return Response(data, media_type="image/jpeg", headers=SHARE_HEADERS)
    icon = get_settings().static_dir / "icons" / "icon-512.png"
    if not icon.is_file():
        raise HTTPException(404, "Обложка недоступна")
    return FileResponse(icon, media_type="image/png", headers=SHARE_HEADERS)
