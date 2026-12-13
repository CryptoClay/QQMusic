"""Listening data for mixes and «Моя волна»: player events and «Не нравится» (see app/plays.py)."""

from __future__ import annotations

from datetime import date
from zoneinfo import ZoneInfoNotFoundError

from fastapi import APIRouter, Depends, HTTPException, Query, Response
from sqlalchemy import and_, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app import playback_metrics, plays
from app.api.schemas import DislikeIn, DislikeOut, PlayEventRejected, PlayEventsIn, PlayEventsOut
from app.auth import current_user
from app.db import get_session
from app.models import Dislike, PlayEvent, User

router = APIRouter(tags=["plays"])


@router.post("/api/plays/events", response_model=PlayEventsOut)
async def events(body: PlayEventsIn, user: User = Depends(current_user),
                 s: AsyncSession = Depends(get_session, scope="function")):
    if body.expected_user_id is not None and body.expected_user_id != user.id:
        raise HTTPException(409, "Listening events belong to another account")
    r = await plays.record_events(s, user.id, body.events)
    # a catalog track the app played from its precache never asked the stream as a listen: its `start` is one
    # (a track of an economy import is downloaded once listened to)
    refs = {e.get("ref") for e in body.events if isinstance(e, dict) and e.get("kind") == "start"}
    if refs := sorted(r for r in refs if isinstance(r, str) and r and not r.startswith("nd:")):
        from app.imports.core import listened

        await s.commit()
        for ref in refs:
            await listened(user.id, ref)
    return PlayEventsOut(accepted=r.accepted, duplicates=r.duplicates,
                         rejected=[PlayEventRejected(**x) for x in r.rejected])


@router.post("/api/plays/startup", status_code=204, response_class=Response)
async def startup_metrics(body: playback_metrics.StartupIn, user: User = Depends(current_user)) -> Response:
    playback_metrics.record(user.id, body)
    return Response(status_code=204)


def listening_rows(user_id: int):
    return select(PlayEvent).where(
        PlayEvent.user_id == user_id,
        PlayEvent.target_type == "track",
        or_(PlayEvent.kind == "start", and_(PlayEvent.kind == "finish", PlayEvent.client == "navidrome")),
        PlayEvent.superseded_scrobble.is_(False),
        or_(PlayEvent.ref.is_not(None), PlayEvent.nd_song_id.is_not(None)),
    ).order_by(PlayEvent.ts.desc(), PlayEvent.id.desc())


def history_track(row: PlayEvent):
    from app.api.medialib import cover_url

    metadata = row.track_metadata or {}
    nd = row.nd_song_id
    return {"id": row.id, "ref": f"nd:{nd}" if nd else row.ref, "nd_song_id": nd, "played_at": row.ts,
            "title": metadata.get("title") or "Трек без названия", "artist": metadata.get("artist_credit") or "",
            "cover_url": cover_url(f"mf-{nd}") if nd else None, "duration_s": row.duration_s}


@router.get("/api/plays/recent")
async def recent_tracks(response: Response, user: User = Depends(current_user),
                        s: AsyncSession = Depends(get_session, scope="function")):
    response.headers["Cache-Control"] = "private, no-store"
    return [history_track(row) for row in await s.scalars(listening_rows(user.id).limit(12))]


@router.get("/api/plays/history")
async def history(response: Response, q: str = Query("", max_length=160), before: int | None = Query(None, gt=0),
                  user: User = Depends(current_user), s: AsyncSession = Depends(get_session, scope="function")):
    response.headers["Cache-Control"] = "private, no-store"
    stmt = listening_rows(user.id)
    if before is not None:
        cursor = await s.scalar(listening_rows(user.id).where(PlayEvent.id == before))
        if cursor is None:
            raise HTTPException(404, "Страница истории недоступна")
        stmt = stmt.where(or_(PlayEvent.ts < cursor.ts, and_(PlayEvent.ts == cursor.ts, PlayEvent.id < cursor.id)))
    needle = q.strip().casefold().replace("ё", "е")
    size = 50
    matches = []
    rows = await s.stream_scalars((stmt if needle else stmt.limit(size + 1)).execution_options(yield_per=100))
    try:
        async for row in rows:
            item = history_track(row)
            if needle and needle not in (item["title"] + " " + item["artist"]).casefold().replace("ё", "е"):
                continue
            matches.append(item)
            if len(matches) > size:
                break
    finally:
        await rows.close()
    return {"tracks": matches[:size], "next": matches[size - 1]["id"] if len(matches) > size else None}


@router.get("/api/plays/summary")
async def listening_summary(start: date, end: date, response: Response, timezone: str = "UTC",
                            user: User = Depends(current_user),
                            s: AsyncSession = Depends(get_session, scope="function")):
    from app.listening_summary import summary

    response.headers["Cache-Control"] = "private, no-store"

    if end < start or (end - start).days > 3660 or end == date.max:
        raise HTTPException(422, "Invalid listening period")
    try:
        return await summary(s, user.id, start, end, timezone)
    except (ZoneInfoNotFoundError, ValueError):
        raise HTTPException(422, "Unknown timezone") from None


def _out(d: Dislike) -> DislikeOut:
    return DislikeOut(id=d.id, ref=d.ref, nd_song_id=d.nd_song_id, artist_ref=d.artist_ref, artist=d.artist,
                      title=d.title, source=d.source, created_at=d.created_at)


@router.get("/api/dislikes", response_model=list[DislikeOut])
async def list_dislikes(user: User = Depends(current_user), s: AsyncSession = Depends(get_session, scope="function")):
    rows = (await s.execute(select(Dislike).where(Dislike.user_id == user.id)
                            .order_by(Dislike.created_at.desc(), Dislike.id.desc()))).scalars()
    return [_out(d) for d in rows]


@router.post("/api/dislikes", response_model=DislikeOut)
async def add(body: DislikeIn, user: User = Depends(current_user),
              s: AsyncSession = Depends(get_session, scope="function")):
    d = await plays.add_dislike(s, user.id, ref=body.ref, nd_song_id=body.nd_song_id, artist_ref=body.artist_ref,
                                artist=body.artist, title=body.title, source=plays.dislike_source(body.client))
    assert d is not None
    await plays.dislike_event(s, user.id, "dislike", ref=d.artist_ref or d.ref, nd_song_id=d.nd_song_id,
                              client=body.client, context=body.context,
                              target_type="artist" if d.artist_ref else "track")
    return _out(d)


@router.delete("/api/dislikes")
async def remove(ref: str | None = None, nd_song_id: str | None = None, artist_ref: str | None = None,
                 client: str = "pwa", user: User = Depends(current_user),
                 s: AsyncSession = Depends(get_session, scope="function")):
    """«Не нравится» off: the track (`ref` and/or `nd_song_id`) or the artist (`artist_ref`)."""
    if not (ref or nd_song_id or artist_ref):
        raise HTTPException(400, "Укажите трек или исполнителя")
    n = await plays.remove_dislikes(s, user.id, ref=ref, nd_song_id=nd_song_id, artist_ref=artist_ref)
    if n:
        await plays.dislike_event(s, user.id, "undislike", ref=artist_ref or ref, nd_song_id=nd_song_id,
                                  client=client[:32], target_type="artist" if artist_ref else "track")
    return {"removed": n}


@router.delete("/api/dislikes/{dislike_id}")
async def remove_one(dislike_id: int, user: User = Depends(current_user),
                     s: AsyncSession = Depends(get_session, scope="function")):
    d = await s.get(Dislike, dislike_id)
    if d is None or d.user_id != user.id:
        raise HTTPException(404, "Не найдено")
    await plays.dislike_event(s, user.id, "undislike", ref=d.artist_ref or d.ref, nd_song_id=d.nd_song_id,
                              client="pwa", target_type="artist" if d.artist_ref else "track")
    await s.delete(d)
    return {"removed": 1}
