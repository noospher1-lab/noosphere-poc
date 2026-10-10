// Переводы интерфейса (docs/I18N.md).
//
// Каталог текущего языка кладёт сервер в window.NOO_I18N скриптом
// /i18n/catalog.js — он подключён на каждой странице ДО этого файла и до
// скриптов страницы, поэтому строки, вычисляемые при загрузке модуля
// (словари вроде CRIT_RU), уже переводятся.
//
//   __("Ответить")                          → строка на языке интерфейса
//   __("осталось ходов: {0}", n)            → с подстановкой
//   __n(n, "довод", "довода", "доводов")    → форма по числу для любого языка
//
// Ключ — исходная русская строка. Нет перевода — показывается исходник
// (сервер уже подставил запасной язык). Статический текст HTML переводится
// здесь же, по текстовым узлам и атрибутам — разметку страниц трогать не надо.
(function () {
  "use strict";
  const data = window.NOO_I18N || { lang: "ru", source: "ru", languages: [], messages: {} };
  const lang = data.lang || "ru";
  const source = data.source || "ru";
  const messages = data.messages || {};
  const COOKIE = "noo_lang";

  let rules = null;
  try { rules = new Intl.PluralRules(lang); } catch (_) { rules = null; }
  let sourceRules = null;
  try { sourceRules = new Intl.PluralRules(source); } catch (_) { sourceRules = null; }

  function fill(s, args) {
    if (!args.length) return s;
    return s.replace(/\{(\d+)\}/g, (m, i) => (i < args.length ? String(args[i]) : m));
  }

  // Ключ каталога — строка со схлопнутыми пробелами: перенос строки или
  // отступ в коде не отрывает перевод. Пробелы по краям исходника
  // сохраняются — ими склеиваются соседние куски.
  function norm(s) { return String(s).replace(/\s+/g, " ").trim(); }

  function __(msgid, ...args) {
    const src = String(msgid);
    const v = messages[norm(src)];
    if (typeof v === "string" && v) {
      return fill(src.match(/^\s*/)[0] + v + src.match(/\s*$/)[0], args);
    }
    return fill(src, args);
  }

  // Формы исходного языка передаются в порядке one / few / many (русский).
  // Перевод — объект по категориям CLDR своего языка: {"one": …, "other": …}
  // для английского, {"one", "few", "many", "other"} для украинского и т. д.
  function __n(n, ...forms) {
    const v = messages[forms.map(norm).join("|")];
    let s;
    if (v && typeof v === "object") {
      const cat = rules ? rules.select(n) : "other";
      s = v[cat] || v.other || v.many || v.one || forms[forms.length - 1];
    } else {
      const cat = sourceRules ? sourceRules.select(n) : "many";
      s = cat === "one" ? forms[0] : cat === "few" ? (forms[1] ?? forms[0])
        : (forms[2] ?? forms[forms.length - 1]);
    }
    return fill(s, [n]);
  }

  // ------------------------------------------------------------ статический HTML
  const ATTRS = ["placeholder", "title", "aria-label", "alt", "data-tip"];
  const SKIP = new Set(["SCRIPT", "STYLE", "TEXTAREA", "CODE", "PRE"]);

  function translateText(raw) {
    const t = norm(raw);
    if (!t) return null;
    const v = messages[t];
    if (typeof v !== "string" || !v) return null;
    // сохраняем пробелы по краям: они разделяют соседние узлы
    const lead = raw.match(/^\s*/)[0], tail = raw.match(/\s*$/)[0];
    return lead + v + tail;
  }

  function translate(root) {
    if (lang === source || !root) return;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(n) {
        for (let p = n.parentNode; p && p !== root.parentNode; p = p.parentNode) {
          if (SKIP.has(p.nodeName) || (p.hasAttribute && p.hasAttribute("data-no-i18n")))
            return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    for (const n of nodes) {
      const v = translateText(n.nodeValue);
      if (v !== null) n.nodeValue = v;
    }
    const els = root.querySelectorAll ? root.querySelectorAll("[" + ATTRS.join("],[") + "],input[type=button],input[type=submit]") : [];
    for (const el of els) {
      for (const a of ATTRS) {
        if (!el.hasAttribute(a)) continue;
        const v = translateText(el.getAttribute(a));
        if (v !== null) el.setAttribute(a, v.trim());
      }
      if ((el.type === "button" || el.type === "submit") && el.value) {
        const v = translateText(el.value);
        if (v !== null) el.value = v.trim();
      }
    }
  }

  function translateHead() {
    if (lang === source) return;
    const v = translateText(document.title || "");
    if (v !== null) document.title = v.trim();
    for (const m of document.querySelectorAll('meta[name="description"],meta[property="og:title"],meta[property="og:description"]')) {
      const t = translateText(m.getAttribute("content") || "");
      if (t !== null) m.setAttribute("content", t.trim());
    }
  }

  // ------------------------------------------------------------ выбор языка
  function setLang(code) {
    document.cookie = COOKIE + "=" + encodeURIComponent(code) +
      "; path=/; max-age=" + 60 * 60 * 24 * 365 + "; samesite=lax";
    const u = new URL(location.href);
    u.searchParams.delete("lang");
    location.replace(u.toString());
  }

  function mountSwitcher(host) {
    const langs = data.languages || [];
    if (langs.length < 2 || document.getElementById("noo-lang")) return;
    const sel = document.createElement("select");
    sel.id = "noo-lang";
    sel.setAttribute("data-no-i18n", "");
    sel.setAttribute("aria-label", "Language");
    sel.style.cssText = "background:transparent;color:inherit;border:1px solid var(--line2,#333a49);" +
      "border-radius:6px;font:inherit;font-size:12.5px;padding:2px 4px;margin-left:8px;cursor:pointer";
    for (const l of langs) {
      const o = document.createElement("option");
      o.value = l.code;
      o.textContent = l.name;
      o.style.background = "var(--panel,#161922)";
      if (l.code === lang) o.selected = true;
      sel.appendChild(o);
    }
    sel.addEventListener("change", () => setLang(sel.value));
    if (host) { host.appendChild(sel); return; }
    sel.style.cssText += ";position:fixed;left:10px;bottom:10px;z-index:50;background:var(--panel,#161922)";
    document.body.appendChild(sel);
  }

  // ?lang=xx в ссылке — запомнить выбор, чтобы он пережил переход по страницам
  try {
    const q = new URL(location.href).searchParams.get("lang");
    if (q && (data.languages || []).some((l) => l.code === q))
      document.cookie = COOKIE + "=" + q + "; path=/; max-age=" + 60 * 60 * 24 * 365 + "; samesite=lax";
  } catch (_) { /* старый браузер — не страшно */ }

  document.documentElement.lang = lang;

  // Пока статический текст не переведён, страница скрыта — иначе мелькает
  // русский. Страховка: через 1,5 с показать в любом случае.
  if (lang !== source) document.documentElement.setAttribute("data-i18n-pending", "");
  const style = document.createElement("style");
  style.textContent = "html[data-i18n-pending] body{visibility:hidden}";
  document.head.appendChild(style);
  const reveal = () => document.documentElement.removeAttribute("data-i18n-pending");
  setTimeout(reveal, 1500);

  function onReady() {
    try {
      translateHead();
      translate(document.body);
      mountSwitcher(document.getElementById("lang-switch") || document.querySelector("header"));
    } finally {
      reveal();
    }
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", onReady);
  else onReady();

  window.__ = __;
  window.__n = __n;
  window.I18N = { lang, source, languages: data.languages || [], setLang, translate, mountSwitcher };
})();
