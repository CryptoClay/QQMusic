"""Disposable acceptance server. Fake Navidrome only; real Hub, SQLite, migrations and audio. Never loads .env."""

# Environment must be set before importing the application.
# ruff: noqa: E402
import argparse
import asyncio
import atexit
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import uuid
from contextlib import asynccontextmanager
from pathlib import Path

import httpx
import respx
import uvicorn
from cryptography.fernet import Fernet

test_root = tempfile.TemporaryDirectory(prefix="qqmusic-browser-")
atexit.register(test_root.cleanup)
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "hub"))
root = Path(test_root.name)
music = root / "music"
data = root / "data"
static = root / "static"
web_build = Path(__file__).resolve().parents[1] / "hub/app/static"
if not (web_build / "index.html").is_file():
    raise RuntimeError("Build the web before starting acceptance server")
shutil.copytree(web_build, static)
os.environ.update(
    STATIC_DIR=str(static),
    PUBLIC_MODE="false",
    PUBLIC_HUB_URL="",
    PUBLIC_MUSIC_URL="",
    SMTP_HOST="",
    GOOGLE_CLIENT_ID="",
    MUSIC_ROOT=str(music),
    DATA_DIR=str(data),
    CONFIG_FILE=str(root / "absent.yaml"),
    HUB_SECRET_KEY=Fernet.generate_key().decode(),
    NAVIDROME_URL="http://navidrome.demo",
    NAVIDROME_ADMIN_USER="admin",
    NAVIDROME_ADMIN_PASSWORD="test",
    DISABLE_BACKGROUND="true",
    LOG_LEVEL="ERROR",
)
from starlette.responses import JSONResponse

from app import listen
from app.db import session_scope
from app.library.importer import album_reldir, library_abs
from app.library.tagger import TagData, write_tags
from app.main import create_app
from app.models import (
    Album,
    CommunityPlaylist,
    InboxMessage,
    MusicRequest,
    Track,
    User,
    UserPolicy,
    VersionGroup,
    VersionMember,
)
from app.security import encrypt

app = create_app()
original = app.router.lifespan_context
songs = []


@app.middleware("http")
async def acceptance_fixtures(request, call_next):
    fixture = request.headers.get("x-qqmusic-fixture")
    if (request.method == "GET" and request.url.path in {"/api/listen", "/api/listen/stream"}
            and request.query_params.get("ref") == "dz:98765"):
        return JSONResponse({"detail": "Полная версия недоступна"}, status_code=503,
                            headers={"X-QQMusic-Listen-Error": "full_unavailable", "Cache-Control": "no-store"})
    # Acceptance scenarios generally share a listener account. Do not restore
    # another scenario's queue when testing an unrelated browser workflow.
    if (fixture != "device-handoff" and request.method == "GET" and request.url.path == "/api/community/resume"
            and request.query_params.get("limit") == "1"):
        return JSONResponse([], headers={"Cache-Control": "private, no-store"})
    if (fixture in {"home-first-visit", "home-returning"} and request.method == "GET"
            and request.url.path == "/api/experience/home"):
        body = {"welcome_done": True, "resume": None, "pinned_playlist_ids": [], "playlists": [], "requests_pending": 0}
        if fixture == "home-returning":
            body["pinned_playlist_ids"] = ["1"]
        return JSONResponse(body, headers={"Cache-Control": "private, no-store"})
    if (request.method == "GET" and fixture == "slow-start" and request.url.path == "/api/listen/stream"
            and request.query_params.get("retry") is None):
        await asyncio.sleep(18)
        return JSONResponse({"detail": "Источник не ответил"}, status_code=503)
    if fixture == "listener-tools":
        path = request.url.path
        if request.method == "GET" and path == "/api/downloads":
            return JSONResponse([
                {"id": i, "batch_id": 1, "title": title, "artist": "Группа", "status": status,
                 "progress": 1 if status == "done" else 0, "warnings": [], "error": "timeout" if status == "failed" else None,
                 "nd_song_id": "nd1" if status == "done" else None,
                 "created_at": "2026-11-01T10:00:00Z", "updated_at": "2026-11-01T10:05:00Z"}
                for i, title, status in ((1, "Готовая загрузка", "done"), (2, "Первая ошибка", "failed"), (3, "Вторая ошибка", "failed"))
            ])
        if request.method == "POST" and path == "/api/downloads/retry-batch":
            body = await request.json()
            return JSONResponse({"queued": len(body["ids"]), "skipped": 0})
    if request.method == "GET" and fixture == "missing-lyrics":
        if request.url.path == "/api/music/track":
            return JSONResponse({"ref": "nd:nd1", "personal": {}, "shared": {}, "version_ref": "nd:nd1",
                                 "lyrics": {"plain": "", "synced": "", "source": ""}, "version": {"status": "unknown"}})
        if request.url.path == "/api/music/lyrics/find":
            return JSONResponse({"found": False})
    if request.method == "GET" and fixture == "mobile-player":
        path = request.url.path
        if path.startswith("/api/nd/cover/") and request.query_params.get("size") == "1000":
            return JSONResponse({"detail": "Большая обложка недоступна"}, status_code=404)
        if path == "/api/music/lyrics/find":
            line = "Автоматический текст · " + request.query_params.get("title", "")
            synced = "[00:00.00]" + line
            synced += "".join(f"\n[00:{i + 11:02}.00]Строка {i + 1}" for i in range(35))
            return JSONResponse({"found": True, "plain_lyrics": line, "synced_lyrics": synced})
    if request.method == "GET" and fixture == "large-favorites" and request.url.path == "/api/nd/liked":
        tracks = []
        for i in range(1, 1459):
            song_id = "nd1" if i == 1 else f"favorite-{i}"
            tracks.append({"ref": f"nd:{song_id}", "id": song_id, "source": "nd", "nd_song_id": song_id,
                           "title": f"Избранное №{i:04d}", "artist": "Тестовый исполнитель",
                           "liked_at": f"2025-01-01T00:{(1460 - i) // 60:02d}:{(1460 - i) % 60:02d}Z",
                           "duration_s": 200, "owned": True})
        if request.headers.get("x-qqmusic-filter-fixture"):
            tracks[-1].update(artist="Альфа", owned=False, ref="dz:1458", source="dz", nd_song_id=None)
        return JSONResponse({"songs": tracks, "albums": [], "artists": []})
    if request.method == "POST" and fixture == "wave-readiness":
        path = request.url.path
        if path in {"/api/wave/start", "/api/wave/acceptance-wave/next"}:
            def track(song_id, title, artist):
                return {"ref": f"nd:{song_id}", "nd_song_id": song_id, "title": title, "artist": artist, "duration_s": 200}

            upcoming = [track("missing", "Сломанный источник", "Второй"), track("nd2", "Рабочая замена", "Третий")]
            if path == "/api/wave/start":
                upcoming.insert(0, track("nd1", "Начало волны", "Первый"))
            body = await request.json()
            if body.get("mode") == "discover":
                upcoming = [track("nd2", "Новый трек", "Третий")]
            return JSONResponse({"session_id": "acceptance-wave", "title": "Моя волна",
                                 "mode": body.get("mode") or "normal", "pending": False, "tracks": upcoming})
    return await call_next(request)


@asynccontextmanager
async def lifespan(application):
    async with original(application):
        async with session_scope() as s:
            for username, admin in [
                ("admin", True),
                ("listener", False),
                ("editor", False),
            ]:
                s.add(
                    User(
                        nd_username=username,
                        nd_password_enc=encrypt("test"),
                        is_admin=admin,
                    )
                )
            a = Album(
                uid=str(uuid.uuid4()),
                title="После полуночи",
                album_artist="Далёкие берега",
                year=2026,
            )
            s.add(a)
            await s.flush()
            template = root / "silence.mp3"
            await asyncio.to_thread(
                subprocess.run,
                [
                    "ffmpeg",
                    "-hide_banner",
                    "-loglevel",
                    "error",
                    "-f",
                    "lavfi",
                    "-i",
                    "anullsrc=r=44100:cl=stereo",
                    "-t",
                    "200",
                    "-q:a",
                    "9",
                    str(template),
                ],
                check=True,
            )
            for i, title in enumerate(
                ["Северный свет", "Останься до утра", "Тише города"], 1
            ):
                p = library_abs(album_reldir(a)) / f"{i}.mp3"
                p.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(template, p)
                uid = str(uuid.uuid4())
                write_tags(
                    p,
                    TagData(
                        title=title,
                        artist="Далёкие берега",
                        album=a.title,
                        track_uid=uid,
                        album_uid=a.uid,
                    ),
                )
                t = Track(
                    uid=uid,
                    album_id=a.id,
                    path=p.relative_to(music / "library").as_posix(),
                    nd_song_id=f"nd{i}",
                    artist="Далёкие берега",
                    title=title,
                    album=a.title,
                    album_artist="Далёкие берега",
                    fingerprint="group|" + title,
                    duration_s=200,
                    codec="mp3",
                    size_bytes=p.stat().st_size,
                    added_by=2,
                )
                s.add(t)
                songs.append(
                    {
                        "id": f"nd{i}",
                        "title": title,
                        "artist": "Далёкие берега",
                        "album": a.title,
                        "albumId": "album1",
                        "artistId": "artist1",
                        "track": i if i < 3 else 1,
                        "discNumber": 1 if i < 3 else 2,
                        "playCount": i,
                        "duration": 200,
                        "path": t.path,
                    }
                )
            from PIL import Image, ImageDraw

            image = Image.new("RGB", (600, 600))
            pixels = image.load()
            for yy in range(600):
                for xx in range(600):
                    glow = max(
                        0, 1 - (((xx - 350) / 420) ** 2 + ((yy - 245) / 360) ** 2)
                    )
                    pixels[xx, yy] = (
                        int(12 + glow * 35),
                        int(28 + glow * 95),
                        int(36 + glow * 90),
                    )
            draw = ImageDraw.Draw(image)
            draw.ellipse((130, 100, 470, 440), fill=(224, 167, 104))
            draw.rectangle((0, 350, 600, 600), fill=(13, 29, 36))
            for yy in range(352, 490, 12):
                draw.line((50, yy, 550, yy), fill=(36, 65, 67), width=3)
            draw.text((44, 45), "AFTER MIDNIGHT", fill=(229, 232, 222))
            draw.text((44, 535), "DISTANT SHORES  /  2026", fill=(198, 207, 199))
            image.save(library_abs(album_reldir(a)) / "cover.jpg", quality=92)
            from app.models import MusicEditorial

            s.add(
                MusicEditorial(
                    key="lyrics:nd:nd1",
                    data_json={
                        "plain_lyrics": "Город засыпает в тишине\nСеверный свет горит в окне\nМы остаёмся здесь до утра\nДальше дорога, дальше ветра"
                    },
                )
            )
            await s.flush()
            g = VersionGroup(name="Песня: разные версии")
            s.add(g)
            await s.flush()
            s.add_all(
                [
                    VersionMember(track_id=1, group_id=g.id, kind="original"),
                    VersionMember(track_id=2, group_id=g.id, kind="clean"),
                ]
            )
            s.add(
                CommunityPlaylist(
                    owner_id=1,
                    name="Музыка вместе",
                    members_json={"2": "listener", "3": "editor"},
                    items_json=[
                        {
                            "ref": "nd:nd1",
                            "title": "Песня",
                            "artist": "Далёкие берега",
                            "duration_s": 10,
                        }
                    ],
                )
            )
            s.add(
                MusicRequest(user_id=2, artist="Далёкие берега", title="Новый альбом")
            )
            s.add(
                InboxMessage(
                    user_id=2,
                    text="Вас пригласили в совместный плейлист",
                    target="/community-playlist/1",
                )
            )
            s.add(
                UserPolicy(
                    user_id=2, max_queue=5, storage_mb=100, upload_mb=10, parallel=1
                )
            )
        yield


app.router.lifespan_context = lifespan


nd_users = dict.fromkeys(("admin", "listener", "editor"), "test")
saved_playlists = {"save-a": [], "save-b": [], "save-other": []}
playlist_labels = {"save-a": "Для дороги", "save-b": "На вечер", "save-other": "Чужой сборник"}
playlist_owners = {"save-a": "listener", "save-b": "listener", "save-other": "editor"}


def nd(request):
    if request.method == "POST" and request.url.path == "/auth/login":
        body = json.loads(request.content)
        if body == {"username": "admin", "password": "test"}:
            return httpx.Response(200, json={"token": "fixture-admin"})
        return httpx.Response(401)
    if request.method == "POST" and request.url.path == "/api/user":
        if request.headers.get("X-ND-Authorization") != "Bearer fixture-admin":
            return httpx.Response(403)
        body = json.loads(request.content)
        nd_users[body["userName"]] = body["password"]
        return httpx.Response(200, json={"id": body["userName"]})
    p = httpx.QueryParams(request.content.decode()) if request.method == "POST" else request.url.params
    user = p.get("u", "admin")
    salt = p.get("s", "")
    password = nd_users.get(user)
    if password is None or hashlib.md5((password + salt).encode()).hexdigest() != p.get("t"):
        return httpx.Response(
            200,
            json={
                "subsonic-response": {
                    "status": "failed",
                    "error": {"code": 40, "message": "wrong password"},
                }
            },
        )
    ep = request.url.path.rsplit("/", 1)[-1]
    body = {"status": "ok", "version": "1.16.1"}
    if ep == "getUser":
        body["user"] = {"username": user, "adminRole": user == "admin"}
    elif ep == "getPlaylists":
        body["playlists"] = {
            "playlist": [
                {
                    "id": str(i),
                    "name": "Ночной маршрут " + str(i),
                    "songCount": 90,
                    "duration": 18000,
                }
                for i in range(1, 17)
            ] + [
                {"id": pid, "name": playlist_labels[pid], "owner": playlist_owners[pid], "songCount": len(rows)}
                for pid, rows in saved_playlists.items()
            ]
        }
    elif ep == "createPlaylist":
        pid = p.get("playlistId") or uuid.uuid4().hex
        playlist_owners.setdefault(pid, user)
        playlist_labels.setdefault(pid, p.get("name", ""))
        rows = [song for id_ in p.get_list("songId") for song in songs if song["id"] == id_]
        saved_playlists[pid] = rows
        body["playlist"] = {"id": pid, "name": playlist_labels[pid], "owner": playlist_owners[pid],
                            "songCount": len(rows), "entry": rows}
    elif ep == "getPlaylist" and p.get("id") in saved_playlists:
        pid = p["id"]
        rows = saved_playlists[pid]
        body["playlist"] = {"id": pid, "owner": playlist_owners[pid], "name": playlist_labels[pid],
                            "songCount": len(rows), "entry": rows}
    elif ep == "updatePlaylist" and p.get("playlistId") in saved_playlists:
        pid = p["playlistId"]
        rows = saved_playlists[pid]
        if "name" in p:
            playlist_labels[pid] = p["name"]
        for index in sorted(map(int, p.get_list("songIndexToRemove")), reverse=True):
            del rows[index]
        rows.extend(song for id_ in p.get_list("songIdToAdd") for song in songs if song["id"] == id_)
    elif ep == "getPlaylist":
        body["playlist"] = {
            "id": p.get("id"),
            "name": "Ночной маршрут " + p.get("id", "1"),
            "songCount": 90,
            "duration": 18000,
            "entry": songs * 30,
        }
    elif ep == "getStarred2":
        body["starred2"] = {"song": [], "album": [], "artist": []}
    elif ep == "getArtists":
        body["artists"] = {"index": []}
    elif ep == "getAlbumList2":
        body["albumList2"] = {
            "album": [
                {
                    "id": "album1",
                    "name": "После полуночи",
                    "artist": "Далёкие берега",
                    "coverArt": "album1",
                    "songCount": 3,
                    "duration": 600,
                    "year": 2026,
                }
            ]
        }
    elif ep in {"getAlbum", "getArtist"}:
        album = {"id": "album1", "name": "После полуночи", "artist": "Далёкие берега",
                 "artistId": "artist1", "coverArt": "album1", "songCount": len(songs),
                 "year": 2026, "song": songs}
        if ep == "getAlbum" and p.get("id") == "album1":
            body["album"] = album
        elif ep == "getArtist" and p.get("id") == "artist1":
            body["artist"] = {"id": "artist1", "name": "Далёкие берега", "albumCount": 1,
                              "coverArt": "album1", "album": [album]}
    elif ep == "getCoverArt":
        return httpx.Response(
            200,
            content=next((music / "library").rglob("cover.jpg")).read_bytes(),
            headers={"content-type": "image/jpeg"},
        )
    elif ep == "search3":
        body["searchResult3"] = {"song": songs}
    elif ep == "getSong":
        body["song"] = next((s for s in songs if s["id"] == p.get("id")), songs[0])
    return httpx.Response(200, json={"subsonic-response": body})


def deezer_share_fixture(request):
    if request.url.path not in {"/track/995533000", "/track/995533001"}:
        return httpx.Response(503, json={"error": "External catalog disabled in fixture"})
    return httpx.Response(200, json={
        "id": int(request.url.path.rsplit("/", 1)[-1]), "title": "Гостевой трек",
        "artist": {"name": "Далёкие берега"}, "duration": 200,
    })


open_real_media = listen.open_media
choose_real_media = listen.choose


async def share_choice_fixture(ref, **options):
    if ref == "hm:995533000":
        assert options.get("full_only") is True
        return listen.Choice(ref, "full", "Далёкие берега", "Гостевой трек", 200)
    return await choose_real_media(ref, **options)


async def share_media_fixture(selected, range_header, **options):
    if selected in ("dz:995533000", "dz:995533001", "hm:995533000"):
        assert options.get("full_only") is True
        if selected.endswith("1"):
            raise listen.ListenError(503, "Полная версия недоступна", code="full_unavailable")
        choice = listen.Choice(selected, "full", "Далёкие берега", "Гостевой трек", 200)
        return listen.Media(choice, path=root / "silence.mp3", media_type="audio/mpeg")
    return await open_real_media(selected, range_header, **options)


listen.open_media = share_media_fixture
listen.choose = share_choice_fixture


with respx.mock(assert_all_called=False, assert_all_mocked=True) as mock:
    mock.route(host="navidrome.demo").mock(side_effect=nd)
    mock.route(host="api.deezer.com").mock(side_effect=deezer_share_fixture)
    mock.route().mock(
        return_value=httpx.Response(
            503, json={"error": "External network disabled in fixture"}
        )
    )
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=18082)
    args = parser.parse_args()
    uvicorn.run(
        app, host="0.0.0.0", port=args.port, log_level="error", access_log=False
    )
