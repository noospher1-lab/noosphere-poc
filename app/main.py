"""
Noosphere PoC API — async, backed by Postgres.

Endpoints:
    GET  /api/graph          -> full graph (nodes + links)
    GET  /api/topics         -> root nodes = discussions (folders in the tree UI)
    POST /api/argument       -> add an argument node, score it via LLM, return it
    POST /api/edge           -> connect two nodes with a typed edge
    GET  /api/weights        -> vote-weights computed from current PoI scores
    ...plus authors, per-topic PoI, reactions, and positions (Layer 2).

Concurrency: every write goes through the asyncpg pool so many users can write
at once. The blocking LLM scoring call is pushed to a thread (asyncio.to_thread)
so it never stalls the event loop.
"""

import asyncio
import hashlib
import html as html_mod
import json
import logging
import os
import re
import secrets
import time
from collections import defaultdict, deque
from contextlib import asynccontextmanager
from datetime import datetime, timezone

from fastapi import Depends, FastAPI, Header, HTTPException, Request, Response
from fastapi.responses import (FileResponse, HTMLResponse, JSONResponse,
                               RedirectResponse, StreamingResponse)
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel
from pathlib import Path
from urllib.parse import quote

from . import i18n
from . import (alignment, antiabuse, auth, db, spam, dialectic, graphview, schemes,
               values as values_mod, value_candidates, lang as lang_mod, dialogue as dialogue_mod, embed as embed_mod, mail,
               material, poi, taxonomy, voteweight,
               votedialogue, pools as pools_mod)


@asynccontextmanager
async def lifespan(app):
    # startup: open the pool, ensure schema, bind the SSE hub to this loop
    await db.init_pool()
    await db.init_db()
    # отпечатки адресов и связи аккаунтов живут ограниченный срок — чистим и на старте
    await antiabuse.purge()
    # несверенные цитаты (строки масштаба после переноса в сведения) — сверить в
    # фоне: иначе висели «цитата ещё не сверена» (Alex 29.09)
    if os.environ.get("NOOSPHERE_INFO_STARTUP_CHECK", "1") != "0":
        asyncio.create_task(_info_check_unchecked())
    hub.bind_loop(asyncio.get_running_loop())
    # модель эмбеддингов — в фоне: первый старт качает ~240 МБ, healthcheck
    # этого ждать не должен; до загрузки поиск похожих идёт триграммами
    if embed_mod.ENABLED:
        asyncio.create_task(_embed_warm_and_backfill())
    yield
    # shutdown
    await db.close_pool()


async def _info_check_unchecked(limit=300):
    """Сверить цитаты сведений, которые ни разу не сверялись. Ошибки не роняют
    сервер: не вышло — статус остаётся прежним до ночного сторожа."""
    try:
        for f in await info_db.unchecked_facts(limit):
            st = await _fetch_limited(info_db.check_quote, f["source_url"], f["source_quote"])
            await info_db.set_quote_status(f["id"], st)
    except Exception:
        log.warning("сверка несверенных цитат на старте не удалась", exc_info=True)


async def _embed_warm_and_backfill():
    """Загрузить модель и досчитать векторы всем узлам, у которых их нет.
    Ошибки не роняют сервер — поиск остаётся лексическим."""
    try:
        await asyncio.to_thread(embed_mod.warm)
        if not embed_mod.ready():
            return
        while await _embed_pending(limit=200):
            pass
    except Exception:
        log.warning("прогрев эмбеддингов не удался", exc_info=True)


_embed_lock = asyncio.Lock()


async def _embed_pending(limit=64):
    """ОДИН механизм на все случаи: посчитать векторы узлам без вектора (любого
    вида — корень, ответ, атом, атрибуция). Зовётся после старта и после
    каждой публикации; кто создал узел — неважно, отстающих подбирает
    следующий вызов. Возвращает, сколько посчитано. Fail-open."""
    if not embed_mod.ready():
        return 0
    async with _embed_lock:
        try:
            todo = await db.nodes_needing_embedding(
                embed_mod.MODEL,
                lambda t, x: embed_mod.text_hash(embed_mod.node_text(t, x)), limit=limit)
            for i in range(0, len(todo), 32):
                batch = todo[i:i + 32]
                texts = [embed_mod.node_text(p["title"], p["text"]) for p in batch]
                vecs = await embed_mod.embed(texts)
                for p, t, v in zip(batch, texts, vecs):
                    await db.upsert_embedding(p["id"], embed_mod.MODEL, v,
                                              embed_mod.text_hash(t))
            if todo:
                log.info("векторы досчитаны: %d узлов", len(todo))
            return len(todo)
        except Exception:
            log.warning("расчёт векторов не удался", exc_info=True)
            return 0


# КОНТЕКСТ РАЗБОРА: не всё дерево, а то, что нужно навигатору (vault:
# drafts/review-prompt-cost → решение 2026-09-11). Дерево росло без потолка,
# и каждый разбор однострочного ответа платил за всё обсуждение целиком.
# Маленькое дерево уходит целиком — там экономить нечего, а терять контекст
# есть что. Большое режется до: корень + цепочка предков (к чему отвечают) +
# прямые дети родителя (соседи черновика — «это уже сказано здесь») + топ-k
# узлов по СМЫСЛУ к черновику. Без модели — как раньше, первые 80 в ширину.
CONTEXT_FULL = 24      # до стольких узлов дерево идёт в промпт целиком
CONTEXT_K = 12         # сколько узлов добираем по смыслу
CONTEXT_MAX = 2000     # страховочный кап на чтение дерева из базы


def _pick_context(rows, connect_to, sims, k=CONTEXT_K):
    """Чистая выборка: rows — дерево в порядке (depth, id) с parent_id;
    sims — {id: косинус к черновику}. Возвращает подмножество в том же порядке."""
    by_id = {r["id"]: r for r in rows}
    keep = set()
    if rows:
        keep.add(rows[0]["id"])                        # корень — первым в списке
    node = connect_to
    while node in by_id:                              # цепочка предков
        keep.add(node)
        node = by_id[node].get("parent_id")
    for r in rows:                                    # соседи под родителем
        if connect_to is not None and r.get("parent_id") == connect_to:
            keep.add(r["id"])
    ranked = sorted((i for i in sims if i in by_id and i not in keep),
                    key=lambda i: sims[i], reverse=True)
    keep.update(ranked[:k])
    return [r for r in rows if r["id"] in keep]


async def topic_context(root_id, connect_to, text):
    """Узлы обсуждения для промпта разбора/компаньона (см. выше)."""
    rows = await db.topic_subtree(root_id, limit=CONTEXT_MAX)
    if len(rows) <= CONTEXT_FULL:
        return rows
    qvec = await embed_mod.query_vector(text)
    if not qvec:
        return rows[:80]                              # модели нет — как раньше
    try:
        vecs = await db.node_vectors([r["id"] for r in rows], embed_mod.MODEL)
    except Exception:
        log.warning("векторы дерева не прочитались", exc_info=True)
        return rows[:80]
    sims = {i: embed_mod.cosine(qvec, v) for i, v in vecs.items()}
    return _pick_context(rows, connect_to, sims)


async def similar_nodes(text, exclude_ids=(), limit=5):
    """Доводы по всему графу, близкие по смыслу к тексту (любой язык, любое
    обсуждение). Пусто, пока модель не загружена."""
    qvec = await embed_mod.query_vector(text)
    if not qvec:
        return []
    try:
        return await db.semantic_nodes(qvec, embed_mod.MODEL, embed_mod.NODE_SIM_FLOOR,
                                       limit, exclude_ids)
    except Exception:
        log.warning("смысловой поиск доводов не удался", exc_info=True)
        return []


async def suggest_problems(text, limit=5, exclude_id=None):
    """Похожие проблемы: по смыслу (если модель загружена) + по буквам."""
    qvec = await embed_mod.query_vector(text)
    return await db.suggest_problems(text, limit=limit, exclude_id=exclude_id, qvec=qvec)


# Сколько состояния проблемы класть в промпт разбора и компаньона. Реестр у
# живой проблемы копится годами: в промпт идут последние записи и сводка
# исходов по всем, связи — первые по времени.
PROBLEM_REGISTRY_MAX = 12
PROBLEM_LINKS_MAX = 8


async def problem_context(root_id, text=None):
    """Карточка состояния проблемы и её связи с другими проблемами — для промпта
    разбора и компаньона. Без этого ИИ читал только дерево ответов: не знал, что
    уже пробовали и чем кончилось, и не знал, что причина, о которой пишет
    автор, уже заведена отдельной проблемой. None — корень не проблема или
    прочитать не вышло (разбор от этого не падает)."""
    if root_id is None:
        return None
    # сведения — слой ЛЮБОГО обсуждения, не только проблемы: у вопроса или
    # тезиса карточки состояния нет, а законы и опыт людей могут быть
    try:
        facts = await info_db.prompt_facts(root_id, text or "")
    except Exception:
        log.warning("сведения обсуждения %s не прочитались", root_id, exc_info=True)
        facts = None
    try:
        root = await db.get_node(root_id)
        if not root or root.get("kind") != "problem":
            return {"facts": facts} if facts else None
        state = await db.get_problem(root_id)
        registry = await db.list_interventions(root_id)
        links = await db.problem_links_of(root_id)
    except Exception:
        log.warning("состояние проблемы %s не прочиталось", root_id, exc_info=True)
        return None

    def link(row, other):
        pid = row[other]
        # у новой причины обоснование — её же постановка: второй раз не кладём
        just = (row.get("node_text")
                if row.get("node_id") not in (None, pid) and not row.get("node_retracted_at")
                else None)
        return {"id": pid, "title": row.get("problem_title") or "",
                "text": row.get("problem_text") or "", "justification": just,
                "supported": row.get("supported") or 0,
                "disputed": row.get("disputed") or 0}

    return {
        "causes_text": state.get("causes"),
        "gap": state.get("gap"),
        "scale_note": state.get("scale_note"),
        "scale": [{"region": r.get("region"), "figure": r.get("figure")}
                  for r in state.get("scale") or []][:8],
        "outcomes": state.get("outcomes") or {},
        "registry_total": len(registry),
        "registry": [{k: i.get(k) for k in ("what", "actor", "geo", "when_text", "outcome",
                                             "outcome_kind", "conditions")}
                     for i in registry[-PROBLEM_REGISTRY_MAX:]],
        "causes": [link(r, "cause_id") for r in links["causes"]][:PROBLEM_LINKS_MAX],
        "effects": [link(r, "effect_id") for r in links["effects"]][:PROBLEM_LINKS_MAX],
        "facts": facts,
    }


app = FastAPI(title="Noosphere PoC", version="0.2.0", lifespan=lifespan)
# Переводы (docs/I18N.md): язык запроса, перевод ошибок, каталог для веба и
# документы на других языках. Ставится до монтирования статики — иначе
# /tos.html отдавался бы файлом мимо выбора языка.
i18n.install(app, Path(__file__).parent.parent / "static")


@app.get("/healthz", include_in_schema=False)
async def healthz():
    """Проба для хостинга: платформа гейтит выкатку по ней, поэтому она обязана
    трогать БД — процесс, поднявшийся без Postgres, живым не считается."""
    await db.ping()
    return {"ok": True}

# Dev tools (reset, personas, manual PoI priors, raw edges) are opt-in via
# DEV_TOOLS=1 in .env — they must never be reachable through a public tunnel.
DEV_TOOLS = os.environ.get("DEV_TOOLS") == "1"

# КАКИЕ РАЗДЕЛЫ СТЕНД ПОКАЗЫВАЕТ (vault: decisions/2026-09-21-participation-points).
# Первым тестерам нужен узкий стенд: граф, голосования, тренажёр и кабинет с
# баллами. Всё лишнее гасится ЗДЕСЬ, а не удалением кода: тест закрытый и
# короткий, а вернуть раздел строкой в переменной окружения — секунда против
# дня на откат миграций. Ключи разделов знает фронт (data-section у ссылок).
# Полный список ключей: catalog, values, alignment, interventions, workspace,
# public_profiles, stats, trainer, votes, points.
# Умолчание — выбор Alex 23.09: на экране только дерево и граф (плюс кабинет,
# где человек видит свой вклад). Голосования и тренажёр выключены до отдельного
# решения; страницы живы и открываются по прямой ссылке, из интерфейса в них
# просто нет входа.
HIDDEN_SECTIONS = sorted({
    s.strip() for s in os.environ.get(
        "NOOSPHERE_HIDE",
        "trainer,votes,stats,public_profiles").split(",") if s.strip()})


def dev_only():
    if not DEV_TOOLS:
        raise HTTPException(403, "дев-инструмент отключён (DEV_TOOLS=1 включает)")


# Separate from DEV_TOOLS on purpose: the admin dialogue viewer is read-only
# but exposes testers' full transcripts, and the server may sit behind a
# public tunnel while DEV_TOOLS stays off. Gated by its own bearer secret.
ADMIN_TOKEN = os.environ.get("ADMIN_TOKEN")


def admin_only(x_admin_token: str | None = Header(default=None)):
    if not ADMIN_TOKEN or not x_admin_token or not secrets.compare_digest(x_admin_token, ADMIN_TOKEN):
        raise HTTPException(403, "нужен верный заголовок X-Admin-Token (ADMIN_TOKEN в .env)")


# Аккаунт-администратор (основатель). Может, например, удалять чужие пустые
# голосования. По умолчанию — root; переопределяется ADMIN_USERNAMES (через
# запятую). Не секрет: это просто список логинов.
ADMIN_USERNAMES = {u.strip().lower() for u in
                   (os.environ.get("ADMIN_USERNAMES") or "root").split(",") if u.strip()}


def is_admin_author(author):
    return bool(author) and (author.get("username") or "").lower() in ADMIN_USERNAMES


class EventHub:
    """
    Minimal in-process pub/sub for Server-Sent Events. Each SSE client gets its
    own asyncio.Queue. No persistence, no backpressure — enough to make the live
    graph feel alive (constitution Part II: prove it's real, not the protocol).
    """

    def __init__(self):
        self._subscribers: set[asyncio.Queue] = set()
        self._loop: asyncio.AbstractEventLoop | None = None

    def bind_loop(self, loop):
        self._loop = loop

    async def subscribe(self):
        q: asyncio.Queue = asyncio.Queue()
        self._subscribers.add(q)
        try:
            while True:
                yield await q.get()
        finally:
            self._subscribers.discard(q)

    def publish(self, event: dict):
        if self._loop is None:
            return
        data = json.dumps(event)
        for q in list(self._subscribers):
            self._loop.call_soon_threadsafe(q.put_nowait, data)


hub = EventHub()


# ---- background scoring (scaling draft, principle 4: scoring is async)
#
# A new node is persisted IMMEDIATELY with poi_score = NULL and the response
# returns right away; the LLM call runs in a background task (off-loop via
# to_thread) and the result arrives as an SSE "node_scored" event. The user
# never waits on the LLM, and one slow scoring call never blocks another write.
_bg_tasks: set[asyncio.Task] = set()


def _spawn(coro):
    """Fire-and-forget task, kept referenced so it isn't garbage-collected."""
    t = asyncio.create_task(coro)
    _bg_tasks.add(t)
    t.add_done_callback(_bg_tasks.discard)


async def _flush_usage(author_id, sink, endpoint):
    """Посчитать стоимость собранных вызовов и записать их на автора.

    Вынесено из middleware, потому что считать надо в двух местах: там — то,
    что успело случиться внутри запроса, здесь — то, что доделала фоновая
    задача уже после ответа.
    """
    if not sink or author_id is None:
        return
    for r in sink:
        r["cost_usd"] = poi.cost_usd(
            r["model"], r["input_tokens"], r["output_tokens"],
            cache_read_tokens=r.get("cache_read_tokens", 0),
            cache_write_tokens=r.get("cache_write_tokens", 0))
    try:
        await db.record_usage(author_id, sink, endpoint)
    except Exception:
        # учёт не имеет права ронять то, ради чего он ведётся
        log.warning("не удалось записать траты (%s)", endpoint, exc_info=True)


def _spawn_billed(author, endpoint, coro):
    """Фоновая задача, чьи вызовы модели ЗАПИСЫВАЮТСЯ на её автора.

    Траты собирал middleware: он ставит корзину в contextvar и высыпает её,
    когда обработчик вернул ответ. Фоновая задача стартует внутри запроса, но
    заканчивается ПОСЛЕ ответа — и её вызовы падали в корзину, которую уже
    никто не читал. Так пропадала оценка PoI: самый частый вызов в системе,
    один на каждый опубликованный текст, не попадал ни в статистику, ни в
    грант аккаунта. Проверялось просто: 45 узлов с оценкой и ни одной записи
    трат по /api/argument.

    Здесь задача заводит СВОЮ корзину (contextvar в задаче — своя копия, чужой
    он не мешает) и высыпает её сама, когда закончила.
    """
    author_id = author["id"] if author else None

    async def billed():
        sink = []
        poi.current_usage.set(sink)
        try:
            return await coro
        finally:
            await _flush_usage(author_id, sink, endpoint)

    return _spawn(billed())


# each kind is judged by its own rubric — never by another kind's shape
_SCORERS = {"question": poi.score_question, "proposal": poi.score_proposal,
            "exploration": poi.score_exploration, "detail": poi.score_detail}
# rubrics that judge a contribution against the claim it attaches to
# (score_argument тоже получает родителя — см. _score_now)
_PARENTED_KINDS = {"question", "detail"}


async def _score_later(node_id: int, text: str, kind: str = "argument", parent_text: str | None = None):
    # антиспам — отдельной фоновой задачей со своей корзиной трат: оценка его
    # не ждёт, а вызов модели записывается на автора (спамер платит за
    # проверку своего спама)
    _spawn(_spam_billed(node_id))
    await _score_now(node_id, text, kind, parent_text)


async def _spam_billed(node_id: int):
    sink = []
    poi.current_usage.set(sink)
    author_id = None
    try:
        author_id = await spam.check_node(node_id)
    finally:
        await _flush_usage(author_id, sink, "фон:антиспам")


async def _score_now(node_id: int, text: str, kind: str, parent_text: str | None):
    fn = _SCORERS.get(kind, poi.score_argument)
    # «#с12» оценка должна видеть как сведение, а не как «статью 12» (UX 29.09)
    try:
        text = await info_db.expand_refs(text)
    except Exception:
        pass
    try:
        if kind in _PARENTED_KINDS or fn is poi.score_argument:
            score, breakdown = await asyncio.to_thread(fn, text, parent_text)
        else:
            score, breakdown = await asyncio.to_thread(fn, text)
    except Exception as e:
        # score stays NULL ("unscored"); the client just keeps showing "…"
        hub.publish({"type": "node_score_failed", "node_id": node_id, "error": str(e)})
        return
    await db.update_node_score(node_id, score, breakdown)
    hub.publish({
        "type": "node_scored",
        "node_id": node_id,
        "poi_score": score,
        "weight": voteweight.vote_weight(score),
    })
    # Накопительный per-topic PoI отключён (решение 2026-07-22): PoI считает только
    # ИИ-судья при голосовании; система не копит «стояние» из вкладов. poi_score
    # текста остаётся (ранжирует довод), но в репутацию автора не складывается.


async def _assign_position_later(node_id: int, text: str):
    """
    Background, incremental clustering (scaling draft: the full topic re-cluster
    never runs on a write). The LLM sees only the topic's POSITIONS (a handful),
    decides "belongs to #N / is new", and — when it joins an existing pool —
    re-composes that one pool to integrate the new point. The assign step is
    bounded by the NUMBER OF POSITIONS (a handful), not by the topic's size; the
    re-compose that follows a join grows with that one pool's membership, not the
    topic. Full re-cluster stays an explicit, rare op (POST …/recompute).
    """
    try:
        root = await db.topic_root_of(node_id)
        # a dissent position is one author's pinned verbatim stance — never a
        # merge candidate, or a new argument could re-enter someone's own pool
        positions = [p for p in await db.list_positions(root)
                     if p.get("stance") != "dissent"]
        # Позиций ещё нет — первый довод открывает первую. Раньше здесь был
        # выход «первое чтение темы запустит кластеризацию», но с 10.09 чтение
        # модель не зовёт, и у новой темы позиции не появлялись никогда (прогон
        # агентов 14.09: 30 доводов — ноль позиций).
        result = await asyncio.to_thread(
            pools_mod.assign_argument, text,
            [{"id": p["id"], "headline": p["headline"], "composed": p["composed"]}
             for p in positions])
        pid = result.get("position_id")
        if pid is not None and any(p["id"] == pid for p in positions):
            await db.set_node_position(node_id, pid)
            # the product loop: the pool re-composes to absorb the new point
            members = await db.position_nodes(pid, "argument")
            comp = await asyncio.to_thread(
                pools_mod.compose_one, [m["text"] for m in members])
            await db.update_position(pid, comp.get("headline", ""),
                                     comp.get("composed", ""))
        else:
            pid = await db.add_position(root, result.get("headline", text[:60]),
                                        result.get("composed", text),
                                        result.get("stance", "mixed"))
            await db.set_node_position(node_id, pid)
        hub.publish({"type": "position_updated", "position_id": pid})
    except Exception as e:
        hub.publish({"type": "position_assign_failed", "node_id": node_id,
                     "error": str(e)})


# ---------------------------------------------------------------- accounts
# The author of EVERY write comes from the session (HTTP-only cookie), never
# from the request body — the client cannot claim to be someone else. Reads
# stay public (observer mode). Seeded personas (username=NULL) cannot log in.
log = logging.getLogger("noosphere")

# Base URL used to build links that leave the server (password resets). Set it
# to the real origin once the PoC is deployed, or the link a tester receives
# points at localhost.
PUBLIC_URL = os.environ.get("PUBLIC_URL", "http://localhost:8000").rstrip("/")

# Версия условий, под которой регистрируются сейчас. Меняется вместе с
# текстом tos.html: без версии запись «согласился» через год не говорит,
# с чем именно человек согласился.
# Редакция условий. Меняется, когда меняется то, о чём человек соглашался:
# 10.09.2026 — черновики и разговор с ИИ стали храниться на сервере. Кто
# принимал прошлую редакцию, увидит уведомление при входе (п. 12 самих условий
# это и обещает).
# 2026-09-29: отпечаток адреса вместо адреса, Cloudflare Turnstile, сведения —
# существенное изменение (п. 12 условий): участники примут его при входе
TERMS_VERSION = os.environ.get("TERMS_VERSION", "2026-09-29")

SESSION_COOKIE = "session"
SESSION_DAYS = 30

# deterministic per-username tint for new accounts
_PALETTE = ["#d8af6e", "#5aa9e6", "#b98cff", "#57d98a",
            "#e2933f", "#e25b56", "#6ee7dc", "#e6a3c8"]


async def current_author(request: Request):
    token = request.cookies.get(SESSION_COOKIE)
    if token:
        author = await db.session_author(token)
        if author is not None:
            return author
    raise HTTPException(401, "требуется вход")


async def optional_author(request: Request):
    """Автор, если вошёл, иначе None — без 401.

    Нужен маршрутам, которые открыты и без входа (при NOOSPHERE_MEMBERS_ONLY=0 —
    всё чтение): вошедшему стоит показать то, что касается лично его: например, сколько осталось времени, чтобы снять
    собственное высказывание.
    """
    token = request.cookies.get(SESSION_COOKIE)
    return await db.session_author(token) if token else None


async def verified_author(author=Depends(current_author)):
    """Logged in AND proved the address is theirs.

    The split exists because registration is open from 2026-08: anyone can make
    an account, so an unconfirmed address is now the normal state, not an edge
    case. Reading and one's own cabinet need only current_author; anything that
    puts text in front of other people needs this.

    403 rather than 401 on purpose — the session is fine, the account is not
    yet entitled, and the client must show "confirm your address", not a login
    form.
    """
    if not author.get("email_verified"):
        raise HTTPException(
            403, "подтвердите адрес почты — публиковать можно после этого")
    return author


# Set COOKIE_SECURE=1 once the PoC is served over HTTPS (a tunnel or a real
# host). Off by default so plain http://localhost still logs in.
COOKIE_SECURE = os.environ.get("COOKIE_SECURE") == "1"


def _set_session(response: Response, token: str):
    response.set_cookie(SESSION_COOKIE, token, httponly=True, samesite="lax",
                        secure=COOKIE_SECURE,
                        max_age=SESSION_DAYS * 86400, path="/")


# ---- LLM budget: per-author sliding window over every endpoint that spends an
# LLM call. Behind a public tunnel each such endpoint is an open tap on the API
# key; the budget caps the burn without getting in an honest tester's way
# (posting + chatting stays well under the default 10/min).
LLM_BUDGET = int(os.environ.get("LLM_BUDGET_PER_MIN", "10"))
LLM_WINDOW = 60.0
_llm_calls: dict[int, deque] = defaultdict(deque)

# What a new account is granted, in USD, to spend on the shared key. The
# rate limit above caps the burn per minute; this caps it per tester for the
# whole test. Raise for one person with PUT /api/dev/authors/{id}/balance —
# no restart needed.
DEFAULT_BALANCE_USD = float(os.environ.get("DEFAULT_BALANCE_USD", "3"))

# Пришедшему ПО ИНВАЙТУ грант больше: код выдаётся адресно, такой человек уже
# позван и почти наверняка станет писать, а не заглянет и уйдёт. Открытая
# регистрация остаётся на DEFAULT_BALANCE_USD — там кто угодно, и щедрость
# оплачивается с карты Alex (Alex, 2026-08-14).
INVITE_BALANCE_USD = float(os.environ.get("INVITE_BALANCE_USD", "5"))

# Whether a code of invitation is still the door. Default 1, and prod runs the
# default: registration stays invite-only for now (Alex, 2026-08-12). Opening it
# is a matter of setting INVITE_REQUIRED=0 in Railway — the piece that keeps an
# open door from costing money is already in place, DEFAULT_BALANCE_USD=0 on
# prod: a new account could read and write and spend nothing on the LLM until it
# is topped up by hand.
INVITE_REQUIRED = os.environ.get("INVITE_REQUIRED", "1") == "1"

# Where "someone asked for a balance" lands. Unset means the request is still
# recorded and visible in the admin queue — it just does not ring anywhere.
ADMIN_EMAIL = (os.environ.get("ADMIN_EMAIL") or "").strip()

# Общий потолок трат по ключу инстанса, $. Грант выше ограничивает ОДНОГО
# тестера; сотня грантов по $3 — это $300 к одной карте, и без этого крана
# ничто не мешает им сложиться. Ставится в зарплату по размеру пополнения.
# Пусто/0 — крана нет: локальный стенд, где деньги не тратятся.
LLM_CAP_USD = float(os.environ.get("NOOSPHERE_LLM_CAP_USD") or 0)


def _llm_budget_check(author_id: int):
    q = _llm_calls[author_id]
    now = time.monotonic()
    while q and now - q[0] > LLM_WINDOW:
        q.popleft()
    if len(q) >= LLM_BUDGET:
        raise HTTPException(
            429, f"не больше {LLM_BUDGET} ИИ-запросов в минуту — подожди немного")
    q.append(now)


# ---- brute-force brake on the unauthenticated endpoints. The LLM budget
# above is keyed by author, which is useless here: whoever is guessing a
# password has no session yet. Keyed by client IP instead.
LOGIN_TRIES = int(os.environ.get("LOGIN_TRIES_PER_MIN", "10"))
_login_calls: dict[str, deque] = defaultdict(deque)


def _login_throttle(request: Request, bucket: str):
    # последний адрес X-Forwarded-For: первый подставляет сам клиент, и тормоз
    # перебора паролей обходился бы подменой заголовка (ревью 28.09, С-4)
    ip = antiabuse.client_ip(request) or "?"
    q = _login_calls[f"{bucket}:{ip}"]
    now = time.monotonic()
    while q and now - q[0] > 60.0:
        q.popleft()
    if len(q) >= LOGIN_TRIES:
        raise HTTPException(429, "слишком много попыток — подожди минуту")
    q.append(now)


async def spend_llm(author):
    """Charge one LLM call to this account: rate limit, then grant, then bind
    the key the call will be billed to.

    Служебный аккаунт (NOOSPHERE AI BOT) сюда не попадает вовсе: он голос самой
    платформы и ИИ не пользуется — ни компаньоном, ни оценкой своих текстов.
    Отказ отдельным кодом 403, а не 402: дело не в кончившихся деньгах, которые
    можно пополнить, а в том, что этому аккаунту ИИ не положен по устройству.

    Split out of the llm_budget dependency for the one endpoint that decides
    mid-handler whether it is really going to call the model — a draft review
    served from cache must cost neither a rate-limit slot nor a cent.
    """
    if author.get("is_service"):
        raise HTTPException(
            403, "служебный аккаунт платформы не пользуется ИИ")
    _llm_budget_check(author["id"])
    key = await db.author_api_key(author["id"])
    if not key:
        # No key of their own: the shared ANTHROPIC_API_KEY pays, so the grant
        # in balance_usd is the only thing between one tester and everyone
        # else's budget. Handing out a key per tester was the earlier answer
        # and it does not scale to a hundred people — each one is manual work
        # in the Anthropic console.
        #
        # Checked BEFORE the call because the price is known only after it:
        # the cap is therefore soft by exactly one call (cents), and the
        # per-minute rate limit above bounds how fast that edge can be hit.
        # DEV_TOOLS is the local bench, where the grant is not the point.
        #
        # Общий кран проверяется ПЕРВЫМ и, в отличие от гранта, без поблажки на
        # DEV_TOOLS: грант — правило игры для тестера, а это предохранитель на
        # зарплате, и обходить его локальным флагом нечему. Отдельный код 503,
        # а не 402: аккаунт ни при чём, кончились деньги инстанса.
        if LLM_CAP_USD > 0 and await db.shared_key_spend() >= LLM_CAP_USD:
            log.error("общий ИИ-бюджет инстанса исчерпан: потолок $%.2f",
                      LLM_CAP_USD)
            raise HTTPException(
                503, "общий ИИ-бюджет инстанса исчерпан — ИИ-функции временно "
                     "отключены, напиши Alex")
        if not DEV_TOOLS and await db.budget_left(author["id"]) <= 0:
            raise HTTPException(
                402, "ИИ-бюджет аккаунта исчерпан — напиши, пополним")
    poi.current_api_key.set(key)


async def llm_budget(author=Depends(current_author)):
    """Dependency form of spend_llm() for the endpoints that always call the
    model. Must stay `async def`: a sync dependency runs in a threadpool and
    the contextvar set inside would not propagate back to the handler.
    """
    await spend_llm(author)


class RegisterIn(BaseModel):
    username: str
    password: str
    name: str | None = None
    invite: str | None = None
    email: str | None = None
    # Consent is recorded, not assumed. Registration is open to strangers from
    # 2026-08, and the content licence and data terms have to be accepted by
    # someone who was shown them (vault: data-deletion-model).
    accept_terms: bool = False
    # токен Cloudflare Turnstile; нужен, только когда задан TURNSTILE_SECRET
    captcha: str | None = None


# Deliberately loose: the point is to catch a typo like "ivan@" or a pasted
# username, not to adjudicate RFC 5322. Whether the address actually works is
# proven by the reset link arriving, not by a regex.
EMAIL_RE = re.compile(r"[^@\s]+@[^@\s]+\.[^@\s]+")


class LoginIn(BaseModel):
    username: str
    password: str


async def _send_verification(author_id: int, email: str, lang: str) -> None:
    """Issue a confirmation token and mail the link. Never raises: a failed
    letter must not undo a successful registration — the person can ask for
    another one from their cabinet."""
    token = secrets.token_urlsafe(32)
    await db.create_email_verification(author_id, email,
                                       _hash_reset_token(token))
    link = f"{PUBLIC_URL}/verify.html?token={token}"
    if not await asyncio.to_thread(mail.send_verification, email, link, lang):
        # Ни адреса, ни ссылки в журнале (Alex 07.11.2026, аудит группы A):
        # журнал хостинга читают не только владельцы базы, а почта рядом с
        # аккаунтом — ровно то, что выдаёт псевдонимного участника. Письмо
        # можно запросить ещё раз из кабинета.
        log.warning("EMAIL VERIFY letter not sent for author %s", author_id)


@app.post("/api/auth/register")
async def register(body: RegisterIn, response: Response, request: Request):
    _login_throttle(request, "register")
    username = body.username.strip().lower()
    if not re.fullmatch(r"[a-z0-9_]{3,32}", username):
        raise HTTPException(400, "логин: 3–32 символа, латиница/цифры/подчёркивание")
    # Логин администратора нельзя занять первым: права даёт само имя
    # (ADMIN_USERNAMES), и на свежей базе — после пересева или на новом
    # стенде — его мог зарегистрировать кто угодно (аудит 07.11.2026, A1).
    # Занять его можно только с почтой администратора: письмо подтверждения
    # уйдёт на ADMIN_EMAIL, так что закончить регистрацию сможет лишь её
    # владелец. Ответ тот же, что у занятого логина — имена публичны.
    if username in ADMIN_USERNAMES and not (
            ADMIN_EMAIL and (body.email or "").strip().lower() == ADMIN_EMAIL.lower()):
        raise HTTPException(409, "логин занят")
    # 8, matching the reset endpoint. It required 8 while registration allowed
    # 6, so the weakest password on the site was always a freshly made one.
    if len(body.password) < 8:
        raise HTTPException(400, "пароль: минимум 8 символов")
    if not body.accept_terms:
        raise HTTPException(400, "нужно принять условия и политику данных")
    email = (body.email or "").strip().lower()
    # Required, not optional: without it a forgotten password is a lost
    # account, and asking 100 people for their address after the fact is the
    # thing this is meant to avoid.
    if not EMAIL_RE.fullmatch(email):
        raise HTTPException(400, "нужна почта — по ней восстанавливается доступ")
    # Одноразовый ящик — главный инструмент фермы аккаунтов; живому человеку
    # он не нужен: почта здесь — единственный путь восстановить доступ.
    if antiabuse.disposable(email):
        raise HTTPException(400, "одноразовые почтовые ящики не подходят — "
                                 "по этой почте восстанавливается доступ")
    ip = antiabuse.client_ip(request)
    if not await asyncio.to_thread(antiabuse.verify_captcha, body.captcha, ip):
        raise HTTPException(400, "проверка «я не робот» не прошла — обновите страницу")

    color = _PALETTE[sum(username.encode()) % len(_PALETTE)]
    author_id = await db.add_user(
        username, auth.hash_password(body.password),
        (body.name or username).strip() or username, color,
        invite=body.invite, email=email, balance_usd=DEFAULT_BALANCE_USD,
        invite_balance_usd=INVITE_BALANCE_USD,
        invite_required=INVITE_REQUIRED, terms_version=TERMS_VERSION)
    if author_id == "invite":
        raise HTTPException(403, "нужен действующий код приглашения")
    if author_id == "invite_used":
        raise HTTPException(403, "этот код приглашения уже использован — нужен другой")
    # Usernames are public — they appear under every argument — so saying this
    # one is taken reveals nothing that reading the site would not.
    if author_id == "taken":
        raise HTTPException(409, "логин занят")

    # An address, unlike a username, is private. Answering "already taken"
    # would let anyone test whether a given person has an account here, which
    # on a site about political argument is not a small thing. So the answer
    # looks the same as success and the difference goes into a letter only the
    # address owner can read.
    #
    # Honest about the limit: success also sets a session cookie and this
    # branch cannot, so a client inspecting the raw response can still tell.
    # Enumeration through the form — the realistic attack — is closed; a
    # scripted one is only slowed. Closing it fully means not signing anyone in
    # until they confirm, which is a product decision, not a code one.
    if author_id == "email_taken":
        reset = secrets.token_urlsafe(32)
        if await db.create_password_reset(email, _hash_reset_token(reset)):
            link = f"{PUBLIC_URL}/reset.html?token={reset}"
            await asyncio.to_thread(mail.send_already_registered, email, link,
                                    i18n.request_lang(request))
        return {"ok": True, "check_email": True}

    await antiabuse.record(author_id, ip, "register")
    await _send_verification(author_id, email, i18n.request_lang(request))
    # Сессия НЕ выдаётся: регистрация считается завершённой только после того,
    # как человек доказал адрес (Alex, 2026-08-14). Иначе аккаунт с чужой или
    # выдуманной почтой полноценно живёт, а восстановить его потом нечем.
    # check_email is the same flag the taken-address branch returns, so the
    # client can show one identical screen for both.
    return {"ok": True, "check_email": True, "email_verified": False,
            "username": username}


@app.post("/api/auth/login")
async def login(body: LoginIn, response: Response, request: Request):
    _login_throttle(request, "login")
    a = await db.get_author_by_username(body.username.strip().lower())
    if not a or not a.get("password_hash") or \
            not auth.verify_password(body.password, a["password_hash"]):
        raise HTTPException(401, "неверный логин или пароль")
    # Пароль верный, но адрес не доказан — это не «неверный логин», и говорить
    # так значило бы отправить человека искать несуществующую ошибку. Отдельный
    # код 403, чтобы клиент показал кнопку «выслать письмо ещё раз».
    if not a.get("email_verified"):
        raise HTTPException(
            403, "адрес не подтверждён — откройте ссылку из письма")
    token = auth.new_token()
    await db.create_session(token, a["id"], SESSION_DAYS)
    _set_session(response, token)
    return {k: v for k, v in a.items() if k != "password_hash"}


class ForgotIn(BaseModel):
    email: str


class ResetIn(BaseModel):
    token: str
    password: str


def _hash_reset_token(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


@app.post("/api/auth/forgot")
async def forgot_password(body: ForgotIn, request: Request):
    """Start recovery. Always answers the same, whether or not the address is
    registered — otherwise this endpoint becomes a way to test which emails
    have accounts here."""
    _login_throttle(request, "forgot")
    email = (body.email or "").strip().lower()
    same_answer = {"ok": True,
                   "detail": i18n.tr(i18n.request_lang(request),
                                     "если аккаунт с такой почтой есть, ссылка отправлена")}
    if not EMAIL_RE.fullmatch(email):
        return same_answer

    token = secrets.token_urlsafe(32)
    author_id = await db.create_password_reset(email, _hash_reset_token(token))
    if author_id is None:
        return same_answer

    link = f"{PUBLIC_URL}/reset.html?token={token}"
    # Blocking urllib inside a thread, like every other outbound call here, so
    # the single worker keeps serving while the provider answers.
    if not await asyncio.to_thread(mail.send_password_reset, email, link,
                                   i18n.request_lang(request)):
        # Раньше ссылка с токеном и адрес шли в журнал, чтобы Alex передал их
        # руками. Убрано 07.11.2026: токен в журнале — это вход в чужой аккаунт,
        # а адрес раскрывает псевдоним. Человек может запросить сброс снова.
        log.warning("PASSWORD RESET letter not sent for author %s", author_id)
    return same_answer


@app.post("/api/auth/reset")
async def reset_password(body: ResetIn, request: Request):
    _login_throttle(request, "reset")
    if len(body.password) < 8:
        raise HTTPException(400, "пароль: минимум 8 символов")
    if not await db.redeem_password_reset(_hash_reset_token(body.token.strip()),
                                          auth.hash_password(body.password)):
        raise HTTPException(400, "ссылка недействительна или уже использована")
    return {"ok": True}


class VerifyIn(BaseModel):
    token: str


@app.post("/api/auth/verify")
async def verify_email(body: VerifyIn, request: Request):
    """Spend a confirmation token. Idempotent from the person's point of view:
    a second click on the same link says the address is already confirmed
    rather than showing a failure."""
    _login_throttle(request, "verify")
    author_id = await db.redeem_email_verification(
        _hash_reset_token(body.token.strip()))
    if author_id is None:
        raise HTTPException(400, "ссылка недействительна или уже использована")
    return {"ok": True}


# ----------------------------------------------------- управление аккаунтом
# Кабинет обязан уметь то, ради чего у аккаунта вообще есть почта: сменить
# пароль и сменить адрес. Без этого человек, потерявший доступ к ящику, теряет
# и аккаунт, а сменить утёкший пароль может только через «забыли пароль».
class PasswordChangeIn(BaseModel):
    current: str
    password: str


class NameChangeIn(BaseModel):
    name: str


class EmailChangeIn(BaseModel):
    email: str
    password: str                        # подтверждение личности, не формальность


def _mask_email(email: str | None) -> str | None:
    """Показать почту, не показав её целиком: «mar***va@example.com».

    Кабинет открывают при людях и на скриншотах, а адрес — то немногое, что
    связывает аккаунт с человеком вне платформы.
    """
    if not email or "@" not in email:
        return None
    name, _, domain = email.partition("@")
    if len(name) <= 2:
        shown = name[:1] + "*"
    elif len(name) <= 5:
        shown = name[:1] + "*" * (len(name) - 2) + name[-1:]
    else:
        shown = name[:3] + "*" * 3 + name[-2:]
    return f"{shown}@{domain}"


@app.get("/api/account")
async def account_state(author=Depends(current_author)):
    """Состояние аккаунта для кабинета: адрес частично закрыт, статус
    подтверждения и есть ли ожидающая смена адреса."""
    pending = await db.pending_email_change(author["id"])
    return {
        "username": author["username"],
        "name": author.get("name"),
        "email_masked": _mask_email(author.get("email")),
        "email_verified": bool(author.get("email_verified")),
        "pending_email_masked": _mask_email(pending),
    }


@app.post("/api/account/name")
async def change_name_endpoint(body: NameChangeIn, request: Request,
                               author=Depends(current_author)):
    """Сменить отображаемое имя. Пароль тут не спрашиваем: имя видно всем и
    ничего не открывает, а лишний барьер только мешает поправить опечатку."""
    name = " ".join((body.name or "").split())
    if not name:
        raise HTTPException(400, "имя не может быть пустым")
    if len(name) > 64:
        raise HTTPException(400, "имя длиннее 64 символов")
    return {"ok": True, "name": await db.set_author_name(author["id"], name),
            "detail": i18n.tr(i18n.request_lang(request), "имя изменено")}


@app.post("/api/account/password")
async def change_password_endpoint(body: PasswordChangeIn, request: Request,
                                   author=Depends(current_author)):
    _login_throttle(request, "password-change")
    stored = await db.get_author_by_username(author["username"])
    if not stored or not auth.verify_password(body.current, stored["password_hash"]):
        raise HTTPException(403, "текущий пароль не подходит")
    if len(body.password) < 8:
        raise HTTPException(400, "пароль: минимум 8 символов")
    if body.password == body.current:
        raise HTTPException(400, "новый пароль совпадает с текущим")
    # текущая сессия остаётся живой, остальные закрываются
    await db.change_password(author["id"], auth.hash_password(body.password),
                             keep_token=request.cookies.get(SESSION_COOKIE))
    return {"ok": True, "detail": i18n.tr(i18n.request_lang(request),
                                          "пароль изменён, другие сессии закрыты")}


@app.post("/api/account/email")
async def change_email_endpoint(body: EmailChangeIn, request: Request,
                                author=Depends(current_author)):
    """Запросить смену адреса. Смена состоится ТОЛЬКО после перехода по ссылке
    из письма на новый адрес — иначе опечатка отрезала бы человека от аккаунта."""
    _login_throttle(request, "email-change")
    stored = await db.get_author_by_username(author["username"])
    if not stored or not auth.verify_password(body.password, stored["password_hash"]):
        raise HTTPException(403, "пароль не подходит")
    email = (body.email or "").strip().lower()
    if not EMAIL_RE.fullmatch(email):
        raise HTTPException(400, "это не похоже на адрес почты")
    if email == (author.get("email") or "").lower():
        raise HTTPException(400, "это и есть текущий адрес")
    if await db.email_taken_by_other(email, author["id"]):
        # Честно, а не «ссылка отправлена»: человек в своём кабинете и так
        # видит свой адрес, а молчание тут обернулось бы ожиданием письма,
        # которое никогда не придёт.
        raise HTTPException(409, "этот адрес уже занят другим аккаунтом")

    token = secrets.token_urlsafe(32)
    await db.create_email_verification(author["id"], email,
                                       _hash_reset_token(token))
    link = f"{PUBLIC_URL}/verify.html?token={token}"
    lang = i18n.request_lang(request)
    if not await asyncio.to_thread(mail.send_email_change, email, link, lang):
        log.warning("EMAIL CHANGE letter not sent for author %s", author["id"])
    # предупреждение на СТАРЫЙ адрес — единственный способ узнать об угоне вовремя
    old = author.get("email")
    if old:
        await asyncio.to_thread(mail.send_email_change_notice, old, email, lang)
    return {"ok": True,
            "detail": i18n.tr(i18n.request_lang(request),
                              "письмо ушло на новый адрес — смена произойдёт после перехода по ссылке")}


class BalanceRequestIn(BaseModel):
    note: str | None = None


@app.post("/api/balance/request")
async def request_balance(body: BalanceRequestIn, request: Request,
                          author=Depends(verified_author)):
    """Ask Alex for a starting balance.

    Behind verified_author on purpose: this button sends him a letter, and an
    unconfirmed address is exactly what a script would use to send a thousand.
    A second click is not an error — it answers with the existing request, so
    the UI can say "already asked" instead of showing a failure.
    """
    _login_throttle(request, "balance-request")
    note = (body.note or "").strip()[:2000]
    request_id = await db.create_balance_request(author["id"], note or None)
    if request_id is False:
        existing = await db.open_balance_request(author["id"])
        return {"ok": True, "already": True, "request": existing}

    if ADMIN_EMAIL:
        queue = await db.list_balance_requests()
        person = next((q for q in queue if q["author_id"] == author["id"]), None)
        if person:
            link = f"{PUBLIC_URL}/u/{author.get('username')}"
            if not await asyncio.to_thread(mail.send_balance_request,
                                           ADMIN_EMAIL, person, link):
                log.warning("BALANCE REQUEST from %s (letter not sent)",
                            author.get("username"))
    else:
        # No admin address configured: the request still exists in the table
        # and shows up in the queue, it just does not ring anywhere.
        log.warning("BALANCE REQUEST from %s — ADMIN_EMAIL unset, no letter",
                    author.get("username"))
    return {"ok": True, "request_id": request_id}


@app.get("/api/balance/request")
async def my_balance_request(author=Depends(current_author)):
    """What the button should say: ask, or waiting since when."""
    return {"open": await db.open_balance_request(author["id"]),
            "balance_usd": float(await db.budget_left(author["id"]) or 0),
            "email_verified": bool(author.get("email_verified"))}


class ResendIn(BaseModel):
    """Логин и пароль — для того, кто ещё НЕ может войти: до подтверждения
    адреса сессии у него нет, а письмо потерялось или ушло в спам."""
    username: str | None = None
    password: str | None = None


@app.post("/api/auth/verify/resend")
async def resend_verification(request: Request, body: ResendIn | None = None):
    """Выслать письмо с подтверждением ещё раз.

    Работает двумя путями: для вошедшего (по сессии) и для того, кто войти пока
    не может — по логину и паролю. Без второго пути человек с потерянным письмом
    оказывался заперт: войти нельзя, попросить письмо нельзя.

    Троттлинг как у остальных auth-эндпоинтов: адрес выбирает тот, кто
    регистрировался, и без ограничения это бесплатный способ слать письма кому
    угодно.
    """
    _login_throttle(request, "verify-resend")
    author = None
    token = request.cookies.get(SESSION_COOKIE)
    if token:
        author = await db.session_author(token)
    if author is None and body and body.username and body.password:
        a = await db.get_author_by_username(body.username.strip().lower())
        if a and a.get("password_hash") and \
                auth.verify_password(body.password, a["password_hash"]):
            author = a
    if author is None:
        raise HTTPException(401, "нужен вход или логин с паролем")
    if author.get("email_verified"):
        return {"ok": True, "already": True}
    email = (author.get("email") or "").strip().lower()
    if not EMAIL_RE.fullmatch(email):
        raise HTTPException(400, "на аккаунте нет адреса почты")
    await _send_verification(author["id"], email, i18n.request_lang(request))
    return {"ok": True}


@app.post("/api/account/terms")
async def accept_terms(author=Depends(current_author)):
    """Согласиться с текущей редакцией условий.

    Раньше согласие спрашивалось ровно один раз — при регистрации. Сами условия
    (п. 12) обещают показывать существенные изменения при входе, но показывать
    было нечем: сервер не знал, какую редакцию человек видел, а клиент не знал
    текущую. Теперь знают оба.
    """
    if not author:
        raise HTTPException(401, "нужен вход")
    await db.accept_terms(author["id"], TERMS_VERSION)
    return {"ok": True, "terms_version": TERMS_VERSION}


@app.post("/api/auth/logout")
async def logout(request: Request, response: Response):
    token = request.cookies.get(SESSION_COOKIE)
    if token:
        await db.delete_session(token)
    response.delete_cookie(SESSION_COOKIE, path="/")
    return {"ok": True}


@app.get("/api/me/profile")
async def my_profile(author=Depends(current_author)):
    """The participant's own cabinet: who they are, what they've contributed,
    what their work has cost. Own data only — there is no {id} variant, so one
    tester cannot read another's spend."""
    return {
        "author": {k: v for k, v in author.items() if k != "password_hash"},
        "account": await db.account_summary(author["id"]),
        "activity": await db.activity_summary(author["id"]),
    }


# ── Баллы за участие ────────────────────────────────────────────────────────
# Правила — app/points.py, журнал — db.points_*. Разбор лога запускается на
# чтении: баллы существуют, только чтобы их видеть, и догонять лог в горячем
# пути записи (где человек ждёт ответа ИИ) незачем.

_points_synced_at = 0.0


async def _points_catch_up():
    """Догнать лог событий, но не чаще раза в пару секунд.

    Рейтинг открыт без входа, и разбирать лог на каждый запрос значило бы
    отдать наружу блокировку `points_state FOR UPDATE`. Две секунды человек
    не замечает: после публикации дерево и так перерисовывается не мгновенно.
    """
    global _points_synced_at
    now = time.monotonic()
    if now - _points_synced_at < 2.0:
        return
    _points_synced_at = now
    await db.points_sync()


@app.get("/api/points/me")
async def my_points(request: Request):
    """Свой вклад: сумма, место среди тестеров, последние начисления, вехи.

    Гостю — {"anon": true} с 200, а не 401: бейдж вклада спрашивает это на
    каждой странице, и у каждого гостя консоль краснела ошибкой (QA М-16)."""
    author = await optional_author(request)
    if author is None:
        return {"anon": True}
    await _points_catch_up()
    out = await db.points_me(author["id"], hidden=HIDDEN_SECTIONS)
    i18n.tr_fields(i18n.request_lang(request), out.get("milestones"), "title", "hint")
    return out


@app.get("/api/points/top")
async def points_top(limit: int = 20):
    """Рейтинг участников. Открыт намеренно: он и нужен, чтобы его видели.

    Наружу идут имя, логин и сумма — ровно то, что и так публично в графе
    (/u/<login>). Ни адресов, ни трат, ни разбивки по действиям.
    """
    await _points_catch_up()
    return await db.points_top(max(1, min(limit, 100)))


@app.post("/api/dev/points/rebuild", dependencies=[Depends(admin_only)])
async def points_rebuild():
    """Пересобрать журнал баллов из лога событий после правки правил."""
    return {"awarded": await db.points_rebuild()}


@app.get("/api/auth/me")
async def me(request: Request):
    token = request.cookies.get(SESSION_COOKIE)
    if token:
        author = await db.session_author(token)   # author or None
        if author is not None:
            return {**author, "is_admin": is_admin_author(author)}
    return None


class AnchorIn(BaseModel):
    """Якорь ответа на УЧАСТОК текста цели: смещения + сохранённая цитата.
    Хеш версии считает сервер по актуальному тексту цели, клиент его не шлёт."""
    start: int
    end: int
    quote: str


class ConcedeIn(BaseModel):
    """Что признано: дословная цитата из узла-цели или ничего (признание
    без уточнения). Смещения и хеш сервер находит сам по тексту цели."""
    quote: str | None = None


class ValueIn(BaseModel):
    """Ценность довода: id из списка app/values.py и формулировка своими словами."""
    id: str
    phrase: str | None = None


class ArgumentIn(BaseModel):
    text: str
    connect_to: int | None = None         # optional: target node id (None = new branch / root)
    edge_type: str | None = "support"     # support / refute / qualify / restate / undercut / question
    kind: str | None = "argument"         # "question" marks a question node (a root can be one)
    title: str | None = None              # required when this opens a new topic (connect_to is None)
    # Ответ на фрагмент: якорь на участок текста цели (только с connect_to).
    # None = ответ на весь узел. undercut («не доказывает») без якоря не берётся.
    anchor: AnchorIn | None = None
    # Уступка: ответ признаёт часть узла, на который отвечает (только с
    # connect_to и не с «за» — «за» и так согласие). Отдельно от якоря: якорь
    # говорит, НА ЧТО отвечаем, уступка — что при этом признаём.
    concedes: ConcedeIn | None = None
    # на какую ценность опирается довод — предлагает разбор, автор видит
    value: ValueIn | None = None
    # Рубрика — только для новой темы (connect_to is None). Ответу внутри
    # ветки она не нужна: он наследует рубрику корня.
    domain: str | None = None
    sub: str | None = None
    geo: list[str] | None = None
    tags: list[str] | None = None


class EdgeIn(BaseModel):
    source_id: int
    target_id: int
    type: str


class AuthorIn(BaseModel):
    name: str
    color: str | None = None


# Статика отдаётся StaticFiles с ETag и Last-Modified, но БЕЗ Cache-Control —
# и браузер тогда кэширует эвристически, на своё усмотрение. 2026-08-25 это
# стоило часа: после деплоя прод отдавал новый tree.js, а в окне висел старый,
# и правка выглядела «не доехавшей». no-cache кэш не отключает — файл остаётся
# в браузере, но каждый раз перепроверяется: совпал ETag — пустой 304, не
# совпал — новый файл сразу, без «почисти кэш».
_REVALIDATE = (".html", ".js", ".css", ".json", ".svg")


@app.middleware("http")
async def spam_mode(request: Request, call_next):
    """Режим антиспама на время запроса (app/spam.py). GET — по переключателю
    смотрящего (кука; по умолчанию спам скрыт). Запись — всегда со скрытием:
    спам не должен кормить ИИ-ответы, поиск дублей и сводки, которые запись
    запускает. Автор своё видит всегда."""
    path = request.url.path
    if "." not in path.rsplit("/", 1)[-1]:       # статику не трогаем
        hide = request.method != "GET" or request.cookies.get(spam.COOKIE) != "show"
        viewer = None
        token = request.cookies.get(SESSION_COOKIE)
        if hide and token:
            try:
                a = await db.session_author(token)
                viewer = a["id"] if a else None
            except Exception:
                pass
        spam.mode.set((hide, viewer))
    return await call_next(request)


# ГРАФ ТОЛЬКО ДЛЯ ВОШЕДШИХ (Alex, 04.12.2026: «граф закрой от посетителей,
# которые не залогинились»). Закрыто всё, кроме перечисленного ниже: новый
# маршрут закрыт сам собой, и забыть про него нельзя. NOOSPHERE_MEMBERS_ONLY=0
# возвращает открытое чтение (так идут тесты, написанные до этого решения).
MEMBERS_ONLY = os.environ.get("NOOSPHERE_MEMBERS_ONLY", "1") != "0"

# без входа: проба хостинга, флаги стенда, сам вход, переводы. /api/dev/ стоит
# под своим ключом (X-Admin-Token) — сессии у админского скрипта нет.
_OPEN_PREFIXES = ("/api/auth/", "/api/dev/", "/i18n/")
_OPEN_PATHS = {"/healthz", "/api/config", "/verify.html", "/reset.html",
               "/tos.html", "/tos.en.html", "/robots.txt"}
_OPEN_ASSETS = (".js", ".css", ".png", ".ico", ".svg", ".webmanifest", ".woff2")


def _open_without_login(path: str) -> bool:
    if path in _OPEN_PATHS or path.startswith(_OPEN_PREFIXES):
        return True
    # оформление и скрипты: текстов участников в них нет. Только файлы из корня
    # static/ — «/api/что-то.js» под это правило не попадает
    return path.count("/") == 1 and path.endswith(_OPEN_ASSETS)


@app.middleware("http")
async def members_only(request: Request, call_next):
    path = request.scope["path"]
    if not MEMBERS_ONLY or _open_without_login(path):
        return await call_next(request)
    if await optional_author(request) is not None:
        return await call_next(request)
    if path.startswith("/api/"):
        src = "требуется вход"
        return JSONResponse({"detail": i18n.tr(i18n.request_lang(request), src),
                             "source": src}, status_code=401)
    if path in ("/", "/index.html"):
        # та же страница, но закрытая: на ней только окно входа. Метка ставится
        # здесь, а не скриптом, чтобы пустое дерево не мелькало.
        page = _index_html().replace("<body>", '<body class="locked">', 1)
        return HTMLResponse(page, headers={"cache-control": "no-store",
                                           "x-robots-tag": "noindex"})
    # ссылка на узел или раздел: сначала вход, потом ровно то место, куда шли
    back = path + ("?" + request.url.query if request.url.query else "")
    return RedirectResponse("/?login&next=" + quote(back, safe="/"), status_code=303,
                            headers={"cache-control": "no-store"})


# ВХОД С САЙТА noosphere.live: окно открывается там, где человек нажал кнопку,
# и в граф он попадает уже вошедшим. Чужим адресам и остальным маршрутам
# междоменный доступ не даётся.
SITE_ORIGINS = {o.strip() for o in os.environ.get(
    "NOOSPHERE_SITE_ORIGINS",
    "https://noosphere.live,https://www.noosphere.live").split(",") if o.strip()}
_SITE_PATHS = {"/api/config", "/api/auth/me", "/api/auth/login", "/api/auth/register",
               "/api/auth/forgot", "/api/auth/verify/resend"}


@app.middleware("http")
async def site_login(request: Request, call_next):
    if request.scope["path"] not in _SITE_PATHS:
        return await call_next(request)
    origin = request.headers.get("origin")
    ours = origin in SITE_ORIGINS
    if request.method == "OPTIONS" and ours:
        response = Response(status_code=204, headers={
            "Access-Control-Allow-Methods": "GET, POST",
            "Access-Control-Allow-Headers": "content-type, accept-language",
            "Access-Control-Max-Age": "600"})
    else:
        response = await call_next(request)
    if ours:
        response.headers["Access-Control-Allow-Origin"] = origin
        response.headers["Access-Control-Allow-Credentials"] = "true"
    response.headers["Vary"] = ", ".join(
        v for v in (response.headers.get("vary"), "Origin") if v)
    return response


@app.middleware("http")
async def revalidate_static(request: Request, call_next):
    response = await call_next(request)
    path = request.url.path
    if path == "/" or path.endswith(_REVALIDATE):
        # setdefault, а не присвоение: если маршрут сам решил, как его кэшировать
        # (или это API со своим заголовком), его выбор сильнее умолчания.
        response.headers.setdefault("cache-control", "no-cache")
    return response


# Второй слой против XSS (задание безопасности 05.10.2026): первый — экранирование
# при выводе на фронте (static/safe.js). Если оно что-то пропустит, браузер всё
# равно не исполнит внедрённый код: встроенных скриптов и обработчиков on…= на
# страницах нет, скрипты берутся только со своего адреса.
#  - Turnstile: скрипт и фрейм с challenges.cloudflare.com;
#  - стили: атрибуты style="…" и <style> на страницах — для стилей 'unsafe-inline'
#    терпим, для скриптов нельзя;
#  - шрифты Inter: Google Fonts (css) и gstatic (файлы).
# NOOSPHERE_CSP: enforce (по умолчанию) | report-only (только сообщает в
# консоль браузера, ничего не блокирует — для проверки новых страниц) | off.
_CSP = "; ".join([
    "default-src 'self'",
    "script-src 'self' https://challenges.cloudflare.com",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com",
    "img-src 'self' data:",
    "connect-src 'self'",
    "frame-src https://challenges.cloudflare.com",
    "object-src 'none'",
    "base-uri 'self'",
    "frame-ancestors 'none'",
])
_CSP_MODE = os.environ.get("NOOSPHERE_CSP", "enforce").strip().lower()


@app.middleware("http")
async def content_security_policy(request: Request, call_next):
    response = await call_next(request)
    if _CSP_MODE != "off" and response.headers.get(
            "content-type", "").startswith("text/html"):
        response.headers["Content-Security-Policy-Report-Only"
                         if _CSP_MODE == "report-only"
                         else "Content-Security-Policy"] = _CSP
    return response


@app.middleware("http")
async def meter_llm_usage(request: Request, call_next):
    """Bill every LLM call made while handling this request to its author.

    Middleware rather than per-endpoint code: it wraps the handler in the same
    task, so the contextvar set here is visible to poi.complete_messages deep
    inside, and the flush below runs after the handler has finished and all
    usage has accumulated — something a dependency cannot do.
    """
    sink = []
    poi.current_usage.set(sink)
    response = await call_next(request)

    if not sink:
        return response
    token = request.cookies.get(SESSION_COOKIE)
    author = await db.session_author(token) if token else None
    if author is None:
        # ПРАВИЛО (Alex, 2026-09-10): трат без автора не бывает. Модель зовёт
        # только вошедший и со своего баланса — все ИИ-маршруты стоят под
        # verified_author + llm_budget.
        #
        # Значит попасть сюда можно только багом: где-то появился путь к модели
        # мимо аккаунта. Раньше такая запись молча выбрасывалась — и именно
        # поэтому кластеризация на анонимном чтении расходовала общий ключ
        # незамеченной. Заводить строку без автора не будем (записать не на
        # кого, и правило это запрещает), но и молчать нельзя.
        log.error(
            "ВЫЗОВ МОДЕЛИ БЕЗ АВТОРА: %s %s, вызовов %d, входных токенов %d. "
            "Так быть не должно — значит появился путь к ИИ мимо аккаунта.",
            request.method, request.url.path, len(sink),
            sum(r.get("input_tokens", 0) for r in sink))
        return response
    await _flush_usage(author["id"], sink, request.url.path)
    return response


@app.get("/api/config")
async def config():
    """What the front-end needs to know about this instance. Only flags —
    never keys or tokens: this is unauthenticated."""
    # ai — есть ли общий ключ модели. Без него разбор, оценка и сбор позиций
    # честно недоступны, и интерфейс должен говорить об этом прямо (Р-2, А4).
    return {"dev_tools": DEV_TOOLS, "terms_version": TERMS_VERSION,
            "hidden": HIDDEN_SECTIONS, "ai": bool(os.environ.get("ANTHROPIC_API_KEY")),
            "captcha_sitekey": antiabuse.TURNSTILE_SITEKEY if antiabuse.captcha_enabled() else None}


@app.get("/api/stats")
async def public_stats():
    """Сколько людей здесь зарегистрировано и сколько онлайн прямо сейчас.

    Открыто намеренно: присутствие — часть того, что площадка показывает о
    себе, и прятать его за токеном значило бы врать умолчанием. Наружу идут
    только два числа: ни имён, ни адресов, ни времени входа конкретного
    человека (это уже /api/dev/stats под ADMIN_TOKEN).
    """
    return await db.stats_public()


@app.get("/api/graph")
async def get_graph():
    return await db.get_graph()


# Плоский граф (vault: decisions/2026-09-15-flat-graph): данные для картинки,
# раскладку считает страница. Открыто без входа, как и /api/graph.
@app.get("/api/graph/map")
async def graph_map():
    return graphview.map_view(await db.get_graph())


@app.get("/api/graph/topic/{root_id}")
async def graph_topic(root_id: int):
    graph = await db.get_graph()
    view = graphview.topic_view(graph, root_id)
    if view is None:
        # ссылка на узел внутри ветки — отдаём ветку его корня и фокус на нём
        # (QA М-10: раньше 404 «ветка строится от корня»)
        node = await db.get_node(root_id)
        home = node and node.get("topic_root_id")
        view = graphview.topic_view(graph, home) if home and home != root_id else None
        if view is None:
            raise HTTPException(404, "такого обсуждения нет")
        view["focus"] = root_id
    return view


@app.get("/api/topics")
async def get_topics():
    """Root discussions — the top-level folders of the tree UI."""
    return await db.list_topics()


@app.get("/api/workspace")
async def get_workspace(author=Depends(current_author)):
    """Рабочее дерево — личная подборка тем, а не каталог всего.

    При первом обращении подборка засеивается самыми живыми темами: пустое
    дерево на входе неотличимо от сломанного, человек не понимает, он чего-то
    не сделал или оно не работает.
    """
    await db.seed_workspace_once(author["id"])
    return await db.workspace_topics(author["id"])


@app.get("/api/workspace/ids")
async def get_workspace_ids(author=Depends(current_author)):
    """Что уже добавлено — карте нужно только это, чтобы нарисовать «+» или «✓»."""
    return {"ids": await db.workspace_ids(author["id"])}


@app.post("/api/workspace/{topic_root_id}")
async def add_to_workspace(topic_root_id: int, author=Depends(current_author)):
    node = await db.get_node(topic_root_id)
    if node is None:
        raise HTTPException(404, f"проблема {topic_root_id} не найдена")
    if node.get("topic_root_id") != topic_root_id:
        raise HTTPException(400, "в дерево кладётся проблема, а не узел внутри неё")
    await db.workspace_add(author["id"], topic_root_id)
    return {"ok": True, "topic": topic_root_id, "in_workspace": True}


@app.delete("/api/workspace/{topic_root_id}")
async def drop_from_workspace(topic_root_id: int, author=Depends(current_author)):
    await db.workspace_remove(author["id"], topic_root_id)
    return {"ok": True, "topic": topic_root_id, "in_workspace": False}


@app.get("/api/taxonomy")
async def get_taxonomy(request: Request):
    """Направления, подветви и география — один источник для карты и формы.

    Открыто без входа: это справочник, а не данные участников, и карта должна
    рисоваться до того, как человек залогинился.
    """
    # Здесь переводятся только названия направлений: у них стабильные id.
    # Подветви, части света, регионы, союзы и страны — сами значения фильтров
    # и полей (topic_facets.geo, info_facts.country), их сервер отдаёт как есть,
    # а переводит клиент при показе (__() по каталогу web).
    lang = i18n.request_lang(request)
    data = taxonomy.as_dict()
    if lang == i18n.config()["source"]:
        return data
    data = json.loads(json.dumps(data))          # не трогать общий словарь модуля
    i18n.tr_fields(lang, data.get("domains"), "name")
    return data


@app.get("/api/map/topics")
async def get_map_topics():
    """Темы с рубрикой и статистикой — то, из чего строится карта."""
    return await db.map_topics()


class FacetsIn(BaseModel):
    domain: str
    sub: str | None = None
    geo: list[str] | None = None
    tags: list[str] | None = None


@app.put("/api/topics/{topic_root_id}/facets")
async def put_topic_facets(topic_root_id: int, body: FacetsIn,
                           author=Depends(verified_author)):
    """Проставить или поменять рубрику темы.

    Правит любой участник, а не только автор: рубрика — это навигация, общая
    для всех, и одна чужая опечатка иначе заперла бы тему в неверной ветке.
    Правка попадает в event log, так что видно, кто менял.
    """
    node = await db.get_node(topic_root_id)
    if node is None:
        raise HTTPException(404, f"проблема {topic_root_id} не найдена")
    if node.get("topic_root_id") != topic_root_id:
        raise HTTPException(400, "рубрика ставится только корню обсуждения")
    try:
        dom, sub, geo, tags = taxonomy.validate(body.domain, body.sub,
                                                body.geo, body.tags)
    except ValueError as e:
        raise HTTPException(400, str(e))
    await db.set_topic_facets(topic_root_id, dom, sub,
                              sorted(taxonomy.geo_closure(geo)), tags,
                              author_id=author["id"], event="topic_recategorized")
    return {"ok": True, "topic": topic_root_id,
            "domain": dom, "sub": sub, "geo": geo, "tags": tags}


# ---------------------------------------------------------------- problems
OUTCOME_KINDS = {"success", "partial", "failure", "mixed", "unclear"}


class ProblemIn(BaseModel):
    causes: str | None = None            # причины и составные части
    gap: str | None = None               # чего не хватает / что не переносится
    scale_note: str | None = None        # где, сколько — своими словами (устар.)
    scale_url: str | None = None         # несущая внешняя ссылка на данные (устар.)
    scale_excerpt: str | None = None     # сохранённая выдержка (текст, не блоб)


class ScaleIn(BaseModel):
    region: str                          # где встречается
    figure: str                          # в каких объёмах — цифра словами автора
    source_url: str | None = None        # откуда цифра
    source_excerpt: str | None = None    # выдержка, переживающая линк-рот


class InterventionIn(BaseModel):
    what: str                            # что пробовали (вмешательство)
    actor: str | None = None             # кто
    geo: str | None = None               # где (метка географии)
    when_text: str | None = None         # когда (год/период, свободный текст)
    outcome: str | None = None           # что вышло
    outcome_kind: str = "unclear"        # success/partial/failure/mixed/unclear
    conditions: str | None = None        # от каких условий зависело
    source_url: str | None = None        # несущая внешняя ссылка
    source_excerpt: str | None = None    # сохранённая выдержка (текст, не блоб)


async def _problem_root_or_404(topic_root_id: int):
    """Проблема ставится только КОРНЮ обсуждения, и корень должен быть kind='problem'."""
    node = await db.get_node(topic_root_id)
    if node is None:
        raise HTTPException(404, f"проблема {topic_root_id} не найдена")
    if node.get("topic_root_id") != topic_root_id:
        raise HTTPException(400, "проблема — это корень обсуждения, не узел внутри")
    return node


@app.get("/api/problems/suggest")
async def problem_suggestions(title: str = "", limit: int = 5):
    """Похожие существующие проблемы — подсказка при создании, НЕ гейт и не слияние.

    Объявлен ДО /api/problems/{topic_root_id}, иначе 'suggest' попал бы в int-параметр.
    Открыт без входа: карта и форма создания рисуются до логина.
    """
    return await suggest_problems(title, limit=max(1, min(10, limit)))


@app.get("/api/problems/{topic_root_id}")
async def read_problem(topic_root_id: int):
    """Состояние проблемы: авторская рамка (причины, масштаб), сводка исходов и
    сам реестр вмешательств. Открыто без входа — это корпус для чтения."""
    node = await db.get_node(topic_root_id)
    if node is None:
        raise HTTPException(404, f"проблема {topic_root_id} не найдена")
    problem = await db.get_problem(topic_root_id)
    problem["interventions"] = await db.list_interventions(topic_root_id)
    problem["kind"] = node.get("kind")
    # связи с другими проблемами: причины (выше), следствия (ниже) и цепочка
    # вверх до известных корней — уровень не хранится, он читается отсюда
    problem["links"] = await db.problem_links_of(topic_root_id)
    problem["chain"] = await db.problem_chain(topic_root_id)
    return problem


class CauseIn(BaseModel):
    cause_id: int | None = None          # существующая проблема-причина (схождение)
    node_id: int | None = None           # при схождении: свой ответ в обсуждении следствия
    title: str | None = None             # новая проблема-причина: заголовок…
    text: str | None = None              # …и постановка (одна запись, без ответа под следствием)


@app.post("/api/problems/{effect_id}/causes")
async def post_cause(effect_id: int, body: CauseIn, author=Depends(verified_author)):
    """Заявить: «эту проблему порождает другая» (vault: 2026-09-11-problem-causal-links).

    ОДНА МЫСЛЬ — ОДИН УЗЕЛ. Новая причина заводится сразу корнем проблемы Б и
    связывается с А одной транзакцией; ответа под А не остаётся, обоснование
    связи — сама постановка Б (она и должна объяснять, почему Б порождает А).
    Раньше текст публиковался ответом под А и копировался в Б — одна запись
    висела в двух местах, и Alex это сразу увидел.

    Схождение к уже существующей причине (cause_id) — другое дело: у Б свой
    текст, а довод автора «А порождается Б» — это законный вклад в обсуждение
    А, не дубль. Он публикуется ответом под А, и связь ссылается на него
    (node_id, только свой и только в обсуждении следствия). Без node_id связь
    просто заявляется — автор записан, обоснование = постановка Б.
    Уровень отсюда выводится, а не задаётся.
    """
    effect = await _problem_root_or_404(effect_id)
    if effect.get("kind") != "problem":
        raise HTTPException(400, "причины и следствия — только у проблем")
    if body.cause_id is not None:
        if body.cause_id == effect_id:
            raise HTTPException(400, "проблема не может быть причиной самой себя")
        cause = await db.get_node(body.cause_id)
        if (cause is None or cause.get("kind") != "problem"
                or cause.get("topic_root_id") != body.cause_id):
            raise HTTPException(404, f"проблема {body.cause_id} не найдена")
        node_id = body.cause_id
        if body.node_id is not None:
            just = await db.get_node(body.node_id)
            if just is None:
                raise HTTPException(404, f"узел-обоснование {body.node_id} не найден")
            if just.get("author_id") != author["id"]:
                raise HTTPException(403, "связать может автор ответа-обоснования")
            homes = {t["topic_root_id"] for t in await db.node_topics_of(body.node_id)}
            if effect_id not in homes:
                raise HTTPException(400, "обоснование должно стоять в обсуждении следствия")
            node_id = body.node_id
        link = await db.add_problem_link(body.cause_id, effect_id,
                                         node_id=node_id, author_id=author["id"])
    else:
        title = (body.title or "").strip()
        text = (body.text or "").strip()
        if not title or not text:
            raise HTTPException(400, "новой проблеме-причине нужны заголовок и постановка "
                                     "(или cause_id существующей)")
        link = await db.open_cause_problem(effect_id, title, text, author_id=author["id"])
        _spawn(_embed_pending())
    link["cause"] = await db.get_node(link["cause_id"])
    return link


@app.put("/api/problems/{topic_root_id}")
async def put_problem(topic_root_id: int, body: ProblemIn,
                      author=Depends(verified_author)):
    """Проставить/поменять состояние проблемы. Правит любой участник, как и
    рубрику: постановка проблемы — общее навигационное благо, а правки видны в
    event log."""
    await _problem_root_or_404(topic_root_id)
    retrieved = datetime.now(timezone.utc) if body.scale_url else None
    await db.set_problem(topic_root_id, causes=body.causes, gap=body.gap,
                         scale_note=body.scale_note, scale_url=body.scale_url,
                         scale_excerpt=body.scale_excerpt,
                         scale_retrieved_at=retrieved, author_id=author["id"])
    return {"ok": True, **await db.get_problem(topic_root_id)}


@app.post("/api/problems/{topic_root_id}/scale")
async def post_scale(topic_root_id: int, body: ScaleIn,
                     author=Depends(verified_author)):
    """Строка масштаба: регион + цифра + источник. Одна проблема живёт в разных
    странах с разными числами, и каждое число несёт свою ссылку."""
    await _problem_root_or_404(topic_root_id)
    if not body.region.strip() or not body.figure.strip():
        raise HTTPException(400, "нужны и регион, и цифра")
    retrieved = datetime.now(timezone.utc) if body.source_url else None
    return await db.add_scale_row(
        topic_root_id, region=body.region.strip(), figure=body.figure.strip(),
        source_url=body.source_url, source_excerpt=body.source_excerpt,
        retrieved_at=retrieved, author_id=author["id"])


@app.delete("/api/scale/{row_id}")
async def delete_scale(row_id: int, author=Depends(verified_author)):
    """Снять строку масштаба. Цифру не правят — снимают и вносят заново, иначе
    число меняется под уже написанными доводами."""
    row = await db.delete_scale_row(row_id, author_id=author["id"])
    if row is None:
        raise HTTPException(404, f"строка масштаба {row_id} не найдена")
    return {"ok": True}


@app.post("/api/problems/{topic_root_id}/interventions")
async def post_intervention(topic_root_id: int, body: InterventionIn,
                            author=Depends(verified_author)):
    """Внести запись в накопитель решений. Запись факта, свободно, без гейта:
    провал регистрируется наравне с успехом."""
    await _problem_root_or_404(topic_root_id)
    if not body.what.strip():
        raise HTTPException(400, "нужно описать, что пробовали (поле what)")
    if body.outcome_kind not in OUTCOME_KINDS:
        raise HTTPException(400, f"outcome_kind ∈ {sorted(OUTCOME_KINDS)}")
    if body.geo and body.geo not in taxonomy.VALID_GEO:
        raise HTTPException(400, f"неизвестная география: {body.geo!r}")
    retrieved = datetime.now(timezone.utc) if body.source_url else None
    row = await db.add_intervention(
        topic_root_id, what=body.what.strip(), actor=body.actor,
        geo=body.geo, when_text=body.when_text, outcome=body.outcome,
        outcome_kind=body.outcome_kind, conditions=body.conditions,
        source_url=body.source_url, source_excerpt=body.source_excerpt,
        source_retrieved_at=retrieved, author_id=author["id"])
    return row


class AttributionIn(BaseModel):
    text: str                            # претензия «сработало благодаря X» / «переносимо на Y»


@app.get("/api/interventions/{intervention_id}")
async def read_intervention(intervention_id: int):
    """Запись реестра + атрибуции о ней. Запись — факт; атрибуции — оспоримые
    причинные утверждения, по которым идёт спор в графе. Открыто без входа."""
    iv = await db.get_intervention(intervention_id)
    if iv is None:
        raise HTTPException(404, f"запись реестра {intervention_id} не найдена")
    iv["attributions"] = await db.intervention_attributions(intervention_id)
    return iv


@app.post("/api/interventions/{intervention_id}/attribution",
          dependencies=[Depends(verified_author), Depends(llm_budget)])
async def post_attribution(intervention_id: int, body: AttributionIn,
                           author=Depends(verified_author)):
    """Заявить атрибуцию/переносимость по записи реестра — причинную претензию.

    Это НЕ правка факта: создаётся узел-аргумент kind='attribution' в теме
    проблемы, ссылающийся на запись. По нему затем бьют обычными рёбрами
    (возразить / «не доказывает» на участок) через /api/argument — атрибуция
    оспорима, в этом её природа.
    """
    iv = await db.get_intervention(intervention_id)
    if iv is None:
        raise HTTPException(404, f"запись реестра {intervention_id} не найдена")
    if not body.text.strip():
        raise HTTPException(400, "пустая атрибуция")
    node_id = await db.add_node(
        body.text.strip(), author_id=author["id"], kind="attribution",
        topic_root_id=iv["topic_root_id"], intervention_id=intervention_id)
    # оценивается как аргумент (претензия с истинностным значением), в фоне
    _spawn_billed(author, "фон:оценка (атрибуция)",
                  _score_later(node_id, body.text.strip(), "attribution"))
    _spawn(_embed_pending())
    node = await db.get_node(node_id)
    node["author"] = author["name"]
    node["author_color"] = author["color"]
    node["scoring"] = "pending"
    hub.publish({
        "type": "node_added",
        "node": {"id": node_id, "text": body.text.strip(), "poi_score": None,
                 "weight": 0.0, "author": author["name"],
                 "author_color": author["color"]},
        "intervention_id": intervention_id,
    })
    return node


# The tree UI's read contract (scaling draft, principle 3): the client asks for
# the NODE it looks at and a RANKED PAGE of children — never the whole graph.
# /api/graph stays only for the force-directed visualization mode.
@app.get("/api/nodes/{node_id}")
async def get_node(node_id: int, request: Request, author=Depends(optional_author)):
    node = await db.get_node_full(node_id)
    if node is None:
        raise HTTPException(404, f"node {node_id} not found")
    # under which problems this node appears (belonging edges) — the home first
    node["belongings"] = await db.node_topics_of(node_id)
    # replies anchored to SPANS of this node's text — the margin markers
    node["fragment_replies"] = await db.node_anchors(node_id)
    # авторские примечания: единственное, что можно добавить к зафиксированному
    node["addenda"] = await db.node_addenda(node_id)
    node["value_name"] = i18n.tr(i18n.request_lang(request), values_mod.name(node.get("value")))
    # одно название на всех экранах (vault: decisions/2026-09-15-one-label)
    node["label"] = graphview.node_label(
        node, is_root=node.get("topic_root_id") in (None, node_id))
    # кто признал часть этого довода — сближение видно на самом доводе
    node["conceded_by"] = await db.node_concessions(node_id)
    # выдержал ли довод спор — по ветке под ним, без модели (vault:
    # decisions/2026-09-15-dialectic-strength)
    node["dialectic"] = dialectic.verdict(await db.dialectic_rows(node_id), node_id)
    # своё ли это высказывание и можно ли его ещё снять — UI рисует по этому
    # кнопки и остаток времени; чужому читателю знать нечего
    if author and node.get("author_id") == author["id"]:
        node["removability"] = await db.node_removability(node_id, author["id"])
    return node


# ------------------------------------------------- снятие, отзыв, примечание
# Правки опубликованного текста НЕТ (vault: decisions/edit-delete-window):
# формулировка доводится до отправки, в диалоге с ИИ-компаньоном. Автору
# остаются три действия, и они про разное:
#   • СНЯТЬ — «я передумал это публиковать». Час, и только пока не ответили.
#   • ОТОЗВАТЬ — «больше не настаиваю». Всегда; текст и ответы остаются.
#   • ПРИМЕЧАНИЕ — «уточняю / здесь ошибся». Всегда; ничего не переписывает.
def _locked_403(e: db.Locked):
    """Причина отказа идёт человеку как есть: «нельзя» без «почему» бесполезно."""
    return HTTPException(403, str(e))


class RetractIn(BaseModel):
    note: str | None = None            # почему отзываю, одной строкой


class AddendumIn(BaseModel):
    text: str
    kind: str = "note"                   # 'note' | 'error_ack' («признаю ошибку»)


@app.delete("/api/nodes/{node_id}")
async def remove_node(node_id: int, author=Depends(verified_author)):
    try:
        await db.soft_delete_node(node_id, author["id"])
    except db.Locked as e:
        raise _locked_403(e)
    hub.publish({"type": "node_removed", "node_id": node_id})
    return {"ok": True, "node_id": node_id}


@app.post("/api/nodes/{node_id}/retract")
async def retract_node(node_id: int, body: RetractIn,
                       author=Depends(verified_author)):
    try:
        node = await db.retract_node(node_id, author["id"], body.note)
    except db.Locked as e:
        raise _locked_403(e)
    hub.publish({"type": "node_retracted", "node_id": node_id,
                 "note": node.get("retract_note")})
    return {"ok": True, "node_id": node_id,
            "retracted_at": node["retracted_at"].isoformat(),
            "retract_note": node.get("retract_note")}


@app.post("/api/nodes/{node_id}/addendum")
async def add_node_addendum(node_id: int, body: AddendumIn,
                            author=Depends(verified_author)):
    text = body.text.strip()
    if not text:
        raise HTTPException(400, "пустое примечание")
    if body.kind not in db.ADDENDUM_KINDS:
        raise HTTPException(400, f"kind: {' | '.join(db.ADDENDUM_KINDS)}")
    try:
        added = await db.add_addendum(node_id, author["id"], text, kind=body.kind)
    except db.Locked as e:
        raise _locked_403(e)
    hub.publish({"type": "node_addendum", "node_id": node_id})
    return added


@app.delete("/api/interventions/{intervention_id}")
async def remove_intervention(intervention_id: int,
                              author=Depends(verified_author)):
    try:
        await db.soft_delete_intervention(intervention_id, author["id"])
    except db.Locked as e:
        raise _locked_403(e)
    return {"ok": True, "intervention_id": intervention_id}


@app.post("/api/interventions/{intervention_id}/retract")
async def retract_intervention(intervention_id: int, body: RetractIn,
                               author=Depends(verified_author)):
    try:
        row = await db.retract_intervention(intervention_id, author["id"], body.note)
    except db.Locked as e:
        raise _locked_403(e)
    return {"ok": True, **row}


@app.post("/api/nodes/{node_id}/belong/{topic_root_id}")
async def belong_node(node_id: int, topic_root_id: int,
                      author=Depends(verified_author)):
    """Положить существующий узел под ещё одну проблему — многодомность без копии.

    Ребро несёт автора (кто положил) и время. Класть можно чужой довод под свою
    проблему: «этот аргумент из X бьёт и по Y». Домашняя тема узла не трогается.
    """
    node = await db.get_node(node_id)
    if node is None:
        raise HTTPException(404, f"node {node_id} not found")
    target = await db.get_node(topic_root_id)
    if target is None:
        raise HTTPException(404, f"проблема {topic_root_id} не найдена")
    if target.get("topic_root_id") != topic_root_id:
        raise HTTPException(400, "узел кладётся под КОРЕНЬ проблемы, не под узел внутри")
    created = await db.add_belonging(node_id, topic_root_id, author_id=author["id"])
    return {"ok": True, "node_id": node_id, "topic_root_id": topic_root_id,
            "created": created, "belongings": await db.node_topics_of(node_id)}


@app.delete("/api/nodes/{node_id}/belong/{topic_root_id}")
async def unbelong_node(node_id: int, topic_root_id: int,
                        author=Depends(verified_author)):
    """Снять дополнительную принадлежность. Домашнюю снять нельзя.

    Снять может тот, кто положил, или администратор (аудит 07.11.2026, A4):
    раньше это мог любой вошедший, а автор довода, сняв чужую привязку,
    заново открывал себе окно правки, которое она закрыла."""
    removed = await db.remove_belonging(node_id, topic_root_id, author["id"],
                                        admin=is_admin_author(author))
    if removed == "forbidden":
        raise HTTPException(403, "снять привязку может тот, кто её поставил, или администратор")
    if not removed:
        raise HTTPException(400, "нельзя снять домашнюю принадлежность или её нет")
    return {"ok": True, "node_id": node_id, "topic_root_id": topic_root_id,
            "belongings": await db.node_topics_of(node_id)}


@app.get("/api/topics/{topic_root_id}/nodes")
async def topic_corpus(topic_root_id: int):
    """Корпус проблемы через принадлежность-рёбра — включая многодомные узлы,
    принесённые из других проблем. Открыто без входа: это корпус для чтения."""
    if await db.get_node(topic_root_id) is None:
        raise HTTPException(404, f"проблема {topic_root_id} не найдена")
    return await db.topic_nodes(topic_root_id)


@app.get("/api/topics/{topic_root_id}/board")
async def topic_board(topic_root_id: int):
    """Доска обсуждения: предложения и вопросы отдельными списками.

    Оба вида уже жили в графе, но увидеть их можно было только развернув нужную
    ветку дерева. Накопитель на странице проблемы — про то, что УЖЕ пробовали
    (факты с исходом); предложение — про то, что ещё только предлагают, и
    отдельного места у него не было. Открыто без входа, как и корпус.

    Отдаётся для ЛЮБОГО корня, не только для проблемы: под вопросом и под
    предложением тоже пишут предложения и вопросы.
    """
    node = await db.get_node(topic_root_id)
    if node is None:
        raise HTTPException(404, f"обсуждение {topic_root_id} не найдено")
    if node.get("topic_root_id") != topic_root_id:
        raise HTTPException(400, "доска собирается для корня обсуждения")
    return await db.topic_board(topic_root_id)


# векторы формулировок ценностей: считаются локальной моделью один раз на текст
_PHRASE_VECTORS: dict[str, list] = {}
_PHRASE_VECTORS_MAX = 5000


@app.get("/api/values/overview")
async def values_overview(request: Request):
    """Страница «Ценности» (vault: decisions/2026-09-15-value-candidates): живой
    список с числом доводов и людей на каждом пункте и кандидаты в новые
    ценности — похожие формулировки без дома в списке, набранные разными людьми
    в разных обсуждениях. Без имён. Модель выключена или не загрузилась —
    кандидатов нет, и страница говорит об этом прямо (embed: false)."""
    items = await db.value_marks()
    counts = value_candidates.value_counts(items)
    listing = [{**v, **counts.get(v["id"], {"nodes": 0, "people": 0})}
               for v in values_mod.as_list()]
    phrases = sorted({it["phrase"] for it in items if it.get("phrase")})
    embed_on = embed_mod.ENABLED
    cands = []
    if embed_on and phrases:
        missing = [p for p in phrases if p not in _PHRASE_VECTORS]
        if missing:
            if len(_PHRASE_VECTORS) + len(missing) > _PHRASE_VECTORS_MAX:
                _PHRASE_VECTORS.clear()
                missing = phrases
            vecs = await embed_mod.embed(missing)
            if len(vecs) == len(missing):
                _PHRASE_VECTORS.update(zip(missing, vecs))
        if all(p in _PHRASE_VECTORS for p in phrases):
            vectors = {it["node_id"]: _PHRASE_VECTORS[it["phrase"]]
                       for it in items if it.get("phrase")}
            cands = value_candidates.candidates(items, vectors)
        else:
            embed_on = False
    lang = i18n.request_lang(request)
    for c in cands:
        c["values"] = [{"id": k, "name": i18n.tr(lang, values_mod.name(k)), "count": n}
                       for k, n in c["values"].items()]
    i18n.tr_fields(lang, listing, "name", "meaning")
    return {"version": values_mod.VERSION, "values": listing, "candidates": cands,
            "embed": embed_on,
            "thresholds": {"min_people": value_candidates.MIN_PEOPLE,
                           "min_topics": value_candidates.MIN_TOPICS}}


@app.get("/api/values")
async def get_values(request: Request):
    """Живой список ценностей (vault: decisions/2026-09-15-values) — для форм."""
    return {"version": values_mod.VERSION,
            "values": i18n.tr_fields(i18n.request_lang(request), values_mod.as_list(),
                                     "name", "meaning")}


class NodeValueIn(BaseModel):
    id: str | None = None                 # None — снять метку


@app.put("/api/nodes/{node_id}/value")
async def put_node_value(node_id: int, body: NodeValueIn, author=Depends(verified_author)):
    """Автор меняет или снимает ценность своего довода. Текст неизменен, а это
    метка: её предлагает ИИ, и автор должен иметь возможность не согласиться и
    после публикации. Формулировка ИИ относилась к прежней ценности — при смене
    на другую она снимается."""
    node = await db.get_node_full(node_id)
    if node is None:
        raise HTTPException(404, f"node {node_id} not found")
    if node.get("author_id") != author["id"]:
        raise HTTPException(403, "ценность довода меняет только его автор")
    if node.get("kind") == "problem":
        raise HTTPException(400, "у постановки проблемы ценности нет")
    vid = None
    if body.id:
        vid = values_mod.clean(body.id)
        if vid is None:
            raise HTTPException(400, "такой ценности нет в списке")
    phrase = node.get("value_phrase") if vid and vid == node.get("value") else None
    await db.set_node_value(node_id, vid, phrase, values_mod.VERSION if vid else None,
                            author_id=author["id"])
    return {"ok": True, "value": vid, "value_name": values_mod.name(vid),
            "value_phrase": phrase}


@app.get("/api/nodes/{node_id}/children")
async def get_children(node_id: int, limit: int = 20, offset: int = 0):
    if await db.get_node(node_id) is None:
        raise HTTPException(404, f"node {node_id} not found")
    limit = max(1, min(100, limit))
    offset = max(0, offset)
    page = await db.get_children(node_id, limit, offset)
    # название — то же, что в графе и в заголовке панели; сырой разбор оценки
    # строке дерева не нужен, в панели он приходит отдельно
    for c in page["children"]:
        c["label"] = graphview.node_label(c)
        c.pop("poi_breakdown", None)
    return page


def _concession_span(parent_text, quote):
    """Участок уступки в тексте цели: {anchor_*} для add_concession, либо None,
    если цитаты там нет. Пустая цитата — признание без уточнения, что именно.
    Пробелы сравниваются мягко: модель и копирование из браузера схлопывают
    переносы строк, а участок всё равно должен указывать в настоящий текст."""
    t = parent_text or ""
    q = " ".join((quote or "").split())
    if not q:
        return {"anchor_hash": None, "anchor_start": None,
                "anchor_end": None, "anchor_quote": None}
    start = t.find(q)
    if start < 0:
        m = re.search(r"\s+".join(re.escape(w) for w in q.split(" ")), t)
        if m is None:
            return None
        start, end = m.start(), m.end()
    else:
        end = start + len(q)
    return {"anchor_hash": db.text_hash(t), "anchor_start": start,
            "anchor_end": end, "anchor_quote": t[start:end]}


@app.post("/api/argument", dependencies=[Depends(verified_author)])
async def add_argument(arg: ArgumentIn, author=Depends(verified_author)):
    if not arg.text.strip():
        raise HTTPException(400, "argument text is empty")
    # Обычному участнику публикация стоит вызова модели (оценка текста), поэтому
    # бюджет проверяется до записи. Служебный аккаунт публикует БЕЗ оценки —
    # значит и платить ему нечем и не за что, гейт для него не применяется.
    if not author.get("is_service"):
        await spend_llm(author)

    # 0. resolve the discussion this argument joins (None = it opens a new topic)
    root_id = None
    title = None
    parent_text = None
    if arg.connect_to is not None:
        parent = await db.get_node(arg.connect_to)
        if parent is None:
            raise HTTPException(404, f"connect_to node {arg.connect_to} not found")
        root_id = parent.get("topic_root_id") or await db.topic_root_of(arg.connect_to)
        parent_text = parent["text"]
    else:
        # a new topic root needs a short title distinct from the body text
        title = (arg.title or "").strip()
        if not title:
            raise HTTPException(400, "title is required to open a new topic")
        # Рубрика проверяется ДО создания узла: тема, созданная и тут же
        # оставшаяся без рубрики из-за отказа валидации, потерялась бы на
        # карте — видимая в дереве, но не находимая ни одним фильтром.
        if arg.domain:
            try:
                facets = taxonomy.validate(arg.domain, arg.sub, arg.geo, arg.tags)
            except ValueError as e:
                raise HTTPException(400, str(e))
        else:
            facets = None

    # questions, proposals and explorations are first-class contributions
    # anywhere — as a reply (edge_type) or as a topic root (kind, no edge)
    _SPECIAL = {"question", "proposal", "exploration"}
    # 'problem' is a ROOT-ONLY kind: a discussion that carries STATE (postановка,
    # причины, реестр попыток, спор, решения), never a reply edge type. Only a
    # new topic (connect_to is None) may open as a problem.
    if arg.connect_to is None and arg.kind == "problem":
        kind = "problem"
    else:
        kind = (arg.kind if arg.kind in _SPECIAL
                else arg.edge_type if arg.edge_type in _SPECIAL else "argument")

    # ответ на фрагмент: тип ребра и валидация якоря ДО создания узла (как с
    # рубрикой — не плодим узел, который тут же отклонён валидацией).
    edge_type = None
    anchor_hash = anchor_start = anchor_end = anchor_quote = None
    if arg.connect_to is not None:
        edge_type = kind if kind in _SPECIAL else (arg.edge_type or "support")
        if arg.anchor is not None:
            t = parent_text or ""
            a = arg.anchor
            if not (0 <= a.start < a.end <= len(t)):
                raise HTTPException(400, "смещения якоря вне текста цели")
            if t[a.start:a.end] != a.quote:
                raise HTTPException(400, "цитата якоря не совпадает с текстом по смещениям")
            anchor_start, anchor_end, anchor_quote = a.start, a.end, a.quote
            anchor_hash = db.text_hash(t)
        # «не доказывает» (undercut) целится в конкретное предложение — без
        # якоря это обычное «против»: спор с выводом, а не с его опорой
        if edge_type == "undercut" and anchor_hash is None:
            raise HTTPException(
                400, "«не доказывает» целится в участок — нужен якорь")

    # уступка — тоже до создания узла: цитата должна стоять в тексте цели
    concession = None
    if arg.concedes is not None:
        if arg.connect_to is None:
            raise HTTPException(400, "уступка бывает только у ответа")
        if edge_type == "support":
            raise HTTPException(400, "«за» и так согласие — уступка не нужна")
        concession = _concession_span(parent_text, arg.concedes.quote)
        if concession is None:
            raise HTTPException(400, "признанной цитаты нет в тексте, на который отвечаешь")

    # ценность — только из списка; у постановки проблемы её нет (как и схемы)
    value = None
    if arg.value is not None and kind != "problem":
        vid = values_mod.clean(arg.value.id)
        if vid is None:
            raise HTTPException(400, "такой ценности нет в списке")
        value = (vid, values_mod.clean_phrase(arg.value.phrase) or None)

    # 1. persist the node RIGHT AWAY, unscored (poi_score = NULL)
    node_id = await db.add_node(arg.text, author_id=author["id"], kind=kind,
                                topic_root_id=root_id, title=title)

    # 1a. вектор нового узла — чтобы следующий черновик о том же (на любом
    #     языке, в любом обсуждении) увидел его; в фоне, без модели — молча
    _spawn(_embed_pending())

    # 1b. рубрика новой темы — сразу после узла, тем же запросом-цепочкой
    if arg.connect_to is None and facets:
        dom, sub, geo, tags = facets
        await db.set_topic_facets(node_id, dom, sub,
                                  sorted(taxonomy.geo_closure(geo)), tags)

    # 1c. участие само кладёт тему в рабочее дерево. Убирать приходится
    # осознанно, добавляется по факту участия — иначе человек написал ответ и
    # потерял ветку, потому что забыл подписаться.
    await db.workspace_add(author["id"], root_id or node_id)

    # 1d. ценность довода — метка рядом с узлом, с версией списка
    if value is not None:
        await db.set_node_value(node_id, value[0], value[1], values_mod.VERSION,
                                author_id=author["id"])

    # 2. optional typed edge to an existing node (None = a new root branch).
    #    edge_type + anchor were resolved and validated above.
    edge = None
    if arg.connect_to is not None:
        await db.add_edge(node_id, arg.connect_to, edge_type,
                          anchor_hash=anchor_hash, anchor_start=anchor_start,
                          anchor_end=anchor_end, anchor_quote=anchor_quote)
        edge = {
            "source_id": node_id,
            "target_id": arg.connect_to,
            "type": edge_type,
            "anchor_start": anchor_start,
            "anchor_end": anchor_end,
            "anchor_quote": anchor_quote,
        }
        if concession is not None:
            await db.add_concession(node_id, arg.connect_to, author_id=author["id"],
                                    **concession)
            edge["concedes"] = True
            edge["concede_quote"] = concession["anchor_quote"]

    # 3. scoring AND pool assignment happen in the background
    # (questions get the QUESTION rubric and never join position pools;
    #  a problem root is a framing with STATE, not a claim judged for weight —
    #  it stays unscored, its "state" is the registry summary, not a PoI)
    # Служебный текст не оценивается и не сводится в позиции: PoI поднимает
    # проработанные доводы ЛЮДЕЙ, а машинный текст, оценённый машиной, стоял бы
    # в том же рейтинге выше — писавший знает рубрику изнутри.
    if not author.get("is_service"):
        if kind != "problem":
            _spawn_billed(author, "фон:оценка",
                          _score_later(node_id, arg.text, kind, parent_text))
        else:
            # постановка проблемы не оценивается, но спамом быть может
            _spawn(_spam_billed(node_id))
        if kind == "argument":
            _spawn_billed(author, "фон:позиция",
                          _assign_position_later(node_id, arg.text))

    node = await db.get_node(node_id)
    node["weight"] = 0.0                       # unscored contributes zero weight
    node["author"] = author["name"]
    node["author_color"] = author["color"]
    node["scoring"] = "off" if author.get("is_service") else "pending"

    # 4. broadcast so live front-ends can materialize the node + fire a pulse
    hub.publish({
        "type": "node_added",
        "node": {
            "id": node_id,
            "text": arg.text,
            "poi_score": None,
            "weight": 0.0,
            "author": node["author"],
            "author_color": node["author_color"],
        },
        "edge": edge,
    })
    return node


@app.post("/api/edge", dependencies=[Depends(dev_only)])
async def add_edge(edge: EdgeIn):
    for nid in (edge.source_id, edge.target_id):
        if await db.get_node(nid) is None:
            raise HTTPException(404, f"node {nid} not found")
    try:
        edge_id = await db.add_edge(edge.source_id, edge.target_id, edge.type)
    except ValueError as e:
        raise HTTPException(400, str(e))
    hub.publish({
        "type": "edge_added",
        "edge": {
            "source_id": edge.source_id,
            "target_id": edge.target_id,
            "type": edge.type,
        },
    })
    return {"id": edge_id, **edge.model_dump()}


@app.get("/api/weights")
async def get_weights():
    return voteweight.compute_graph_weights(await db.get_graph())


# ---------------------------------------------------------------- authors
@app.get("/api/authors")
async def get_authors():
    return await db.list_authors()


@app.get("/api/authors/{author_id}/votes")
async def get_author_votes(author_id: int):
    """Публичная история голосований аккаунта — материал транзакционной репутации.
    Открыто без входа: судить о том, как и за что голосует аккаунт, должны мочь все.
    Система репутацию не считает, только показывает след."""
    a = await db.get_author(author_id)
    if a is None:
        raise HTTPException(404, f"аккаунт {author_id} не найден")
    return {"author": {k: a.get(k) for k in ("id", "name", "color", "username")},
            "votes": await db.author_votes(author_id)}


@app.get("/api/authors/{author_id}/activity")
async def get_author_activity(author_id: int):
    """Публичная текстовая активность аккаунта — что писал и в каких обсуждениях,
    какие темы/проблемы создавал. Материал транзакционной репутации."""
    a = await db.get_author(author_id)
    if a is None:
        raise HTTPException(404, f"аккаунт {author_id} не найден")
    return {"author": {k: a.get(k) for k in ("id", "name", "color", "username")},
            "activity": await db.author_activity(author_id)}


@app.get("/api/u/{username}")
async def public_profile(username: str, request: Request):
    """An account's public page, at a permanent address built from its name.

    Two views of one account exist and this is the narrow one. The owner's
    cabinet (/api/profile) adds money, address and spend; this shows only what
    the person has done in front of everyone — texts, votes, PoI. Anything
    private must be absent here rather than merely hidden by the client.

    `is_me` lets the page offer "this is you, open your cabinet" without a
    second request, and is the only thing that depends on who is asking.
    """
    a = await db.public_author_by_username(username.strip())
    if a is None:
        raise HTTPException(404, "нет такого участника")

    is_me = False
    token = request.cookies.get(SESSION_COOKIE)
    if token:
        viewer = await db.session_author(token)
        is_me = bool(viewer and viewer["id"] == a["id"])

    return {
        "author": a,
        "is_me": is_me,
        "summary": await db.activity_summary(a["id"]),
        "activity": await db.author_activity(a["id"]),
        "votes": await db.author_votes(a["id"]),
    }


@app.post("/api/authors", dependencies=[Depends(dev_only)])
async def create_author(author: AuthorIn):
    if not author.name.strip():
        raise HTTPException(400, "author name is empty")
    author_id = await db.add_author(author.name.strip(), author.color)
    return await db.get_author(author_id)


class TopicPoiIn(BaseModel):
    poi: float                           # 0..100


class ReactionIn(BaseModel):
    node_id: int
    stance: str                          # 'agree' | 'disagree'
    # необязательное «почему передумал» — учитывается только при смене стороны
    why: str | None = None


WHY_MAX = 280


# Ten PoI buckets (0–10, 11–20, …, 91–100) plus a "no data" slot.
BUCKET_LABELS = ["0–10"] + [f"{b*10+1}–{b*10+10}" for b in range(1, 10)]


def _bucket_index(poi):
    if poi is None:
        return None
    if poi <= 10:
        return 0
    import math
    return min(9, math.ceil(poi / 10) - 1)


def _bucket_support(pois):
    """List of PoI values -> count, PoI-weighted sum, and a 10-bucket histogram."""
    buckets = [0] * 10
    no_data = 0
    weight = 0.0
    for p in pois:
        bi = _bucket_index(p)
        if bi is None:
            no_data += 1
        else:
            buckets[bi] += 1
            weight += p
    scored = len(pois) - no_data
    return {
        "count": len(pois),
        "weight": round(weight, 1),
        # avg over SCORED supporters only — poi-as-lens: this reads the group,
        # it is NOT a vote weight (the sum would smuggle "more heads = more power"
        # back in). None when nobody here has a computed PoI yet.
        "avg": round(weight / scored, 1) if scored else None,
        "buckets": [{"label": BUCKET_LABELS[i], "count": buckets[i]} for i in range(10)],
        "no_data": no_data,
    }


def _aggregate_reactions(rows):
    """Turn raw reaction rows into per-stance counts, PoI-weighted sums, and a
    histogram of reactors across PoI buckets (the thing shown on node open)."""
    out = {}
    for stance in ("agree", "disagree"):
        items = [r for r in rows if r["stance"] == stance]
        buckets = [0] * 10
        no_data = 0
        weight = 0.0
        for r in items:
            bi = _bucket_index(r["poi"])
            if bi is None:
                no_data += 1
            else:
                buckets[bi] += 1
                weight += r["poi"]
        scored = len(items) - no_data
        out[stance] = {
            "count": len(items),
            "weight": round(weight, 1),          # sum of reactors' topic-PoI
            # avg over SCORED reactors only — poi-as-lens: reads the group, it is
            # NOT a vote weight. None when none of them has a computed PoI yet.
            "avg": round(weight / scored, 1) if scored else None,
            "buckets": [{"label": BUCKET_LABELS[i], "count": buckets[i]} for i in range(10)],
            "no_data": no_data,
            "reactors": [{"name": r["name"], "poi": r["poi"], "color": r["color"]} for r in items],
        }
    # kept for replayability of the event log, but the UI no longer shows a
    # PoI-weighted sum — a reaction is one head, not PoI-weighted (poi-as-lens).
    out["net_weight"] = round(out["agree"]["weight"] - out["disagree"]["weight"], 1)
    return out


# Эндпоинты /api/topic_poi (линза «PoI в теме») и PATCH prior удалены 2026-07-22:
# накопительного per-topic PoI больше нет. PoI считает только ИИ-судья при
# голосовании; репутацию люди строят по истории голосований (GET .../votes).


# ---------------------------------------------------------------- reactions
@app.post("/api/reactions")
async def post_reaction(r: ReactionIn, author=Depends(verified_author)):
    if r.stance not in ("agree", "disagree"):
        raise HTTPException(400, "stance must be 'agree' or 'disagree'")
    node = await db.get_node(r.node_id)
    if node is None:
        raise HTTPException(404, f"node {r.node_id} not found")
    # Реакция — сигнал «согласен/не согласен», одна голова. PoI автора она больше
    # не двигает (накопительный слой отключён 2026-07-22): вес реактора не
    # замораживается и не пересчитывает ничей PoI.
    why = " ".join((r.why or "").split())[:WHY_MAX] or None
    prev = await db.set_reaction(author["id"], r.node_id, r.stance,
                                 reactor_weight=None, why=why)
    return {"ok": True, "prev": prev,
            "changed": prev is not None and prev != r.stance}


def _alignment_items(keys, labels):
    return [{"item": k, "kind": "node" if k.startswith("n:") else "position",
             "id": int(k.split(":", 1)[1]), "label": labels.get(k) or ""} for k in keys]


@app.get("/api/topics/{root_id}/alignment")
async def topic_alignment(root_id: int, author=Depends(optional_author)):
    """Размежевание обсуждения (vault: decisions/2026-09-15-alignment-view).

    Всем — без имён и без id людей: сколько человек с отметками, какие группы
    (только размеры, от трёх человек) и по каким доводам они расходятся. Самому
    вошедшему — поле `me`: с кем совпадает ОН, с именами, и к какой группе он
    ближе. Чужие совпадения не отдаются никому."""
    node = await db.get_node(root_id)
    if node is None or node.get("topic_root_id") not in (None, root_id):
        raise HTTPException(404, "такого обсуждения нет — размежевание считается по корню")
    rows = await db.topic_marks(root_id)
    marks = [(r["person_id"], r["item"], r["stance"]) for r in rows]
    labels = {r["item"]: r["label"] for r in rows}
    item_values = {r["item"]: r["value"] for r in rows if r.get("value")}
    view = alignment.summary(marks, me=author["id"] if author else None,
                             item_values=item_values)
    public = view["public"]
    groups = [{"size": g["size"],
               "values": [{"id": v["id"], "name": values_mod.name(v["id"]), "count": v["count"]}
                          for v in g.get("values", [])]}
              for g in public["groups"]]
    out = {"root": root_id, "people": public["people"], "groups": groups,
           "unplaced": public["unplaced"],
           "dividing": [{**_alignment_items([d["item"]], labels)[0],
                         "agree_share": d["agree_share"], "spread": d["spread"]}
                        for d in public["dividing"]],
           "min_common": alignment.MIN_COMMON, "min_group": alignment.MIN_GROUP}
    if author:
        names = {r["person_id"]: r["name"] for r in rows}
        mine = alignment.neighbours(author["id"], marks)

        def person(p):
            return {"name": names.get(p["person_id"]) or "—", "same": p["same"],
                    "common": p["common"], "share": p["share"],
                    "agree_items": _alignment_items(p["agree_items"], labels),
                    "differ_items": _alignment_items(p["differ_items"], labels)}
        out["me"] = {"marks": mine["marks"], "group": view["my_group"],
                     "closest": [person(p) for p in mine["closest"]],
                     "farthest": [person(p) for p in mine["farthest"]]}
    return out


@app.get("/api/reactions/{node_id}")
async def get_reactions(node_id: int, topic: int, author=Depends(optional_author)):
    # `topic` is the discussion's root node id — PoI is per topic.
    rows = await db.get_reactions(node_id, topic)
    out = _aggregate_reactions(rows)
    # своя нынешняя сторона — чтобы интерфейс понял, что клик по другой кнопке
    # это смена стороны, и спросил «почему» (vault: decisions/2026-09-15-opinion-history)
    out["mine"] = next((x["stance"] for x in rows
                        if author and x["author_id"] == author["id"]), None)
    # история мнений: кто и когда сменил сторону — информирует, ничего не начисляет
    out["changes"] = await db.reaction_history(node_id)
    return out


# ---------------------------------------------------------------- positions (Layer 2)
class PositionArgIn(BaseModel):
    text: str


class PositionVoteIn(BaseModel):
    stance: str                          # 'agree' | 'disagree'


async def _recompute_positions(topic_root_id):
    """Разложить по позициям доводы, которые ещё ни в одной не лежат.

    Раньше это была полная пересборка: позиции темы стирались и собирались
    заново с новыми ID. Карта мнений (2026-09-25) держит на ID позиций журнал
    переходов людей, поэтому существующие позиции не трогаются: когда позиции
    уже есть, каждый нераспределённый довод идёт через инкрементальное
    приписывание; когда их нет совсем — одна группировка, как раньше.
    Слияние и раскол — отдельные действия с событиями (opinion_db).
    """
    arg_nodes = [n for n in await db.topic_argument_nodes(topic_root_id)
                 if not n.get("position_id")]
    free = [n for n in arg_nodes if not n.get("dissented")]
    pinned = [n for n in arg_nodes if n.get("dissented")]
    if free and await db.list_positions(topic_root_id):
        for n in free:
            await _assign_position_later(n["id"], n["text"])
        free = []
    if free:
        clustered = await asyncio.to_thread(
            pools_mod.cluster_arguments,
            [{"id": n["id"], "text": n["text"]} for n in free])
        by_id = {n["id"] for n in free}
        for c in clustered:
            pid = await db.add_position(
                topic_root_id,
                c.get("headline") or c.get("synthesis", ""),
                c.get("composed") or c.get("synthesis", ""),
                c.get("stance", "mixed"))
            for mid in c.get("member_ids", []):
                if mid in by_id:
                    await db.set_node_position(mid, pid)
    for n in pinned:
        pid = await db.add_position(topic_root_id, n["text"][:60], n["text"], "dissent")
        await db.set_node_position(n["id"], pid)


async def _position_support(position_id, topic_root_id):
    """Сколько РАЗНЫХ людей стоит за позицией: авторы её аргументов + голоса «за».

    Число людей, НЕ взвешенное по PoI (решение 2026-07-22: система не считает и не
    показывает постоянное «стояние» участника). Отвязано от накопительного слоя —
    больше не читает author_topic_poi.
    """
    supporters = set()
    for n in await db.position_nodes(position_id, "argument"):
        if n.get("author_id"):
            supporters.add(n["author_id"])
    for r in await db.get_position_reactions(position_id, topic_root_id):
        if r["stance"] == "agree":
            supporters.add(r["author_id"])
    return {"count": len(supporters)}


async def _position_payload(p):
    members = await db.position_nodes(p["id"], "argument")
    planets_raw = await db.position_planets(p["id"])
    planet_ids = {pl["id"] for pl in planets_raw}
    planets = []
    for pl in planets_raw:
        par = await db.parent_of(pl["id"])
        planets.append({
            "id": pl["id"],
            "kind": pl["kind"],                       # 'question' | 'detail'
            "text": pl["text"],
            "poi": pl["poi_score"],                   # questions & details are scored too
            "parent": par if par in planet_ids else None,
        })
    # a signed position (a conclusion) names its author; a clustered pool doesn't
    author = None
    if p.get("author_id"):
        a = await db.get_author(p["author_id"])
        author = a["name"] if a else None
    return {
        "id": p["id"],
        "headline": p["headline"],
        "composed": p["composed"],
        "stance": p["stance"],
        "author": author,
        "member_ids": [m["id"] for m in members],
        "member_texts": [m["text"] for m in members],
        "planets": planets,
        "support": await _position_support(p["id"], p["topic_root_id"]),
        # Р-1 (Alex 25.09): «быть в позиции» — одна модель, журнал stance_log.
        # Старый счёт «сторонников» остаётся в ответе для совместимости, в
        # интерфейсе показывается это число.
        "in_position": await db.position_in_now(p["id"]),
        "status": p.get("status"),
    }


# The full re-cluster is reachable through an unauthenticated GET, so the
# per-author budget can't cover it; a per-topic cooldown caps how often the
# expensive path can run. Initial clustering (no positions yet) is exempt.
_RECLUSTER_COOLDOWN = 60.0
_last_recluster: dict[int, float] = {}


@app.get("/api/positions/{topic_root_id}")
async def get_positions(topic_root_id: int):
    """ЧИСТОЕ чтение: отдаёт то, что уже посчитано, и модель не зовёт.

    Раньше на первом чтении темы этот маршрут запускал полную кластеризацию.
    Граф открыт без входа (корпус для чтения), проверок бюджета тут нет — и
    получалось, что любой человек, просто открывший проблему, тратил деньги
    общего ключа. Записи об этом не оставалось: middleware при анонимном
    запросе выбрасывает траты, потому что записать их не на кого.

    Правило (Alex, 2026-09-10): трат без автора не бывает. Кластеризацию
    заказывает вошедший, с баланса — POST …/recompute ниже. Так же устроены и
    все соседние ручки позиций (развить, оспорить, вопрос, вывод): у каждой
    verified_author + llm_budget. Эта одна из шести выбивалась.
    """
    return {
        "positions": [await _position_payload(p) for p in await db.list_positions(topic_root_id)],
        "links": await db.list_position_links(topic_root_id),
    }


@app.post("/api/positions/{topic_root_id}/recompute",
          dependencies=[Depends(verified_author), Depends(llm_budget)])
async def recompute_positions(topic_root_id: int):
    """Собрать позиции заново — заказ, а не побочный эффект чтения.

    Оплачивается грантом того, кто нажал: llm_budget проверяет и лимит в
    минуту, и остаток на аккаунте, и привязывает ключ, на который спишется.
    """
    node = await db.get_node(topic_root_id)
    if node is None or node.get("topic_root_id") != topic_root_id:
        raise HTTPException(404, f"обсуждение {topic_root_id} не найдено")
    now = time.monotonic()
    if now - _last_recluster.get(topic_root_id, 0.0) < _RECLUSTER_COOLDOWN:
        # Пересборка стоит денег и выдаёт почти то же самое: подряд её заказывать
        # незачем. Не ошибка — отдаём то, что есть.
        raise HTTPException(429, "позиции только что пересобирали — подожди минуту")
    _last_recluster[topic_root_id] = now
    try:
        await _recompute_positions(topic_root_id)
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(502, f"не удалось собрать позиции: {e}")
    return {
        "positions": [await _position_payload(p) for p in await db.list_positions(topic_root_id)],
        "links": await db.list_position_links(topic_root_id),
    }


async def _rep_member(position_id, topic_root_id, exclude=None):
    """A representative member node id (for keeping the audit graph connected)."""
    for m in await db.position_nodes(position_id, "argument"):
        if m["id"] != exclude:
            return m["id"]
    return topic_root_id


class BranchIn(BaseModel):
    text: str
    kind: str = "detail"                 # 'detail' | 'question'


@app.post("/api/positions/{position_id}/continue",
          dependencies=[Depends(verified_author), Depends(llm_budget)])
async def continue_position(position_id: int, body: PositionArgIn,
                            author=Depends(verified_author)):
    # "Развить": a detail planet orbiting the star (scored, like any contribution).
    pos = await db.get_position(position_id)
    if pos is None:
        raise HTTPException(404, f"position {position_id} not found")
    nid = await db.add_node(body.text, author_id=author["id"], kind="detail",
                            position_id=position_id,
                            topic_root_id=pos["topic_root_id"])
    await db.add_edge(nid, await _rep_member(position_id, pos["topic_root_id"]), "qualify")
    # score with the DETAIL rubric against the position it develops (was being
    # scored as a plain argument, the wrong genre for a qualification)
    _spawn_billed(author, "фон:оценка (уточнение)",
                  _score_later(nid, body.text, "detail",
                               pos.get("composed") or pos.get("headline")))
    return await _position_payload(pos)


@app.post("/api/nodes/{node_id}/branch", dependencies=[Depends(verified_author), Depends(llm_budget)])
async def branch_node(node_id: int, body: BranchIn, author=Depends(verified_author)):
    # A planet can branch further: a scored child planet (sub-question / detail).
    parent = await db.get_node(node_id)
    if parent is None:
        raise HTTPException(404, f"node {node_id} not found")
    kind = body.kind if body.kind in ("question", "detail") else "detail"
    pid = parent.get("position_id")
    nid = await db.add_node(body.text, author_id=author["id"], kind=kind,
                            position_id=pid,
                            topic_root_id=parent.get("topic_root_id"))
    await db.add_edge(nid, node_id, "question" if kind == "question" else "qualify")
    _spawn_billed(author, "фон:оценка (ветка)",
                  _score_later(nid, body.text, kind, parent["text"]))
    pos = await db.get_position(pid) if pid else None
    return await _position_payload(pos) if pos else {"ok": True}


@app.post("/api/positions/{position_id}/conclude",
          dependencies=[Depends(verified_author), Depends(llm_budget)])
async def conclude_position(position_id: int, author=Depends(verified_author)):
    """
    "Сделать вывод" — PREVIEW ONLY (п.9). The LLM PROPOSES a conclusion from the
    position and its orbit; nothing is written. Like atomization, the author then
    edits and signs it via .../conclude/confirm, so the conclusion enters the map
    as THEIR scored, attributed claim — the platform never posts anonymous,
    unscored LLM text that shapes the positions map, and the button can no longer
    spawn conclusions on its own.
    """
    pos = await db.get_position(position_id)
    if pos is None:
        raise HTTPException(404, f"position {position_id} not found")
    planet_texts = [pl["text"] for pl in await db.position_planets(position_id)]
    try:
        c = await asyncio.to_thread(
            pools_mod.conclude, pos["composed"] or pos["headline"], planet_texts)
    except Exception as e:
        raise HTTPException(502, f"conclusion failed: {e}")
    return {"headline": c.get("headline", ""), "composed": c.get("composed", "")}


class ConcludeConfirmIn(BaseModel):
    composed: str                        # the author's edited conclusion text
    headline: str = ""                   # optional short title


@app.post("/api/positions/{position_id}/conclude/confirm",
          dependencies=[Depends(verified_author), Depends(llm_budget)])
async def conclude_confirm(position_id: int, body: ConcludeConfirmIn,
                           author=Depends(verified_author)):
    """The author signs the (edited) conclusion. It becomes THEIR forward claim:
    a scored, attributed argument node backing a conclusion position linked to
    the source — attribution + scoring instead of anonymous LLM content."""
    pos = await db.get_position(position_id)
    if pos is None:
        raise HTTPException(404, f"position {position_id} not found")
    text = body.composed.strip()
    if not text:
        raise HTTPException(400, "вывод не может быть пустым")
    root = pos["topic_root_id"]
    # the conclusion is the author's claim: a real scored node, connected into
    # the audit graph, backing a conclusion position they signed
    nid = await db.add_node(text, author_id=author["id"], kind="argument",
                            topic_root_id=root)
    await db.add_edge(nid, await _rep_member(position_id, root), "support")
    new_pid = await db.add_position(root, body.headline.strip() or text[:60],
                                    text, "conclusion", author_id=author["id"])
    await db.set_node_position(nid, new_pid)
    await db.add_position_link(new_pid, position_id, "conclusion")
    # оценивается как любой вклад
    _spawn_billed(author, "фон:оценка (вывод)", _score_later(nid, text))
    return await _position_payload(await db.get_position(new_pid))


async def _compose_later(position_id: int, texts: list[str]):
    """Background: LLM writes the position's headline/synthesis, then notify."""
    try:
        comp = await asyncio.to_thread(pools_mod.compose_one, texts)
    except Exception as e:
        hub.publish({"type": "position_compose_failed", "position_id": position_id,
                     "error": str(e)})
        return
    await db.update_position(position_id, comp.get("headline", ""),
                             comp.get("composed", texts[0] if texts else ""))
    hub.publish({"type": "position_updated", "position_id": position_id})


@app.post("/api/positions/{position_id}/oppose",
          dependencies=[Depends(verified_author), Depends(llm_budget)])
async def oppose_position(position_id: int, body: PositionArgIn,
                          author=Depends(verified_author)):
    pos = await db.get_position(position_id)
    if pos is None:
        raise HTTPException(404, f"position {position_id} not found")
    # Node + position appear immediately (fallback headline = the raw text);
    # scoring AND the composed headline both arrive later via SSE.
    nid = await db.add_node(body.text, author_id=author["id"], kind="argument",
                            topic_root_id=pos["topic_root_id"])
    await db.add_edge(nid, await _rep_member(position_id, pos["topic_root_id"]), "refute")
    new_pid = await db.add_position(pos["topic_root_id"], body.text[:60], body.text, "oppose")
    await db.set_node_position(nid, new_pid)
    await db.add_position_link(new_pid, position_id, "oppose")
    _spawn_billed(author, "фон:оценка (контрдовод)", _score_later(nid, body.text))
    _spawn_billed(author, "фон:сборка позиции", _compose_later(new_pid, [body.text]))
    return await _position_payload(await db.get_position(new_pid))


@app.post("/api/positions/{position_id}/question",
          dependencies=[Depends(verified_author), Depends(llm_budget)])
async def question_position(position_id: int, body: PositionArgIn,
                            author=Depends(verified_author)):
    pos = await db.get_position(position_id)
    if pos is None:
        raise HTTPException(404, f"position {position_id} not found")
    # A question is a planet (not a position), scored with the QUESTION rubric —
    # a sharp question that exposes a weak point scores high. Scored in the bg.
    rep_id = await _rep_member(position_id, pos["topic_root_id"])
    rep_node = await db.get_node(rep_id)
    nid = await db.add_node(body.text, author_id=author["id"], kind="question",
                            position_id=position_id,
                            topic_root_id=pos["topic_root_id"])
    await db.add_edge(nid, rep_id, "question")
    _spawn_billed(author, "фон:оценка (вопрос)",
                  _score_later(nid, body.text, "question",
                               rep_node["text"] if rep_node else None))
    return await _position_payload(await db.get_position(position_id))


@app.post("/api/nodes/{node_id}/dissent", dependencies=[Depends(verified_author), Depends(llm_budget)])
async def dissent_position(node_id: int, author=Depends(verified_author)):
    """
    "Не согласен с трактовкой" (п.10): the author pulls their argument OUT of the
    pool it was auto-clustered into. Consent by opt-out — clustering stays
    automatic (that is the product), but no one is counted as supporting a
    composed text they reject.

    The argument becomes its OWN position with its VERBATIM text (a position that
    literally repeats the author's words cannot misrepresent them), and is pinned
    so re-clustering never folds it back in. The pool it left is re-composed from
    its remaining members — so it stops speaking for the dissenter — or deleted
    if it is now empty.
    """
    node = await db.get_node(node_id)
    if node is None:
        raise HTTPException(404, f"node {node_id} not found")
    if node.get("author_id") != author["id"]:
        raise HTTPException(403, "выйти из позиции может только автор довода")
    if (node.get("kind") or "argument") != "argument":
        raise HTTPException(400, "из позиции выходит только довод")
    old_pid = node.get("position_id")
    if not old_pid:
        raise HTTPException(400, "этот довод не входит ни в одну позицию")
    if node.get("dissented"):
        raise HTTPException(409, "довод уже вынесен в собственную позицию")

    root = node.get("topic_root_id") or await db.topic_root_of(node_id)
    # 1. spin the argument into its own verbatim position and pin it
    new_pid = await db.add_position(root, node["text"][:60], node["text"], "dissent")
    await db.set_node_position(node_id, new_pid)
    await db.mark_dissented(node_id)
    # 2. the pool it left must stop claiming the dissenter's point
    remaining = await db.position_nodes(old_pid, "argument")
    if remaining:
        try:
            comp = await asyncio.to_thread(
                pools_mod.compose_one, [m["text"] for m in remaining])
            await db.update_position(old_pid, comp.get("headline", ""),
                                     comp.get("composed", ""))
        except Exception as e:
            hub.publish({"type": "position_compose_failed",
                         "position_id": old_pid, "error": str(e)})
    else:
        await db.retire_position(old_pid)
    hub.publish({"type": "position_updated", "position_id": new_pid})
    hub.publish({"type": "position_updated", "position_id": old_pid})
    return await _position_payload(await db.get_position(new_pid))


@app.post("/api/positions/{position_id}/vote")
async def vote_position(position_id: int, body: PositionVoteIn,
                        author=Depends(verified_author)):
    if body.stance not in ("agree", "disagree"):
        raise HTTPException(400, "stance must be 'agree' or 'disagree'")
    if await db.get_position(position_id) is None:
        raise HTTPException(404, f"position {position_id} not found")
    await db.set_position_reaction(author["id"], position_id, body.stance)
    pos = await db.get_position(position_id)
    return await _position_payload(pos)


# ---------------------------------------------------------------- decisions
class DecisionIn(BaseModel):
    topic_root_id: int
    question: str


class OptionIn(BaseModel):
    position_id: int | None = None
    label: str | None = None
    origin: str = "initial"           # initial | proposed | reframe


class VoteMsgIn(BaseModel):
    text: str


class VoteInformIn(BaseModel):
    accept: bool


class CastIn(BaseModel):
    option_ids: list[int]


class NavigateIn(BaseModel):
    question: str
    anchor: str | None = None


async def _decision_or_404(decision_id):
    d = await db.get_decision(decision_id)
    if d is None:
        raise HTTPException(404, f"decision {decision_id} not found")
    return d


async def _readable_decision_or_404(decision_id, request):
    """Голосование для ЧТЕНИЯ: черновик виден только автору и администратору.

    Список (/api/decisions) чужие черновики и так прячет, а по id их отдавали
    любому (аудит 07.11.2026, A5). Чужому черновик отвечает тем же 404, что
    несуществующий id, — иначе перебор номеров показывал бы, что он есть."""
    d = await _decision_or_404(decision_id)
    if d["status"] == "draft":
        viewer = await optional_author(request)
        if not (viewer and (d.get("created_by") == viewer["id"]
                            or is_admin_author(viewer))):
            raise HTTPException(404, f"decision {decision_id} not found")
    return d


async def _render_material(topic_root_id, question):
    m = await db.topic_material(topic_root_id)
    return material.render(question, m["positions"], m["questions"],
                           m["atoms"], m["dissents"])


# Анти-спам: не больше стольких голосований с одного автора в час. Дёшево
# считается по created_at; UI-поток (создал-открыл-проголосовал) в лимит не
# упирается, а массовое забивание графа и трат на диалоги — да.
DECISIONS_PER_HOUR = 10


@app.post("/api/decisions")
async def create_decision(body: DecisionIn, author=Depends(verified_author)):
    q = body.question.strip()
    if not q:
        raise HTTPException(400, "пустой вопрос голосования")
    node = await db.get_node(body.topic_root_id)
    if node is None or node.get("topic_root_id") != body.topic_root_id:
        raise HTTPException(400, "голосование привязывается к корню обсуждения")
    if await db.count_recent_decisions(author["id"], hours=1) >= DECISIONS_PER_HOUR:
        raise HTTPException(429, "слишком много голосований за час — подожди")
    return await db.create_decision(body.topic_root_id, q, created_by=author["id"])


@app.post("/api/decisions/{decision_id}/options")
async def add_decision_option(decision_id: int, body: OptionIn,
                              author=Depends(verified_author)):
    d = await _decision_or_404(decision_id)
    if body.origin not in ("initial", "proposed", "reframe"):
        raise HTTPException(400, "origin must be initial|proposed|reframe")
    own = not d.get("created_by") or d["created_by"] == author["id"]

    # Автор собирает бюллетень в черновике — это его initial-варианты.
    if own and d["status"] == "draft":
        rev = await db.current_revision(decision_id)
        return await db.add_option(decision_id, body.position_id, body.label,
                                   origin=body.origin,
                                   proposed_by=author["id"],
                                   revision=rev["revision"] if rev else 1)

    # Участник голосования вправе предложить СВОЙ ответ, когда ни один из
    # заготовленных не выражает его позиции. Иначе бюллетень — это вопрос, на
    # который отвечает тот, кто его задал: голосующему остаётся выбрать из
    # чужих рамок либо промолчать, и расхождение, которое голосование должно
    # показывать, теряется именно там, где оно настоящее.
    #
    # Целостность при этом держится тремя вещами: чужой вариант всегда
    # помечен origin=proposed и именем предложившего (initial-варианты автора
    # им не подменяются), предлагать можно только в ОТКРЫТОМ голосовании и
    # только словами (position_id — рамка автора, её чужой не подставляет), и
    # больше двух предложений с человека на одно голосование не принимается.
    if d["status"] != "open":
        raise HTTPException(
            409, "предложить свой вариант можно в открытом голосовании")
    label = (body.label or "").strip()
    if not label:
        raise HTTPException(400, "нужен текст своего варианта")
    if len(label) > 300:
        raise HTTPException(400, "вариант — одна формулировка, до 300 символов")
    mine = [o for o in await db.list_options(decision_id)
            if o.get("proposed_by") == author["id"]
            and o.get("origin") == "proposed"]
    if len(mine) >= 2:
        raise HTTPException(
            429, "не больше двух своих вариантов на одно голосование")
    rev = await db.current_revision(decision_id)
    # Ревизию НЕ поднимаем: уже поданные голоса помнят свою и не переезжают,
    # а новый вариант виден всем, кто голосует после. Полноценный пересбор
    # материала под каждый чужой вариант — отдельная механика, здесь она была
    # бы дороже пользы (vault: user-created-decisions).
    return await db.add_option(decision_id, None, label, origin="proposed",
                               proposed_by=author["id"],
                               revision=rev["revision"] if rev else 1)


@app.post("/api/decisions/{decision_id}/open")
async def open_decision(decision_id: int, author=Depends(verified_author)):
    """Freeze the material and the judge model, then accept votes.

    Открыть может только автор голосования: чужой не должен «раскрывать»
    недособранный черновик. Голосование совещательное — оно ничем не правит,
    tally показывает распределение по головам и по весу (карта размежевания).
    """
    d = await _decision_or_404(decision_id)
    if d.get("created_by") and d["created_by"] != author["id"]:
        raise HTTPException(403, "открыть голосование может только его автор")
    snapshot = await _render_material(d["topic_root_id"], d["question"])
    row = await db.open_decision(decision_id, snapshot,
                                 votedialogue.DEFAULT_JUDGE_MODEL)
    if row is None:
        raise HTTPException(409, "decision is not in draft")
    prefix = (material.estimate_tokens(votedialogue.INTERLOCUTOR_SYSTEM)
              + material.estimate_tokens(snapshot))
    return {**row,
            "cache": material.cache_outlook(
                prefix, votedialogue.INTERLOCUTOR_MODEL)}


@app.get("/api/decisions")
async def get_decisions_list(request: Request, status: str = "open"):
    """Список голосований (по умолчанию открытые) — для экрана участника.

    open/closed открыты всем (голосования прозрачны). Черновики видны только
    своему автору: viewer берём из сессии, если она есть.
    """
    allowed = {"open", "draft", "closed", "all"}
    if status not in allowed:
        raise HTTPException(400, f"status ∈ {sorted(allowed)}")
    token = request.cookies.get(SESSION_COOKIE)
    viewer = await db.session_author(token) if token else None
    return await db.list_decisions(None if status == "all" else status,
                                   viewer_id=viewer["id"] if viewer else None)


@app.get("/api/decisions/{decision_id}")
async def read_decision(decision_id: int, request: Request):
    d = await _readable_decision_or_404(decision_id, request)
    return {"decision": d,
            "options": await db.list_options(decision_id),
            "tally": await db.tally(decision_id)}


@app.post("/api/decisions/{decision_id}/close")
async def close_decision(decision_id: int, author=Depends(verified_author)):
    """Автор закрывает своё открытое голосование — приём голосов прекращается."""
    d = await _decision_or_404(decision_id)
    if d.get("created_by") and d["created_by"] != author["id"]:
        raise HTTPException(403, "закрыть голосование может только его автор")
    row = await db.close_decision(decision_id)
    if row is None:
        raise HTTPException(409, "закрыть можно только открытое голосование")
    return row


@app.delete("/api/decisions/{decision_id}")
async def delete_decision(decision_id: int, author=Depends(verified_author)):
    """Удалить пустое голосование (ни голосов, ни начатых разборов) — может его
    автор или администратор. Как только кто-то проголосовал или начал разбор,
    удаление недоступно (только закрытие): это уже участие людей."""
    d = await _decision_or_404(decision_id)
    if not (d.get("created_by") == author["id"] or is_admin_author(author)):
        raise HTTPException(403, "удалить голосование может только его автор или админ")
    if not await db.delete_decision_if_untouched(decision_id):
        raise HTTPException(409, "удалить можно только голосование без голосов и без начатых разборов")
    return {"ok": True}


@app.post("/api/decisions/{decision_id}/dialogue/start",
          dependencies=[Depends(verified_author), Depends(llm_budget)])
async def vote_dialogue_start(decision_id: int, author=Depends(verified_author)):
    d = await _decision_or_404(decision_id)
    if d["status"] != "open":
        raise HTTPException(409, "голосование не открыто")
    existing = await db.get_vote_dialogue(decision_id, author["id"])
    if existing:
        return _vote_dlg_meta(existing)
    rev = await db.current_revision(decision_id)
    try:
        opening = await asyncio.to_thread(
            votedialogue.opening_turn, rev["material_snapshot"])
    except Exception as e:
        raise HTTPException(502, f"собеседник недоступен: {e}")
    turns = []
    _ingest_vote_reply(turns, opening)
    return _vote_dlg_meta(await db.start_vote_dialogue(
        decision_id, author["id"], rev["revision"], turns))


@app.post("/api/decisions/{decision_id}/dialogue/message",
          dependencies=[Depends(verified_author), Depends(llm_budget)])
async def vote_dialogue_message(decision_id: int, body: VoteMsgIn,
                                author=Depends(verified_author)):
    d, dlg, rev = await _vote_dlg_or_409(decision_id, author)
    if not body.text.strip():
        raise HTTPException(400, "пустое сообщение")
    turns = dlg["transcript"]
    if turns and turns[-1].get("meta") == "inform_offer_pending":
        raise HTTPException(409, "сначала ответь на предложение информации")
    if votedialogue.user_turns(turns) >= votedialogue.MAX_TURNS:
        raise HTTPException(409, "бюджет ходов исчерпан — можно завершать")
    turns.append({"role": "user", "content": body.text.strip()})
    try:
        raw = await asyncio.to_thread(
            votedialogue.reply, rev["material_snapshot"], turns)
    except Exception as e:
        turns.pop()                  # don't persist a turn the AI never saw
        raise HTTPException(502, f"собеседник недоступен: {e}")
    _ingest_vote_reply(turns, raw)
    await db.save_vote_transcript(decision_id, author["id"], turns)
    return _vote_dlg_meta(await db.get_vote_dialogue(decision_id, author["id"]))


@app.post("/api/decisions/{decision_id}/dialogue/inform",
          dependencies=[Depends(verified_author), Depends(llm_budget)])
async def vote_dialogue_inform(decision_id: int, body: VoteInformIn,
                               author=Depends(verified_author)):
    d, dlg, rev = await _vote_dlg_or_409(decision_id, author)
    turns = dlg["transcript"]
    if not turns or turns[-1].get("meta") != "inform_offer_pending":
        raise HTTPException(409, "нет активного предложения информации")
    turns[-1]["meta"] = ("inform_offer_accepted" if body.accept
                         else "inform_offer_declined")
    turns.append({"role": "user",
                  "content": ("[User accepted the information offer. Provide "
                              "the information now.]" if body.accept
                              else "[User declined the information offer.]"),
                  "meta": "inform_resolution"})
    try:
        raw = await asyncio.to_thread(
            votedialogue.reply, rev["material_snapshot"], turns)
    except Exception as e:
        turns.pop()
        raise HTTPException(502, f"собеседник недоступен: {e}")
    _ingest_vote_reply(turns, raw)
    await db.save_vote_transcript(decision_id, author["id"], turns)
    return _vote_dlg_meta(await db.get_vote_dialogue(decision_id, author["id"]))


@app.post("/api/decisions/{decision_id}/dialogue/finalize",
          dependencies=[Depends(verified_author), Depends(llm_budget)])
async def vote_dialogue_finalize(decision_id: int,
                                 author=Depends(verified_author)):
    """Phase 2. The PERSON decides they are ready — never the interlocutor."""
    d, dlg, rev = await _vote_dlg_or_409(decision_id, author)
    turns = dlg["transcript"]
    n = votedialogue.user_turns(turns)
    if n < votedialogue.MIN_TURNS_TO_FINALIZE:
        raise HTTPException(
            409, f"нужно минимум {votedialogue.MIN_TURNS_TO_FINALIZE} ходов, "
                 f"сейчас {n}")
    try:
        total, criteria, summary, weight = await asyncio.to_thread(
            votedialogue.judge, rev["material_snapshot"], turns,
            d["judge_model"])
    except Exception as e:
        raise HTTPException(502, f"судья недоступен: {e}")
    row = await db.finish_vote_dialogue(decision_id, author["id"], total,
                                        criteria, summary, weight)
    return _vote_dlg_meta(row, full=True)


@app.post("/api/decisions/{decision_id}/vote")
async def cast_vote(decision_id: int, body: CastIn,
                    author=Depends(verified_author)):
    d = await _decision_or_404(decision_id)
    if d["status"] != "open":
        raise HTTPException(409, "голосование не открыто")
    if not body.option_ids:
        raise HTTPException(400, "не выбрано ни одного варианта")
    valid = {o["id"] for o in await db.list_options(decision_id)}
    unknown = set(body.option_ids) - valid
    if unknown:
        raise HTTPException(400, f"неизвестные варианты: {sorted(unknown)}")
    # No dialogue, or an unfinished one, still votes — at weight 1. The
    # dialogue reveals, it does not gate.
    dlg = await db.get_vote_dialogue(decision_id, author["id"])
    weight = (dlg or {}).get("weight") or votedialogue.MIN_WEIGHT
    rev = (dlg or {}).get("revision") or 1
    await db.cast_vote(decision_id, author["id"], body.option_ids, weight,
                       rev, (dlg or {}).get("id"))
    return {"ok": True, "weight": weight, "revision": rev,
            "tally": await db.tally(decision_id)}


@app.post("/api/decisions/{decision_id}/navigate",
          dependencies=[Depends(llm_budget)])
async def navigate_decision(decision_id: int, body: NavigateIn):
    """The 'ask the AI' button — a navigator, never an adviser."""
    await _decision_or_404(decision_id)
    if not body.question.strip():
        raise HTTPException(400, "пустой вопрос")
    rev = await db.current_revision(decision_id)
    if rev is None:
        raise HTTPException(409, "голосование ещё не открыто")
    try:
        text = await asyncio.to_thread(
            votedialogue.navigate, rev["material_snapshot"],
            body.question.strip(), body.anchor)
    except Exception as e:
        raise HTTPException(502, f"навигатор недоступен: {e}")
    return {"answer": text.strip()}


async def _vote_dlg_or_409(decision_id, author):
    d = await _decision_or_404(decision_id)
    if d["status"] != "open":
        raise HTTPException(409, "голосование не открыто")
    dlg = await db.get_vote_dialogue(decision_id, author["id"])
    if dlg is None:
        raise HTTPException(409, "диалог не начат")
    rev = await db.current_revision(decision_id)
    return d, dlg, rev


def _ingest_vote_reply(turns, raw):
    """Split an interlocutor reply; an INFORM_OFFER becomes a pending turn."""
    before, offer = votedialogue.split_inform_offer(raw)
    if before:
        turns.append({"role": "assistant", "content": before})
    if offer:
        turns.append({"role": "assistant", "content": offer,
                      "meta": "inform_offer_pending"})


def _vote_dlg_meta(dlg, full=False):
    """
    What the client may see. The score is withheld until the dialogue is
    finalised — showing it mid-conversation would turn preparation into a game
    of maximising a number instead of understanding a question.
    """
    if dlg is None:
        raise HTTPException(404, "диалог не найден")
    out = {
        "decision_id": dlg["decision_id"],
        "revision": dlg["revision"],
        "transcript": dlg["transcript"],
        "user_turns": votedialogue.user_turns(dlg["transcript"]),
        "min_turns": votedialogue.MIN_TURNS_TO_FINALIZE,
        "max_turns": votedialogue.MAX_TURNS,
        "finished": dlg["finished_at"] is not None,
    }
    if dlg["finished_at"] is not None:
        out["weight"] = dlg["weight"]
        out["summary"] = dlg["summary"]
        if full:
            out["score"] = dlg["score"]
            out["criteria"] = dlg["criteria"]
    return out


@app.post("/api/reset", dependencies=[Depends(dev_only)])
async def reset_graph():
    """Wipe and re-seed the graph — a clean slate between test runs."""
    from . import seed
    await seed.run_within_pool()
    return {"ok": True, **await db.get_graph()}


# ---------------------------------------------------------------- PoI dialogue
# The onboarding dialogue (vault: poi-accrual-onboarding). ONE per author, no
# retakes — resumable and continuable. Each finalize scores the accumulated
# transcript and becomes the author's default prior (P₀), applied retroactively.
class DialoguePreIn(BaseModel):
    vote: str                            # 'yes' | 'no'
    reasoning: str
    confidence: str                      # 'leaning' | 'confident' | 'very_sure'


class DialogueMsgIn(BaseModel):
    text: str


class DialogueInformIn(BaseModel):
    accept: bool


class DialoguePostIn(BaseModel):
    vote: str
    reasoning: str
    confidence: str
    reflection: str


def _dlg_user_turns(d):
    """Real user turns (bracketed inform-offer resolutions don't count)."""
    return sum(1 for t in d["turns"]
               if t["role"] == "user" and not t["content"].startswith("["))


def _turn_ts():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _ingest_ai_reply(turns, raw):
    """Split an interlocutor reply into turns; an INFORM_OFFER becomes a
    pending offer turn the user must accept or decline."""
    ts = _turn_ts()
    m = re.search(r"\[INFORM_OFFER\]([\s\S]*?)\[/INFORM_OFFER\]", raw)
    if m:
        rest = (raw[:m.start()] + raw[m.end():]).strip()
        if rest:
            turns.append({"role": "ai", "content": rest, "ts": ts})
        turns.append({"role": "ai", "content": m.group(1).strip(),
                      "ts": ts, "meta": "inform_offer_pending"})
    else:
        turns.append({"role": "ai", "content": raw.strip(), "ts": ts})


def _dlg_meta(d):
    d["user_turns"] = _dlg_user_turns(d)
    d["min_turns"] = dialogue_mod.MIN_TURNS_TO_FINALIZE
    d["max_turns"] = dialogue_mod.MAX_TURNS
    return d


@app.get("/api/dialogue")
async def get_dialogue_state(author=Depends(current_author)):
    d = await db.get_dialogue(author["id"])
    return _dlg_meta(d) if d else None


@app.get("/api/dialogue/topics")
async def list_dialogue_topics(author=Depends(current_author)):
    return [{"id": t["id"], "title": t["title"]} for t in dialogue_mod.TOPICS]


class DialogueStartIn(BaseModel):
    topic_id: str


@app.post("/api/dialogue/start")
async def start_dialogue(body: DialogueStartIn, author=Depends(current_author)):
    title = dialogue_mod.topic_by_id(body.topic_id)
    if title is None:
        raise HTTPException(400, f"unknown topic_id {body.topic_id!r}")
    d = await db.start_dialogue(author["id"], title)
    return _dlg_meta(d)


@app.post("/api/dialogue/pre", dependencies=[Depends(llm_budget)])
async def dialogue_pre(body: DialoguePreIn, author=Depends(current_author)):
    d = await db.get_dialogue(author["id"])
    if d is None:
        raise HTTPException(404, "диалог не начат")
    if d["phase"] != "pre":
        raise HTTPException(409, "пре-позиция уже зафиксирована")
    if body.vote not in ("yes", "no") or \
            body.confidence not in ("leaning", "confident", "very_sure"):
        raise HTTPException(400, "некорректные vote/confidence")
    if len(body.reasoning.strip()) < 100:
        raise HTTPException(400, "аргументация: минимум 100 символов")
    pre = {"vote": body.vote, "reasoning": body.reasoning.strip(),
           "confidence": body.confidence}
    # first interlocutor turn (blocking LLM — off-loop; the user is waiting
    # for the dialogue to open, so this one is synchronous by design)
    try:
        reply = await asyncio.to_thread(
            dialogue_mod.interlocutor_reply, d["topic"], pre, [])
    except Exception as e:
        raise HTTPException(502, f"собеседник недоступен: {e}")
    turns = []
    _ingest_ai_reply(turns, reply)
    await db.update_dialogue(author["id"], phase="dialogue", pre=pre, turns=turns)
    return _dlg_meta(await db.get_dialogue(author["id"]))


@app.post("/api/dialogue/message", dependencies=[Depends(llm_budget)])
async def dialogue_message(body: DialogueMsgIn, author=Depends(current_author)):
    d = await db.get_dialogue(author["id"])
    if d is None or d["phase"] != "dialogue":
        raise HTTPException(409, "диалог не в активной фазе")
    if not body.text.strip():
        raise HTTPException(400, "пустое сообщение")
    if d["turns"] and d["turns"][-1].get("meta") == "inform_offer_pending":
        raise HTTPException(409, "сначала ответь на предложение информации")
    if _dlg_user_turns(d) >= dialogue_mod.MAX_TURNS:
        raise HTTPException(409, "бюджет ходов исчерпан — подведи итог")
    turns = d["turns"]
    turns.append({"role": "user", "content": body.text.strip(),
                  "ts": _turn_ts()})
    try:
        reply = await asyncio.to_thread(
            dialogue_mod.interlocutor_reply, d["topic"], d["pre"], turns)
    except Exception as e:
        turns.pop()                       # don't persist a turn the AI never saw
        raise HTTPException(502, f"собеседник недоступен: {e}")
    _ingest_ai_reply(turns, reply)
    await db.update_dialogue(author["id"], turns=turns)
    return _dlg_meta(await db.get_dialogue(author["id"]))


@app.post("/api/dialogue/inform", dependencies=[Depends(llm_budget)])
async def dialogue_inform(body: DialogueInformIn, author=Depends(current_author)):
    d = await db.get_dialogue(author["id"])
    if d is None or d["phase"] != "dialogue":
        raise HTTPException(409, "диалог не в активной фазе")
    turns = d["turns"]
    pending = next((t for t in reversed(turns)
                    if t.get("meta") == "inform_offer_pending"), None)
    if pending is None:
        raise HTTPException(409, "нет ожидающего предложения информации")
    pending["meta"] = "inform_offer_accepted" if body.accept else "inform_offer_declined"
    turns.append({"role": "user", "content":
                  "[User accepted the information offer. Provide the information now.]"
                  if body.accept else "[User declined the information offer.]",
                  "ts": _turn_ts()})
    if body.accept:
        try:
            reply = await asyncio.to_thread(
                dialogue_mod.interlocutor_reply, d["topic"], d["pre"], turns)
        except Exception as e:
            raise HTTPException(502, f"собеседник недоступен: {e}")
        _ingest_ai_reply(turns, reply)
    await db.update_dialogue(author["id"], turns=turns)
    return _dlg_meta(await db.get_dialogue(author["id"]))


@app.post("/api/dialogue/finalize", dependencies=[Depends(llm_budget)])
async def dialogue_finalize(body: DialoguePostIn, author=Depends(current_author)):
    d = await db.get_dialogue(author["id"])
    if d is None or d["phase"] not in ("dialogue", "post"):
        raise HTTPException(409, "диалог не готов к подведению итога")
    if _dlg_user_turns(d) < dialogue_mod.MIN_TURNS_TO_FINALIZE:
        raise HTTPException(400,
            f"минимум {dialogue_mod.MIN_TURNS_TO_FINALIZE} содержательных ходов "
            f"до подведения итога (сейчас {_dlg_user_turns(d)})")
    if body.vote not in ("yes", "no") or \
            body.confidence not in ("leaning", "confident", "very_sure"):
        raise HTTPException(400, "некорректные vote/confidence")
    if len(body.reasoning.strip()) < 100 or len(body.reflection.strip()) < 50:
        raise HTTPException(400, "аргументация ≥100 символов, рефлексия ≥50")
    post = {"vote": body.vote, "reasoning": body.reasoning.strip(),
            "confidence": body.confidence, "reflection": body.reflection.strip()}
    await db.update_dialogue(author["id"], phase="post", post=post)
    try:
        scores = await asyncio.to_thread(
            dialogue_mod.judge_session, d["topic"], d["pre"], d["turns"], post)
        total = float(scores["total"])
    except Exception as e:
        # phase stays 'post' — finalize can be retried without losing anything
        raise HTTPException(502, f"оценка не удалась, попробуй ещё раз: {e}")
    await db.update_dialogue(author["id"], phase="results", scores=scores)
    # Онбординг-диалог остаётся тренажёром: его балл сохраняется как справочный
    # (кабинет показывает «PoI диалога»), но больше НЕ становится приором и не
    # пересчитывает накопительный PoI — накопительного слоя нет (2026-07-22).
    await db.set_dialogue_poi(author["id"], total)
    return _dlg_meta(await db.get_dialogue(author["id"]))


@app.post("/api/dialogue/continue")
async def dialogue_continue(author=Depends(current_author)):
    # no retakes — but the SAME dialogue continues; next finalize re-scores
    # the whole accumulated transcript
    d = await db.get_dialogue(author["id"])
    if d is None or d["phase"] != "results":
        raise HTTPException(409, "продолжать можно после подведённого итога")
    if _dlg_user_turns(d) >= dialogue_mod.MAX_TURNS:
        raise HTTPException(409, "бюджет ходов исчерпан")
    await db.update_dialogue(author["id"], phase="dialogue")
    return _dlg_meta(await db.get_dialogue(author["id"]))


# ---- handing out accounts: invite codes and per-tester API keys. Behind
# ADMIN_TOKEN rather than DEV_TOOLS, because these are needed on the live
# instance while the dev tools stay off.
class InviteIn(BaseModel):
    note: str | None = None       # who it is for, so a spent code is traceable
    count: int = 1


@app.post("/api/dev/invites", dependencies=[Depends(admin_only)])
async def dev_mint_invites(body: InviteIn):
    if not 1 <= body.count <= 200:
        raise HTTPException(400, "count: 1..200")
    codes = []
    for _ in range(body.count):
        code = secrets.token_urlsafe(9)
        if await db.add_invite(code, body.note):
            codes.append(code)
    return {"codes": codes}


@app.get("/api/dev/invites", dependencies=[Depends(admin_only)])
async def dev_list_invites():
    return await db.list_invites()


@app.get("/api/dev/stats", dependencies=[Depends(admin_only)])
async def dev_stats():
    """Полная сводка для /stats.html: регистрации, присутствие, инвайты,
    содержимое графа. Под ADMIN_TOKEN, а не под DEV_TOOLS — нужна именно на
    живом инстансе, где dev-инструменты выключены."""
    return await db.stats_admin()


@app.get("/api/dev/llm-budget", dependencies=[Depends(admin_only)])
async def dev_llm_budget():
    """Сколько общего бюджета съедено. Под admin_only, а не под DEV_TOOLS:
    на проде DEV_TOOLS=0, а смотреть на расход надо именно там."""
    spent = await db.shared_key_spend()
    return {
        "cap_usd": LLM_CAP_USD,
        "enabled": LLM_CAP_USD > 0,
        "spent_usd": round(spent, 4),
        "left_usd": round(LLM_CAP_USD - spent, 4) if LLM_CAP_USD > 0 else None,
    }


class BalanceIn(BaseModel):
    balance_usd: float


@app.put("/api/dev/authors/{author_id}/balance",
         dependencies=[Depends(admin_only)])
async def dev_set_balance(author_id: int, body: BalanceIn):
    if not 0 <= body.balance_usd <= 1000:
        raise HTTPException(400, "balance_usd: 0..1000")
    if not await db.set_balance(author_id, body.balance_usd):
        raise HTTPException(404, "нет такого автора")
    # Granting money answers whatever request was open, so the queue empties
    # itself as Alex works through it instead of needing a second click.
    resolved = await db.resolve_balance_request(author_id, body.balance_usd)
    return {"ok": True, "author_id": author_id,
            "balance_usd": body.balance_usd, "request_closed": resolved}


class ApiKeyIn(BaseModel):
    api_key: str


@app.put("/api/dev/authors/{author_id}/api_key",
         dependencies=[Depends(admin_only)])
async def dev_set_api_key(author_id: int, body: ApiKeyIn):
    key = body.api_key.strip()
    if not key:
        raise HTTPException(400, "пустой ключ")
    if not await db.set_api_key(author_id, key):
        raise HTTPException(404, "нет такого автора")
    return {"ok": True, "author_id": author_id}


@app.get("/api/dev/dialogues", dependencies=[Depends(admin_only)])
async def dev_list_dialogues():
    return await db.list_dialogues()


@app.get("/api/dev/dialogues/{author_id}", dependencies=[Depends(admin_only)])
async def dev_get_dialogue(author_id: int):
    d = await db.get_dialogue(author_id)
    if d is None:
        raise HTTPException(404, "у этого автора нет диалога")
    return _dlg_meta(d)


# Разговоры с ИИ вокруг черновика. Тренажёрный диалог выше живёт своей таблицей
# и своей страницей; здесь — то, что раньше не хранилось вовсе: разбор, спор с
# компаньоном и precheck. Ради этого и заводилось: во время закрытого теста
# видеть, где человек спотыкается, ДО того как он опубликовал (или бросил).
# Куда ушли деньги. Сводка «потрачено всего» отвечает на «сколько», а на «куда»
# ответить было нечем — и именно поэтому годами не замечали, что фоновые вызовы
# не записываются вовсе. Разбивка по маршрутам показывает такое сразу.
@app.get("/api/dev/usage", dependencies=[Depends(admin_only)])
async def dev_usage(limit: int = 200):
    return {"recent": await db.list_usage(limit),
            "by_endpoint": await db.usage_by_endpoint()}


@app.get("/api/dev/companion", dependencies=[Depends(admin_only)])
async def dev_companion_log(limit: int = 200, author_id: int | None = None):
    return await db.list_companion_log(limit=limit, author_id=author_id)


@app.get("/api/dev/companion/authors", dependencies=[Depends(admin_only)])
async def dev_companion_authors():
    return await db.companion_log_authors()


@app.get("/api/dev/balance-requests", dependencies=[Depends(admin_only)])
async def dev_balance_requests(include_resolved: bool = False):
    """The queue of people waiting for a starting balance. Under admin_only
    rather than DEV_TOOLS for the same reason as the budget view: DEV_TOOLS is
    off on prod, and this is needed precisely there."""
    return await db.list_balance_requests(include_resolved=include_resolved)


# ---------------------------------------------------------------- AI navigator
# ONE navigator (vault: ai-navigator-draft-review). `precheck` is a THIN VIEW of
# the same `review_draft` pass — a draft compared against a topic's POSITIONS —
# used by the in-topic position actions (oppose/question), where all we need is
# the overlap verdict. The reply/new-topic forms use /draft/review for the full
# pass. Previously each had its own LLM prompt (pools.precheck_draft); they now
# share the single review prompt. A suggestion, never a block: fail-open.
class PrecheckIn(BaseModel):
    text: str


_PRECHECK_NEW = {"verdict": "new", "position_id": None, "note": ""}


@app.post("/api/topics/{topic_root_id}/precheck",
          dependencies=[Depends(llm_budget)])
async def precheck_draft(topic_root_id: int, body: PrecheckIn,
                         author=Depends(current_author)):
    if not body.text.strip():
        return _PRECHECK_NEW
    positions = await db.list_positions(topic_root_id)
    if not positions:
        return _PRECHECK_NEW              # nothing to compare against yet
    try:
        # the single navigator, reduced to the position-overlap question
        # (no parent node / branch: this is a draft vs the topic's positions)
        result = await asyncio.to_thread(
            pools_mod.review_draft, body.text, None, [],
            [{"id": p["id"], "headline": p["headline"], "composed": p["composed"]}
             for p in positions],
            # is_root=False: родительского узла тут нет, но черновик пишется
            # ВНУТРИ темы. Без этого флага навигатору говорили «это новый
            # корень», и он судил ответ в чужой рамке.
            None, False, lang=await _author_lang(author, body.text))
    except Exception:
        return _PRECHECK_NEW              # fail-open: never stand in the way
    pid = result.get("position_id")
    known = {p["id"]: p for p in positions}
    if result.get("verdict") not in ("similar", "covered") or pid not in known:
        await _log_ai(author, "precheck", body.text, dict(_PRECHECK_NEW),
                      connect_to=topic_root_id)
        return _PRECHECK_NEW
    out = {
        "verdict": result["verdict"],
        "position_id": pid,
        "headline": known[pid]["headline"],
        "note": result.get("note", ""),
    }
    await _log_ai(author, "precheck", body.text, out, connect_to=topic_root_id)
    return out


# Draft review (vault: ai-navigator-draft-review): the navigator's full
# pre-publication pass — type fit, one quality suggestion, and overlap with the
# topic's NODES (answered/countered) and POSITIONS (similar/covered). Replaces
# precheck in the reply/new-topic forms; a suggestion, never a block — fail-open
# on any error, and every id the LLM names is validated server-side.
class DraftReviewIn(BaseModel):
    text: str
    connect_to: int | None = None         # reply target (None = new topic root)
    edge_type: str | None = None          # reply type: support/refute/qualify/question
    kind: str | None = None               # вид корня: problem (по умолчанию) /
    #                                       argument / question / proposal /
    #                                       exploration
    # насколько широко компаньон ищет место черновику: "near" — текущая тема и
    # несколько похожих проблем (по умолчанию, дёшево), "map" — шире по карте,
    # когда автор сам просит поискать
    scope: str = "near"


_REVIEW_CLEAN = {
    "type_ok": True, "suggested_type": None, "type_note": "",
    "quality_note": "", "verdict": "new", "node_id": None,
    "node_root": None, "node_topic": "",
    "position_id": None, "headline": "", "target_text": "", "note": "",
    "split": None,
    # уступка: дословная цитата из родителя, которую черновик признаёт
    "concedes": "",
    # размещение: сюда / в другую проблему / отдельным корнем / причиной
    "placement": "here", "place_id": None, "place_title": "", "place_note": "",
    # «ты называешь причину этой проблемы»: заголовок для проблемы-причины и
    # похожие уже существующие, чтобы сойтись к ним вместо копии
    "cause_title": "", "cause_matches": [],
    # один вопрос автору — с него начинается разговор с компаньоном
    "think": "",
    # схема рассуждения, из проверочных вопросов которой взят этот вопрос
    "scheme": None, "scheme_name": "",
    # на какую ценность опирается черновик — из списка и своими словами
    "value": None, "value_name": "", "value_phrase": "",
}
_PLACEMENTS = {"here", "elsewhere", "own_problem", "cause"}
_REVIEW_TYPES = {"support", "refute", "qualify", "restate", "question",
                 "proposal", "exploration"}
# У корня снова есть вид (2026-09-09). Проблема судится ТЕСТОМ на заявленный
# вред (у неё одной есть состояние, которое нечем наполнить без вреда), все
# остальные виды — обычной классификацией по форме, как ответы.
_ROOT_VERDICTS = {"problem", "not_problem"}
_ROOT_KINDS = {"argument", "question", "proposal", "exploration"}
_SPLIT_TYPES = {"support", "refute", "qualify", "question", "proposal"}

# The LLM classifies the draft's actual_type from the TEXT alone (vault:
# ai-navigator-type-loop — feeding the author's declared type into the prompt
# made the classification itself depend on it, so switching to the suggested
# type could flip the verdict back the other way, an oscillating loop with no
# way to land). Caching keyed on (connect_to, text) means flipping the type
# dropdown and resending the same draft compares locally against the same
# cached actual_type instead of re-asking the LLM — the comparison is what
# changes, not the classification.
async def _author_lang(author, text, history=None):
    """Язык, на котором ИИ отвечает автору (vault: decisions/2026-09-14-reply-language):
    черновик → реплики автора в разговоре → его прошлые тексты. Последнее — для
    коротких черновиков, где по словам не понять («проблема в коррупции»): без
    этого модель отвечала на языке обсуждения вокруг."""
    lang = lang_mod.author_language(text, history)
    if lang is None and author and author.get("id"):
        try:
            past = await db.author_recent_texts(author["id"])
        except Exception:
            past = []
        lang = lang_mod.detect_language(" ".join(past))
    return lang


_REVIEW_CACHE: dict[tuple, tuple[float, dict]] = {}
_REVIEW_CACHE_TTL = 300
_REVIEW_CACHE_MAX = 500


def _review_cache_get(key):
    hit = _REVIEW_CACHE.get(key)
    if hit is None:
        return None
    ts, result = hit
    if time.monotonic() - ts > _REVIEW_CACHE_TTL:
        _REVIEW_CACHE.pop(key, None)
        return None
    return result


def _review_cache_set(key, result):
    if len(_REVIEW_CACHE) >= _REVIEW_CACHE_MAX:
        oldest = min(_REVIEW_CACHE, key=lambda k: _REVIEW_CACHE[k][0])
        _REVIEW_CACHE.pop(oldest, None)
    _REVIEW_CACHE[key] = (time.monotonic(), result)


@app.post("/api/draft/review")
async def review_draft(body: DraftReviewIn, author=Depends(current_author)):
    text = body.text.strip()
    if not text:
        return _REVIEW_CLEAN
    parent, branch, positions = None, [], []
    if body.connect_to is not None:
        parent = await db.get_node(body.connect_to)
        if parent is None:
            raise HTTPException(404, f"connect_to node {body.connect_to} not found")
        root_id = parent.get("topic_root_id") or await db.topic_root_of(body.connect_to)
        branch = await topic_context(root_id, body.connect_to, text)
        positions = await db.list_positions(root_id)
        declared = body.edge_type or "support"
        root_kind = None
        # причину можно назвать только проблеме: у вопроса или тезиса
        # «уровня выше» нет — им нечего порождать
        root_node = parent if parent["id"] == root_id else await db.get_node(root_id)
        in_problem = bool(root_node and root_node.get("kind") == "problem")
        # сведения обсуждения нужны и не-проблеме — контекст берём всегда
        problem = await problem_context(root_id, text)
    else:
        # Вид корня, заявленный автором. У проблемы сравнивать не с чем — там
        # тест на вред; у остальных видов сравнение обычное, как у ответа.
        root_kind = body.kind if body.kind in _ROOT_KINDS else "problem"
        declared = None if root_kind == "problem" else root_kind
        in_problem = False
        problem = None
    # Соседние проблемы — то, без чего компаньон не может сказать «ты пишешь не
    # туда»: иначе он видит только ту тему, в которой автор уже стоит. Поиск
    # триграммный (suggest_problems), без LLM, поэтому дёшев; "map" лишь берёт
    # шире список кандидатов, когда автор сам просит поискать.
    root_now = parent.get("topic_root_id") if parent else None
    neighbours = await suggest_problems(
        text, limit=8 if body.scope == "map" else 4, exclude_id=root_now)
    # ДОВОДЫ по всему графу, близкие по смыслу (любой язык, любое обсуждение):
    # без них «на это уже отвечали» компаньон мог сказать только про текущее
    # дерево. Узлы этого дерева исключаются — они и так в промпте целиком.
    similar = await similar_nodes(
        text, exclude_ids=[n["id"] for n in branch] + ([body.connect_to] if body.connect_to else []))
    # Рамка входит в ключ: у корня-проблемы (тест на вред) и у корня любого
    # другого вида промпты РАЗНЫЕ, и без этого переключение вида в форме
    # доставало бы из кэша ответ на другой вопрос. Между собой не-проблемные
    # виды рамку не меняют — там переключение по-прежнему бесплатно.
    frame = "reply" if root_kind is None else (
        "problem" if root_kind == "problem" else "root")
    # Язык — тоже часть ключа: у короткого черновика он берётся из прошлых
    # текстов автора, и тот же текст у двух авторов может получить разный.
    lang = await _author_lang(author, text)
    # и автор: пометка «твой узел» в запросе у каждого своя
    cache_key = (body.connect_to, text, body.scope, frame, lang,
                 (author or {}).get("id"))
    result = _review_cache_get(cache_key)
    if result is None:
        # budget is charged only on a real LLM call — cache hits (the author
        # flipping the type dropdown on the same draft) stay free. Outside the
        # try: an exhausted grant must reach the tester as 402, not vanish
        # into the fail-open below and leave the navigator silently dead.
        await spend_llm(author)
        try:
            result = await asyncio.to_thread(
                pools_mod.review_draft, text, parent, branch,
                [{"id": p["id"], "headline": p["headline"], "composed": p["composed"]}
                 for p in positions],
                neighbours, root_kind=root_kind, in_problem=in_problem,
                similar=similar, lang=lang, problem=problem,
                author_id=(author or {}).get("id"))
        except Exception:
            # fail-open: never stand in the way — но честно помечаем, что разбора
            # не было, иначе человек думает, что ИИ «проверил и одобрил» (А4)
            return dict(_REVIEW_CLEAN, unavailable=True)
        _review_cache_set(cache_key, result)
    out = dict(_REVIEW_CLEAN)
    actual = result.get("actual_type")
    if root_kind == "problem":
        # У проблемы один вопрос: заявлен ли вред. «not_problem» — не отказ, а
        # предложение: рядом в форме есть другие виды корня, и «отправить как
        # есть» никуда не делось.
        if actual in _ROOT_VERDICTS and actual != "problem":
            out.update(type_ok=False, suggested_type="not_problem",
                       type_note=str(result.get("type_note") or ""))
    elif root_kind is not None:
        # Корень не-проблема: обычное сравнение вида, как у ответа.
        if actual in _ROOT_KINDS and actual != declared:
            out.update(type_ok=False, suggested_type=actual,
                       type_note=str(result.get("type_note") or ""))
    elif actual in _REVIEW_TYPES and actual != declared:
        out.update(type_ok=False, suggested_type=actual,
                   type_note=str(result.get("type_note") or ""))
    out["quality_note"] = str(result.get("quality_note") or "")
    # split: exactly two non-empty parts of different reply types, replies only
    sp = result.get("split")
    if body.connect_to is not None and isinstance(sp, list) and len(sp) == 2:
        parts = [{"type": p.get("type"), "text": str(p.get("text") or "").strip()}
                 for p in sp if isinstance(p, dict)]
        if (len(parts) == 2 and all(p["type"] in _SPLIT_TYPES and p["text"] for p in parts)
                and parts[0]["type"] != parts[1]["type"]):
            out["split"] = parts
    # уступка: цитата должна стоять в тексте родителя — иначе модель признала
    # за автора то, чего там не сказано. «За» уступкой не бывает.
    cq = str(result.get("concedes") or "").strip()
    if parent is not None and cq and result.get("actual_type") != "support":
        span = _concession_span(parent["text"], cq)
        if span and span["anchor_quote"]:
            out["concedes"] = span["anchor_quote"]
    # РАЗМЕЩЕНИЕ. id проверяется по списку, который мы сами и передали: LLM не
    # должна уметь отправить автора к произвольному узлу графа.
    known_near = {n["id"]: n for n in neighbours}
    # связанные проблемы (причины и следствия) модель тоже видела — к ним
    # отправить можно: «это уже причина #4, пиши там»
    for linked in (problem or {}).get("causes", []) + (problem or {}).get("effects", []):
        known_near.setdefault(linked["id"], linked)
    placement = result.get("placement")
    place_id = result.get("place_id")
    if placement == "elsewhere" and place_id in known_near:
        n = known_near[place_id]
        out.update(placement="elsewhere", place_id=place_id,
                   place_title=n.get("title") or (n.get("text") or "")[:60],
                   place_note=str(result.get("place_note") or ""))
    elif placement == "own_problem" and root_kind != "problem":
        # Для корня-проблемы совет «заведи отдельную проблему» бессмыслен — он
        # и так корень, и так проблема. Для ответа и для корня другого вида
        # это осмысленно: «тут заявлен вред, ему место в проблеме».
        out.update(placement="own_problem",
                   place_note=str(result.get("place_note") or ""))
    elif placement == "cause" and in_problem:
        # Ответ называет ПРИЧИНУ проблемы — это не «за» и не «против», а связь
        # «Б порождает А». Компаньон только замечает; связывает автор, после
        # публикации ответа. Прежде чем заводить Б, ищем, к какой существующей
        # проблеме сойтись, — иначе 50 копий одной первопричины.
        ctitle = " ".join(str(result.get("cause_title") or "").split())[:120]
        matches = []
        if ctitle:
            try:
                matches = await suggest_problems(ctitle, limit=3, exclude_id=root_id)
            except Exception:
                matches = []
        out.update(placement="cause", cause_title=ctitle,
                   cause_matches=[{"id": m["id"],
                                   "title": m.get("title") or (m.get("text") or "")[:60]}
                                  for m in matches],
                   place_note=str(result.get("place_note") or ""))
    out["think"] = str(result.get("think") or "")
    # схема — только из каталога: модель не должна выдумывать название, которое
    # интерфейс покажет как «вид рассуждения»
    sid = schemes.clean(result.get("scheme"))
    out.update(scheme=sid, scheme_name=schemes.name(sid))
    # ценность — тоже только из списка
    vid = values_mod.clean(result.get("value"))
    out.update(value=vid, value_name=values_mod.name(vid),
               value_phrase=values_mod.clean_phrase(result.get("value_phrase")) if vid else "")

    verdict = result.get("verdict")
    nid, pid = result.get("node_id"), result.get("position_id")
    # узлы дерева + смысловые совпадения из других обсуждений: id, которых мы
    # не показывали, модель назвать не может (та же защита, что у place_id)
    nodes = {n["id"]: n for n in branch}
    nodes.update({n["id"]: n for n in similar})
    known = {p["id"]: p for p in positions}
    # the parent itself is what the draft replies to — pointing at it is noise
    if verdict in ("answered", "countered", "said") and nid in nodes and nid != body.connect_to:
        out.update(verdict=verdict, node_id=nid,
                   # «ты это уже писал» и «это уже сказано» — разные подсказки
                   node_own=bool(author and nodes[nid].get("author_id") == author["id"]),
                   target_text=nodes[nid]["text"],
                   # корень нужен, чтобы UI открыл узел из ДРУГОГО обсуждения
                   node_root=nodes[nid].get("topic_root_id") or root_now,
                   node_topic=nodes[nid].get("topic_title") or "",
                   note=str(result.get("note") or ""))
    elif verdict in ("similar", "covered") and pid in known:
        out.update(verdict=verdict, position_id=pid,
                   headline=known[pid]["headline"],
                   note=str(result.get("note") or ""))
    # Пишем то, что реально УВИДЕЛ автор (out), а не сырой ответ модели: сырой
    # проходит проверку id и вида, и разбирать потом надо именно показанное.
    await _log_ai(author, "review", text, out,
                  connect_to=body.connect_to, root_kind=root_kind)
    return out


# ------------------------------------------------------- ИИ-компаньон (диалог)
# Разбор черновика выше — один ход: ИИ сказал, автор послушался или нет. Отсюда
# начинается разговор: автор может возразить («нет, я о другом»), и компаньон
# уточняет. Это стало обязательным, когда мы убрали правку опубликованного
# текста (vault: decisions/edit-delete-window): думать вместе теперь можно
# только ДО отправки, и подумать надо по-настоящему.
#
# Состояния на сервере нет: история приходит в запросе и умирает вместе с
# публикацией. Черновик — ещё не высказывание, и хранить его дольше, чем нужно
# автору, значит держать у себя то, чего человек не публиковал.
class CompanionTurn(BaseModel):
    role: str                              # author | companion
    text: str


class CompanionIn(BaseModel):
    text: str                              # текущий черновик
    connect_to: int | None = None
    history: list[CompanionTurn] = []
    scope: str = "near"


# Потолок разговора: каждый ход — вызов LLM из гранта автора, а компаньон,
# который готов болтать бесконечно, превращается из помощи в способ прожечь
# бюджет. Десять ходов — заведомо больше, чем нужно, чтобы додумать один довод.
COMPANION_MAX_TURNS = int(os.environ.get("COMPANION_MAX_TURNS", "25"))


# Разговор с компаньоном платформа НЕ хранит (vault: ai-navigator-draft-review):
# он умирает вместе с публикацией. На время закрытых тестов этого мало — понять,
# что именно правил компаньон и послушался ли автор, постфактум нечем. Поэтому
# необязательный лог: путь в COMPANION_LOG, пусто — ничего не пишется. Это файл
# рядом с сервером, а не таблица: модель данных и решение об эфемерности
# остаются в силе, а выключается лог одной строкой перед открытой регистрацией.
COMPANION_LOG = os.environ.get("COMPANION_LOG")


# Лог в БАЗЕ — то, ради чего он вообще нужен на проде: файл внутри контейнера
# Railway не переживает передеплой, и наблюдать по нему нельзя. Пишем каждое
# обращение к ИИ вокруг черновика: разбор, разговор с компаньоном и precheck.
# Ошибка записи не имеет права ронять разговор, ради которого лог и ведётся.
async def _log_ai(author, kind, draft, result, connect_to=None,
                  root_kind=None, history=None):
    if not author:
        return
    try:
        await db.add_companion_entry(
            author["id"], kind, draft, result,
            connect_to=connect_to, root_kind=root_kind, history=history)
    except Exception:
        log.warning("не удалось записать разговор с ИИ в базу", exc_info=True)


def _log_companion(author, body, out):
    if not COMPANION_LOG:
        return
    try:
        with open(COMPANION_LOG, "a", encoding="utf-8") as f:
            f.write(json.dumps({
                "ts": datetime.now(timezone.utc).isoformat(),
                "author_id": author["id"],
                "author": author.get("username") or author.get("name"),
                "connect_to": body.connect_to,
                "scope": body.scope,
                "draft": body.text,
                "history": [h.model_dump() for h in body.history],
                "reply": out.get("reply"),
                "suggestion": out.get("suggestion"),
            }, ensure_ascii=False) + "\n")
    except Exception:
        # лог наблюдения не должен ронять разговор, ради которого он ведётся
        log.warning("не удалось записать лог компаньона", exc_info=True)


@app.post("/api/draft/companion", dependencies=[Depends(verified_author)])
async def draft_companion(body: CompanionIn, author=Depends(verified_author)):
    text = body.text.strip()
    if not text:
        raise HTTPException(400, "пустой черновик")
    # Ходы автора — половина истории (вторая половина ответы компаньона). Счёт
    # по ним, а не по длине списка: автор считает СВОИ реплики, и «осталось
    # два» должно значить два его хода, а не два элемента массива.
    turns_used = sum(1 for h in body.history if h.role == "author") + 1
    if turns_used > COMPANION_MAX_TURNS:
        raise HTTPException(
            400, f"разговор дошёл до потолка в {COMPANION_MAX_TURNS} ходов — "
                 f"публикуй или начни заново")
    parent, branch, problem = None, [], None
    if body.connect_to is not None:
        parent = await db.get_node(body.connect_to)
        if parent is None:
            raise HTTPException(404, f"connect_to node {body.connect_to} not found")
        root_id = parent.get("topic_root_id") or await db.topic_root_of(body.connect_to)
        branch = await topic_context(root_id, body.connect_to, text)
        problem = await problem_context(root_id, text)
    neighbours = await suggest_problems(
        text, limit=8 if body.scope == "map" else 4,
        exclude_id=parent.get("topic_root_id") if parent else None)
    similar = await similar_nodes(
        text, exclude_ids=[n["id"] for n in branch] + ([body.connect_to] if body.connect_to else []))
    await spend_llm(author)
    try:
        out = await asyncio.to_thread(
            pools_mod.companion_reply, text,
            [h.model_dump() for h in body.history], parent, branch, neighbours,
            turns_left=max(0, COMPANION_MAX_TURNS - turns_used), similar=similar,
            lang=await _author_lang(author, text, [h.model_dump() for h in body.history]),
            problem=problem, author_id=author["id"])
    except Exception as e:
        # молчаливого компаньона автор принял бы за «всё в порядке» — а это не
        # проверка, это разговор, и его обрыв надо назвать вслух
        raise HTTPException(502, f"компаньон не ответил, попробуй ещё раз: {e}")
    _log_companion(author, body, out)
    await _log_ai(author, "companion", body.text, out,
                  connect_to=body.connect_to,
                  history=[h.model_dump() for h in body.history])
    # Остаток ходов виден и автору, и самому компаньону: внезапный отказ на
    # одиннадцатом ходу читается как поломка, а не как правило.
    out["turns_left"] = max(0, COMPANION_MAX_TURNS - turns_used)
    return out


# Atomization (vault: exploration-atomization): an EXPLORATION is cut — with
# the author's consent — into typed atoms grouped by theme, so the community
# can engage each point separately. Two steps: /atomize proposes a preview
# (nothing written), the author edits it client-side, /atomize/confirm
# materializes the approved atoms. Atoms carry NO LLM base score — the
# exploration was scored as a whole and the accrual formula averages rather
# than sums, so unscored atoms neither farm nor drag PoI; they live on
# community reactions. atom_group marks them as points under investigation,
# not positions the author has taken.
class AtomIn(BaseModel):
    type: str                              # argument / question / detail / proposal
    text: str
    group: str | None = None


class AtomizeConfirmIn(BaseModel):
    atoms: list[AtomIn]


_ATOM_KINDS = {"argument", "question", "detail", "proposal"}


async def _own_exploration_or_403(node_id: int, author):
    node = await db.get_node(node_id)
    if node is None:
        raise HTTPException(404, f"node {node_id} not found")
    if node.get("kind") != "exploration":
        raise HTTPException(400, "атомизация применима только к исследованию")
    if node.get("author_id") != author["id"]:
        raise HTTPException(403, "атомизировать разбор может только его автор")
    return node


@app.post("/api/nodes/{node_id}/atomize", dependencies=[Depends(llm_budget)])
async def atomize_preview(node_id: int, author=Depends(current_author)):
    node = await _own_exploration_or_403(node_id, author)
    # already atomized -> don't spend a (paid) LLM call proposing a second cut
    # the confirm would refuse to materialize anyway (idempotent)
    if await db.atom_children(node_id):
        return {"groups": [], "already_atomized": True}
    try:
        result = await asyncio.to_thread(pools_mod.atomize, node["text"])
    except Exception as e:
        raise HTTPException(502, f"атомизация не удалась: {e}")
    groups = []
    for g in (result.get("groups") or []):
        atoms = [{"type": a.get("type"), "text": str(a.get("text") or "").strip()}
                 for a in (g.get("atoms") or []) if isinstance(a, dict)]
        atoms = [a for a in atoms if a["type"] in _ATOM_KINDS and a["text"]]
        if atoms:
            groups.append({"title": str(g.get("title") or "").strip() or "разбор",
                           "atoms": atoms})
    return {"groups": groups}


@app.post("/api/nodes/{node_id}/atomize/confirm")
async def atomize_confirm(node_id: int, body: AtomizeConfirmIn,
                          author=Depends(verified_author)):
    node = await _own_exploration_or_403(node_id, author)
    if not (1 <= len(body.atoms) <= 24):
        raise HTTPException(400, "нужно от 1 до 24 атомов")
    for a in body.atoms:
        if a.type not in _ATOM_KINDS or not a.text.strip():
            raise HTTPException(400, "каждый атом: непустой текст и тип "
                                     "argument/question/detail/proposal")
    root_id = node.get("topic_root_id") or await db.topic_root_of(node_id)
    atoms = [{"text": a.text.strip(), "kind": a.type,
              "group": (a.group or "разбор").strip() or "разбор"}
             for a in body.atoms]
    # idempotent: a repeat confirm (double-click / retry) returns the atoms
    # already created instead of duplicating them; all writes are one transaction
    created, already = await db.add_atoms_once(node_id, root_id, author["id"], atoms)
    _spawn(_embed_pending())
    if not already:
        hub.publish({"type": "atoms_created", "node_id": node_id,
                     "count": len(created)})
    return {"created": created, "already_atomized": already}


# The append-only event log (audit layer, Layer 1): every argument and every
# vote, visible piece by piece. Poll with ?after_id= for incremental reads.
@app.get("/api/log")
async def get_log(after_id: int = 0, limit: int = 200):
    return await db.get_events(after_id, max(1, min(1000, limit)))


@app.get("/api/events")
async def events():
    """Server-Sent Events: one pulse per real node/edge addition."""
    async def gen():
        async for data in hub.subscribe():
            yield f"data: {data}\n\n"

    return StreamingResponse(
        gen(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


# Serve the front-ends from static/: index.html is the tree UI, graph.html is
# the flat graph — problem map and branches in layers (vault:
# decisions/2026-09-15-flat-graph; the 3D force view it replaced is in git).
#
# dialogue-admin.html is the solo test bench: it shows testers' transcripts.
# Routes declared before the mount win, so it is gated here rather than in the
# page itself.
static_dir = Path(__file__).parent.parent / "static"


def _dev_page(name: str):
    """Serve an admin-only page when DEV_TOOLS is on; 404 otherwise.

    Declared as an explicit route, NOT a catch-all `/{page}`: a catch-all
    would shadow the mount below and break every other root-level asset
    (app.js, tree.js, index.html).

    Only dialogue-admin.html lives here — it shows testers' full transcripts.
    graph.html stays open to everyone: it is a read-only view of the graph,
    and the header links to it.
    """
    async def handler():
        if not DEV_TOOLS:
            raise HTTPException(404)
        return FileResponse(static_dir / name)
    return handler


app.get("/dialogue-admin.html", include_in_schema=False)(
    _dev_page("dialogue-admin.html"))


@app.get("/u/{username}", include_in_schema=False)
async def public_profile_page(username: str):
    """Every account has a permanent, shareable address: /u/<login>.

    One page serves them all — it reads the name out of its own URL and asks
    /api/u/<name> for the content. Declared above the mount, and under /u/ so
    it cannot collide with a file in static/.
    """
    return FileResponse(static_dir / "u.html")


# Кэш index.html для страниц узлов: файл читается с диска один раз и заново —
# только когда изменился (mtime). Без кэша каждая ссылка на узел стоила бы
# чтения 40 КБ, а страница узла — самый частый вход извне.
_INDEX_CACHE: tuple[float, str] | None = None


def _index_html() -> str:
    global _INDEX_CACHE
    path = static_dir / "index.html"
    mtime = path.stat().st_mtime
    if _INDEX_CACHE is None or _INDEX_CACHE[0] != mtime:
        _INDEX_CACHE = (mtime, path.read_text(encoding="utf-8"))
    return _INDEX_CACHE[1]


def _meta_text(value: str, limit: int = 200) -> str:
    """Одна строка для описания ссылки: без переносов и с многоточием."""
    t = " ".join(str(value or "").split())
    return t if len(t) <= limit else t[:limit].rstrip(" ,.;:—-") + "…"


@app.get("/n/{node_id}", include_in_schema=False)
async def node_page(node_id: str, request: Request):
    """Постоянный адрес одного узла: /n/123 — ссылка на место в обсуждении.

    Отдаёт то же дерево (index.html), но с подставленными title/description и
    OG-тегами узла: ссылка, отправленная в чат, должна показывать, о чём спор,
    а не общее «Noosphere». Те же теги читают внешние ИИ — узел становится
    адресуемой единицей корпуса, а не куском SPA (vault: публичный корпус).

    Сам показ узла делает фронт: он читает номер из своего же адреса. Здесь —
    только оболочка, поэтому неизвестный номер отдаёт страницу как есть, а не
    404: дерево само скажет «узел не найден», и человек остаётся в интерфейсе.
    """
    page = _index_html()
    lang = i18n.request_lang(request)
    node = None
    if node_id.isdigit():
        node = await db.get_node_full(int(node_id))
    if node is None:
        return HTMLResponse(page)
    # превью собрано на языке запроса — и страница говорит, на каком
    page = page.replace('<html lang="ru">', f'<html lang="{lang}">', 1)

    is_root = node.get("topic_root_id") in (None, node["id"])
    label = graphview.node_label(node, is_root=is_root)
    desc = _meta_text(node.get("text"))
    if node.get("retracted_at"):
        # Отозванный довод («больше не настаиваю») остаётся читаемым, но
        # превью не должно выдавать его за живую позицию автора.
        desc = i18n.tr(lang, "Довод отозван автором.") + " " + desc
    if not is_root:
        root = await db.get_node_full(node["topic_root_id"])
        if root:
            desc = desc + " — " + i18n.tr(lang, "в обсуждении «{0}»").replace(
                "{0}", _meta_text(graphview.node_label(root, is_root=True), 90))
    e = html_mod.escape
    url = str(request.url).split("?")[0]
    meta = (
        f"<title>{e(_meta_text(label, 120))} — Noosphere</title>\n"
        f'<meta name="description" content="{e(desc)}" />\n'
        f'<meta property="og:site_name" content="Noosphere" />\n'
        f'<meta property="og:type" content="article" />\n'
        f'<meta property="og:url" content="{e(url)}" />\n'
        f'<meta property="og:title" content="{e(_meta_text(label, 120))}" />\n'
        f'<meta property="og:description" content="{e(desc)}" />\n'
        f'<meta name="twitter:card" content="summary" />'
    )
    return HTMLResponse(page.replace(
        "<title>Noosphere — Дерево обсуждений</title>", meta, 1))


# ------------------------------------------------------------ карта мнений
# vault: decisions/2026-09-25-opinion-map. Позиция — где стоит человек; числа
# только из журналов (app/opinion_db). Модель здесь не зовётся нигде, кроме
# подсказки места в маршрутизаторе, — и та только предлагает.
from . import opinion_db  # noqa: E402


def _opinion_400(e):
    return HTTPException(400, str(e))


class StanceIn(BaseModel):
    topic_root_id: int
    position_id: int | None = None       # None — «без позиции»
    cause_node_id: int | None = None     # довод, из-за которого переходит


class ExposureIn(BaseModel):
    node_id: int
    response: str                        # shown | convinced | partial | not_convinced


class NodeRefIn(BaseModel):
    node_id: int


class AcceptIn(BaseModel):
    question_id: int
    answer_id: int
    action: str = "accept"               # accept | withdraw


class MergeIn(BaseModel):
    source_id: int
    target_id: int


class SplitPartIn(BaseModel):
    headline: str
    composed: str | None = None
    node_ids: list[int] = []


class SplitIn(BaseModel):
    position_id: int
    parts: list[SplitPartIn]


class OpinionSettingsIn(BaseModel):
    sort: str | None = None
    blind_first_answer: bool | None = None
    top_k: int | None = None
    accept_share: float | None = None
    min_positions: int | None = None


@app.get("/api/opinion/topic/{topic_root_id}")
async def opinion_topic(topic_root_id: int, request: Request, period: str = "30",
                        sort: str | None = None, seed: int | None = None):
    viewer = await optional_author(request)
    try:
        out = await opinion_db.topic_view(topic_root_id, period, sort,
                                          viewer["id"] if viewer else None, seed)
        out["caption"] = i18n.tr(i18n.request_lang(request), out.get("caption"))
        return out
    except opinion_db.OpinionError as e:
        raise HTTPException(404 if "нет" in str(e) else 400, str(e))


@app.get("/api/opinion/position/{position_id}")
async def opinion_position(position_id: int, request: Request, period: str = "30",
                           at: str | None = None):
    viewer = await optional_author(request)
    try:
        pos = await db.get_position(position_id)
        if pos is None:
            raise HTTPException(404, "позиции нет")
        # вчерашние и более ранние снимки дописываются при чтении — дёшево,
        # если уже есть, и не требует отдельного крона
        await opinion_db.ensure_daily(pos["topic_root_id"])
        out = await opinion_db.position_view(position_id, period, at,
                                             viewer["id"] if viewer else None)
        out["caption"] = i18n.tr(i18n.request_lang(request), out.get("caption"))
        return out
    except opinion_db.OpinionError as e:
        raise _opinion_400(e)


@app.get("/api/opinion/me/{topic_root_id}")
async def opinion_me(topic_root_id: int, author=Depends(current_author)):
    return await opinion_db.my_view(topic_root_id, author["id"])


@app.post("/api/opinion/stance")
async def opinion_stance(body: StanceIn, author=Depends(verified_author)):
    try:
        res = await opinion_db.set_stance(author["id"], body.topic_root_id,
                                          body.position_id, body.cause_node_id)
    except opinion_db.OpinionError as e:
        raise _opinion_400(e)
    hub.publish({"type": "opinion_changed", "topic_root_id": body.topic_root_id})
    return res


@app.post("/api/opinion/exposure")
async def opinion_exposure(body: ExposureIn, author=Depends(verified_author)):
    try:
        return await opinion_db.record_exposure(author["id"], body.node_id, body.response)
    except opinion_db.OpinionError as e:
        raise _opinion_400(e)


@app.post("/api/opinion/undo")
async def opinion_undo(body: NodeRefIn, author=Depends(verified_author)):
    try:
        return await opinion_db.undo_response(author["id"], body.node_id)
    except opinion_db.OpinionError as e:
        raise _opinion_400(e)


@app.post("/api/opinion/join")
async def opinion_join(body: NodeRefIn, author=Depends(verified_author)):
    try:
        return await opinion_db.join_node(author["id"], body.node_id)
    except opinion_db.OpinionError as e:
        raise _opinion_400(e)


@app.post("/api/opinion/accept")
async def opinion_accept(body: AcceptIn, author=Depends(verified_author)):
    try:
        return await opinion_db.accept_answer(author["id"], body.question_id,
                                              body.answer_id, body.action)
    except opinion_db.OpinionError as e:
        raise _opinion_400(e)


class RouteIn(BaseModel):
    topic_root_id: int
    text: str
    action: str = "refute"               # support | qualify | refute | question
    target_id: int | None = None         # на что отвечает; None — «моей позиции нет»


@app.post("/api/opinion/route")
async def opinion_route(body: RouteIn, author=Depends(verified_author)):
    """Маршрутизатор ответа: ПРЕДЛАГАЕТ, ничего не публикует.

    Сначала — почти такой же узел в этом обсуждении (эмбеддинги поверх языков):
    «это уже сказано — присоединиться?». Иначе — место: к чему привязать, какой
    тип, к какой позиции относится. Модель эмбеддингов не загружена — поиск по
    буквам (точное совпадение), подсказка места — по цели ответа (fail-open).
    """
    from . import opinionmap as om
    text = body.text.strip()
    if not text:
        raise HTTPException(400, "пустой текст")
    if body.action not in om.ACTION_EDGE:
        raise HTTPException(400, "action: support | qualify | refute | question")
    root = await db.get_node(body.topic_root_id)
    if root is None or root.get("topic_root_id") != body.topic_root_id:
        raise HTTPException(404, "обсуждения нет")
    target = None
    if body.target_id is not None:
        target = await db.get_node(body.target_id)
        if target is None or target.get("topic_root_id") != body.topic_root_id:
            raise HTTPException(400, "цель ответа не в этом обсуждении")
    qvec = await embed_mod.query_vector(text) if embed_mod.ENABLED else None
    near = []
    if qvec is not None:
        near = [n for n in await db.semantic_nodes(
                    qvec, embed_mod.MODEL, om.PLACE_SIM, 40,
                    exclude_ids=[body.topic_root_id])
                if n["topic_root_id"] == body.topic_root_id]
    else:
        near = [dict(n, sim=1.0) for n in await db.nodes_with_text(body.topic_root_id, text)]
    dups = [n for n in near if n["sim"] >= om.DUP_SIM and n["id"] != body.target_id][:3]
    async with db._pool_or_raise().acquire() as conn:
        cards = await opinion_db._node_cards(conn, [n["id"] for n in near[:6]]
                                             + ([target["id"]] if target else []))
        joins = {r["node_id"]: r["n"] for r in await conn.fetch(
            "SELECT node_id, count(*) AS n FROM node_joins WHERE node_id = ANY($1::int[]) "
            "GROUP BY node_id", [n["id"] for n in dups])}
        place_node = target["id"] if target else (
            near[0]["id"] if near and body.action != "support" else None)
        pos = None
        for nid in ([place_node] if place_node else []) + [n["id"] for n in near[:3]]:
            pos = await conn.fetchrow(
                "SELECT p.id, p.headline AS title FROM position_nodes pn "
                "JOIN positions p ON p.id = pn.position_id "
                "WHERE pn.node_id = $1 AND pn.topic_root_id = $2 LIMIT 1",
                nid, body.topic_root_id)
            if pos:
                break
    edge = om.ACTION_EDGE[body.action]
    return {
        "embed": qvec is not None,
        "duplicates": [{**cards[n["id"]], "sim": n["sim"], "joins": joins.get(n["id"], 0)}
                       for n in dups],
        "placement": {
            "target": cards.get(place_node) if place_node else None,
            "edge_type": edge, "edge_label": om.EDGE_WORD[edge],
            "position": dict(pos) if pos else None,
            "alternatives": [cards[n["id"]] for n in near[:4]
                             if n["id"] != place_node and n["id"] in cards][:3],
        },
    }


@app.post("/api/opinion/merge", dependencies=[Depends(admin_only)])
async def opinion_merge(body: MergeIn):
    try:
        return await opinion_db.merge_positions(body.source_id, body.target_id)
    except opinion_db.OpinionError as e:
        raise _opinion_400(e)


@app.post("/api/opinion/split", dependencies=[Depends(admin_only)])
async def opinion_split(body: SplitIn):
    try:
        return await opinion_db.split_position(
            body.position_id, [p.model_dump() for p in body.parts])
    except opinion_db.OpinionError as e:
        raise _opinion_400(e)


@app.put("/api/opinion/settings/{topic_root_id}", dependencies=[Depends(admin_only)])
async def opinion_settings(topic_root_id: int, body: OpinionSettingsIn):
    if body.sort is not None and body.sort not in ("size", "movement", "random"):
        raise HTTPException(400, "sort: size | movement | random")
    return await opinion_db.set_settings(topic_root_id, **body.model_dump())


# ------------------------------------------------------ сведения обсуждения
# vault: decisions/2026-09-28-info-sector. Факты, законы и опыт людей — слой
# обсуждения рядом с реестром. Мы не консультируем, а собираем доступное
# (Alex 28.09). ИИ — редактор при приёме и библиотекарь при ответе.
from . import info_ai, info_db  # noqa: E402


def _info_400(e):
    return HTTPException(400, str(e))


# Сколько чужих страниц сервер качает одновременно. Сверка ссылки — сетевой
# запрос в общем пуле потоков; без потолка пачка сведений со ссылкой на
# медленный сайт занимала весь пул, и вставали почта и модель (ревью 28.09, Б-2).
_FETCH_SLOTS = asyncio.Semaphore(int(os.environ.get("NOOSPHERE_FETCH_SLOTS", "4")))


async def _fetch_limited(fn, *args):
    async with _FETCH_SLOTS:
        return await asyncio.to_thread(fn, *args)


class InfoFactIn(BaseModel):
    title: str
    # пусто — «Другое» (validate_fact): форма больше не навязывает раздел, и null
    # отсюда давал 422 «проверьте поля» (проверка 29.09)
    section: str | None = None
    kind: str = "experience"
    country: str | None = None
    city: str | None = None
    office: str | None = None
    applies_to: str | None = None
    body: str | None = None
    when_text: str | None = None
    place_note: str | None = None
    source_url: str | None = None
    source_title: str | None = None
    source_quote: str | None = None
    # «похожее уже есть» — предупреждение, а не запрет (Alex 29.09): одна цитата
    # может подтверждать и другое утверждение; force=True — «опубликовать всё равно»
    force: bool = False


class InfoIntakeIn(BaseModel):
    text: str
    url: str | None = None


class InfoReportIn(BaseModel):
    verdict: str | None = None           # same | differs | None — снять
    note: str | None = None


class InfoAskIn(BaseModel):
    question: str
    country: str | None = None


# Сведения — слой обсуждения: адрес — корень обсуждения. Старые адреса со
# словом (/api/info/ua-eu) ещё понимаются: info_db.topic_of ищет по нему
# обсуждение (vault: decisions/2026-09-28-info-sector, Alex 28.09).
async def _topic_or_404(root):
    try:
        return await info_db.topic_of(root)
    except info_db.InfoError as e:
        raise HTTPException(404, str(e))


@app.get("/api/info/fact/{fact_id}")
async def info_fact_place(fact_id: int):
    """Где сведение: ссылка #f29 должна открыть его обсуждение и страну."""
    place = await info_db.fact_place(fact_id)
    if not place:
        raise HTTPException(404, "Такого сведения нет — возможно, его сняли")
    return place


@app.get("/api/info/facts")
async def info_facts_by_id(ids: str = ""):
    """Карточки сведений по номерам — для блока «Опирается на сведения» под доводом."""
    nums = [int(x) for x in ids.split(",") if x.strip().isdigit()][:20]
    return await info_db.facts_brief(nums)


@app.get("/api/info/{root}/count")
async def info_count(root: int):
    """Сколько сведений у обсуждения — для кнопки «Сведения» под корнем."""
    return {"facts": (await info_db.counts_for([root])).get(root, 0)}


@app.get("/api/info/{root}")
async def info_topic(root: str, author=Depends(optional_author)):
    try:
        return await info_db.topic_view(root, me=author["id"] if author else None)
    except info_db.InfoError as e:
        raise HTTPException(404, str(e))


@app.get("/api/info/{root}/country/{country}")
async def info_country(root: str, country: str, author=Depends(optional_author)):
    try:
        return await info_db.country_view(root, country,
                                          me=author["id"] if author else None)
    except info_db.InfoError as e:
        raise HTTPException(404, str(e))


@app.post("/api/info/{root}/intake")
async def info_intake(root: str, body: InfoIntakeIn, author=Depends(verified_author)):
    """Черновик полей из свободного текста. Публикует человек, не модель."""
    t = await _topic_or_404(root)
    text = (body.text or "").strip()
    if len(text) < 10:
        raise HTTPException(400, "Напишите хотя бы пару предложений")
    url = (body.url or "").strip() or None
    if url and not info_db._public_host(url):
        raise HTTPException(400, "Ссылка не похожа на адрес страницы — проверьте её")
    sections = (await info_db.topic_view(t["id"]))["suggested_sections"]
    await spend_llm(author)
    page = await _fetch_limited(info_db.fetch_text, url) if url else None
    res = await asyncio.to_thread(info_ai.intake_sync, text, url, page, sections)
    res["page_read"] = page is not None if url else None
    # по этой ссылке сведения уже есть — показать до публикации
    res["same_source"] = await info_db.facts_with_source(t["id"], url) if url else []
    return res


@app.post("/api/info/{root}/facts")
async def info_add_fact(root: str, body: InfoFactIn, request: Request,
                        author=Depends(verified_author)):
    t = await _topic_or_404(root)
    data = body.model_dump()
    force = data.pop("force", False)
    try:
        info_db.validate_fact(data)
        # похожее (та же ссылка + та же или вложенная выдержка) уже есть —
        # предупреждаем, а публикует человек сам (Alex 29.09: «дубли —
        # предупреждением»); 409 с номером, клиент предлагает «всё равно»
        dup = None if force else await info_db.find_duplicate(
            t["id"], data.get("source_url"), data.get("source_quote"))
        if dup:
            raise HTTPException(409, {"message": f"Похожее сведение уже есть: #с{dup}. "
                                                 "Если это то же самое — отметьте его «у меня так же». "
                                                 "Если ваше о другом — опубликуйте всё равно.",
                                      "duplicate": dup})
        # лимит — до сверки: сверка ходит в сеть (ревью 28.09, Б-2)
        await info_db.fact_limit_left(author["id"])
    except info_db.InfoError as e:
        raise _info_400(e)
    # сверка до записи: сведение сразу выходит со своим статусом
    status = await _fetch_limited(info_db.check_quote, data["source_url"],
                                  data["source_quote"])
    if data["kind"] == "norm" and status != "verified":
        # «норма» обещает читателю текст закона или ведомства; несверенная
        # цитата этого не держит — сведение уходит пересказом источника
        data["kind"] = "report"
    try:
        fid = await info_db.add_fact(
            t["id"], data, author["id"], quote_status=status,
            checked_at=datetime.now(timezone.utc) if status != "none" else None)
    except info_db.InfoError as e:
        raise _info_400(e)
    await antiabuse.record(author["id"], antiabuse.client_ip(request), "action",
                           f"fact_add:{t['id']}")
    _spawn_billed(author, "фон:антиспам", spam.check(
        "fact", fid, author["id"],
        " — ".join(x for x in (data.get("title"), data.get("body"), data.get("source_quote")) if x),
        " — ".join(x for x in (t.get("title"), (t.get("text") or "")[:600]) if x)))
    return {"id": fid, "quote_status": status, "kind": data["kind"]}


@app.post("/api/info/facts/{fact_id}/report")
async def info_report(fact_id: int, body: InfoReportIn, request: Request,
                      author=Depends(verified_author)):
    try:
        await info_db.set_report(fact_id, author["id"], body.verdict, body.note)
    except info_db.InfoError as e:
        raise _info_400(e)
    if body.verdict:
        await antiabuse.record(author["id"], antiabuse.client_ip(request), "action",
                               f"fact:{fact_id}")
    return {"ok": True}


@app.delete("/api/info/facts/{fact_id}")
async def info_remove(fact_id: int, author=Depends(verified_author)):
    try:
        await info_db.remove_fact(fact_id, author["id"], admin=is_admin_author(author))
    except info_db.InfoError as e:
        raise _info_400(e)
    return {"ok": True}


@app.post("/api/info/{root}/ask")
async def info_ask(root: str, body: InfoAskIn, request: Request,
                   author=Depends(verified_author)):
    t = await _topic_or_404(root)
    q = (body.question or "").strip()
    if len(q) < 5:
        raise HTTPException(400, "Напишите вопрос хотя бы в несколько слов")
    # страна — выбранная в форме, иначе названная в вопросе: без этого
    # сведения страны не находились (QA 29.09: Чехия, Швеция)
    # несколько стран в вопросе — ищем по всем; «из Украины» — не страна вопроса
    countries = [body.country] if body.country in taxonomy.COUNTRIES \
        else info_db.countries_from_text(q)
    facts = await info_db.search(t["id"], q, countries)
    if facts:
        await spend_llm(author)
    res = await asyncio.to_thread(info_ai.ask_sync, q, facts, lang_mod.detect_language(q),
                                  countries)
    # заглушка «сведений нет» — текст сервера, а не ответ модели: переводим
    res["answer"] = i18n.tr(i18n.request_lang(request), res.get("answer"))
    res["facts"] = [{"id": f["id"], "title": f["title"], "country": f["country"],
                     "city": f["city"], "kind": f["kind"]} for f in facts]
    res["country"] = ", ".join(countries) or None
    return res


@app.post("/api/dev/info/recheck", dependencies=[Depends(admin_only)])
async def info_recheck(limit: int = 50):
    """Сторож свежести: заново сверить цитаты, которым пора. Звать по крону."""
    out = {}
    for f in await info_db.stale_facts(limit):
        st = await _fetch_limited(info_db.check_quote, f["source_url"], f["source_quote"])
        await info_db.set_quote_status(f["id"], st)
        out[f["id"]] = st
    return {"checked": len(out), "status": out}


@app.get("/api/dev/account-links", dependencies=[Depends(admin_only)])
async def account_links(min_size: int = 2):
    """Группы аккаунтов, похожих на одного владельца. Без адресов."""
    return await antiabuse.link_groups(min_size)


# ---- антиспам: разбор помеченного (app/spam.py). Только администратор:
# снять пометку ИИ или поставить свою. Снятую ИИ повторно не ставит.
class SpamIn(BaseModel):
    spam: bool
    reason: str | None = None


@app.get("/api/admin/spam")
async def admin_spam_list(author=Depends(current_author)):
    if not is_admin_author(author):
        raise HTTPException(403, "только для администратора")
    return await spam.listing()


@app.post("/api/admin/spam/{kind}/{item_id}")
async def admin_spam_set(kind: str, item_id: int, body: SpamIn,
                         author=Depends(current_author)):
    if not is_admin_author(author):
        raise HTTPException(403, "только для администратора")
    if kind not in ("node", "fact"):
        raise HTTPException(400, "kind: node или fact")
    if body.spam:
        ok = await spam.mark(kind, item_id, (body.reason or "").strip() or "спам (администратор)",
                             "admin", actor_id=author["id"])
    else:
        ok = await spam.clear(kind, item_id, author["id"])
    return {"ok": ok}


if static_dir.exists():
    app.mount("/", StaticFiles(directory=static_dir, html=True), name="static")
