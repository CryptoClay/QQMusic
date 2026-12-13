"""Listening to catalog tracks before downloading them (see app/listen.py)."""

from __future__ import annotations

from urllib.parse import quote

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse
from pydantic import BaseModel, Field
from starlette.background import BackgroundTask

from app import listen
from app.api.schemas import ListenOut, ListenPrefetchIn, ListenPrefetchOut
from app.auth import current_user
from app.library.artwork import song_cover_url
from app.models import User

router = APIRouter(prefix="/api/listen", tags=["listen"])


def _http_error(error: listen.ListenError) -> HTTPException:
    headers = {"X-QQMusic-Listen-Error": error.code} if error.code else None
    return HTTPException(error.status, str(error), headers=headers)


class PrepareIn(BaseModel):
    current: str | None = Field(default=None, max_length=500)
    refs: list[str] = Field(default_factory=list, max_length=2)


@router.get("/status")
async def preparation_status(ref: str, user: User = Depends(current_user)):
    from app.preparation import status
    return JSONResponse(status(ref), headers={'Cache-Control': 'no-store'})


@router.post("/prepare")
async def prepare(body: PrepareIn, user: User = Depends(current_user)):
    from app.preparation import prepare
    return {"queued": prepare(user.id, body.refs, current=body.current)}


async def _choose(ref: str, *, full_only: bool = False, user: User | None = None, background: bool = False) -> listen.Choice:
    try:
        from app.api.music import preferred_ref
        seen = set()
        for _ in range(4):
            if ref in seen:
                raise HTTPException(409, 'Проверьте ссылки подтверждённых версий: обнаружен цикл')
            seen.add(ref)
            choice = await listen.choose(ref, full_only=full_only, background=background)
            target = await preferred_ref(user, choice) if user else ref
            if target == ref:
                return choice
            ref = target
        raise HTTPException(409, 'Слишком много переходов между версиями трека')
    except listen.ListenError as e:
        raise _http_error(e) from e


class WaveReadinessIn(BaseModel):
    refs: list[str] = Field(max_length=4)


@router.post("/queue-status")
async def queue_status(body: WaveReadinessIn, user: User = Depends(current_user)):
    from app.preparation import status

    if any(not ref or len(ref) > 500 for ref in body.refs):
        raise HTTPException(422, "Недопустимая ссылка на трек")
    return JSONResponse({ref: status(ref)["stage"] for ref in body.refs}, headers={"Cache-Control": "no-store"})


@router.post("/wave-ready")
async def wave_ready(body: WaveReadinessIn, user: User = Depends(current_user)):
    from app.preparation import check_wave_stream, wave_readiness

    async def check(ref: str) -> bool | None:
        choice = await _choose(ref, full_only=True, user=user, background=True)
        return await check_wave_stream(choice)

    if any(not ref or len(ref) > 500 for ref in body.refs):
        raise HTTPException(422, "Недопустимая ссылка на трек")
    return JSONResponse(wave_readiness(user.id, body.refs, check), headers={"Cache-Control": "no-store"})


@router.get("", response_model=ListenOut)
async def resolve(ref: str, full: bool = False, user: User = Depends(current_user)):
    """Picks the file; full=1 excludes preview and carries that requirement into stream_url."""
    c = await _choose(ref, full_only=full, user=user)
    cand = c.candidate
    return ListenOut(
        ref=c.ref,
        kind=c.kind,
        artist=c.artist,
        title=c.title,
        duration_s=c.duration_s,
        provider=cand.provider if cand else None,
        bitrate_kbps=cand.bitrate_kbps if cand else None,
        page_url=cand.page_url if cand else None,
        nd_song_id=c.nd_song_id,
        cover_url=song_cover_url(c.nd_song_id, 1000) or (cand.cover_url if cand else None),
        stream_url=f"/api/listen/stream?ref={quote(c.ref, safe='')}{'&full=1' if full else ''}",
    )


@router.post("/prefetch", response_model=ListenPrefetchOut)
async def prefetch(body: ListenPrefetchIn, user: User = Depends(current_user)):
    """The tracks on the user's screen, top first: the Hub picks their files in the background (replaces the
    previous list)."""
    return ListenPrefetchOut(queued=listen.prefetch(user.id, body.refs))


@router.get("/preview")
async def preview(ref: str, request: Request, user: User = Depends(current_user)):
    """Proxy the catalog preview only; does not resolve or record a full-track listen."""
    try:
        choice = await listen.choose_preview(ref)
        response, source = await listen.open_stream(choice, request.headers.get("range"))
        media = listen._upstream_media(choice, response, source)
    except listen.ListenError as e:
        raise _http_error(e) from e
    headers = {**media.headers, "accept-ranges": "bytes", "cache-control": "no-store",
               "Referrer-Policy": "no-referrer", "X-QQMusic-Listen-Kind": "preview", "X-HomeMusic-Listen-Kind": "preview"}
    if media.body is None:
        return Response(status_code=media.status, headers=headers)
    return StreamingResponse(media.body, status_code=media.status, headers=headers, media_type=media.media_type,
                             background=BackgroundTask(media.close) if media.close else None)


@router.get("/stream")
async def stream(ref: str, request: Request, q: str | None = None, full: bool = False, user: User = Depends(current_user)):
    """Audio of the chosen file (Range → 206): the library file, the server copy of the picked file (read while
    it downloads), the copy of a file of a source without plain HTTP audio, or a preview proxied from its source.
    `q=mobile`: the light variant for a metered network (Opus copy of a heavy file, `app.light`); the answer says
    which variant it is in `X-HomeMusic-Variant`."""
    rng = request.headers.get("range") or ""
    # the app loads the next tracks of its queue ahead (`X-HomeMusic-Prefetch`): that is no listen yet, its
    # `start` event is (app/api/plays.py), and its server copy waits for those of played tracks
    ahead = request.headers.get("x-qqmusic-prefetch", request.headers.get("x-homemusic-prefetch")) == "1"
    try:
        selected = await _choose(ref, full_only=full, user=user, background=ahead)
        m = await listen.open_media(selected, rng or None, ahead=ahead, quality=q, full_only=full)
    except listen.ListenError as e:
        raise _http_error(e) from e
    if m.choice.kind == "full" and not ahead and (not rng or rng.startswith("bytes=0-")):
        from app.imports.core import listened

        await listened(user.id, ref)  # a track of an economy import is downloaded once listened to
    return media_response(m)


def media_response(media: listen.Media, extra_headers: dict[str, str] | None = None):
    headers = {"Cache-Control": "no-store", "X-QQMusic-Listen-Kind": media.choice.kind,
               "X-HomeMusic-Listen-Kind": media.choice.kind, **(extra_headers or {})}
    if media.variant:
        headers["X-QQMusic-Variant"] = media.variant
    if media.path is not None:
        return FileResponse(media.path, media_type=media.media_type, headers=headers)
    headers = {**media.headers, "Accept-Ranges": "bytes", **headers}
    if media.body is None:
        return Response(status_code=media.status, headers=headers)
    return StreamingResponse(media.body, status_code=media.status, headers=headers, media_type=media.media_type,
                             background=BackgroundTask(media.close) if media.close else None)
