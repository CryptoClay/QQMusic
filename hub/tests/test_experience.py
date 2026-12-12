"""Account isolation, literal local search, version identity and sanitized operational data."""
import asyncio

from sqlalchemy import select

from tests.test_library_care import care as care


async def test_welcome_preserves_sound_settings_and_is_account_scoped(care):
    client = care["user"]
    assert not (await client.get("/api/experience/home")).json()["welcome_done"]
    assert (await client.put("/api/music/preferences", json={"prefer_original": True})).status_code == 200
    assert (await client.put("/api/experience/welcome")).status_code == 200
    assert (await client.get("/api/music/preferences")).json()["prefer_original"]
    assert (await client.get("/api/experience/home")).json()["welcome_done"]
    await client.put("/api/music/preferences", json={"crossfade_s": 3})
    assert (await client.get("/api/experience/home")).json()["welcome_done"]
    assert not (await care["admin"].get("/api/experience/home")).json()["welcome_done"]


async def test_profile_pins_merge_edits_and_migrate_only_once(care):
    client = care["user"]
    path = "/api/experience/profile/pins"
    initial = await client.get(path)
    assert initial.json() == {"ids": [], "initialized": False}
    assert initial.headers["cache-control"] == "private, no-store"
    assert (await client.put(path, json={"initial": ["legacy", "legacy"]})).json()["ids"] == ["legacy"]
    writes = await asyncio.gather(
        client.put(path, json={"playlist_id": "legacy", "pinned": False}),
        client.put(path, json={"playlist_id": "other-device", "pinned": True}),
        client.put("/api/music/preferences", json={"prefer_original": True}),
    )
    assert all(r.status_code == 200 for r in writes), [r.text for r in writes]
    assert (await client.put(path, json={"initial": ["legacy"]})).json()["ids"] == ["other-device"]
    assert (await client.get("/api/music/preferences")).json()["prefer_original"]
    assert (await care["admin"].get(path)).json() == {"ids": [], "initialized": False}
    assert (await client.get("/api/experience/home")).json()["pinned_playlist_ids"] == ["other-device"]
    assert (await care["admin"].get("/api/experience/home")).json()["pinned_playlist_ids"] == []


async def test_admin_lists_and_retries_only_the_selected_users_failed_downloads(care):
    from app.db import session_scope
    from app.models import DownloadBatch, DownloadItem, Job

    async with session_scope() as s:
        batches = [DownloadBatch(user_id=user_id, origin="search") for user_id in (2, 3)]
        s.add_all(batches)
        await s.flush()
        own = DownloadItem(batch_id=batches[0].id, user_id=2, query_json={"query": {"title": "Свой трек"}},
                           status="failed", provider="soundcloud", error="TLS error: https://example.test/?token=private")
        other = DownloadItem(batch_id=batches[1].id, user_id=3, query_json={}, status="failed")
        s.add_all([own, other])
        await s.flush()
        own_id, other_id = own.id, other.id
    path = "/api/admin/users/2/download-failures"
    user, admin = care["user"], care["admin"]
    assert (await user.get(path)).status_code == 403
    assert (await user.post(f"{path}/retry", json={"ids": [own_id]})).status_code == 403
    listing = await admin.get(path)
    assert listing.status_code == 200, listing.text
    assert "private" not in listing.text
    data = listing.json()
    assert data["total"] == 1
    item, = data["items"]
    assert (item["id"], item["reason"], item["provider"]) == (own_id, "tls", "soundcloud")
    assert "title" not in item and "artist" not in item
    assert item["updated_at"]
    assert (await admin.post(f"{path}/retry", json={"ids": [own_id, other_id]})).status_code == 404
    assert (await admin.post(f"{path}/retry", json={"ids": [own_id]})).json() == {"queued": 1, "skipped": 0}
    assert (await admin.post(f"{path}/retry", json={"ids": [own_id]})).json() == {"queued": 0, "skipped": 1}
    async with session_scope() as s:
        assert (await s.get(DownloadItem, other_id)).status == "failed"
        assert [j.payload_json for j in await s.scalars(select(Job).where(Job.kind == "download_item"))] == [{"item_id": own_id}]


async def test_startup_metrics_accepts_only_operational_fields(care):
    client = care["user"]
    body = {"source": "library", "first_audio_ms": 700, "retried": False}
    response = await client.post("/api/plays/startup", json=body)
    assert response.status_code == 204 and response.content == b""
    assert (await client.post("/api/plays/startup", json={**body, "ref": "nd:private"})).status_code == 422


def test_playback_metrics_publish_only_closed_days_with_enough_distinct_listeners(monkeypatch):
    from datetime import date, timedelta

    from app import playback_metrics as metrics

    day = date(2026, 3, 1)
    monkeypatch.setattr(metrics, "_days", {})
    monkeypatch.setattr(metrics, "_today", lambda: day)
    for uid in range(1, 6):
        for _ in range(4):
            metrics.record(uid, metrics.StartupIn(source="library", first_audio_ms=900, retried=False))
    for _ in range(20):
        metrics.record(1, metrics.StartupIn(source="soundcloud", retried=True))
    assert metrics.previous_day()["sources"] == []
    day += timedelta(days=1)
    assert metrics.previous_day()["sources"] == [
        {"source": "library", "mean_ms": 1000, "retry_pct": 0, "failure_pct": 0},
    ]


async def test_home_never_exposes_other_devices_or_playlists(care):
    from app.db import session_scope
    from app.models import CommunityPlaylist, ResumeState

    async with session_scope() as s:
        s.add_all([CommunityPlaylist(owner_id=1, name="private", items_json=[], members_json={}),
                   CommunityPlaylist(owner_id=1, name="shared", items_json=[], members_json={"2": "listener"}),
                   ResumeState(user_id=1, device="private-device", data_json={"queue": []}),
                   ResumeState(user_id=2, device="own-device", data_json={"queue": [], "position": 12})])
    r = await care["user"].get("/api/experience/home")
    assert r.headers["cache-control"] == "private, no-store"
    assert r.json()["resume"]["device"] == "own-device"
    assert [p["name"] for p in r.json()["playlists"]] == ["shared"]
    assert "private-device" not in r.text


async def test_local_search_quality_availability_unicode_and_literal_wildcards(care):
    from app.db import session_scope
    from app.models import Track

    async with session_scope() as s:
        tracks = list(await s.scalars(select(Track).order_by(Track.id)))
        tracks[0].artist, tracks[0].title, tracks[0].codec = "Кино", "Группа крови", "flac"
        tracks[1].title, tracks[1].codec = "100%_song", "mp3"
    care["paths"][2].unlink()
    c = care["user"]
    r = await c.get("/api/search/library", params={"q": "КИНО крови", "quality": "lossless", "available": True})
    assert r.status_code == 200, r.text
    assert r.json()["total"] == 1 and r.json()["tracks"][0]["available"]
    assert (await c.get("/api/search/library", params={"q": "%_"})).json()["total"] == 1
    for query in ("rbyj", "група крови"):
        r = await c.get("/api/search/library", params={"q": query})
        assert r.status_code == 200 and [t["title"] for t in r.json()["tracks"]] == ["Группа крови"]
    assert (await c.get("/api/search/library", params={"available": True})).json()["total"] == 2
    assert (await c.get("/api/search/library", params={"limit": 1})).json()["next_offset"] == 1
    assert (await c.get("/api/search/library", params={"quality": "bad"})).status_code == 422
    from app.api.search import search_library
    async with session_scope() as s:
        assert len(await search_library(s, "%_")) == 1


async def test_server_admin_only_and_never_returns_secret_exception_text(care, monkeypatch):
    async def ping():
        return "auth"
    monkeypatch.setattr("app.api.system.navidrome_check", ping)
    from app.db import session_scope
    from app.models import DownloadBatch, DownloadItem

    async with session_scope() as s:
        batch = DownloadBatch(user_id=2, origin="manual", title="test")
        s.add(batch)
        await s.flush()
        s.add(DownloadItem(batch_id=batch.id, user_id=2, query_json={"query": {"artist": "Band", "title": "Song"}},
                           status="failed", error="403 https://secret.example/?token=secret-token"))
    assert (await care["user"].get("/api/experience/server")).status_code == 403
    r = await care["admin"].get("/api/experience/server")
    assert r.status_code == 200, r.text
    assert r.json()["failures"][0]["reason"] == "forbidden"
    assert "title" not in r.json()["failures"][0] and "artist" not in r.json()["failures"][0]
    assert "secret-token" not in r.text and str(care["music"]) not in r.text
    assert r.json()["downloads"]["failed"] == 1
    assert r.json()["navidrome_check"] == "auth" and not r.json()["navidrome"]
    sample_path = "/api/experience/server/audio-sample"
    assert (await care["user"].get(sample_path)).status_code == 403
    sample = (await care["admin"].get(sample_path)).json()
    assert sample["status"] == "ready"
    clip = await care["admin"].get("/api/listen/stream", params={"ref": sample["ref"], "full": 1},
                                  headers={"Range": "bytes=0-31"})
    assert clip.status_code == 206 and len(clip.content) == 32
    assert len(r.json()["disks"]) == 2


def test_catalog_duplicate_recording_preserves_clean_and_live_versions():
    from app.api.search import _unique
    from app.catalog.models import CatalogTrack

    base = {"source": "dz", "title": "Song", "artist": "Band", "isrc": "ISRC1", "duration_s": 180}
    tracks = [CatalogTrack(**{**base, "id": str(i), "ref": f"dz:{i}", **overrides}) for i, overrides in enumerate(
        ({}, {}, {"title": "Song (Live)"}, {"explicit": False}, {"duration_s": 190}), 1)]
    assert [t.ref for t in _unique(tracks)] == ["dz:1", "dz:3", "dz:4", "dz:5"]
