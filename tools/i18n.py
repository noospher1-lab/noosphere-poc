#!/usr/bin/env python3
"""
Каталоги переводов (docs/I18N.md).

    python tools/i18n.py extract            # собрать исходные строки → locales/source.json
    python tools/i18n.py check [КОД…]       # что не переведено, что устарело, где сбиты {0}
    python tools/i18n.py export КОД [--all] # непереведённое → locales/todo.КОД.json
    python tools/i18n.py import КОД ФАЙЛ    # влить переведённый todo-файл в locales/КОД.json
    python tools/i18n.py new КОД "Название" # добавить язык
    python tools/i18n.py lint               # русский текст в JS мимо __()
    python tools/i18n.py stamp tos.en.html  # перевод документа сверен с исходником

Откуда берутся строки:
  web    — static/*.js: вызовы __("…") и __n(n, "одна", "две", "пять");
           static/*.html: текст и атрибуты (placeholder, title, aria-label, alt);
           справочники, которые веб показывает как есть (подветви, страны).
  server — app/*.py: detail у HTTPException, сообщения *Error/Locked,
           i18n.tr(lang, "…"), N_("…"); справочники, которые сервер
           переводит сам (ценности, вехи, направления, регионы).

Ключ — исходная русская строка со схлопнутыми пробелами. Только стандартная
библиотека Python.
"""

from __future__ import annotations

import ast
import json
import re
import sys
from html.parser import HTMLParser
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
LOCALES = ROOT / "locales"
STATIC = ROOT / "static"
APP = ROOT / "app"

# Админские страницы — для одного человека, их не переводим.
WEB_EXCLUDE = {"companion-admin.js", "dialogue-admin.js", "stats.js", "i18n.js",
               "companion-admin.html", "dialogue-admin.html", "stats.html"}
# Документы переводятся целиком отдельными файлами (tos.en.html), не по строкам.
WHOLE_DOCS = {"tos.html"}

CYR = re.compile(r"[А-Яа-яЁёІіЇїЄєҐґ]")
WS = re.compile(r"\s+")
PH = re.compile(r"\{\d+\}")
TAG = re.compile(r"</?[a-zA-Z][^>]*>")


def norm(s: str) -> str:
    return WS.sub(" ", s).strip()


# Категории множественного числа по CLDR — какие формы нужны переводчику.
PLURAL_FORMS = {
    "ru": ["one", "few", "many", "other"], "uk": ["one", "few", "many", "other"],
    "be": ["one", "few", "many", "other"], "pl": ["one", "few", "many", "other"],
    "cs": ["one", "few", "many", "other"], "sk": ["one", "few", "many", "other"],
    "lt": ["one", "few", "many", "other"], "sl": ["one", "two", "few", "other"],
    "hr": ["one", "few", "other"], "sr": ["one", "few", "other"], "bs": ["one", "few", "other"],
    "ro": ["one", "few", "other"], "lv": ["zero", "one", "other"],
    "ar": ["zero", "one", "two", "few", "many", "other"], "he": ["one", "two", "other"],
    "ga": ["one", "two", "few", "many", "other"], "cy": ["zero", "one", "two", "few", "many", "other"],
    "fr": ["one", "many", "other"], "es": ["one", "many", "other"], "it": ["one", "many", "other"],
    "pt": ["one", "many", "other"], "ca": ["one", "many", "other"],
    "zh": ["other"], "ja": ["other"], "ko": ["other"], "vi": ["other"], "th": ["other"],
    "id": ["other"], "ms": ["other"], "ka": ["one", "other"], "tr": ["one", "other"],
}


def plural_forms(lang: str) -> list[str]:
    return PLURAL_FORMS.get(lang, ["one", "other"])


# ------------------------------------------------------------------ JS
def _js_decode(tok: str) -> str:
    q, body = tok[0], tok[1:-1]
    out, i = [], 0
    while i < len(body):
        c = body[i]
        if c != "\\":
            out.append(c); i += 1; continue
        i += 1
        if i >= len(body):
            break
        c = body[i]
        simple = {"n": "\n", "t": "\t", "r": "\r", "b": "\b", "f": "\f", "v": "\v", "0": "\0"}
        if c in simple:
            out.append(simple[c]); i += 1
        elif c == "x":
            out.append(chr(int(body[i + 1:i + 3], 16))); i += 3
        elif c == "u":
            if body[i + 1] == "{":
                j = body.index("}", i)
                out.append(chr(int(body[i + 2:j], 16))); i = j + 1
            else:
                out.append(chr(int(body[i + 1:i + 5], 16))); i += 5
        elif c == "\n":
            i += 1                          # продолжение строки
        else:
            out.append(c); i += 1           # \" \' \` \\ \$ и прочее — сам символ
    return "".join(out)


class JsScanner:
    """Минимальный лексер JS: строки, шаблоны, комментарии, регулярки.
    Нужен, чтобы находить __( только в коде, а не внутри строк."""

    REGEX_AFTER = set("(,=:[!&|?{};+-*%<>~^") | {""}
    REGEX_KW = {"return", "typeof", "case", "do", "else", "in", "of", "new", "delete", "void", "throw"}

    def __init__(self, src: str):
        self.s = src

    def tokens(self):
        return self._scan(0, False)[0]

    def _scan(self, i: int, in_expr: bool):
        """Токены от i; в выражении шаблона ${…} — до парной }.
        Код внутри ${…} разбирается так же, поэтому __() внутри шаблонов
        находится, а шаблон-обёртка даёт свой токен."""
        s, n = self.s, len(self.s)
        toks, prev, depth = [], "", 0
        while i < n:
            c = s[i]
            if c.isspace():
                i += 1; continue
            if s.startswith("//", i):
                j = s.find("\n", i); i = n if j < 0 else j; continue
            if s.startswith("/*", i):
                j = s.find("*/", i + 2); i = n if j < 0 else j + 2; continue
            if c in "\"'":
                j = i + 1
                while j < n and s[j] != c:
                    j += 2 if s[j] == "\\" else 1
                toks.append(("str", i, j + 1)); prev = "str"; i = j + 1; continue
            if c == "`":
                j, has_expr, inner = i + 1, False, []
                while j < n:
                    if s[j] == "\\":
                        j += 2; continue
                    if s[j] == "`":
                        break
                    if s.startswith("${", j):
                        has_expr = True
                        sub, j = self._scan(j + 2, True)
                        inner.extend(sub); j += 1; continue
                    j += 1
                toks.append(("tplx" if has_expr else "tpl", i, j + 1))
                toks.extend(inner)
                prev = "str"; i = j + 1; continue
            if c == "/" and (prev in self.REGEX_AFTER or prev in self.REGEX_KW):
                j, cls = i + 1, False
                while j < n and (s[j] != "/" or cls):
                    if s[j] == "\\":
                        j += 2; continue
                    if s[j] == "[": cls = True
                    elif s[j] == "]": cls = False
                    elif s[j] == "\n": break
                    j += 1
                j += 1
                while j < n and s[j].isalpha():
                    j += 1
                toks.append(("re", i, j)); prev = "re"; i = j; continue
            if c.isalnum() or c in "_$":
                j = i
                while j < n and (s[j].isalnum() or s[j] in "_$"):
                    j += 1
                toks.append(("id", i, j)); prev = s[i:j]; i = j; continue
            if c == "{":
                depth += 1
            elif c == "}":
                if in_expr and depth == 0:
                    return toks, i
                depth -= 1
            toks.append(("p", i, i + 1)); prev = c; i += 1
        return toks, i


def _string_value(src, kind, a, b):
    tok = src[a:b]
    if kind == "str":
        return _js_decode(tok)
    if kind == "tpl":
        return _js_decode(tok)                  # `…` без ${} — те же экранирования
    return None


def js_calls(src: str):
    """[(вид, ключ, номер строки)] для __("…") и __n(n, "…", …)."""
    toks = list(JsScanner(src).tokens())
    out = []
    for k, (kind, a, b) in enumerate(toks):
        if kind != "id" or src[a:b] not in ("__", "__n"):
            continue
        if k > 0 and toks[k - 1][0] == "p" and src[toks[k - 1][1]] == ".":
            continue
        if k + 1 >= len(toks) or src[toks[k + 1][1]:toks[k + 1][2]] != "(":
            continue
        line = src.count("\n", 0, a) + 1
        j = k + 2
        if src[a:b] == "__":
            parts, ok = [], True
            while j < len(toks):
                tk, ta, tb = toks[j]
                v = _string_value(src, tk, ta, tb)
                if v is None:
                    ok = False; break
                parts.append(v); j += 1
                nxt = src[toks[j][1]:toks[j][2]] if j < len(toks) else ""
                if nxt == "+":
                    j += 1; continue
                if nxt not in (",", ")"):
                    ok = False
                break
            if ok and parts:
                out.append(("msg", "".join(parts), line))
        else:
            depth = 0                                     # пропустить первый аргумент
            while j < len(toks):
                t = src[toks[j][1]:toks[j][2]]
                if t in "([{":
                    depth += 1
                elif t in ")]}":
                    if depth == 0:
                        break
                    depth -= 1
                elif t == "," and depth == 0:
                    j += 1; break
                j += 1
            forms = []
            while j < len(toks):
                tk, ta, tb = toks[j]
                v = _string_value(src, tk, ta, tb)
                if v is None:
                    break
                forms.append(v); j += 1
                if j < len(toks) and src[toks[j][1]:toks[j][2]] == ",":
                    j += 1; continue
                break
            if forms:
                out.append(("plural", "|".join(norm(f) for f in forms), line))
    return out


def js_unwrapped(src: str):
    """Русские строки в коде, которые не стоят внутри __()/__n() — для lint."""
    toks = list(JsScanner(src).tokens())
    inside = set()
    for k, (kind, a, b) in enumerate(toks):
        if kind == "id" and src[a:b] in ("__", "__n") and k + 1 < len(toks) and src[toks[k + 1][1]] == "(":
            depth, j = 0, k + 1
            while j < len(toks):
                t = src[toks[j][1]:toks[j][2]]
                if t in "([{": depth += 1
                elif t in ")]}":
                    depth -= 1
                    if depth == 0: break
                inside.add(j); j += 1
    out = []
    for k, (kind, a, b) in enumerate(toks):
        if kind not in ("str", "tpl", "tplx") or k in inside:
            continue
        text = src[a:b] if kind != "tplx" else _template_text(src[a:b])
        # ключ объекта { "Масштаб": … } — данные, не подпись
        before = src[toks[k - 1][1]] if k > 0 else ""
        after = src[toks[k + 1][1]] if k + 1 < len(toks) else ""
        if after == ":" and before in "{,":
            continue
        if CYR.search(text.replace("#с", "")):
            out.append((src.count("\n", 0, a) + 1, text[:70].replace("\n", " ")))
    return out


def _template_text(tok: str) -> str:
    """Текст шаблона без ${…}: русское внутри выражений проверяется отдельно."""
    out, i, depth = [], 0, 0
    while i < len(tok):
        if tok.startswith("${", i) and (i == 0 or tok[i - 1] != "\\"):
            depth += 1; i += 2; continue
        if depth:
            if tok[i] == "{": depth += 1
            elif tok[i] == "}": depth -= 1
            i += 1; continue
        out.append(tok[i]); i += 1
    return "".join(out)


# ------------------------------------------------------------------ HTML
class HtmlTexts(HTMLParser):
    ATTRS = {"placeholder", "title", "aria-label", "alt", "data-tip"}
    SKIP = {"script", "style", "textarea", "code", "pre"}
    VOID = {"br", "img", "input", "meta", "link", "hr", "source", "wbr", "area", "col", "embed", "param", "track"}

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.stack, self.out, self.no = [], [], 0

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        if tag not in self.VOID:
            self.stack.append((tag, "data-no-i18n" in a))
        for k, v in attrs:
            if k in self.ATTRS and v and CYR.search(v):
                self.out.append((norm(v), self.getpos()[0]))
        if tag == "meta" and a.get("content") and CYR.search(a["content"]) and \
                (a.get("name") == "description" or (a.get("property") or "").startswith("og:")):
            self.out.append((norm(a["content"]), self.getpos()[0]))
        if tag == "input" and a.get("type") in ("button", "submit") and CYR.search(a.get("value") or ""):
            self.out.append((norm(a["value"]), self.getpos()[0]))

    def handle_endtag(self, tag):
        while self.stack and self.stack[-1][0] != tag:
            self.stack.pop()
        if self.stack:
            self.stack.pop()

    def handle_data(self, d):
        if any(t in self.SKIP or no for t, no in self.stack):
            return
        t = norm(d)
        if t and CYR.search(t):
            self.out.append((t, self.getpos()[0]))


# ------------------------------------------------------------------ Python
def _py_template(node):
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return node.value
    if isinstance(node, ast.JoinedStr):
        out, i = [], 0
        for v in node.values:
            if isinstance(v, ast.Constant):
                out.append(str(v.value))
            else:
                out.append("{%d}" % i); i += 1
        return "".join(out)
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Add):
        a, b = _py_template(node.left), _py_template(node.right)
        if a is not None and b is not None:
            # нумерация плейсхолдеров сквозная
            shift = len(PH.findall(a))
            b = PH.sub(lambda m: "{%d}" % (int(m.group(0)[1:-1]) + shift), b)
            return a + b
    return None


def py_messages(path: Path):
    tree = ast.parse(path.read_text(encoding="utf-8"))
    out = []
    for n in ast.walk(tree):
        if not isinstance(n, ast.Call):
            continue
        fn = n.func.id if isinstance(n.func, ast.Name) else (n.func.attr if isinstance(n.func, ast.Attribute) else "")
        args = []
        if fn == "HTTPException":
            d = n.args[1] if len(n.args) > 1 else next((k.value for k in n.keywords if k.arg == "detail"), None)
            if isinstance(d, ast.Dict):
                for k, v in zip(d.keys, d.values):
                    if isinstance(k, ast.Constant) and k.value == "message":
                        args.append(v)
            elif d is not None:
                args.append(d)
        elif fn.endswith("Error") or fn == "Locked" or fn == "N_":
            if n.args:
                args.append(n.args[0])
        elif fn == "tr" and len(n.args) >= 2:
            args.append(n.args[1])
        for a in args:
            t = _py_template(a)
            if t and CYR.search(t):
                out.append((norm(t), n.lineno))
    return out


def py_constant(path: Path, name: str):
    for n in ast.parse(path.read_text(encoding="utf-8")).body:
        if isinstance(n, ast.Assign) and any(isinstance(t, ast.Name) and t.id == name for t in n.targets):
            return ast.literal_eval(n.value)
    return None


def vocab():
    """Справочники: что переводит веб (значения фильтров) и что — сервер."""
    sys.path.insert(0, str(ROOT))
    from app import points, taxonomy, values          # чистые модули без БД
    web, server = [], []
    for d in taxonomy.DOMAINS:
        server.append(d["name"])
        web.extend(d["subs"])                         # подветвь — значение фильтра
    # часть света, регион, союз, страна — значения фильтров и полей: переводит веб при показе
    for part in taxonomy.GEO_TREE:
        web.append(part["name"])
        for r in part.get("regions", []):
            web.append(r["name"])
    for u in taxonomy.GEO_UNIONS:
        web.append(u["name"])
    web.extend(taxonomy.COUNTRIES)
    for v in values.VALUES.values():
        server += [v["name"], v["meaning"]]
        web += [v["name"]]                            # имя ценности и в вебе бывает строкой
    # разделы сведений — подписи, которые сами люди выбирают из списка
    web += ["Закон-основание", "Права и равенство", "Масштаб", "Продление защиты",
            "Переход на вид на жительство", "Оспаривание в суде", "Что делать"]
    # имена на карте сведений (static/info-map.js): кроме стран таксономии там
    # есть территории (Гренландия, Джерси…) — подпись переводит info.js при показе
    imap = STATIC / "info-map.js"
    if imap.exists():
        web += re.findall(r'"([А-Яа-яЁё][^"]*)":\{"d"', imap.read_text(encoding="utf-8"))
    # темы тренажёра (app/dialogue.py): веб показывает их через __()
    topics = py_constant(APP / "dialogue.py", "TOPICS")
    web += [t["title"] for t in topics or []]
    # метка вида узла на карте мнений приходит с сервера как значение
    kind = py_constant(APP / "opinion_db.py", "KIND_LABEL")
    if isinstance(kind, dict):
        web += list(kind.values())
    for m in points.MILESTONES:
        server += [m["title"], m["hint"]]
    cap = py_constant(APP / "opinion_db.py", "CAPTION")
    if cap:
        server.append(cap)
    return [norm(x) for x in web if x], [norm(x) for x in server if x]


# ------------------------------------------------------------------ команды
def collect() -> dict:
    """Все исходные строки проекта: {"web": {ключ: {where, plural?}}, "server": …}."""
    web: dict[str, dict] = {}
    server: dict[str, dict] = {}

    def add(store, key, where, plural=False):
        if not key or not CYR.search(key):
            return
        e = store.setdefault(key, {"where": []})
        if plural:
            e["plural"] = True
        if where not in e["where"] and len(e["where"]) < 5:
            e["where"].append(where)

    for f in sorted(STATIC.glob("*.js")):
        if f.name in WEB_EXCLUDE:
            continue
        for kind, key, line in js_calls(f.read_text(encoding="utf-8")):
            add(web, norm(key) if kind == "msg" else key, f"{f.name}:{line}", kind == "plural")
    for f in sorted(STATIC.glob("*.html")):
        if f.name in WEB_EXCLUDE or f.name in WHOLE_DOCS or re.search(r"\.[a-z]{2,3}\.html$", f.name):
            continue
        p = HtmlTexts(); p.feed(f.read_text(encoding="utf-8"))
        for key, line in p.out:
            add(web, key, f"{f.name}:{line}")
    for f in sorted(APP.glob("*.py")):
        for key, line in py_messages(f):
            add(server, key, f"app/{f.name}:{line}")
    vw, vs = vocab()
    for k in vw:
        add(web, k, "vocab")
    for k in vs:
        add(server, k, "vocab")
    return {"web": dict(sorted(web.items())), "server": dict(sorted(server.items()))}


def extract():
    data = collect()
    web, server = data["web"], data["server"]
    (LOCALES / "source.json").write_text(json.dumps(data, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    print(f"web: {len(web)} строк, server: {len(server)} → locales/source.json")


def load(path: Path) -> dict:
    return json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}


def languages() -> dict:
    return load(LOCALES / "languages.json")


def _problems(src_key: str, val, plural: bool) -> list[str]:
    out = []
    vals = list(val.values()) if isinstance(val, dict) else [val]
    if plural and not isinstance(val, dict):
        out.append("для числа нужен объект форм {one, few, …}")
    want_ph = sorted(set(PH.findall(src_key.split("|")[0] if plural else src_key)))
    for v in vals:
        if not isinstance(v, str) or not v:
            continue
        if sorted(set(PH.findall(v))) != want_ph and not plural:
            out.append(f"подстановки {want_ph} ≠ {sorted(set(PH.findall(v)))}")
        if len(TAG.findall(v)) != len(TAG.findall(src_key)) and not plural:
            out.append("разметка: число тегов не совпадает")
    return out


DOC_STAMP = re.compile(r'<meta name="i18n-source" content="([^" ]+) sha256:([0-9a-f]+)"\s*/?>')


def doc_hash(name: str) -> str:
    import hashlib
    return hashlib.sha256((STATIC / name).read_bytes()).hexdigest()[:16]


def doc_status(name: str, code: str) -> str | None:
    """Перевод документа целиком: None — в порядке, иначе что не так."""
    stem, ext = name.rsplit(".", 1)
    path = STATIC / f"{stem}.{code}.{ext}"
    if not path.exists():
        return f"нет {path.name}"
    m = DOC_STAMP.search(path.read_text(encoding="utf-8"))
    if not m:
        return f"{path.name}: нет отметки <meta name=\"i18n-source\"> — tools/i18n.py stamp {path.name}"
    if m.group(2) != doc_hash(name):
        return (f"{path.name} устарел: {name} изменился после перевода — "
                f"обновите текст, затем tools/i18n.py stamp {path.name}")
    return None


def stamp(fname: str):
    """Отметить перевод документа как сверенный с текущим исходником."""
    path = STATIC / Path(fname).name
    stem, code, ext = path.name.rsplit(".", 2)
    src = f"{stem}.{ext}"
    if not (STATIC / src).exists():
        sys.exit(f"нет исходника {src}")
    text = path.read_text(encoding="utf-8")
    tag = f'<meta name="i18n-source" content="{src} sha256:{doc_hash(src)}" />'
    text = DOC_STAMP.sub(tag, text) if DOC_STAMP.search(text) else \
        text.replace('<meta charset="utf-8" />', '<meta charset="utf-8" />\n' + tag, 1)
    path.write_text(text, encoding="utf-8")
    print(f"{path.name}: сверен с {src}")


def check(codes: list[str]):
    src = load(LOCALES / "source.json")
    if not src:
        sys.exit("нет locales/source.json — сначала extract")
    cfg = languages()
    codes = codes or [l["code"] for l in cfg["languages"] if l["code"] != cfg["source"]]
    bad = 0
    for code in codes:
        cat = load(LOCALES / f"{code}.json")
        print(f"\n[{code}]")
        for sec in ("web", "server"):
            have = cat.get(sec) or {}
            keys = src.get(sec) or {}
            missing = [k for k in keys if not have.get(k)]
            stale = [k for k in have if k not in keys]
            issues = [(k, p) for k in keys if have.get(k) for p in _problems(k, have[k], keys[k].get("plural", False))]
            print(f"  {sec:6} всего {len(keys):5}  переведено {len(keys) - len(missing):5}  "
                  f"нет {len(missing):4}  устарело {len(stale):3}  ошибок {len(issues):3}")
            for k, p in issues[:15]:
                print(f"     ! {p}: {k[:80]}")
            bad += len(missing) + len(issues)
        for doc in sorted(WHOLE_DOCS):
            problem = doc_status(doc, code)
            print(f"  {'doc':6} {doc:22} {problem or 'перевод сверен с исходником'}")
            bad += bool(problem)
    return bad


def export(code: str, everything: bool):
    src = load(LOCALES / "source.json")
    cat = load(LOCALES / f"{code}.json")
    items = []
    for sec in ("web", "server"):
        have = cat.get(sec) or {}
        for k, meta in (src.get(sec) or {}).items():
            if have.get(k) and not everything:
                continue
            item = {"id": len(items), "section": sec, "source": k, "where": meta.get("where", [])[:2]}
            if meta.get("plural"):
                item["plural_forms_needed"] = plural_forms(code)
                item["source_forms"] = k.split("|")
            if have.get(k):
                item["current"] = have[k]
            item["translation"] = "" if not meta.get("plural") else {f: "" for f in plural_forms(code)}
            items.append(item)
    out = LOCALES / f"todo.{code}.json"
    head = {
        "language": code,
        "rules": [
            "Переводите поле translation; source не менять.",
            "Сохраняйте {0}, {1}… и HTML-теги как в source.",
            "Для plural заполните формы из plural_forms_needed (категории CLDR).",
            "Пробелы по краям source не нужны — их добавит программа.",
        ],
        "items": items,
    }
    out.write_text(json.dumps(head, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    print(f"{len(items)} строк → {out.relative_to(ROOT)}")


def do_import(code: str, path: Path):
    todo = load(path)
    cat = load(LOCALES / f"{code}.json")
    n = 0
    for it in todo.get("items", []):
        tr = it.get("translation")
        if not tr or (isinstance(tr, dict) and not any(tr.values())):
            continue
        cat.setdefault(it["section"], {})[it["source"]] = tr
        n += 1
    save(code, cat)
    print(f"влито {n} строк в locales/{code}.json")


def save(code: str, cat: dict):
    for sec in ("web", "server"):
        cat[sec] = dict(sorted((cat.get(sec) or {}).items()))
    (LOCALES / f"{code}.json").write_text(json.dumps(cat, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")


def new(code: str, name: str):
    cfg = languages()
    if any(l["code"] == code for l in cfg["languages"]):
        sys.exit(f"язык {code} уже есть")
    cfg["languages"].append({"code": code, "name": name})
    (LOCALES / "languages.json").write_text(json.dumps(cfg, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    if not (LOCALES / f"{code}.json").exists():
        save(code, {"web": {}, "server": {}})
    print(f"добавлен {code} ({name}). Дальше: tools/i18n.py export {code}, перевести, import.")


def lint():
    n = 0
    for f in sorted(STATIC.glob("*.js")):
        if f.name in WEB_EXCLUDE:
            continue
        for line, text in js_unwrapped(f.read_text(encoding="utf-8")):
            print(f"{f.name}:{line}: {text}")
            n += 1
    print(f"{n} русских строк в JS без __()" if n else "всё обёрнуто")
    return n


def main(argv):
    if not argv:
        print(__doc__); return 0
    cmd, rest = argv[0], argv[1:]
    if cmd == "extract":
        extract()
    elif cmd == "check":
        codes = [a for a in rest if not a.startswith("--")]
        return 1 if check(codes) and "--strict" in rest else 0
    elif cmd == "export":
        export(rest[0], "--all" in rest)
    elif cmd == "import":
        do_import(rest[0], Path(rest[1]))
    elif cmd == "new":
        new(rest[0], rest[1] if len(rest) > 1 else rest[0])
    elif cmd == "stamp":
        for f in rest:
            stamp(f)
    elif cmd == "lint":
        return 1 if lint() else 0
    else:
        print(__doc__); return 2
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
