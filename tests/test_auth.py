"""
Accounts: pure password-hashing tests (always run) and a session flow test
against Postgres (gated on TEST_DATABASE_URL like the rest).
"""

import asyncio
import os
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent.parent))

from app import auth  # noqa: E402

TEST_DB = os.environ.get("TEST_DATABASE_URL")


def test_password_hash_roundtrip():
    stored = auth.hash_password("correct horse")
    assert auth.verify_password("correct horse", stored)
    assert not auth.verify_password("wrong horse", stored)
    assert not auth.verify_password("correct horse", "garbage")
    # same password, different salt -> different hash
    assert stored != auth.hash_password("correct horse")


@pytest.mark.skipif(not TEST_DB, reason="TEST_DATABASE_URL not set")
def test_user_and_session_flow():
    async def go():
        from app import db
        db.DATABASE_URL = TEST_DB
        await db.close_pool()
        await db.init_pool()
        await db.init_db()
        await db.wipe(force=True)

        # invite_required=False: регистрация открыта с 2026-08, и без этого флага
        # add_user отсекает по отсутствующему коду раньше, чем доходит до проверки
        # имени — тест ловил бы "invite" вместо интересующего его результата
        uid = await db.add_user("alex_test", auth.hash_password("secret1"), "Алекс",
                                "#fff", invite_required=False)
        assert uid is not None
        # duplicate username is rejected, not overwritten — add_user reports the
        # reason as a tag rather than a bare None (see its docstring)
        assert await db.add_user("alex_test", auth.hash_password("x" * 6), "Другой",
                                 invite_required=False) == "taken"

        a = await db.get_author_by_username("alex_test")
        assert auth.verify_password("secret1", a["password_hash"])

        token = auth.new_token()
        await db.create_session(token, uid)
        me = await db.session_author(token)
        assert me["id"] == uid
        assert "password_hash" not in me          # never leaves the DB layer

        await db.delete_session(token)
        assert await db.session_author(token) is None

        # public author reads must not expose the hash either
        assert all("password_hash" not in x for x in await db.list_authors())
        await db.close_pool()
    asyncio.run(go())


@pytest.mark.skipif(not TEST_DB, reason="TEST_DATABASE_URL not set")
def test_terms_consent_is_recorded():
    """Согласие фиксируется, а не подразумевается.

    Регистрация открыта незнакомым людям, и через год должно быть видно не
    только «согласился», но и с какой версией текста (vault:
    data-deletion-model).
    """
    async def go():
        from app import db
        db.DATABASE_URL = TEST_DB
        await db.close_pool()
        await db.init_pool()
        await db.init_db()
        await db.wipe(force=True)

        uid = await db.add_user("terms_user", auth.hash_password("secret12"),
                                "Согласный", "#fff", invite_required=False,
                                terms_version="2026-07-21")
        pool = db._pool_or_raise()
        async with pool.acquire() as conn:
            row = await conn.fetchrow(
                "SELECT terms_version, terms_accepted_at FROM authors WHERE id = $1",
                uid)
        assert row["terms_version"] == "2026-07-21"
        assert row["terms_accepted_at"] is not None

        # без версии — время согласия не проставляется само собой
        other = await db.add_user("no_terms", auth.hash_password("secret12"),
                                  "Без версии", "#fff", invite_required=False)
        async with pool.acquire() as conn:
            row = await conn.fetchrow(
                "SELECT terms_accepted_at FROM authors WHERE id = $1", other)
        assert row["terms_accepted_at"] is None
        await db.close_pool()
    asyncio.run(go())


@pytest.mark.skipif(not TEST_DB, reason="TEST_DATABASE_URL not set")
def test_invite_grants_more_than_open_door():
    """Пришедший по коду получает больший грант: его позвали адресно, и он
    почти наверняка станет писать. Открытая регистрация остаётся на базовом.
    """
    async def go():
        from app import db
        db.DATABASE_URL = TEST_DB
        await db.close_pool()
        await db.init_pool()
        await db.init_db()
        await db.wipe(force=True)

        await db.add_invite("CODE-FOR-ONE")
        invited = await db.add_user("invited", auth.hash_password("secret12"),
                                    "По коду", "#fff", invite="CODE-FOR-ONE",
                                    balance_usd=3, invite_balance_usd=5)
        walkin = await db.add_user("walkin", auth.hash_password("secret12"),
                                   "С улицы", "#fff", invite_required=False,
                                   balance_usd=3, invite_balance_usd=5)
        pool = db._pool_or_raise()
        async with pool.acquire() as conn:
            got = {r["username"]: float(r["balance_usd"]) for r in await conn.fetch(
                "SELECT username, balance_usd FROM authors WHERE id = ANY($1::int[])",
                [invited, walkin])}
        assert got["invited"] == 5.0, got
        assert got["walkin"] == 3.0, got
        await db.close_pool()
    asyncio.run(go())


@pytest.mark.skipif(not TEST_DB, reason="TEST_DATABASE_URL not set")
def test_email_change_replaces_address_and_kills_stale_links():
    """Смена адреса состоится только по ссылке из письма на новый адрес.

    И гасит прежние висящие ссылки: иначе неиспользованная ссылка с регистрации
    откатила бы смену назад, а кабинет показывал бы старый адрес как «ждём
    подтверждения».
    """
    async def go():
        from app import db
        db.DATABASE_URL = TEST_DB
        await db.close_pool()
        await db.init_pool()
        await db.init_db()
        await db.wipe(force=True)

        uid = await db.add_user("mover", auth.hash_password("secret12"), "Переезд",
                                "#fff", email="old@example.com",
                                invite_required=False)
        await db.create_email_verification(uid, "old@example.com", "hash-old")
        await db.create_email_verification(uid, "new@example.com", "hash-new")
        assert await db.pending_email_change(uid) == "new@example.com"

        assert await db.redeem_email_verification("hash-new") == uid
        pool = db._pool_or_raise()
        async with pool.acquire() as conn:
            row = await conn.fetchrow(
                "SELECT email, email_verified FROM authors WHERE id = $1", uid)
        assert row["email"] == "new@example.com" and row["email_verified"]
        # старая ссылка погашена и уже не откатит адрес назад
        assert await db.pending_email_change(uid) is None
        assert await db.redeem_email_verification("hash-old") == uid
        async with pool.acquire() as conn:
            assert await conn.fetchval(
                "SELECT email FROM authors WHERE id = $1", uid) == "new@example.com"
        await db.close_pool()
    asyncio.run(go())


@pytest.mark.skipif(not TEST_DB, reason="TEST_DATABASE_URL not set")
def test_registration_is_finished_by_confirming_the_address(monkeypatch):
    """Регистрация завершается подтверждением почты, а не отправкой формы.

    До этого аккаунт существует, но не работает: сессии нет и вход закрыт —
    иначе аккаунт с чужой или выдуманной почтой живёт полноценно, а
    восстановить его потом нечем (Alex, 2026-08-14).
    """
    from fastapi.testclient import TestClient
    from app import db, mail, main

    async def prepare():
        db.DATABASE_URL = TEST_DB
        await db.close_pool()
        await db.init_pool()
        await db.init_db()
        await db.wipe(force=True)
        await db.close_pool()
    asyncio.run(prepare())

    # письмо перехватываем: ссылка из него — единственный путь к рабочему
    # аккаунту, поэтому и проверять надо именно её
    links = []
    monkeypatch.setattr(mail, "send_verification",
                        lambda to, link, lang="ru": links.append(link) or True)
    monkeypatch.setattr(main, "INVITE_REQUIRED", False)
    db.DATABASE_URL = TEST_DB

    with TestClient(main.app) as c:
        r = c.post("/api/auth/register", json={
            "username": "fresh", "password": "secret12345",
            "email": "fresh@example.com", "accept_terms": True})
        assert r.status_code == 200, r.text
        assert r.json()["check_email"] is True
        # ключевое: регистрация не впускает
        assert "session" not in r.cookies
        assert c.get("/api/auth/me").json() is None

        r = c.post("/api/auth/login",
                   json={"username": "fresh", "password": "secret12345"})
        assert r.status_code == 403
        assert "не подтверждён" in r.json()["source"]   # detail — на языке запроса

        # письмо можно попросить заново, не имея сессии
        assert c.post("/api/auth/verify/resend", json={
            "username": "fresh", "password": "secret12345"}).status_code == 200
        assert c.post("/api/auth/verify/resend", json={
            "username": "fresh", "password": "wrong"}).status_code == 401

        assert links, "письмо с подтверждением не ушло"
        token = links[-1].split("token=")[1]
        assert c.post("/api/auth/verify", json={"token": token}).status_code == 200

        # и только теперь вход работает
        r = c.post("/api/auth/login",
                   json={"username": "fresh", "password": "secret12345"})
        assert r.status_code == 200, r.text
        assert c.get("/api/auth/me").json()["username"] == "fresh"


@pytest.mark.skipif(not TEST_DB, reason="TEST_DATABASE_URL not set")
def test_display_name_changes_but_login_does_not():
    """Имя правится в кабинете, логин — нет: на логин ссылаются адреса
    профилей и упоминания, и менять его значит ломать чужие ссылки."""
    async def go():
        from app import db
        db.DATABASE_URL = TEST_DB
        await db.close_pool()
        await db.init_pool()
        await db.init_db()
        await db.wipe(force=True)

        uid = await db.add_user("renamer", auth.hash_password("secret12"),
                                "Первое имя", "#fff", invite_required=False)
        assert await db.set_author_name(uid, "Второе имя") == "Второе имя"
        a = await db.get_author(uid)
        assert a["name"] == "Второе имя"
        assert a["username"] == "renamer"
        await db.close_pool()
    asyncio.run(go())


def test_failed_mail_logs_no_address_or_token(monkeypatch, caplog):
    """07.11.2026: при сбое почты в журнал не идут ни адрес, ни ссылка с
    токеном — журнал хостинга не должен раскрывать псевдоним и открывать вход."""
    import logging
    from app import mail
    monkeypatch.delenv("RESEND_API_KEY", raising=False)
    monkeypatch.delenv("DEV_TOOLS", raising=False)
    with caplog.at_level(logging.WARNING):
        ok = mail.send_password_reset("secret.person@example.org",
                                      "https://x/reset.html?token=TOPSECRET", "ru")
    assert ok is False
    text = caplog.text
    assert "secret.person@example.org" not in text
    assert "TOPSECRET" not in text
