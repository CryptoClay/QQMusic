"""Read-only playback checks with a test account (apart from opening and closing its session)."""

import argparse
import getpass
import json
import os
import re
import sys
from http.cookiejar import CookieJar
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode, urlsplit
from urllib.request import HTTPCookieProcessor, Request, build_opener


def checked(opener, base, path, *, payload=None, method=None, headers=None, status=200, max_bytes=1024 * 1024):
    request = Request(base + path, method=method, headers=headers or {})
    if payload is not None:
        request.add_header("Content-Type", "application/json")
        request.data = json.dumps(payload).encode()
    try:
        with opener.open(request, timeout=25) as response:
            if response.status != status:
                raise ValueError(f"{path.split('?')[0]}: ожидался HTTP {status}, получен {response.status}")
            return response.headers, response.read(max_bytes)
    except HTTPError as error:
        code = error.headers.get("X-QQMusic-Listen-Error")
        detail = f" ({code})" if code else ""
        raise ValueError(f"{path.split('?')[0]}: HTTP {error.code}{detail}") from None


def media(opener, base, path, offset):
    headers, data = checked(opener, base, path, status=206, max_bytes=32,
                            headers={"Range": f"bytes={offset}-{offset + 31}", "X-QQMusic-Prefetch": "1"})
    if not headers.get("Content-Range", "").startswith(f"bytes {offset}-") or len(data) != 32:
        raise ValueError(f"Некорректный диапазон аудио на смещении {offset}")
    if not headers.get_content_type().startswith("audio/") and headers.get_content_type() != "application/octet-stream":
        raise ValueError("Сервер вернул ответ без аудио")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("base", help="HTTPS-адрес Hub")
    parser.add_argument("--user", required=True, help="имя тестового аккаунта")
    parser.add_argument("--local", required=True, help="пример: nd:<идентификатор локального трека>")
    parser.add_argument("--external", required=True, help="пример: dz:<идентификатор трека вне библиотеки>")
    parser.add_argument("--share", required=True, help="готовая общедоступная ссылка на локальный трек")
    args = parser.parse_args()
    base = args.base.rstrip("/")
    origin = urlsplit(base)
    if origin.scheme not in ("http", "https") or not origin.hostname or origin.path or origin.query or origin.fragment:
        parser.error("Укажите адрес Hub без пути")
    if origin.scheme != "https" and origin.hostname not in ("localhost", "127.0.0.1", "::1"):
        parser.error("Для удалённого Hub нужен HTTPS")
    if origin.username or origin.password or not args.local.startswith("nd:"):
        parser.error("Нужен адрес без учётных данных и локальный трек с префиксом nd:")
    link = urlsplit(args.share)
    if link.netloc and (link.scheme, link.netloc) != (origin.scheme, origin.netloc):
        parser.error("Общая ссылка должна вести на указанный Hub")
    match = re.fullmatch(r"/s/([A-Za-z0-9_-]{32,100})", link.fragment or link.path)
    if not match:
        match = re.fullmatch(r"/home\?share=([A-Za-z0-9_-]{32,100})", link.fragment)
    if not match:
        parser.error("Нужна общедоступная ссылка на трек, созданная QQMusic")

    token = match[1]
    anonymous = build_opener()
    client = build_opener(HTTPCookieProcessor(CookieJar()))
    login = False
    try:
        health = json.loads(checked(anonymous, base, "/healthz")[1])
        if not health.get("ok") or not health.get("navidrome"):
            raise ValueError("Hub или Navidrome не прошли проверку состояния")
        print("OK  Hub и Navidrome")
        password = os.environ.get("QQM_SMOKE_PASSWORD") or getpass.getpass("Пароль тестового аккаунта: ")
        checked(client, base, "/api/auth/login", payload={"username": args.user, "password": password})
        login = True
        checked(client, base, "/api/auth/me")
        print("OK  вход в тестовый аккаунт")

        local_url = "/api/listen/stream?" + urlencode({"ref": args.local, "full": 1})
        for offset in (0, 4096):
            media(client, base, local_url, offset)
        print("OK  локальный трек и чтение после перемотки")

        external_query = urlencode({"ref": args.external, "full": 1})
        choice = json.loads(checked(client, base, "/api/listen?" + external_query)[1])
        if choice.get("kind") != "full" or not choice.get("provider"):
            raise ValueError("Внешний трек не разрешился в полный поток внешнего источника")
        media(client, base, "/api/listen/stream?" + external_query, 0)
        print("OK  внешний полный поток")

        public = json.loads(checked(anonymous, base, f"/api/public/{token}")[1])
        song = next((track for track in public.get("tracks", []) if track.get("available")), None)
        if public.get("access") != "public" or song is None:
            raise ValueError("Общая ссылка не открывает доступный трек без входа")
        expected = f"/api/public/{token}/audio/{song['uid']}"
        if song.get("stream_url") != expected:
            raise ValueError("Неожиданный адрес общего аудиофайла")
        media(anonymous, base, expected, 0)
        if not link.fragment:
            page = checked(anonymous, base, f"/s/{token}")[1].decode()
            if 'property="og:title"' not in page or 'property="og:image"' not in page:
                raise ValueError("Новая ссылка открывается без метаданных предпросмотра")
        print("OK  ссылка и аудио без входа")
        return 0
    except (ValueError, URLError, TimeoutError) as error:
        print(f"ОШИБКА  {error}", file=sys.stderr)
        return 1
    finally:
        if login:
            try:
                checked(client, base, "/api/auth/logout", method="POST")
            except (ValueError, URLError, TimeoutError):
                print("Не удалось закрыть тестовую сессию", file=sys.stderr)


if __name__ == "__main__":
    sys.exit(main())
