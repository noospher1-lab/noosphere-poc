"""
Регрессии по группе A аудита безопасности 07.11.2026 (cloudflare
security-audit-skill, прогон по 603191b): админ по имени, живые ссылки сброса,
снятие чужой привязки, чужие черновики голосований, HTML в письме админу.
"""

import asyncio
import os
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent.parent))

from app import auth, mail  # noqa: E402

TEST_DB = os.environ.get("TEST_DATABASE_URL")
needs_db = pytest.mark.skipif(not TEST_DB, reason="TEST_DATABASE_URL not set")


async def _fresh():
    from app import db
    db.DATABASE_URL = TEST_DB
    await db.close_pool()
    await db.init_pool()
    await db.init_db()
    await db.wipe(force=True)
    return db


async def _user(db, name):
    uid = await db.add_user(name, auth.hash_password("secret12"), name, "#fff",
                            email=f"{name}@example.com", invite_required=False)
    async with db._pool_or_raise().acquire() as conn:
        await conn.execute("UPDATE authors SET email_verified = TRUE WHERE id = $1", uid)
    return uid


def _login(c, name):
    c.cookies.clear()
    r = c.post("/api/auth/login", json={"username": name, "password": "secret12"})
    assert r.status_code == 200, r.text


@pytest.fixture
def api():
    if not TEST_DB:
        pytest.skip("TEST_DATABASE_URL not set")
    from fastapi.testclient import TestClient
    from app import db, main

    async def prepare():
        d = await _fresh()
        ids = {n: await _user(d, n) for n in ("a_vera", "a_oleg", "root")}
        await d.close_pool()
        return ids
    ids = asyncio.run(prepare())
    main._login_calls.clear()
    db.DATABASE_URL = TEST_DB
    c = TestClient(main.app)
    c.__enter__()
    yield c, ids
    c.__exit__(None, None, None)


# ---------------------------------------------------------------- A1
@needs_db
def test_admin_login_cannot_be_registered_by_a_stranger(monkeypatch):
    from fastapi.testclient import TestClient
    from app import db, main

    async def prepare():
        d = await _fresh()
        await d.close_pool()
    asyncio.run(prepare())
    sent = []
    monkeypatch.setattr(mail, "send_verification",
                        lambda to, link, lang="ru": sent.append(to) or True)
    monkeypatch.setattr(main, "INVITE_REQUIRED", False)
    monkeypatch.setattr(main, "ADMIN_EMAIL", "owner@example.com")
    main._login_calls.clear()
    db.DATABASE_URL = TEST_DB
    form = {"username": "root", "password": "secret12345", "accept_terms": True}
    with TestClient(main.app) as c:
        # свежая база, имя свободно — и всё равно чужому оно не достаётся
        r = c.post("/api/auth/register", json={**form, "email": "eve@example.com"})
        assert r.status_code == 409, r.text
        assert not sent
        # с почтой администратора — можно: письмо уйдёт только ему
        r = c.post("/api/auth/register", json={**form, "email": "Owner@Example.com"})
        assert r.status_code == 200, r.text
        assert sent == ["owner@example.com"]

    # почта администратора не задана — имя не занять никому
    asyncio.run(prepare())
    monkeypatch.setattr(main, "ADMIN_EMAIL", "")
    main._login_calls.clear()
    db.DATABASE_URL = TEST_DB
    with TestClient(main.app) as c:
        r = c.post("/api/auth/register", json={**form, "email": "eve@example.com"})
        assert r.status_code == 409, r.text


# ---------------------------------------------------------------- A3
@needs_db
def test_reset_links_die_with_password_or_address_change():
    async def go():
        db = await _fresh()
        uid = await _user(db, "a_vera")

        # использованная ссылка гасит и все остальные
        assert await db.create_password_reset("a_vera@example.com", "h1") == uid
        assert await db.create_password_reset("a_vera@example.com", "h2") == uid
        assert await db.redeem_password_reset("h1", auth.hash_password("newpass12"))
        assert not await db.redeem_password_reset("h2", auth.hash_password("evil12345"))

        # смена пароля из кабинета гасит висящие ссылки
        await db.create_password_reset("a_vera@example.com", "h3")
        await db.change_password(uid, auth.hash_password("another12"))
        assert not await db.redeem_password_reset("h3", auth.hash_password("evil12345"))

        # смена почты: ссылка, ушедшая на старый ящик, больше не открывает аккаунт
        await db.create_password_reset("a_vera@example.com", "h4")
        await db.create_email_verification(uid, "new@example.com", "v1")
        assert await db.redeem_email_verification("v1") == uid
        assert not await db.redeem_password_reset("h4", auth.hash_password("evil12345"))
        a = await db.get_author_by_username("a_vera")
        assert auth.verify_password("another12", a["password_hash"])
        await db.close_pool()
    asyncio.run(go())


# ---------------------------------------------------------------- A4
@needs_db
def test_belonging_is_removed_only_by_who_placed_it_or_admin(api):
    c, ids = api
    from app import db

    # данные кладём в цикле самого приложения (c.portal): его пул соединений
    # живёт там, из другого цикла его не тронуть
    async def seed():
        home = await db.add_node("ТЕСТ дом", kind="problem", title="ТЕСТ дом",
                                 author_id=ids["a_vera"])
        other = await db.add_node("ТЕСТ другая", kind="problem", title="ТЕСТ другая",
                                  author_id=ids["a_oleg"])
        arg = await db.add_node("довод Веры", author_id=ids["a_vera"], topic_root_id=home)
        await db.add_edge(arg, home, "support")
        return home, other, arg
    home, other, arg = c.portal.call(seed)

    _login(c, "a_oleg")
    assert c.post(f"/api/nodes/{arg}/belong/{other}").status_code == 200

    # автор довода чужую привязку не снимает (и окно правки себе не открывает)
    _login(c, "a_vera")
    r = c.delete(f"/api/nodes/{arg}/belong/{other}")
    assert r.status_code == 403, r.text
    assert len(c.get(f"/api/nodes/{arg}").json()["belongings"]) == 2

    # тот, кто положил, — снимает, и в журнале видно, кто это сделал
    _login(c, "a_oleg")
    assert c.delete(f"/api/nodes/{arg}/belong/{other}").status_code == 200
    ev = [e for e in c.get("/api/log?limit=1000").json() if e["type"] == "belonging_removed"]
    assert ev and ev[-1]["author_id"] == ids["a_oleg"]

    # администратор снимает чужую
    assert c.post(f"/api/nodes/{arg}/belong/{other}").status_code == 200
    _login(c, "root")
    assert c.delete(f"/api/nodes/{arg}/belong/{other}").status_code == 200


# ---------------------------------------------------------------- A5
@needs_db
def test_foreign_draft_decision_is_not_readable(api):
    c, ids = api
    from app import db

    async def seed():
        root = await db.add_node("ТЕСТ обсуждение", kind="problem", title="ТЕСТ",
                                 author_id=ids["a_vera"])
        d = await db.create_decision(root, "СЕКРЕТНЫЙ вопрос черновика",
                                     created_by=ids["a_vera"])
        return d["id"]
    did = c.portal.call(seed)

    def log_question():
        ev = [e for e in c.get("/api/log?limit=1000").json()
              if e["type"] == "decision_created" and e["payload"]["decision_id"] == did]
        return ev[0]["payload"]["question"]

    c.cookies.clear()                                  # гость
    assert c.get(f"/api/decisions/{did}").status_code == 404
    assert log_question() is None
    _login(c, "a_oleg")                                # чужой
    assert c.get(f"/api/decisions/{did}").status_code == 404
    _login(c, "a_vera")                                # автор
    assert c.get(f"/api/decisions/{did}").json()["decision"]["question"].startswith("СЕКРЕТНЫЙ")
    _login(c, "root")                                  # администратор
    assert c.get(f"/api/decisions/{did}").status_code == 200

    # открытое голосование читают все, и вопрос возвращается в журнал
    async def open_it():
        assert await db.open_decision(did, "материал", "model") is not None
    c.portal.call(open_it)
    c.cookies.clear()
    assert c.get(f"/api/decisions/{did}").status_code == 200
    assert log_question().startswith("СЕКРЕТНЫЙ")


# ---------------------------------------------------------------- A6
def test_balance_letter_escapes_what_the_person_typed(monkeypatch):
    got = {}
    monkeypatch.setattr(mail, "send",
                        lambda to, subject, text, html: got.update(html=html) or True)
    person = {"username": "eve", "name": '<a href="https://evil.example">Alex</a>',
              "email": "eve@example.com", "email_verified": True,
              "note": '<img src=x onerror=1>\nвторая строка'}
    assert mail.send_balance_request("owner@example.com", person,
                                     "https://graph.example/u/eve")
    h = got["html"]
    assert "<a href=\"https://evil.example\"" not in h and "<img" not in h
    assert "&lt;img src=x onerror=1&gt;<br>вторая строка" in h
    assert "&lt;a href=" in h
    assert '<a href="https://graph.example/u/eve">' in h
