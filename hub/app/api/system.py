"""Health, share-target fallback."""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import re
import tempfile
import time
from pathlib import Path

import httpx

from fastapi import APIRouter, Depends, Request
from fastapi.responses import RedirectResponse
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.schemas import HealthOut
from app.auth import admin_user, current_user
from app.config import get_settings
from app.db import get_session
from app.library.navidrome import AuthError, admin_client
from app.models import User
from app.services import svc

log = logging.getLogger(__name__)
router = APIRouter(tags=["system"])


@router.get('/api/system/sources')
async def source_states(user: User = Depends(current_user)):
    import os

    from app.source_status import snapshot

    rows = []
    for name, provider in svc.providers.items():
        access = getattr(provider, '_youtube', None)
        if access:
            access.refresh()
        rows.append({'name': name, **snapshot(name),
                     'cooldown_s': max(0, round(access._blocked_until - time.monotonic())) if access else 0})
    return {'sources': rows, 'cookies_configured': bool(os.environ.get('YTDLP_COOKIES_FILE'))}


_source_check_active = False
_source_check_finished: float | None = None


async def _check_source(name, provider):
    from app.listen import Choice, PROBE_RANGE, open_stream
    from app.matching.select import same_recording_name
    from app.net import Priority, priority_context
    from app.providers.base import TrackQuery
    from app.source_status import record

    query = TrackQuery(artist="Кино", title="Группа крови")
    try:
        async with asyncio.timeout(8):
            results = await provider.search(query, limit=4)
        record(name, "search", True)
    except Exception as error:
        record(name, "search", False, str(error))
        return
    sample = next((candidate for candidate in results if same_recording_name(query, candidate)), None)
    if sample is None:
        return
    try:
        async with asyncio.timeout(18):
            if getattr(provider, "streams", True):
                choice = Choice("source-check", "full", sample.artist, sample.title, candidate=sample)
                response, _ = await open_stream(choice, PROBE_RANGE)
                try:
                    if response.status_code not in (200, 206) or not await anext(response.aiter_bytes(), b""):
                        raise ValueError(f"HTTP {response.status_code}, нет аудио")
                finally:
                    await response.aclose()
            else:
                # This source is normally played from a prepared file. Use the same path
                # in an isolated directory and apply the existing prefetch byte limit.
                with tempfile.TemporaryDirectory(prefix="qqmusic-source-") as tmp:
                    task = asyncio.create_task(provider.fetch(sample, Path(tmp), max_bytes=8 * 2**20),
                                               context=priority_context(Priority(True)))
                    path = await task
                    if not path.stat().st_size:
                        raise ValueError("пустой аудиофайл")
        record(name, "audio", True)
    except Exception as error:
        record(name, "audio", False, str(error))


@router.post('/api/system/sources/check')
async def check_sources(user: User = Depends(admin_user)):
    global _source_check_active, _source_check_finished
    if _source_check_active or (_source_check_finished is not None and time.monotonic() - _source_check_finished < 30):
        return await source_states(user)
    _source_check_active = True
    try:
        await asyncio.gather(*(_check_source(name, provider) for name, provider in svc.providers.items()))
    finally:
        _source_check_active = False
        _source_check_finished = time.monotonic()
    return await source_states(user)


async def navidrome_check() -> str:
    nd = admin_client()
    try:
        return "ok" if await asyncio.wait_for(nd.ping(), timeout=5) else "error"
    except AuthError:
        return "auth"
    except (TimeoutError, httpx.TimeoutException):
        return "timeout"
    except httpx.HTTPStatusError as exc:
        return "auth" if exc.response.status_code in (401, 403) else "http"
    except httpx.RequestError:
        return "network"
    except Exception:
        return "error"
    finally:
        await nd.aclose()


async def _navidrome_ok() -> bool:
    return await navidrome_check() == "ok"


_BUILD_META = re.compile(r'<meta\s+name="(?:qqmusic-build|hm-build)"\s+content="([^"]+)"')
_build_cache: tuple[tuple[str, int, int], str | None] | None = None


def web_build(static_dir: Path) -> str | None:
    """Build id of the PWA in `static_dir` (stamped into index.html by web/vite.config.ts); None without a build."""
    global _build_cache
    index = static_dir / "index.html"
    try:
        st = index.stat()
    except OSError:
        return None
    key = (str(index), st.st_mtime_ns, st.st_size)
    if _build_cache is None or _build_cache[0] != key:
        m = _BUILD_META.search(index.read_text(encoding="utf-8", errors="replace"))
        _build_cache = (key, m.group(1) if m else None)
    return _build_cache[1]


@router.get("/healthz", response_model=HealthOut)
async def healthz():
    return HealthOut(ok=True, navidrome=await _navidrome_ok(), web_build=web_build(get_settings().static_dir))


@router.get("/api/system/health", response_model=HealthOut)
async def health(user: User = Depends(admin_user)):
    from app.housekeeping import smoke_test_providers

    providers: dict = {}
    hitmoz = svc.providers.get("hitmoz")
    if hitmoz is not None and hasattr(hitmoz, "health"):
        try:
            providers["hitmoz_domain"] = await hitmoz.health()
        except Exception as e:
            providers["hitmoz_domain"] = {"ok": False, "error": repr(e)}
    providers["search"] = await smoke_test_providers()
    return HealthOut(ok=True, navidrome=await _navidrome_ok(), providers=providers,
                     web_build=web_build(get_settings().static_dir))


@router.post("/share-target")
async def share_target(request: Request, s: AsyncSession = Depends(get_session, scope="function")):
    """Fallback when the service worker did not intercept the share (e.g. first launch before SW install)."""
    from app.auth import COOKIE

    if not request.cookies.get(COOKIE):
        return RedirectResponse("/#/login?next=share", status_code=303)
    # the PWA re-shares from its own page; nothing is stored server-side without the SW
    return RedirectResponse("/#/share?fallback=1", status_code=303)


# --- Android app updates (stage 4.6): files live in MUSIC_ROOT/.apk (latest.json + the APK) ---------------


def _apk_dir():
    from app.config import get_settings

    return get_settings().music_root / ".apk"


_ARTIFACT = re.compile(r"^(apk|patch)-([0-9a-f]{64})\.(apk|bsdiff)$")


def _read_release() -> dict:
    from fastapi import HTTPException

    try:
        data = json.loads((_apk_dir() / "latest.json").read_text(encoding="utf-8-sig"))
        if not isinstance(data, dict):
            raise ValueError("manifest must be an object")
        return data
    except (OSError, ValueError):
        raise HTTPException(404, "Нет сборки приложения") from None


def _artifact(name: str, size: int | None = None, digest: str | None = None, verify: bool = False) -> Path | None:
    match = _ARTIFACT.fullmatch(name)
    if not match or (match[1], match[3]) not in (("apk", "apk"), ("patch", "bsdiff")):
        return None
    if digest is not None and match[2] != digest:
        return None
    path = _apk_dir() / "artifacts" / name
    try:
        if path.is_symlink() or not path.is_file() or path.resolve().parent != (_apk_dir() / "artifacts").resolve():
            return None
        if size is not None and (type(size) is not int or size <= 0 or path.stat().st_size != size):
            return None
        if verify:
            with path.open("rb") as f:
                if hashlib.file_digest(f, "sha256").hexdigest() != match[2]:
                    return None
        return path
    except OSError:
        return None


def _valid_entry(entry: object, kind: str) -> bool:
    if not isinstance(entry, dict):
        return False
    url, size, digest = entry.get("url"), entry.get("size"), entry.get("sha256")
    prefix = "/app/artifacts/"
    if (not isinstance(url, str) or not url.startswith(prefix) or not isinstance(digest, str)
            or type(size) is not int or size <= 0):
        return False
    name = url[len(prefix):]
    if not name.startswith(kind + "-"):
        return False
    return _artifact(name, size, digest) is not None


@router.get("/app/latest.json")
async def apk_latest():
    data = _read_release()
    data["url"] = "/app/latest.apk"
    data.pop("file", None)
    full = data.get("full")
    if (not _valid_entry(full, "apk") or not isinstance(full, dict)
            or full.get("sha256") != data.get("sha256") or full.get("size") != data.get("size")):
        data.pop("full", None)
        data.pop("patches", None)
    else:
        patches = data.get("patches")
        data["patches"] = [p for p in patches if isinstance(p, dict)
                           and p.get("format") == "bsdiff40-v1"
                           and type(p.get("baseVersionCode")) is int and p["baseVersionCode"] > 0
                           and type(data.get("versionCode")) is int and p["baseVersionCode"] < data["versionCode"]
                           and type(p.get("size")) is int and p["size"] < full["size"]
                           and isinstance(p.get("baseSha256"), str)
                           and re.fullmatch(r"[0-9a-f]{64}", p["baseSha256"])
                           and _valid_entry(p, "patch")] if isinstance(patches, list) else []
    return data


@router.get("/app/latest.apk")
async def apk_file():
    from fastapi import HTTPException
    from fastapi.responses import FileResponse

    data = _read_release()
    name = data.get("file", "")
    if not isinstance(name, str) or not re.fullmatch(r"(?:QQMusic|HomeMusic)-\d+\.\d+\.\d+-\d+\.apk", name):
        raise HTTPException(404, "Нет сборки приложения")
    root = _apk_dir().resolve()
    path = (root / name).resolve()
    if path.parent != root or not path.is_file():
        raise HTTPException(404, "Нет сборки приложения")
    return FileResponse(path, media_type="application/vnd.android.package-archive", filename=path.name)


@router.get("/app/artifacts/{name}")
async def apk_artifact(name: str):
    from fastapi import HTTPException
    from fastapi.responses import FileResponse
    from starlette.concurrency import run_in_threadpool

    path = await run_in_threadpool(_artifact, name, verify=True)
    if path is None:
        raise HTTPException(404, "Нет сборки приложения")
    media_type = "application/vnd.android.package-archive" if name.endswith(".apk") else "application/octet-stream"
    return FileResponse(path, media_type=media_type, filename=name, headers={"Cache-Control": "public, max-age=31536000, immutable"})
