"""Bounded operational counters. No track references, raw attempts, or per-account views."""

from dataclasses import dataclass, field
from datetime import UTC, date, datetime, timedelta
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

Source = Literal["library", "external", "unknown", "hitmoz", "hitmos_fm", "ytdlp", "yt_reupload",
                 "soundcloud", "internet_archive", "nextcloud", "slskd"]
MIN_LISTENERS = 5
MIN_ATTEMPTS = 20
MAX_PER_LISTENER = 60
MAX_LISTENERS = 10000


class StartupIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    source: Source
    first_audio_ms: int | None = Field(default=None, ge=0, le=120000)
    retried: bool


@dataclass
class Counter:
    listeners: dict[int, int] = field(default_factory=dict)
    attempts: int = 0
    failures: int = 0
    retries: int = 0
    first_audio_ms: int = 0

    def add(self, user_id: int, body: StartupIn) -> None:
        count = self.listeners.get(user_id, 0)
        if count >= MAX_PER_LISTENER or (not count and len(self.listeners) >= MAX_LISTENERS):
            return
        self.listeners[user_id] = count + 1
        self.attempts += 1
        self.retries += int(body.retried)
        if body.first_audio_ms is None:
            self.failures += 1
        else:
            self.first_audio_ms += body.first_audio_ms


_days: dict[date, dict[Source, Counter]] = {}


def _today() -> date:
    return datetime.now(UTC).date()


def record(user_id: int, body: StartupIn) -> None:
    today = _today()
    for expired in tuple(_days):
        if expired < today - timedelta(days=1):
            del _days[expired]
    by_source = _days.setdefault(today, {})
    by_source.setdefault(body.source, Counter()).add(user_id, body)


def previous_day() -> dict:
    day = _today() - timedelta(days=1)
    rows = []
    for source, counter in sorted(_days.get(day, {}).items()):
        if len(counter.listeners) < MIN_LISTENERS or counter.attempts < MIN_ATTEMPTS:
            continue
        played = counter.attempts - counter.failures
        rows.append({
            "source": source,
            "mean_ms": round(counter.first_audio_ms / played / 250) * 250 if played else None,
            "retry_pct": round(counter.retries / counter.attempts * 20) * 5,
            "failure_pct": round(counter.failures / counter.attempts * 20) * 5,
        })
    return {"day": day.isoformat(), "sources": rows}
