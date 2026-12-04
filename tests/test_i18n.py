"""
Переводы (docs/I18N.md): язык запроса, перевод ошибок, каталоги.

Без базы и без LLM: отдельное маленькое приложение с тем же i18n.install(),
что и у настоящего, плюс проверки самих каталогов — чтобы новая строка не
ушла мимо перевода и чтобы сломанный перевод (потерянный {0}) не дошёл до
людей.
"""

import importlib.util
import json
import sys
from pathlib import Path

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

ROOT = Path(__file__).parent.parent
sys.path.insert(0, str(ROOT))

from app import i18n  # noqa: E402

_spec = importlib.util.spec_from_file_location("i18n_tool", ROOT / "tools" / "i18n.py")
tool = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(tool)

DUP = ("Похожее сведение уже есть: #с7. Если это то же самое — отметьте его "
       "«у меня так же». Если ваше о другом — опубликуйте всё равно.")


@pytest.fixture(scope="module")
def client():
    app = FastAPI()
    i18n.install(app)

    @app.get("/api/need-login")
    def need_login():
        raise HTTPException(401, "требуется вход")

    @app.get("/api/problem/{pid}")
    def problem(pid: int):
        raise HTTPException(404, f"проблема {pid} не найдена")

    @app.get("/api/dup")
    def dup():
        raise HTTPException(409, {"message": DUP, "duplicate": 7})

    @app.get("/api/untranslated")
    def untranslated():
        raise HTTPException(400, "строка, которой нет в каталоге")

    @app.get("/api/not-modified")
    def not_modified():
        raise HTTPException(304)

    @app.get("/api/ok")
    def ok():
        return {"ok": True}

    return TestClient(app)


# ------------------------------------------------------------ язык запроса
def test_language_choice_order(client):
    cfg = i18n.config()
    assert cfg["source"] == "ru" and {"ru", "en", "uk"} <= set(i18n.codes())
    # ничего не сказано — язык по умолчанию
    assert client.get("/i18n/catalog.js").text.count(f'"lang":"{cfg["default"]}"') == 1
    # язык браузера: первый поддерживаемый по q, регион не важен
    js = client.get("/i18n/catalog.js", headers={"Accept-Language": "de-DE,uk-UA;q=0.8,en;q=0.5"}).text
    assert '"lang":"uk"' in js
    # ?lang= сильнее браузера, выбор человека (кука) сильнее всего
    assert '"lang":"en"' in client.get("/i18n/catalog.js?lang=en", headers={"Accept-Language": "uk"}).text
    client.cookies.set("noo_lang", "ru")
    try:
        assert '"lang":"ru"' in client.get("/i18n/catalog.js?lang=en",
                                           headers={"Accept-Language": "uk"}).text
        client.cookies.set("noo_lang", "xx")             # чужой код — как будто куки нет
        assert '"lang":"uk"' in client.get("/i18n/catalog.js", headers={"Accept-Language": "uk"}).text
    finally:
        client.cookies.clear()


def test_source_language_never_falls_back():
    """Русский — исходник: ему нечего подставлять, и запасной английский не
    должен подменить русский текст (был такой баг у документа tos)."""
    assert i18n.chain("ru") == []
    assert i18n.chain("uk") == ["uk", "en"]
    assert i18n.tr("ru", "требуется вход") == "требуется вход"


# ------------------------------------------------------------ ошибки сервера
@pytest.mark.parametrize("al,want", [
    ("en", "sign-in required"),
    ("uk", "потрібен вхід"),
    ("ru", "требуется вход"),
])
def test_error_detail_is_translated_and_source_is_always_there(client, al, want):
    r = client.get("/api/need-login", headers={"Accept-Language": al})
    assert r.status_code == 401
    assert r.json() == {"detail": want, "source": "требуется вход"}
    assert "Accept-Language" in r.headers["vary"]


def test_error_built_from_template(client):
    r = client.get("/api/problem/42", headers={"Accept-Language": "en"})
    assert r.json() == {"detail": "problem 42 not found", "source": "проблема 42 не найдена"}


def test_error_with_dict_detail(client):
    d = client.get("/api/dup", headers={"Accept-Language": "uk"}).json()["detail"]
    assert d["duplicate"] == 7 and d["source"] == DUP
    assert d["message"].startswith("Схожа відомість уже є: #с7.")


def test_unknown_message_stays_as_is(client):
    r = client.get("/api/untranslated", headers={"Accept-Language": "en"})
    assert r.json() == {"detail": "строка, которой нет в каталоге",
                        "source": "строка, которой нет в каталоге"}


def test_no_body_where_http_forbids_it(client):
    r = client.get("/api/not-modified", headers={"Accept-Language": "en"})
    assert r.status_code == 304 and r.content == b""


def test_language_dependent_responses_say_so(client):
    assert "Accept-Language" in client.get("/api/ok").headers["vary"]


# ------------------------------------------------------------ веб
def test_catalog_js_carries_the_language_catalog(client):
    ru = client.get("/i18n/catalog.js", headers={"Accept-Language": "ru"})
    assert ru.headers["content-type"].startswith("application/javascript")
    data = json.loads(ru.text.removeprefix("window.NOO_I18N=").rstrip(";\n"))
    assert data["lang"] == "ru" and data["messages"] == {}       # исходнику каталог не нужен
    en = client.get("/i18n/catalog.js", headers={"Accept-Language": "en"}).text
    data = json.loads(en.removeprefix("window.NOO_I18N=").rstrip(";\n"))
    assert data["messages"]["Вход"] == "Sign in"
    assert [l["code"] for l in data["languages"]] == i18n.codes()


@pytest.mark.parametrize("al,marker", [
    ("ru", "Условия участия в закрытом тесте"),
    ("en", "Terms of participation in the closed test"),
    ("uk", "Terms of participation in the closed test"),   # украинский текст в запасе
    ("de", "Terms of participation in the closed test"),   # нет языка — по умолчанию
])
def test_terms_are_served_in_the_reader_language(client, al, marker):
    r = client.get("/tos.html", headers={"Accept-Language": al})
    assert r.status_code == 200 and marker in r.text


@pytest.mark.parametrize("lang,marker", [
    ("ru", "Условия участия в закрытом тесте"),
    ("en", "Terms of participation in the closed test"),
])
def test_terms_follow_the_page_they_were_opened_from(client, lang, marker):
    """Со страницы сайта на русском открывается русский текст, даже если в графе
    когда-то выбрали другой язык (04.12.2026: всегда открывался украинский)."""
    client.cookies.set("noo_lang", "uk")
    try:
        assert marker in client.get(f"/tos.html?lang={lang}").text
    finally:
        client.cookies.clear()


# ------------------------------------------------------------ каталоги
def test_source_catalog_is_up_to_date():
    """Строку поменяли в коде — `python tools/i18n.py extract`, иначе её
    перевод молча перестанет находиться."""
    fresh = tool.collect()
    saved = json.loads((ROOT / "locales" / "source.json").read_text(encoding="utf-8"))
    for sec in ("web", "server"):
        new = sorted(set(fresh[sec]) - set(saved[sec]))
        gone = sorted(set(saved[sec]) - set(fresh[sec]))
        assert not new and not gone, (
            f"{sec}: locales/source.json устарел — запусти tools/i18n.py extract. "
            f"Новые: {new[:3]} Пропавшие: {gone[:3]}")


def test_no_russian_ui_text_in_js_outside_translation_calls():
    """Русская строка интерфейса в JS без __() не попадёт в каталог."""
    found = [(f.name, line, text) for f in sorted(tool.STATIC.glob("*.js"))
             if f.name not in tool.WEB_EXCLUDE
             for line, text in tool.js_unwrapped(f.read_text(encoding="utf-8"))]
    assert not found, f"оберни в __(): {found[:5]}"


@pytest.mark.parametrize("code", [c for c in i18n.codes() if c != "ru"])
def test_translations_are_not_broken(code):
    """Потерянный {0} или тег ломает страницу. Не переведённое — не ошибка
    (покажется запасной язык), сломанное — ошибка."""
    src = json.loads((ROOT / "locales" / "source.json").read_text(encoding="utf-8"))
    cat = json.loads((ROOT / "locales" / f"{code}.json").read_text(encoding="utf-8"))
    need = tool.plural_forms(code)
    bad = []
    for sec in ("web", "server"):
        for key, val in (cat.get(sec) or {}).items():
            meta = src[sec].get(key)
            if not meta or not val:
                continue                                   # устаревшее или пустое — не ломает
            bad += [(key, p) for p in tool._problems(key, val, meta.get("plural", False))]
            if meta.get("plural") and isinstance(val, dict):
                bad += [(key, f"нет формы {f}") for f in need if not val.get(f)]
    assert not bad, bad[:5]


@pytest.mark.parametrize("code", [c for c in i18n.codes() if c != "ru"])
def test_whole_documents_match_their_source(code):
    """Нет перевода документа — отдаётся запасной язык, это не ошибка. Перевод
    есть, но исходник с тех пор изменился, — ошибка: люди согласятся не с той
    редакцией условий."""
    for doc in sorted(tool.WHOLE_DOCS):
        stem, ext = doc.rsplit(".", 1)
        if not (tool.STATIC / f"{stem}.{code}.{ext}").exists():
            continue
        assert tool.doc_status(doc, code) is None, tool.doc_status(doc, code)


# ------------------------------------------------------------ письма
@pytest.mark.parametrize("code,subject,phrase", [
    ("ru", "Подтвердите адрес — Noosphere", "подтвердите, что адрес ваш"),
    ("en", "Confirm your address — Noosphere", "confirm that this address is yours"),
    ("uk", "Підтвердіть адресу — Noosphere", "підтвердіть, що адреса ваша"),
])
def test_letters_go_out_in_the_reader_language(monkeypatch, code, subject, phrase):
    from app import mail
    sent = []
    monkeypatch.setattr(mail, "send", lambda to, subj, text, html=None: sent.append(
        (subj, text, html)) or True)
    link = "https://example.org/verify.html?token=abc"
    assert mail.send_verification("a@example.org", link, code)
    subj, text, html = sent[0]
    assert subj == subject and phrase in text and link in text and link in html
    assert f'<html lang="{code}">' in html and "<b>" not in text   # в тексте без разметки


def test_address_in_letter_is_escaped(monkeypatch):
    from app import mail
    sent = []
    monkeypatch.setattr(mail, "send", lambda to, subj, text, html=None: sent.append(html) or True)
    mail.send_email_change_notice("old@example.org", '<img src=x onerror=alert(1)>@x.io', "en")
    assert "<img" not in sent[0] and "&lt;img" in sent[0]
