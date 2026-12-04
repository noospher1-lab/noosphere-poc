"""
Переводы интерфейса и сообщений сервера (docs/I18N.md).

Модель как у gettext: ключ — исходная строка на русском, перевод лежит в
locales/<код>.json. Русский — исходный язык, файла у него нет: ключ и есть
текст. Новый язык = новый файл + строка в locales/languages.json, код не
трогается.

Файл языка состоит из разделов:
  "web"    — строки веба (static/*.js — вызовы __() и __n(), static/*.html);
  "server" — сообщения сервера (detail ошибок) и справочники, которые сервер
             отдаёт готовыми: вехи, ценности, названия направлений.

Значение — строка или, для чисел, объект по категориям CLDR
({"one": ..., "few": ..., "many": ..., "other": ...}). Пустая строка = не
переведено: берётся запасной язык (languages.json → fallback), потом исходник.

Сообщения сервера переводятся в ОДНОМ месте — обработчиком HTTPException, по
языку запроса. 210 мест, где ошибка поднимается, остаются как были: пишешь
по-русски, перевод подхватывается из каталога. Сообщение, собранное
f-строкой, хранится в каталоге шаблоном с {0}, {1}… и узнаётся по нему.
"""

from __future__ import annotations

import json
import re
from pathlib import Path

from fastapi import Request
from fastapi.utils import is_body_allowed_for_status_code
from fastapi.responses import FileResponse, JSONResponse, Response
from starlette.exceptions import HTTPException as StarletteHTTPException

LOCALES = Path(__file__).resolve().parent.parent / "locales"
STATIC = Path(__file__).resolve().parent.parent / "static"
COOKIE = "noo_lang"

# ---------------------------------------------------------------- файлы
# Каталоги перечитываются, когда файл изменился (mtime): правка перевода
# видна без перезапуска сервера.
_files: dict[Path, tuple[float, dict]] = {}


def _read(path: Path) -> dict:
    try:
        mtime = path.stat().st_mtime
    except FileNotFoundError:
        return {}
    hit = _files.get(path)
    if hit and hit[0] == mtime:
        return hit[1]
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        data = {}
    _files[path] = (mtime, data)
    return data


def config() -> dict:
    c = _read(LOCALES / "languages.json")
    return {
        "source": c.get("source", "ru"),
        "default": c.get("default", c.get("source", "ru")),
        "fallback": c.get("fallback"),
        "languages": c.get("languages") or [{"code": "ru", "name": "Русский"}],
    }


def codes() -> list[str]:
    return [l["code"] for l in config()["languages"]]


def chain(lang: str) -> list[str]:
    """Откуда брать перевод: сам язык, затем запасной. Исходник — всегда последним
    и неявно (ключ и есть текст)."""
    cfg = config()
    if lang == cfg["source"]:
        return []                                # исходник не переводится и не подменяется
    out = []
    for code in (lang, cfg["fallback"]):
        if code and code != cfg["source"] and code not in out:
            out.append(code)
    return out


_merged: dict[tuple[str, str], tuple[tuple, dict]] = {}


def catalog(lang: str, section: str) -> dict:
    """Готовый словарь раздела для языка — с подстановкой запасного языка."""
    langs = chain(lang)
    stamp = tuple((LOCALES / f"{l}.json").stat().st_mtime
                  if (LOCALES / f"{l}.json").exists() else 0 for l in langs)
    hit = _merged.get((lang, section))
    if hit and hit[0] == stamp:
        return hit[1]
    merged: dict = {}
    for l in reversed(langs):                    # запасной первым, свой поверх
        for k, v in (_read(LOCALES / f"{l}.json").get(section) or {}).items():
            if v:                                # пустое = не переведено
                merged[k] = v
    _merged[(lang, section)] = (stamp, merged)
    _templates.pop(lang, None)
    return merged


# ---------------------------------------------------------------- язык запроса
def _accept(header: str) -> list[str]:
    """Accept-Language по убыванию q: «uk-UA,uk;q=0.9,ru;q=0.8» → [uk, uk, ru]."""
    out = []
    for i, part in enumerate(header.split(",")):
        bits = part.strip().split(";")
        code = bits[0].strip().lower().split("-")[0]
        q = 1.0
        for b in bits[1:]:
            b = b.strip()
            if b.startswith("q="):
                try:
                    q = float(b[2:])
                except ValueError:
                    q = 0.0
        if code:
            out.append((-q, i, code))
    return [c for _, _, c in sorted(out)]


def request_lang(request: Request) -> str:
    """Выбор человека (кука) → ?lang= → язык браузера/телефона → по умолчанию."""
    ok = codes()
    for cand in (request.cookies.get(COOKIE), request.query_params.get("lang")):
        if cand and cand in ok:
            return cand
    for code in _accept(request.headers.get("accept-language", "")):
        if code in ok:
            return code
    return config()["default"]


# ---------------------------------------------------------------- перевод
_PH = re.compile(r"\{(\d+)\}")
_WS = re.compile(r"\s+")


def norm(text: str) -> str:
    """Ключ каталога: пробелы схлопнуты, края обрезаны (как в static/i18n.js)."""
    return _WS.sub(" ", text).strip()
_templates: dict[str, list[tuple[re.Pattern, str]]] = {}


def _compiled(lang: str) -> list[tuple[re.Pattern, str]]:
    if lang not in _templates:
        out = []
        for key, val in catalog(lang, "server").items():
            if not isinstance(val, str) or not _PH.search(key):
                continue
            parts = _PH.split(key)                  # текст, номер, текст, номер…
            rx = "".join(re.escape(p) if i % 2 == 0 else f"(?P<g{p}>.+?)"
                         for i, p in enumerate(parts))
            out.append((re.compile(rf"^{rx}$", re.S), val))
        # длинные шаблоны первыми: у них больше постоянного текста — точнее
        out.sort(key=lambda t: -len(t[0].pattern))
        _templates[lang] = out
    return _templates[lang]


def tr(lang: str, text, depth: int = 0):
    """Перевести сообщение сервера. Не нашлось — вернуть как есть."""
    if not isinstance(text, str) or not text or lang == config()["source"]:
        return text
    cat = catalog(lang, "server")
    hit = cat.get(norm(text))
    if isinstance(hit, str):
        return hit
    if depth > 2:
        return text
    for rx, val in _compiled(lang):
        m = rx.match(norm(text))
        if m:
            # подставленные куски сами бывают сообщениями («{0} — текст уже
            # держит чужое рассуждение») — переводим и их
            return _PH.sub(lambda g: tr(lang, m.group(f"g{g.group(1)}"), depth + 1)
                           if f"g{g.group(1)}" in m.groupdict() else g.group(0), val)
    return text


def N_(text: str) -> str:
    """Пометить строку для каталога, не переводя её здесь (как N_ в gettext):
    перевод делает тот, кто отдаёт её наружу, — через tr() по языку запроса."""
    return text


def tr_fields(lang: str, items, *fields):
    """Перевести поля справочника в ответе (вехи, ценности, направления)."""
    if lang == config()["source"]:
        return items
    for it in items or []:
        for f in fields:
            if isinstance(it, dict) and isinstance(it.get(f), str):
                it[f] = tr(lang, it[f])
    return items


# ---------------------------------------------------------------- подключение
# Пути, чей ответ зависит от языка запроса (остальная статика одинакова для
# всех: её переводит static/i18n.js в браузере).
LANG_DEPENDENT = ("/api/", "/n/", "/i18n/", "/tos.html")


def _vary(resp: Response) -> None:
    have = [v.strip() for v in resp.headers.get("vary", "").split(",") if v.strip()]
    for h in ("Accept-Language", "Cookie"):
        if h.lower() not in (v.lower() for v in have):
            have.append(h)
    resp.headers["Vary"] = ", ".join(have)


def install(app, static_dir: Path | None = None) -> None:
    static = static_dir or STATIC

    @app.exception_handler(StarletteHTTPException)
    async def _translated(request: Request, exc: StarletteHTTPException):
        """detail — на языке запроса, рядом source — исходная строка.

        source есть всегда, на любом языке, включая исходный: клиент строит
        логику по коду ответа и source, а detail только показывает человеку
        (docs/I18N.md)."""
        headers = getattr(exc, "headers", None)
        if not is_body_allowed_for_status_code(exc.status_code):
            return Response(status_code=exc.status_code, headers=headers)
        lang = request_lang(request)
        detail = exc.detail
        if isinstance(detail, dict) and isinstance(detail.get("message"), str):
            # {"message": …, "duplicate": …} — переводим message
            src = detail["message"]
            body = {"detail": {**detail, "message": tr(lang, src), "source": src}}
        elif isinstance(detail, str):
            body = {"detail": tr(lang, detail), "source": detail}
        else:
            body = {"detail": detail}
        resp = JSONResponse(body, status_code=exc.status_code, headers=headers)
        _vary(resp)
        return resp

    @app.middleware("http")
    async def _vary_by_language(request: Request, call_next):
        """Ответ API и превью узла зависят от языка — кэш между человеком и
        сервером не должен отдать русскую страницу англичанину."""
        resp = await call_next(request)
        if request.url.path.startswith(LANG_DEPENDENT):
            _vary(resp)
        return resp

    @app.get("/i18n/catalog.js", include_in_schema=False)
    async def _catalog_js(request: Request):
        """Каталог веба для текущего языка — подключается обычным <script> раньше
        всех скриптов страницы, поэтому строки, вычисляемые при загрузке
        модуля, уже переведены."""
        lang = request_lang(request)
        cfg = config()
        payload = {
            "lang": lang,
            "source": cfg["source"],
            "languages": cfg["languages"],
            "messages": catalog(lang, "web") if lang != cfg["source"] else {},
        }
        body = "window.NOO_I18N=" + json.dumps(payload, ensure_ascii=False,
                                              separators=(",", ":")) + ";\n"
        return Response(body, media_type="application/javascript; charset=utf-8",
                        headers={"Cache-Control": "no-cache",
                                 "Vary": "Cookie, Accept-Language"})

    @app.get("/i18n/languages", include_in_schema=False)
    async def _languages():
        return config()

    @app.get("/i18n/catalog/{lang}", include_in_schema=False)
    async def _catalog_json(lang: str, section: str = "web"):
        """То же для приложения: разделы web/server одним запросом."""
        if lang not in codes() or section not in ("web", "server"):
            return JSONResponse({"detail": "unknown language or section"}, status_code=404)
        return catalog(lang, section) if lang != config()["source"] else {}

    # Длинные документы переводятся целиком, файлом рядом: tos.en.html.
    # Нет файла на этом языке — запасной язык, затем исходный. Украинский текст
    # условий лежит в запасе (locales/reserve/tos.uk.html, Alex 04.12.2026).
    for doc in ("tos.html",):
        def _make(name):
            async def _doc(request: Request):
                # Язык в ссылке сильнее куки: документ открывают со страницы на
                # этом языке (окно входа noosphere.live), а кука могла остаться
                # от другого выбора в графе.
                asked = request.query_params.get("lang")
                lang = asked if asked in codes() else request_lang(request)
                stem, ext = name.rsplit(".", 1)
                for code in chain(lang):
                    p = static / f"{stem}.{code}.{ext}"
                    if p.exists():
                        return FileResponse(p)
                return FileResponse(static / name)
            return _doc
        app.get(f"/{doc}", include_in_schema=False)(_make(doc))
