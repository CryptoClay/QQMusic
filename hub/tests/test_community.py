import asyncio
import io
import uuid
import wave
from datetime import timedelta

import httpx
import pytest
from sqlalchemy import func, select

from tests.test_library_care import care as care


async def collection(client, name="Together"):
    r = await client.post("/api/community/playlists", json={"name": name})
    assert r.status_code == 200, r.text
    return r.json()


async def patch(client, row, **values):
    return await client.patch(f"/api/community/playlists/{row['id']}", json={"revision": row["revision"], **values})


async def share(client, **body):
    r = await client.post("/api/community/shares", json={"kind": "track", "id": "nd:nd1", **body})
    assert r.status_code == 200, r.text
    return r.json(), r.json()["url"].split("/s/")[1]


async def test_collaboration_roles_conflicts_and_removal(care):
    owner, editor, stranger = care["user"], care["other"], care["admin"]
    row = await collection(owner)
    path = f"/api/community/playlists/{row['id']}"
    assert (await stranger.get(path)).status_code == 404  # admin is not an implicit collaborator
    r = await patch(owner, row, username="other-admin", role="listener")
    assert r.status_code == 200, r.text
    row = r.json()
    assert (await editor.get(path)).status_code == 200
    assert (await patch(editor, row, name="Hijack")).status_code == 403
    r = await patch(owner, row, username="other-admin", role="editor")
    old = row
    row = r.json()
    assert (await patch(owner, old, name="Stale edit")).status_code == 409
    r = await patch(editor, row, items=[{"ref": "nd:nd1", "title": "Song", "artist": "Band"}])
    assert r.status_code == 200, r.text
    row = r.json()
    assert (await patch(editor, row, username="admin", role="editor")).status_code == 403
    row = (await patch(owner, row, username="other-admin", role="remove")).json()
    assert (await editor.get(path)).status_code == 404
    assert len((await owner.get(path)).json()["items"]) == 1


async def test_requests_are_private_approved_once_and_notify_ready_once(care):
    from app.db import session_scope
    from app.models import DownloadItem, InboxMessage, MusicRequest

    r = await care["user"].post("/api/community/requests", json={"artist": "Band", "title": "Wish"})
    assert r.status_code == 200, r.text
    rid = r.json()["id"]
    duplicate = await care["user"].post("/api/community/requests", json={"artist": "Band", "title": "Wish"})
    assert duplicate.json()["id"] == rid
    assert (await care["other"].get("/api/community/requests")).json()[0]["user_id"] == 2  # admin overview
    decision = f"/api/community/requests/{rid}/decision"
    assert (await care["user"].post(decision, json={"action": "approve"})).status_code == 403
    r = await care["admin"].post(decision, json={"action": "approve"})
    assert r.status_code == 200 and r.json()["status"] == "preparing", r.text
    assert (await care["admin"].post(decision, json={"action": "approve"})).status_code == 409
    async with session_scope() as s:
        request = await s.get(MusicRequest, rid)
        item = await s.scalar(select(DownloadItem).where(DownloadItem.batch_id == request.batch_id))
        item.status, item.track_id = "done", 1
    for _ in range(2):
        inbox = await care["user"].get("/api/community/inbox")
        assert inbox.status_code == 200, inbox.text
    assert (await care["user"].get("/api/community/requests")).json()[0]["status"] == "ready"
    async with session_scope() as s:
        assert await s.scalar(select(func.count()).select_from(InboxMessage).where(
            InboxMessage.user_id == 2, InboxMessage.text.like("Готово:%"))) == 1
    await care["admin"].post("/api/community/inbox/read", json=[])
    assert (await care["user"].get("/api/community/inbox")).json()["unread"] == 2
    await care["user"].post("/api/community/inbox/read", json=[])
    assert (await care["user"].get("/api/community/inbox")).json()["unread"] == 0


async def test_resume_is_private_and_rejects_account_switch(care):
    body = {"account": 2, "label": "Laptop", "queue": [{"ref": "nd:nd1", "title": "Song"}], "index": 0, "position": 37}
    path = "/api/community/resume/device-test"
    assert (await care["user"].put(path, json=body)).status_code == 200
    assert (await care["admin"].get("/api/community/resume")).json() == []
    assert (await care["admin"].put(path, json=body)).status_code == 409
    rows = (await care["user"].get("/api/community/resume")).json()
    assert rows[0]["position"] == 37 and rows[0]["label"] == "Laptop"
    assert (await care["user"].put(path, json=body | {"index": 2})).status_code == 422
    await care["admin"].delete(path)
    assert len((await care["user"].get("/api/community/resume")).json()) == 1


async def test_resume_emits_private_event_only_after_commit(care):
    import json

    from app.events import bus

    body = {"account": 2, "queue": [{"ref": "nd:private", "title": "Private title"}],
            "index": 0, "position": 12, "context": "wave:fixture-42"}
    mine, other = bus.subscribe(2), bus.subscribe(1)
    try:
        assert (await care["user"].put("/api/community/resume/phone", json=body)).status_code == 200
        assert json.loads(mine.get_nowait()) == {"event": "resume", "data": {"device": "phone"}}
        assert other.empty()
        assert (await care["user"].put("/api/community/resume/desktop", json={**body, "position": 21})).status_code == 200
        latest, = (await care["user"].get("/api/community/resume?limit=1")).json()
        assert (latest["device"], latest["position"], latest["context"]) == ("desktop", 21, "wave:fixture-42")
        assert (await care["admin"].get("/api/community/resume?limit=1")).json() == []
    finally:
        bus.unsubscribe(2, mine)
        bus.unsubscribe(1, other)


async def test_version_preference_does_not_change_other_users(care):
    from types import SimpleNamespace

    from app.api.music import preferred_ref
    from app.db import session_scope
    from app.models import User

    body = {"name": "Song versions", "members": [{"track_id": 1, "kind": "original"}, {"track_id": 2, "kind": "clean"}]}
    assert (await care["user"].post("/api/community/versions", json=body)).status_code == 403
    r = await care["admin"].post("/api/community/versions", json=body)
    assert r.status_code == 200, r.text
    gid = r.json()["id"]
    r = await care["user"].put(f"/api/community/versions/{gid}/preference", json={"track_id": 2})
    assert r.status_code == 200, r.text
    assert (await care["admin"].get("/api/community/versions")).json()[0]["preferred_track_id"] is None
    assert (await care["user"].put(f"/api/community/versions/{gid}/preference", json={"track_id": 3})).status_code == 409
    async with session_scope() as s:
        user, admin = await s.get(User, 2), await s.get(User, 1)
    choice = SimpleNamespace(ref="nd:nd1", nd_song_id="nd1")
    assert await preferred_ref(user, choice) == "nd:nd2"
    assert await preferred_ref(admin, choice) == "nd:nd1"


async def test_public_link_scope_range_revoke_and_encrypted_storage(care):
    from app.db import session_scope
    from app.models import ShareLink

    row, token = await share(care["user"])
    async with httpx.AsyncClient(transport=care["user"]._transport, base_url="http://public.test") as anon:
        info = await anon.get("/api/public/" + token)
        assert info.status_code == 200, info.text
        data = info.json()
        assert not any(k in str(data) for k in ("password", "token_enc", "path", "note"))
        audio = await anon.get(data["tracks"][0]["stream_url"], headers={"Range": "bytes=0-31"})
        assert audio.status_code == 206 and len(audio.content) == 32
        assert (await anon.get(f"/api/public/{token}/audio/not-in-snapshot")).status_code == 404
        assert (await care["admin"].delete(f"/api/community/shares/{row['id']}")).status_code == 404
        async with session_scope() as s:
            stored = await s.get(ShareLink, row["id"])
            assert stored.token_hash != token and token not in stored.token_enc
        assert (await care["user"].get("/api/community/shares")).json()[0]["url"] == row["url"]
        await care["user"].delete(f"/api/community/shares/{row['id']}")
        assert (await anon.get("/api/public/" + token)).status_code == 404
        assert (await anon.get(data["tracks"][0]["stream_url"])).status_code == 404


async def test_member_link_removal_and_archive_revoke_access(care):
    owner, member = care["user"], care["other"]
    row = await collection(owner)
    row = (await patch(owner, row, items=[{"ref": "nd:nd1", "title": "Song", "artist": "Band"}],
                       username="other-admin", role="listener")).json()
    _link, token = await share(owner, kind="collection", id=str(row["id"]), access="members")
    async with httpx.AsyncClient(transport=owner._transport, base_url="http://public.test") as anon:
        assert (await anon.get("/api/public/" + token)).status_code == 403
    assert (await member.get("/api/public/" + token)).status_code == 200
    row = (await patch(owner, row, username="other-admin", role="remove")).json()
    assert (await member.get("/api/public/" + token)).status_code == 403
    await patch(owner, row, archived=True)
    assert (await owner.get("/api/public/" + token)).status_code == 404


async def test_expiry_and_recycled_database_id_cannot_expose_new_file(care):
    from app.db import session_scope
    from app.models import ShareLink, Track, utcnow

    link, token = await share(care["user"])
    original_uid = (await care["user"].get("/api/public/" + token)).json()["tracks"][0]["uid"]
    async with session_scope() as s:
        old = await s.get(Track, 1)
        path = old.path
        await s.delete(old)
        await s.flush()
        s.add(Track(id=1, uid=str(uuid.uuid4()), path=path, artist="Private", title="New recording", fingerprint="new"))
    assert (await care["user"].get(f"/api/public/{token}/audio/{original_uid}")).status_code == 404
    async with session_scope() as s:
        (await s.get(ShareLink, link["id"])).expires_at = utcnow() - timedelta(seconds=1)
    assert (await care["user"].get("/api/public/" + token)).status_code == 404


async def test_queue_limits_are_atomic_and_upload_limit_cleans_partial_file(care):
    from app.db import session_scope
    from app.models import DownloadItem

    r = await care["admin"].put("/api/community/limits/users/2", json={"max_queue": 1, "upload_mb": 1})
    assert r.status_code == 200, r.text
    assert (await care["user"].put("/api/community/limits/users/2", json={})).status_code == 403
    assert (await care["user"].get("/api/community/limits/users")).status_code == 403
    body = {"items": [{"artist": "Band", "title": "New"}]}
    results = await asyncio.gather(care["user"].post("/api/downloads", json=body), care["user"].post("/api/downloads", json=body))
    assert sorted(r.status_code for r in results) == [200, 429], [(r.status_code, r.text) for r in results]
    async with session_scope() as s:
        assert await s.scalar(select(func.count()).select_from(DownloadItem).where(DownloadItem.user_id == 2)) == 1
    audio = io.BytesIO()
    with wave.open(audio, "wb") as f:
        f.setparams((1, 2, 8000, 0, "NONE", "not compressed"))
        f.writeframes(b"\0\0" * (1024 * 1024))
    r = await care["user"].post("/api/uploads", files={"files": ("large.wav", audio.getvalue(), "audio/wav")})
    assert r.status_code == 413, r.text
    assert not list((care["music"] / "staging" / "uploads" / "2").glob("*.wav"))


async def test_storage_budget_blocks_upload_and_import_before_library_move(care):
    from fastapi import HTTPException

    from app.db import session_scope
    from app.library.importer import ImportSpec, import_file
    from app.models import Track

    r = await care["admin"].put("/api/community/limits/users/2", json={"storage_mb": 1})
    assert r.status_code == 200, r.text
    audio = io.BytesIO()
    with wave.open(audio, "wb") as f:
        f.setparams((1, 2, 8000, 0, "NONE", "not compressed"))
        f.writeframes(b"\0\0" * 600000)
    r = await care["user"].post("/api/uploads", files={"files": ("large.wav", audio.getvalue(), "audio/wav")})
    assert r.status_code == 413, r.text
    source = care["music"] / "staging" / "too-large.wav"
    source.parent.mkdir(parents=True, exist_ok=True)
    source.write_bytes(audio.getvalue())
    with pytest.raises(HTTPException) as exc:
        async with session_scope() as s:
            await import_file(s, source, ImportSpec(artist="Band", title="Large", album_id=1, added_by=2))
    assert exc.value.status_code == 413 and source.exists()
    async with session_scope() as s:
        assert await s.scalar(select(func.count()).select_from(Track)) == 3
    assert len(list((care["music"] / "library").rglob("*.wav"))) == 3


async def test_parallel_limit_is_enforced_by_atomic_job_claim(care):
    from app.db import session_scope
    from app.jobs.queue import _claim, _finish, enqueue
    from app.models import DownloadBatch, DownloadItem, UserPolicy

    async with session_scope() as s:
        s.add(UserPolicy(user_id=2, parallel=1))
        for uid in (2, 2, 1):
            batch = DownloadBatch(user_id=uid, origin="test")
            s.add(batch)
            await s.flush()
            item = DownloadItem(batch_id=batch.id, user_id=uid, query_json={})
            s.add(item)
            await s.flush()
            await enqueue(s, "download_item", {"item_id": item.id})
    first, second = await _claim("worker-a"), await _claim("worker-b")
    assert first.payload_json["item_id"] == 1
    assert second.payload_json["item_id"] == 3  # does not take the second slot from user 2
    assert await _claim("worker-c") is None
    await _finish(first.id, ok=True)
    assert (await _claim("worker-c")).payload_json["item_id"] == 2


async def test_version_group_can_be_revised_and_unlinked_without_deleting_audio(care):
    from app.db import session_scope
    from app.models import Track

    body = {"name": "Versions", "members": [{"track_id": 1, "kind": "original"}, {"track_id": 2, "kind": "clean"}]}
    row = (await care["admin"].post("/api/community/versions", json=body)).json()
    path = f"/api/community/versions/{row['id']}"
    assert (await care["admin"].put(path, json=body | {"revision": row["revision"], "name": "Revised"})).status_code == 200
    assert (await care["admin"].put(path, json=body | {"revision": row["revision"]})).status_code == 409
    assert (await care["user"].delete(path)).status_code == 403
    assert (await care["admin"].delete(path)).status_code == 200
    assert (await care["user"].get("/api/community/versions")).json() == []
    async with session_scope() as s:
        assert await s.scalar(select(func.count()).select_from(Track)) == 3
    assert all(p.exists() for p in care["paths"])


async def test_single_file_limit_also_applies_to_download_import(care):
    from fastapi import HTTPException

    from app.db import session_scope
    from app.library.importer import ImportSpec, import_file

    await care["admin"].put("/api/community/limits/users/2", json={"upload_mb": 1})
    path = care["music"] / "staging" / "download.wav"
    path.parent.mkdir(parents=True, exist_ok=True)
    with wave.open(str(path), "wb") as f:
        f.setparams((1, 2, 8000, 0, "NONE", "not compressed"))
        f.writeframes(b"\0\0" * 600000)
    with pytest.raises(HTTPException) as error:
        async with session_scope() as s:
            await import_file(s, path, ImportSpec(artist="Band", title="Too large", album_id=1, added_by=2))
    assert error.value.status_code == 413 and "лимита" in error.value.detail
    assert path.exists()


async def test_approval_over_queue_budget_rolls_back_request_and_batch(care):
    from app.db import session_scope
    from app.models import DownloadBatch, MusicRequest

    await care["admin"].put("/api/community/limits/users/2", json={"max_queue": 1})
    r = await care["user"].post("/api/downloads", json={"items": [{"artist": "Band", "title": "First"}]})
    assert r.status_code == 200, r.text
    row = (await care["user"].post("/api/community/requests", json={"artist": "Band", "title": "Second"})).json()
    r = await care["admin"].post(f"/api/community/requests/{row['id']}/decision", json={"action": "approve"})
    assert r.status_code == 429, r.text
    async with session_scope() as s:
        assert (await s.get(MusicRequest, row["id"])).status == "pending"
        assert await s.scalar(select(func.count()).select_from(DownloadBatch)) == 1


async def test_concurrent_multi_file_imports_do_not_invert_database_and_library_locks(care):
    import shutil

    from app.db import session_scope
    from app.library.importer import ImportSpec, import_file
    from app.models import Track

    staging = care["music"] / "staging"
    staging.mkdir(parents=True, exist_ok=True)
    sources = [staging / f"concurrent-{i}.wav" for i in range(3)]
    for path in sources:
        shutil.copyfile(care["paths"][0], path)
    async def batch():
        async with session_scope() as s:
            for i in (0, 1):
                await import_file(s, sources[i], ImportSpec(artist="Batch", title=f"Song {i}", album_id=1, added_by=2))
                await asyncio.sleep(0)
    async def other_user():
        async with session_scope() as s:
            await import_file(s, sources[2], ImportSpec(artist="Other", title="Concurrent", album_id=1, added_by=3))
    await asyncio.wait_for(asyncio.gather(batch(), other_user()), timeout=5)
    async with session_scope() as s:
        assert await s.scalar(select(func.count()).select_from(Track)) == 6
    assert all(not p.exists() for p in sources)


async def test_share_snapshot_does_not_expand_and_private_file_refs_are_rejected(care):
    owner = care["user"]
    row = await collection(owner)
    song = {"ref": "nd:nd1", "title": "One", "artist": "Band"}
    row = (await patch(owner, row, items=[song])).json()
    _link, token = await share(owner, kind="collection", id=str(row["id"]))
    await patch(owner, row, items=[song, song | {"ref": "nd:nd2"}])
    assert len((await owner.get("/api/public/" + token)).json()["tracks"]) == 1
    row = (await owner.get(f"/api/community/playlists/{row['id']}")).json()
    assert (await patch(owner, row, items=[song | {"ref": "file:private-secret"}])).status_code == 422
    assert (await owner.post("/api/community/shares", json={"kind": "track", "id": "file:private-secret"})).status_code == 409
    await patch(owner, row, archived=True)
    row = (await owner.get(f"/api/community/playlists/{row['id']}")).json()
    assert (await patch(owner, row, name="Not while archived")).status_code == 409
    assert (await patch(owner, row, archived=False)).status_code == 200


async def test_retry_routes_cannot_bypass_queue_budget(care):
    from app.db import session_scope
    from app.models import DownloadItem

    r = await care["user"].post("/api/downloads", json={"items": [
        {"artist": "Band", "title": "One new"}, {"artist": "Band", "title": "Two new"}]})
    assert r.status_code == 200, r.text
    await care["admin"].put("/api/community/limits/users/2", json={"max_queue": 1})
    async with session_scope() as s:
        (await s.get(DownloadItem, 2)).status = "failed"
    single = await care["user"].post("/api/downloads/items/2/retry", json={})
    assert single.status_code == 429, single.text
    batch = await care["user"].post("/api/downloads/retry-batch", json={"ids": [2]})
    assert batch.status_code == 429, batch.text
    async with session_scope() as s:
        assert (await s.get(DownloadItem, 2)).status == "failed"


async def test_failed_multi_file_upload_cleans_every_file_and_database_row(care):
    from app.db import session_scope
    from app.models import Upload

    await care["admin"].put("/api/community/limits/users/2", json={"storage_mb": 1})
    data = io.BytesIO()
    with wave.open(data, "wb") as f:
        f.setparams((1, 2, 8000, 0, "NONE", "not compressed"))
        f.writeframes(b"\0\0" * 300000)
    r = await care["user"].post("/api/uploads", files=[
        ("files", ("first.wav", data.getvalue(), "audio/wav")),
        ("files", ("second.wav", data.getvalue(), "audio/wav"))])
    assert r.status_code == 413, r.text
    async with session_scope() as s:
        assert await s.scalar(select(func.count()).select_from(Upload).where(Upload.user_id == 2)) == 0
    assert not list((care["music"] / "staging" / "uploads" / "2").glob("*.wav"))


async def test_cancelled_upload_waits_for_file_descriptor_then_cleans_up(care, monkeypatch):
    import threading

    from app.api import uploads
    from app.db import session_scope
    from app.models import Upload

    started, release = threading.Event(), threading.Event()
    original = uploads._copy_limited
    def slow_copy(*args):
        started.set()
        release.wait(timeout=3)
        return original(*args)
    monkeypatch.setattr(uploads, "_copy_limited", slow_copy)
    task = asyncio.create_task(care["user"].post("/api/uploads", files={
        "files": ("cancelled.wav", care["paths"][0].read_bytes(), "audio/wav")}))
    assert await asyncio.to_thread(started.wait, 2)
    task.cancel()
    release.set()
    with pytest.raises(asyncio.CancelledError):
        await task
    async with session_scope() as s:
        assert await s.scalar(select(func.count()).select_from(Upload)) == 0
    assert not list((care["music"] / "staging" / "uploads" / "2").glob("*.wav"))


async def test_usage_measures_pre_migration_files_without_changing_audio(care):
    from app.db import session_scope
    from app.models import Track

    original = care["paths"][0].read_bytes()
    async with session_scope() as s:
        track = await s.get(Track, 1)
        track.added_by, track.size_bytes = 2, None
    response = await care["user"].get("/api/community/limits")
    assert response.status_code == 200, response.text
    assert response.json()["used_bytes"] == len(original)
    assert response.json()["storage_mb"] == 0
    assert care["paths"][0].read_bytes() == original



async def test_public_playlist_is_opt_in_and_saves_a_private_copy(care):
    owner, viewer = care["user"], care["admin"]
    row = await collection(owner)
    path = f"/api/community/playlists/{row['id']}"
    saved_path = f"/api/community/published-playlists/{row['id']}/save"
    assert (await viewer.get(path)).status_code == 404
    assert (await viewer.post(saved_path)).status_code == 404
    assert (await patch(owner, row, published=True)).status_code == 422
    song = {"ref": "nd:nd1", "title": "Song", "artist": "Band"}
    res = await patch(owner, row, items=[song], published=True, description="Музыка для дороги", category="rock")
    assert res.status_code == 200, res.text
    row = res.json()
    directory = (await viewer.get("/api/community/published-playlists")).json()
    assert directory["items"] == [{"id": row["id"], "name": row["name"], "description": row["description"], "track_count": 1, "category": "rock"}]
    assert (await viewer.get("/api/community/published-playlists", params={"q": "ДОРОГИ", "category": "rock"})).json() == directory
    assert (await viewer.get("/api/community/published-playlists", params={"q": "%_"})).json()["items"] == []
    assert (await viewer.get("/api/community/published-playlists", params={"category": "pop"})).json()["items"] == []
    public = (await viewer.get(path)).json()
    assert public["public_view"] and public["members"] == [] and public["owner_id"] is None
    assert (await patch(viewer, public, published=False)).status_code == 404
    copy = (await viewer.post(saved_path)).json()["id"]
    assert copy != row["id"] and (await viewer.post(saved_path)).json()["id"] == copy
    assert (await owner.get(f"/api/community/playlists/{copy}")).status_code == 404
    res = await patch(owner, row, published=False)
    assert res.status_code == 200, res.text
    assert (await viewer.get(path)).status_code == 404
    assert (await viewer.get(f"/api/community/playlists/{copy}")).json()["items"][0]["ref"] == "nd:nd1"


async def test_track_reports_are_deduplicated_and_visible_only_to_admin(care):
    owner, admin = care["user"], care["admin"]
    path = "/api/community/track-reports"
    body = {"ref": "nd:nd1", "title": "Song", "artist": "Band", "reason": "playback"}
    sent = await owner.post(path, json=body)
    assert sent.status_code == 200, sent.text
    assert (await owner.post(path, json=body)).json() == sent.json()
    assert (await owner.get(path)).status_code == 403
    report, = (await admin.get(path)).json()["items"]
    assert report["ref"] == "nd:nd1" and "user_id" not in report
    update_path = f"{path}/{report['id']}"
    assert (await owner.patch(update_path, json={"status": "fixed"})).status_code == 403
    assert (await admin.patch(update_path, json={"status": "fixed"})).status_code == 200
    assert (await admin.get(path)).json()["items"] == []
    assert (await admin.get(path, params={"status": "fixed"})).json()["items"][0]["id"] == report["id"]


async def test_report_replaces_catalog_file_and_undo_restores_it(care, monkeypatch):
    from app.db import session_scope
    from app.models import Track

    async def verify(ref, artist, title, duration):
        assert ref == "dz:985"
        return "985"
    monkeypatch.setattr("app.library.catalog_link.validate_catalog_link", verify)
    async with session_scope() as s:
        prior = await s.get(Track, 1)
        prior.deezer_track_id = "985"
    user, admin = care["user"], care["admin"]
    reports = "/api/community/track-reports"
    report = await user.post(reports, json={"ref": "dz:985", "title": "Song", "artist": "Band", "reason": "version"})
    path = f"{reports}/{report.json()['id']}/fixes"
    assert (await user.post(path, json={"track_id": 2})).status_code == 403
    result = await admin.post(path, json={"track_id": 2})
    assert result.status_code == 200, result.text
    data = (await admin.get(path)).json()
    assert [row["id"] for row in data["bound"]] == [2]
    fix, = data["fixes"]
    undo = f"{path}/{fix['id']}/undo"
    assert (await admin.post(undo)).status_code == 200
    assert (await admin.post(undo)).status_code == 409
    data = (await admin.get(path)).json()
    assert [row["id"] for row in data["bound"]] == [1]
    assert data["fixes"][0]["undone_at"]


async def test_upload_moderation_holds_files_until_approval(care):
    import json
    from app.api.uploads import cleanup_uploads
    from app.db import session_scope
    from app.models import Track, Upload

    user, admin = care["user"], care["admin"]
    data = io.BytesIO()
    with wave.open(data, "wb") as file:
        file.setparams((1, 2, 8000, 0, "NONE", "not compressed"))
        file.writeframes(bytes(16000))
    batch = await user.post("/api/uploads", files={"files": ("test.wav", data.getvalue(), "audio/wav")})
    assert batch.status_code == 200, batch.text
    uid = batch.json()[0]["id"]
    payload = {"album": {"mode": "new", "title": "Queued Album", "album_artist": "Test Band"},
               "tracks": [{"upload_id": uid, "title": "Queued Song", "artist": "Test Band"}]}
    form = {"payload": json.dumps(payload)}
    sent = await user.post("/api/uploads/commit", data=form)
    assert sent.status_code == 200, sent.text
    assert sent.json()["album_id"] is None
    path = f"/api/uploads/moderation/{sent.json()['submission_id']}"
    assert (await user.post("/api/uploads/commit", data=form)).status_code == 409
    assert (await user.delete(f"/api/uploads/{uid}")).status_code == 409
    assert (await user.get(path)).status_code == 403
    assert (await user.post(path, json={"decision": "publish"})).status_code == 403
    async with session_scope() as s:
        assert not await s.scalar(select(Track.id).where(Track.title == "Queued Song"))
        staged = await s.get(Upload, uid)
        staged_path = care["music"] / "staging" / staged.staging_path
    import os
    os.utime(staged_path, (1, 1))
    await cleanup_uploads()
    assert staged_path.is_file()
    clip = await admin.get(f"{path}/audio/{uid}", headers={"Range": "bytes=0-31"})
    assert clip.status_code == 206 and clip.content.startswith(b"RIFF")
    rejected = await admin.post(path, json={"decision": "reject", "note": "Проверьте название"})
    assert rejected.status_code == 200, rejected.text
    own, = (await user.get("/api/uploads/submissions")).json()
    assert (own["status"], own["note"]) == ("rejected", "Проверьте название")
    assert (await admin.get("/api/uploads/submissions")).json() == []
    draft_url = f"/api/uploads/submissions/{own['id']}/draft"
    assert (await admin.get(draft_url)).status_code == 404
    draft = (await user.get(draft_url)).json()
    assert draft["uploads"][0]["id"] == uid
    assert draft["payload"]["tracks"][0]["title"] == "Queued Song"
    draft["payload"]["tracks"][0]["title"] = "Corrected Song"
    sent = await user.post("/api/uploads/commit", data={"payload": json.dumps(draft["payload"])})
    assert sent.status_code == 200, sent.text
    path = f"/api/uploads/moderation/{sent.json()['submission_id']}"
    published = await admin.post(path, json={"decision": "publish"})
    assert published.status_code == 200 and published.json()["imported"] == 1, published.text
    assert (await admin.post(path, json={"decision": "publish"})).status_code == 409
    assert (await user.get("/api/uploads/submissions")).json()[0]["status"] == "published"


async def test_admin_restores_a_missing_catalog_file_without_replacing_identity(care):
    from app.db import session_scope
    from app.library.importer import ImportSpec, restore_catalog_file
    from app.library.tagger import read_tags
    from app.models import Track

    admin, user = care["admin"], care["user"]
    path = "/api/library/restore-missing"
    original = care["paths"][0]
    audio = original.read_bytes()
    async with session_scope() as s:
        target = await s.get(Track, 1)
        target.deezer_track_id = "12345"
        identity = {"id": target.id, "uid": target.uid, "path": target.path}
    shared = await user.post("/api/community/shares", json={"kind": "track", "id": "nd:nd1"})
    assert shared.status_code == 200
    token = shared.json()["url"].split("/s/")[1]
    original.unlink()
    assert (await user.post(path, json={"track_ids": [1]})).status_code == 403
    response = await admin.post(path, json={"track_ids": [1, 1, 2]})
    assert response.status_code == 200, response.text
    assert response.json()["queued"] == 1
    assert response.json()["skipped"][0]["id"] == 2
    assert (await admin.post(path, json={"track_ids": [1]})).json()["queued"] == 0

    stage = care["music"] / "staging" / "restored.wav"
    stage.parent.mkdir(parents=True, exist_ok=True)
    stage.write_bytes(audio)
    spec = ImportSpec(artist="Band", title="Song", deezer_track_id="12345", source="hitmoz")
    async with session_scope() as s:
        restored = await restore_catalog_file(s, stage, spec, identity)
        assert (restored.id, restored.uid, restored.path, restored.nd_song_id) == (
            1, identity["uid"], identity["path"], "nd1",
        )
    assert read_tags(original)["qqmusic_track_id"] == identity["uid"]
    info = await user.get("/api/public/" + token)
    assert info.json()["tracks"][0]["available"]
    assert (await user.get(info.json()["tracks"][0]["stream_url"], headers={"Range":"bytes=0-31"})).status_code == 206
