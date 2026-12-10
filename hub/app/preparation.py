"""Bounded queue look-ahead and passive playback preparation status."""

import asyncio
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Literal

import httpx
from fastapi import HTTPException

WARM_BYTES = 64 * 1024 * 1024
_jobs: dict[int, tuple[list[str], asyncio.Task]] = {}
_slots = None

WaveStage = Literal["checking", "ready", "unavailable"]
WAVE_CONCURRENT = 8
WAVE_PER_USER = 4
WAVE_LIMIT = 1024
WAVE_CHECK_SECONDS = 8
WAVE_READY_SECONDS = 30


@dataclass
class WaveCheck:
    stage: WaveStage = "checking"
    expires: float = 0
    task: asyncio.Task | None = None


_wave_checks: dict[tuple[int, str], WaveCheck] = {}


def wave_readiness(
    user_id: int, refs: list[str], check: Callable[[str], Awaitable[bool | None]],
) -> dict[str, WaveStage]:
    from app import listen

    now = time.monotonic()
    for key, entry in list(_wave_checks.items()):
        if entry.task is None and entry.expires <= now:
            del _wave_checks[key]
    active = sum(entry.task is not None for entry in _wave_checks.values())
    own = sum(entry.task is not None and uid == user_id for (uid, _), entry in _wave_checks.items())
    result: dict[str, WaveStage] = {}
    for ref in dict.fromkeys(refs):
        key = (user_id, ref)
        entry = _wave_checks.get(key)
        if entry is None and active < WAVE_CONCURRENT and own < WAVE_PER_USER and len(_wave_checks) < WAVE_LIMIT:
            entry = _wave_checks[key] = WaveCheck()
            entry.task = listen._spawn(_check_wave(entry, ref, check), background=True)
            active += 1
            own += 1
        result[ref] = entry.stage if entry else "checking"
    return result


async def _check_wave(entry: WaveCheck, ref: str, check: Callable[[str], Awaitable[bool | None]]) -> None:
    from app import listen

    try:
        ready = await asyncio.wait_for(check(ref), WAVE_CHECK_SECONDS)
    except (listen.ListenError, HTTPException, OSError, httpx.HTTPError):
        ready = False
    finally:
        # A failed task must not occupy a slot indefinitely.
        entry.stage = "unavailable"
        entry.expires = time.monotonic() + WAVE_READY_SECONDS
        entry.task = None
    if ready:
        entry.stage = "ready"
    elif ready is None:
        entry.stage = "checking"
        entry.expires = time.monotonic() + 2


async def check_wave_stream(choice) -> bool | None:
    from app import listen

    for path in (choice.path, choice.local):
        if path is not None and path.is_file() and path.stat().st_size:
            return True
    if choice.kind != "full" or not choice.candidate:
        return False
    copy = listen._copies.get(choice.ref)
    if copy and copy.done and copy.have and copy.path.is_file() and listen._same_file(choice.candidate, copy.cand):
        return True
    if listen._downloads_only(choice):
        # The regular queue warmer owns the download and byte budget. Recheck
        # once it writes a local file instead of starting another download.
        if job := listen._fetching.get(choice.ref):
            path = await asyncio.shield(job.task)
            return path.is_file() and path.stat().st_size > 0
        return None
    response, _ = await listen.open_stream(choice, "bytes=0-4095")
    try:
        if response.status_code not in (200, 206):
            return False
        async for chunk in response.aiter_raw(chunk_size=None):
            if chunk:
                prefix = chunk[:64].lstrip().lower()
                return not prefix.startswith((b"<", b"{", b"["))
        return False
    finally:
        await response.aclose()


def status(ref: str) -> dict:
    from app import listen

    c = listen._choices.get(ref)
    if ref in listen._inflight or c is None:
        return {"stage": "checking", "progress": None}
    if c.kind == "library":
        if c.path is not None and c.path.is_file():
            return {"stage": "ready", "progress": 1}
        return {"stage": "error", "progress": None}
    if c.local and c.local.is_file():
        return {"stage": "ready", "progress": 1}
    if ref in listen._fetching:
        return {"stage": "preparing", "progress": listen._local_progress.get(ref)}
    cp = listen._copies.get(ref)
    if cp:
        if cp.done:
            if cp.have and cp.path.is_file():
                return {"stage": "ready", "progress": 1}
            return {"stage": "checking", "progress": None}
        if cp.failed and not isinstance(cp.failed, listen._DownloadRequired):
            return {"stage": "error", "progress": None}
        return {"stage": "preparing", "progress": min(0.99, cp.have / cp.size) if cp.size else None}
    return {"stage": "checking", "progress": None}


def prepare(user_id: int, refs: list[str], *, current: str | None = None) -> int:
    from app import listen

    refs = list(dict.fromkeys(refs))[:2]
    old = _jobs.get(user_id)
    if old and old[0] == refs:
        return len(refs)
    if old:
        # A foreground stream may attach just after this request arrives.
        old[1].cancel(current)
    if not refs:
        _jobs.pop(user_id, None)
        return 0
    _jobs[user_id] = refs, listen._spawn(_warm(refs), background=True)
    return len(refs)


async def _warm(refs: list[str]) -> None:
    from app import listen

    global _slots

    if _slots is None:
        _slots = asyncio.Semaphore(2)
    async with _slots:
        remaining = WARM_BYTES
        for ref in refs:
            if remaining <= 0:
                break
            cp = None
            try:
                c = await listen.choose(ref, background=True, full_only=True)
                if c.kind != "full" or not c.candidate:
                    continue
                duration = c.duration_s or c.candidate.duration_s
                if not duration or duration > 900 or duration * (c.candidate.bitrate_kbps or 320) * 125 > remaining:
                    continue
                provider = listen.svc.providers.get(c.candidate.provider)
                if not listen._downloads_only(c):
                    cp = listen._server_copy(c, background=True)
                    cp.byte_limit = remaining
                    await cp.until(cp.settled)
                    remaining -= cp.have
                    if cp.done:
                        continue
                    if not isinstance(cp.failed, listen._DownloadRequired):
                        continue
                if remaining > 0 and getattr(provider, "bounded_fetch", False):
                    path = await listen._predownload(c, max_bytes=remaining)
                    remaining -= path.stat().st_size
            except asyncio.CancelledError as exc:
                if exc.args and exc.args[0] == ref:
                    raise
                if cp and cp.task and cp.prio.background and not cp.readers:
                    cp.task.cancel()
                job = listen._fetching.get(ref)
                if job and job.prio.background:
                    job.task.cancel()
                raise
            except Exception:
                continue  # foreground playback reports the error or retries without the warm-up budget


def reset():
    global _slots
    for _, task in _jobs.values():
        task.cancel()
    _jobs.clear()
    for entry in _wave_checks.values():
        if entry.task:
            entry.task.cancel()
    _wave_checks.clear()
    _slots = None
