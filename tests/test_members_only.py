"""
Граф открыт только вошедшим (Alex, 04.12.2026) и вход работает с noosphere.live.

Проверяется не список маршрутов, а правило: без сессии закрыто ВСЁ, что не
перечислено явно, — новый маршрут не должен стать дырой по забывчивости.

    TEST_DATABASE_URL=… python -m pytest tests/test_members_only.py -q
"""
import os
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent.parent))

TEST_DB = os.environ.get("TEST_DATABASE_URL")
pytestmark = pytest.mark.skipif(not TEST_DB, reason="TEST_DATABASE_URL not set")

SITE = "https://noosphere.live"
OPEN_API = {"/api/config"}


@pytest.fixture(scope="module")
def app_client():
    from fastapi.testclient import TestClient

    from app import auth, db, main

    db.DATABASE_URL = TEST_DB
    mp = pytest.MonkeyPatch()
    mp.setattr(main, "MEMBERS_ONLY", True)
    mp.setattr(main, "_login_throttle", lambda *a, **k: None)
    with TestClient(main.app, follow_redirects=False) as c:
        async def prepare():
            await db.wipe(force=True)
            a = await db.add_user("reader", auth.hash_password("password1"), "Читатель",
                                  "#fff", email="r@example.com", invite_required=False)
            async with db._pool_or_raise().acquire() as conn:
                await conn.execute("UPDATE authors SET email_verified = TRUE WHERE id = $1", a)
        c.portal.call(prepare)
        yield c
    mp.undo()


@pytest.fixture()
def client(app_client):
    app_client.cookies.clear()           # каждый тест начинает невошедшим
    return app_client


def _login(c, **kw):
    return c.post("/api/auth/login", json={"username": "reader", "password": "password1"}, **kw)


def test_every_api_read_is_closed_without_login(client):
    from app import main
    checked = 0
    for r in main.app.routes:
        path = getattr(r, "path", "")
        if "GET" not in (getattr(r, "methods", None) or ()) or not path.startswith("/api/"):
            continue
        if path in OPEN_API or path.startswith(("/api/auth/", "/api/dev/")):
            continue
        url = path
        for name in r.param_convertors:
            url = url.replace("{%s}" % name, "1")
        got = client.get(url)
        assert got.status_code == 401, url
        assert got.json()["source"] == "требуется вход", url
        checked += 1
    assert checked > 30


def test_dev_routes_still_need_their_own_key(client):
    for path in ("/api/dev/invites", "/api/dev/stats", "/api/dev/usage", "/api/dev/dialogues"):
        assert client.get(path).status_code == 403, path


def test_home_shows_only_the_login_window(client):
    r = client.get("/")
    assert r.status_code == 200 and '<body class="locked">' in r.text
    assert r.headers["cache-control"] == "no-store"
    assert r.headers["x-robots-tag"] == "noindex"


@pytest.mark.parametrize("path", ["/n/5", "/info.html?root=1", "/graph.html", "/u/reader",
                                  "/opinion.html", "/stats.html", "/openapi.json", "/docs"])
def test_pages_lead_to_login_and_back(client, path):
    from urllib.parse import parse_qs, urlsplit
    r = client.get(path)
    assert r.status_code == 303
    to = urlsplit(r.headers["location"])
    assert to.path == "/" and parse_qs(to.query)["next"] == [path]


def test_link_preview_does_not_leak_text(client):
    from app import db

    async def add():
        async with db._pool_or_raise().acquire() as conn:
            me = await conn.fetchval("SELECT id FROM authors WHERE username = 'reader'")
            return await conn.fetchval(
                "INSERT INTO nodes (text, author_id) VALUES ('секретный довод участника', $1) RETURNING id", me)
    node = client.portal.call(add)
    _login(client)
    assert "секретный довод" in client.get(f"/n/{node}").text      # вошедшему видно
    client.post("/api/auth/logout")
    r = client.get(f"/n/{node}", follow_redirects=True)
    assert "секретный довод" not in r.text


def test_what_login_itself_needs_is_open(client):
    for path in ("/healthz", "/api/config", "/verify.html", "/reset.html", "/tos.html", "/robots.txt",
                 "/tree.js", "/auth.css", "/favicon.ico", "/i18n/catalog.js"):
        assert client.get(path).status_code == 200, path


def test_asset_rule_is_not_a_back_door(client):
    for path in ("/api/graph.js", "/n/5.js", "/u/reader.css"):
        assert client.get(path).status_code in (303, 401), path


def test_member_reads_everything_as_before(client):
    assert _login(client).status_code == 200
    assert client.get("/api/topics").status_code == 200
    assert client.get("/api/graph").status_code == 200
    home = client.get("/")
    assert home.status_code == 200 and 'class="locked"' not in home.text
    client.post("/api/auth/logout")
    assert client.get("/api/topics").status_code == 401


def test_login_from_the_site(client):
    pre = client.options("/api/auth/login", headers={
        "Origin": SITE, "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "content-type"})
    assert pre.status_code == 204 and pre.headers["access-control-allow-origin"] == SITE
    r = _login(client, headers={"Origin": SITE})
    assert r.status_code == 200 and "set-cookie" in r.headers
    assert r.headers["access-control-allow-origin"] == SITE
    assert r.headers["access-control-allow-credentials"] == "true"
    bad = client.post("/api/auth/login", json={"username": "reader", "password": "нет"},
                      headers={"Origin": SITE})
    assert bad.status_code == 401 and bad.headers["access-control-allow-origin"] == SITE


@pytest.mark.parametrize("origin", ["https://evil.example", "https://noosphere.live.evil.example",
                                    "http://noosphere.live", "null"])
def test_other_origins_get_nothing(client, origin):
    r = client.get("/api/config", headers={"Origin": origin})
    assert "access-control-allow-origin" not in r.headers


def test_site_cannot_read_the_graph_across_origins(client):
    _login(client)
    r = client.get("/api/graph", headers={"Origin": SITE})
    assert "access-control-allow-origin" not in r.headers
