// Сведения обсуждения (vault: decisions/2026-09-28-info-sector) — слой обсуждения,
// как реестр: законы, цифры, сообщения и опыт людей по этому вопросу.
// Порядок чтения задал Alex 28.09: сначала общее для всех — закон, на котором
// основаны действия стран, и нормы о правах и равенстве; потом страна; потом
// город, если там своя практика. Карта — вход в страну.
// Мы не консультируем, а собираем доступное: у сведения нет вердикта, есть то,
// на что оно опирается (сверенная цитата, источник или опыт людей).
//
// Правки по проходу студии 28.09 (reports/2026-09-28-info-*): общая часть —
// списком заголовков, раскрываются по нажатию (иначе карта была на 9-м экране);
// ссылки #f<id> и #c=<страна> открывают нужное; отметка — в самой карточке,
// без системных окон; поиск по всем странам, не только со сведениями.
"use strict";

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const $ = (sel, root = document) => root.querySelector(sel);
const qs = new URLSearchParams(location.search);
// Сведения — слой обсуждения: адрес — корень обсуждения (?root=128). Старый
// адрес со словом (?s=ua-eu) сервер ещё понимает.
// ROOT идёт в пути запросов к API: только цифры/слаг, иначе ?root=../… гуляет по API
const ROOT = /^[\w-]+$/.test(qs.get("root") || qs.get("s") || "") ? (qs.get("root") || qs.get("s")) : "";
// пришли из довода по карточке сведения — назад к этому доводу (UX 29.09)
const FROM = /^\d+$/.test(qs.get("from") || "") ? qs.get("from") : null;

async function api(path, opts = {}) {
  let r;
  try {
    r = await fetch(path, {
      credentials: "same-origin",
      headers: opts.body ? { "Content-Type": "application/json" } : {},
      ...opts,
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
  } catch {
    throw new Error(__("Нет связи с сервером — проверьте интернет и попробуйте ещё раз"));
  }
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    // ошибка проверки полей приходит списком объектов — показывать его как
    // «[object Object]» нельзя (UX 28.09, М2)
    let msg = data.detail;
    const extra = msg && typeof msg === "object" && !Array.isArray(msg) ? msg : null;
    if (extra) msg = extra.message;
    if (Array.isArray(msg)) msg = __("Проверьте поля формы — какое-то заполнено не так");
    throw Object.assign(new Error(msg || __(`Ошибка {0}`, r.status)), { status: r.status, extra });
  }
  return data;
}

let ME = null, CFG = {}, VIEW = null, COUNTRIES = [], CURRENT = null, PRESET_COUNTRY = null;
let FLASH = null;           // сообщение, которое должно пережить перерисовку
const loginUrl = () => "/?login&next=" + encodeURIComponent(location.pathname + location.search + location.hash);

// склонение по числу — общий __n из i18n.js (любой язык, правила CLDR)
function plural(n, ...forms) { return __n(n, ...forms); }
const dateRu = (iso) => iso ? new Date(iso).toLocaleDateString("ru-RU") : "";
const hostOf = (u) => { try { return new URL(u).hostname; } catch { return __("источник"); } };

const KIND = {
  norm: [__("норма"), __("текст закона или официальное разъяснение ведомства")],
  report: [__("сообщают"), __("пересказ источника: СМИ, юристы, помогающие организации")],
  experience: [__("опыт людей"), __("так было с людьми — опирается на число подтверждений")],
};
// пояснение к разделу в списке формы — чтобы «Масштаб» не был загадкой (Alex 29.09)
const SECTION_NOTE = { "Масштаб": __("где и в каких объёмах"), "Закон-основание": __("законы и решения"),
  "Права и равенство": __("нормы о правах и дискриминации") };
// подсказки к привычным разделам; раздел — подпись обсуждения, у других свои
const SECTION_HINT = {
  "Закон-основание": __("На чём основаны действия: законы и решения. Страны применяют их с разных дат — смотрите свою страну."),
  "Права и равенство": __("Нормы о равенстве и запрете дискриминации."),
  "Масштаб": __("Где встречается и в каких объёмах."),
  "Продление защиты": __("Продление временной защиты: сроки и что требуют."),
  "Переход на вид на жительство": __("Переход с временной защиты на вид на жительство: какие есть пути."),
  "Оспаривание в суде": __("Где и в какие сроки обжалуют решения."),
};

// ------------------------------------------------------------ карточка

function quoteStatus(f) {
  if (!f.source_url) return "";
  if (f.stale) return __(`<span class="qs stale">⟳ давно не сверялось (последний раз {0})</span>`, dateRu(f.checked_at));
  return {
    verified: __(`<span class="qs verified">✓ цитата найдена на странице {0}</span>`, dateRu(f.checked_at)),
    mismatch: __(`<span class="qs mismatch">✗ такой цитаты на странице нет — возможно, текст изменился</span>`),
    unreachable: __(`<span class="qs unreachable">? сайт не пустил автоматическую проверку — сверьте сами по ссылке</span>`),
    unchecked: __(`<span class="qs unchecked">? цитата ещё не сверена</span>`),
    none: "",
  }[f.quote_status] || "";
}

// администратор помечает сведение спамом или снимает пометку (app/spam.py)
document.addEventListener("click", async (e) => {
  const b = e.target.closest(".spam-adm");
  if (!b) return;
  const id = b.closest("[data-id]").dataset.id, isSpam = !!b.dataset.spam;
  let reason = null;
  if (!isSpam) { reason = prompt(__("Причина (увидят те, кто выключил антиспам):"), __("спам")); if (reason === null) return; }
  b.disabled = true;
  const r = await fetch(`/api/admin/spam/fact/${id}`, { method: "POST", credentials: "same-origin",
    headers: { "content-type": "application/json" }, body: JSON.stringify({ spam: !isSpam, reason }) });
  if (r.ok) location.reload(); else { b.disabled = false; alert(__("Не получилось: " + "{0}", r.status)); }
});

function factCard(f, ctx) {
  // в общей части не повторять «ЕС и международное право», в стране — её имя
  const where = [ctx === "country" ? null : (f.country ? __(f.country) : null), f.city, f.office, f.place_note].filter(Boolean).join(" · ");
  const extra = [f.applies_to && __("кого касается: " + "{0}", f.applies_to), f.when_text && __("когда: " + "{0}", f.when_text)]
    .filter(Boolean).join(" · ");
  const meta = [where, extra].filter(Boolean).join(" · ");
  const src = safeUrl(f.source_url)
    ? `<a href="${esc(safeUrl(f.source_url))}" target="_blank" rel="noopener nofollow">${esc(f.source_title || hostOf(f.source_url))}</a>`
    : __(`<span>без ссылки</span>`);
  const own = ME && f.author && f.author.id === ME.id;
  const n = (v, ind) => v ? ` · ${+v}${ind !== v ? __(` <span class="ind">(независимых {0})</span>`, +ind) : ""}` : "";
  let reports = "";
  if (f.kind === "experience") {
    reports = own ? __(`<span class="muted">ваше сведение отмечают другие люди</span>`) : __(`
      <button class="rep same" data-v="same" aria-pressed="{0}">у меня так же{1}</button>
      <button class="rep differs" data-v="differs" aria-pressed="{2}">у меня иначе{3}</button>`, f.mine === "same", n(f.same, f.same_independent), f.mine === "differs", n(f.differs, f.differs_independent));
  }
  const notes = (f.notes || []).length ? `<ul class="notes">${f.notes.map(x =>
      `<li>${x.verdict === "same" ? __("так же") : __("иначе")}, ${dateRu(x.at)}: ${esc(x.note)}</li>`).join("")}</ul>` : "";
  return __(`
  <article class="fact" id="f{0}" data-id="{1}">
    <div class="head">
      <span class="kind {2}" title="{3}">{4}</span>
      <div class="title">{5}{6}</div>
    </div>
    {7}
    {8}
    {9}
    {10}
    <div class="src">источник: {11} {12}</div>
    <div class="foot">
      {13}
      <span class="spacer"></span>
      <span>внёс {14}, {15}</span>
      <a class="idlink" href="#f{16}" title="Чтобы сослаться на это сведение в доводе, напишите в тексте #с{17}">#с{18}</a>
      {19}
      {20}
    </div>
    <div class="repform" hidden></div>
    {21}
  </article>`, +f.id, +f.id, esc(f.kind), esc(KIND[f.kind]?.[1] || ""), esc(KIND[f.kind]?.[0] || f.kind), esc(f.title), f.spam ? __(` <span class="spam-tag" title="Помечено как спам: {0}. Видно, потому что антиспам выключен или это ваше.">спам</span>`, esc(f.spam)) : "", f.kind === "report" && f.source_url ? __(`<div class="byline">по данным: {0}</div>`, esc(f.source_title ? f.source_title + " (" + hostOf(f.source_url) + ")" : hostOf(f.source_url))) : "", meta ? `<div class="where">${esc(meta)}</div>` : "", f.body ? `<div class="body">${esc(f.body)}</div>` : "", f.source_quote ? `<blockquote>${esc(f.source_quote)}</blockquote>` : "", src, quoteStatus(f), reports, esc(f.author?.name || "—"), dateRu(f.created_at), +f.id, +f.id, +f.id, own ? __(`<button class="linkbtn rm">снять</button>`) : "", ME && ME.is_admin ? `<button class="linkbtn spam-adm" data-spam="${f.spam ? 1 : ""}">${f.spam ? __("не спам") : __("спам")}</button>` : "", notes);
}

// общая часть: заголовки, раскрываются по нажатию
function factRow(f) {
  return `<details class="frow" id="f${+f.id}" data-id="${+f.id}">
    <summary><span class="kind ${esc(f.kind)}">${esc(KIND[f.kind]?.[0] || f.kind)}</span>
      <span class="rt">${esc(f.title)}</span><span class="chev" aria-hidden="true">›</span></summary>
    <div class="fbody"></div>
  </details>`;
}

function bySection(facts, ctx) {
  const out = [];
  const order = VIEW.sections.concat([...new Set(facts.map(f => f.section))].filter(x => !VIEW.sections.includes(x)));
  for (const s of order) {
    const list = facts.filter(f => f.section === s);
    if (!list.length) continue;
    out.push(`<h3>${esc(__(s))}</h3>` +
      (ctx === "common" && SECTION_HINT[s] ? `<p class="muted hint">${esc(SECTION_HINT[s])}</p>` : "") +
      (ctx === "common" ? `<div class="rows">${list.map(factRow).join("")}</div>` : list.map(f => factCard(f, ctx)).join("")));
  }
  return out.join("") || __(`<p class="empty">Пока ничего нет.</p>`);
}

// ------------------------------------------------------------ карта

// ступени постоянные, а не от максимума: иначе одна страна с 10 сведениями
// перекрашивала бы всю карту (дизайн 28.09)
const lvl = (n) => n >= 4 ? " l3" : n >= 2 ? " l2" : "";

function mapSvg(counts) {
  if (typeof INFO_MAP === "undefined") return "";
  const known = new Set(COUNTRIES);
  const parts = [], dots = [];
  for (const [name, c] of Object.entries(INFO_MAP.countries)) {
    const n = counts[name] || 0;
    const ok = known.has(name);
    const cls = (n ? "has" + lvl(n) : "") + (ok ? " pick" : " off");
    const t = `<title>${esc(__(name))}${n ? ": " + n + " " + __n(n, "сведение", "сведения", "сведений") : ""}</title>`;
    const data = ok ? ` data-c="${esc(name)}"` : "";
    if (c.d) parts.push(`<path d="${esc(c.d)}" class="${cls}"${data}>${t}</path>`);
    if (c.dot) {
      // точка микрогосударства видна маленькой, но нажимается широким кругом
      dots.push(`<g class="dot ${cls}"${data}>${t}<circle class="hit" cx="${c.c[0]}" cy="${c.c[1]}" r="26"/>` +
        `<circle class="mark" cx="${c.c[0]}" cy="${c.c[1]}" r="8"/></g>`);
    }
  }
  return __(`<svg viewBox="0 0 {0} {1}" role="img" aria-label="Карта Европы: где есть сведения">{2}{3}</svg>`, INFO_MAP.w, INFO_MAP.h, parts.join(""), dots.join(""));
}

// ------------------------------------------------------------ страница

let SINGLE = false;
function render() {
  const v = VIEW;
  SINGLE = v.countries.length === 1 && !v.common.length;
  const counts = Object.fromEntries(v.countries.map(c => [c.country, c.facts]));
  const listed = v.countries.map(c => c.country).sort((a, b) => __(a).localeCompare(__(b), I18N.lang));
  const rel = (v.related || []).map(r => __(`<li><a href="/info.html?root={0}">{1}: {2}</a> <span class="muted">· сведений: {3}</span></li>`, +r.id, r.rel === "cause" ? __("↑ причина") : __("↓ порождает"), esc(r.title || "#" + r.id), +r.facts)).join("");
  $("main").innerHTML = __(`
    <p class="crumbs"><a href="/n/{0}">{1}</a></p>
    <h1><span class="muted small-h">Сведения ·</span> {2}</h1>
    <nav class="toc toc-top">
      {3}
      {4}
      {5}
      <a href="#add">+ Добавить сведение</a>
    </nav>
    {6}

    {7}
    {8}

    {9}
    {10}

    {11}

    <h2 id="add">Добавить сведение</h2>
    <p class="muted">{12}
      Имена, адреса и номера документов не пишите. Если дадите ссылку, сервер откроет страницу и
      проверит, есть ли там ваша выдержка дословно.</p>
    <div class="card" id="add-box"></div>`, FROM || +v.topic.id, FROM ? __("← К доводу") : __("← К обсуждению"), esc(v.topic.title), v.countries.length && !SINGLE ? __(`<a class="primary" href="#countries">По странам →</a>`) : "", v.common.length ? __(`<a href="#common">Общее для всех</a>`) : "", v.total ? __(`<a href="#ask">Спросить</a>`) : "", v.total ? __(`<div class="note">Сведения — собранные факты со ссылками: законы, цифры, сообщения
      источников, опыт людей. У каждого сведения видно, на что оно опирается.
      <div class="legend">
        <span><span class="kind norm">норма</span> текст закона или разъяснение ведомства; сервер проверяет, есть ли цитата на странице</span>
        <span><span class="kind report">сообщают</span> пересказ СМИ, юристов, организаций — со ссылкой</span>
        <span><span class="kind experience">опыт людей</span> так было с людьми; «независимых» — отметки, похожие на одного человека, считаются за одну</span>
      </div>
      <p class="muted small">Сослаться на сведение в доводе обсуждения — написать его номер, например <b>#с{0}</b>: под доводом появится карточка сведения.</p>
    </div>`, esc(exampleId(v))) : "", v.total ? "" : __(`<p class="empty">У этого обсуждения сведений пока нет — законов, цифр, сообщений
      источников, опыта людей. Если знаете — <a href="#add">добавьте первое</a>.</p>`), v.common.length ? __(`<h2 id="common">Общее для всех, независимо от страны</h2>
    <p class="muted">Сначала закон и нормы о правах, потом остальное. Нажмите на строку, чтобы раскрыть.
      Что делает конкретная страна — ниже.</p>
    {0}`, bySection(v.common, "common")) : "", SINGLE ? `<section id="country-panel"></section>` : v.countries.length ? __(`<h2 id="countries">По странам</h2>
    <p class="muted">{0} {1} со сведениями,
      всего сведений: {2}. Выберите страну в списке или на карте.</p>
    <div class="mapwrap">
      <div class="side">
        <input type="search" class="csearch" placeholder="Найти страну…" aria-label="Найти страну" />
        <ul class="clist">{3}</ul>
      </div>
      <div class="map">{4}
        <div class="maplegend"><span class="sw"></span>нет сведений <span class="sw has"></span>1
          <span class="sw has l2"></span>2–3 <span class="sw has l3"></span>4 и больше</div></div>
    </div>
    <section id="country-panel"></section>`, v.countries.length, __n(v.countries.length, "страна", "страны", "стран"), +v.total, countryItems(listed, counts), mapSvg(counts)) : `<section id="country-panel"></section>`, rel ? __(`<h2>Связанные обсуждения</h2><ul class="related">{0}</ul>`, rel) : "", v.total ? __(`    <h2 id="ask">Спросить по сведениям</h2>
    <p class="muted">ИИ отвечает только по собранным здесь сведениям и ставит их номера. Если сведений нет — так и скажет.</p>
    <div class="card" id="ask-box"></div>`) : "", CFG.ai
      ? __("ИИ разложит ваш рассказ по полям, вы проверите и опубликуете.")
      : __("ИИ сейчас выключен — заполните поля сами: одной фразой, что известно, и где это было."));

  bindFacts($("main"));
  bindRows($("main"));
  $("main").querySelectorAll(".map [data-c]").forEach(el =>
    el.addEventListener("click", () => openCountry(el.dataset.c)));
  if (v.countries.length && !SINGLE) bindCountryList(counts, listed);
  if (v.total) renderAsk();     // спрашивать не по чему — блока нет
  renderAdd();
}

// пример номера — настоящий: «#с12», которого нет, сбивал (Alex 29.09)
function exampleId(v) {
  return v.sample_fact;
}

function countryItems(names, counts) {
  if (!names.length) return __(`<li class="none"><span>Ничего не нашлось</span></li>`);
  return names.map(c => `<li><button data-c="${esc(c)}" aria-current="${c === CURRENT}">` +
    `<span>${esc(__(c))}</span><span class="n">${+counts[c] || "—"}</span></button></li>`).join("");
}

function bindCountryList(counts, listed) {
  const list = $(".clist"), input = $(".csearch");
  const bind = () => list.querySelectorAll("[data-c]").forEach(b =>
    b.addEventListener("click", () => openCountry(b.dataset.c)));
  bind();
  // поиск идёт по ВСЕМ странам, не только со сведениями: иначе Литву можно
  // было найти только на карте (UX 28.09, М7)
  input.addEventListener("input", () => {
    const q = input.value.trim().toLowerCase();
    // ищем и по названию на языке интерфейса, и по исходному
    const names = q ? COUNTRIES.filter(c => (c + " " + __(c)).toLowerCase().includes(q))
      .sort((a, b) => (counts[b] ? 1 : 0) - (counts[a] ? 1 : 0) || __(a).localeCompare(__(b), I18N.lang)).slice(0, 30)
      : listed;
    list.innerHTML = countryItems(names, counts);
    bind();
  });
}

async function openCountry(name, scroll = true) {
  const box = $("#country-panel");
  CURRENT = name;
  document.querySelectorAll(".map .sel").forEach(e => e.classList.remove("sel"));
  document.querySelectorAll(`.map [data-c="${CSS.escape(name)}"]`).forEach(e => e.classList.add("sel"));
  document.querySelectorAll(".clist button").forEach(b => b.setAttribute("aria-current", b.dataset.c === name));
  // одна страна открыта сама — адрес не меняем, иначе followHash прокрутит к ней
  if (!location.hash.startsWith("#f") && !SINGLE) history.replaceState(null, "", "#c=" + encodeURIComponent(name));
  const askSel = $("#ask-box select[name=ask_country]");
  if (askSel) askSel.value = name;
  let v;
  try { v = await api(`/api/info/${ROOT}/country/${encodeURIComponent(name)}`); }
  catch (e) { box.innerHTML = `<p class="msg err">${esc(e.message)}</p>`; return; }
  const n = v.national.length + v.cities.reduce((s, c) => s + c.facts.length, 0);
  box.innerHTML = __(`<div class="country">
      <h2>{0}</h2>
      {1}
      {2}
      {3}
      <div class="btns"><button class="btn" data-add-country="{4}">+ Добавить сведение по стране «{5}»</button></div>
    </div>`, esc(__(name)), n ? "" : __(`<p class="empty">По этой стране сведений пока нет. Общее для всех — выше. Если знаете что-то по этой стране — добавьте.</p>`), v.national.length ? bySection(v.national, "country") : "", v.cities.map(c => `<div class="city"><h3 class="cityname">${esc(c.city)}</h3>${bySection(c.facts, "country")}</div>`).join(""), esc(name), esc(__(name)));
  bindFacts(box);
  box.querySelector("[data-add-country]").onclick = () => {
    // страна подставляется и в уже открытую форму, и в будущую (UX 28.09, Б1)
    PRESET_COUNTRY = name;
    const sel = $("#add-box select[name=country]");
    if (sel) sel.value = name;
    const hint = $("#add-country-hint");
    if (hint) hint.textContent = __(`Страна: {0}`, name);
    $("#add").scrollIntoView({ behavior: "smooth" });
  };
  if (scroll) box.scrollIntoView({ behavior: "smooth" });
}

function bindRows(root) {
  root.querySelectorAll("details.frow").forEach(d => d.addEventListener("toggle", () => {
    if (!d.open || d.dataset.filled) return;
    const f = VIEW.common.find(x => String(x.id) === d.dataset.id);
    if (!f) return;
    d.querySelector(".fbody").innerHTML = factCard(f, "common");
    d.dataset.filled = "1";
    bindFacts(d);
  }));
}

function bindFacts(root) {
  root.querySelectorAll(".fact").forEach(card => {
    if (card.dataset.bound) return;
    card.dataset.bound = "1";
    const id = card.dataset.id;
    const form = card.querySelector(".repform");
    card.querySelectorAll(".rep").forEach(b => b.addEventListener("click", async () => {
      if (!ME) {
        form.hidden = false;
        form.innerHTML = __(`<p class="muted">Чтобы отметить, <a href="{0}">войдите</a> — после входа вернётесь к этому сведению.</p>`, esc("/?login&next=" + encodeURIComponent(location.pathname + location.search + "#f" + id)));
        return;
      }
      const on = b.getAttribute("aria-pressed") === "true";
      if (on) { return sendReport(card, id, null, null); }
      // отметка — в самой карточке, без системного окна: там «Отмена»
      // отменяла саму отметку, а о том, что заметку увидят все, не говорилось
      form.hidden = false;
      form.innerHTML = __(`
        <label class="f">{0} (можно не писать)
          <textarea name="note" maxlength="500" placeholder="Например: когда и где это было"></textarea></label>
        <p class="muted small">Заметку увидят все. Без имён и номеров документов.</p>
        <div class="btns"><button class="btn primary" data-go>Отметить</button><button class="btn" data-cancel>Отмена</button></div>`, b.dataset.v === "same" ? __("Где и когда было так же?") : __("Как было у вас?"));
      form.querySelector("[data-cancel]").onclick = () => { form.hidden = true; form.innerHTML = ""; };
      form.querySelector("[data-go]").onclick = (ev) => {
        ev.currentTarget.disabled = true;
        sendReport(card, id, b.dataset.v, form.querySelector("[name=note]").value.trim() || null);
      };
    }));
    const rm = card.querySelector(".rm");
    if (rm) rm.onclick = async () => {
      if (!confirm(__("Снять сведение? Оно исчезнет для всех."))) return;
      try { await api(`/api/info/facts/${id}`, { method: "DELETE" }); await reload(); }
      catch (e) { alert(e.message); }
    };
  });
}

async function sendReport(card, id, verdict, note) {
  try {
    await api(`/api/info/facts/${id}/report`, { method: "POST", body: { verdict, note } });
    await reload("f" + id);
  } catch (e) {
    const form = card.querySelector(".repform");
    form.hidden = false;
    form.innerHTML = `<p class="msg err">${esc(e.message)}</p>`;
  }
}

async function reload(anchor) {
  VIEW = await api(`/api/info/${ROOT}`);
  render();
  if (CURRENT) await openCountry(CURRENT, false);
  if (anchor) reveal(anchor.replace(/^f/, ""), false);
}

// ссылка на сведение: общая часть — раскрыть строку; страна — открыть страну
async function reveal(id, fetchPlace = true) {
  let el = document.getElementById("f" + id);
  if (!el && fetchPlace) {
    try {
      const place = await api(`/api/info/fact/${id}`);
      if (place.country) await openCountry(place.country, false);
      el = document.getElementById("f" + id);
    } catch { /* сведения нет — остаёмся наверху */ }
  }
  if (!el) return;
  if (el.tagName === "DETAILS") el.open = true;
  el.scrollIntoView({ block: "center" });
  el.classList.add("flash");
  setTimeout(() => el.classList.remove("flash"), 1600);
}

async function followHash() {
  const h = decodeURIComponent(location.hash.slice(1));
  if (h.startsWith("c=")) await openCountry(h.slice(2));
  else if (/^f\d+$/.test(h)) await reveal(h.slice(1));
  else if (h) document.getElementById(h)?.scrollIntoView();
}

// ------------------------------------------------------------ спросить

function countrySelect(name, value, emptyLabel) {
  return `<select name="${name}"><option value="">${emptyLabel}</option>` +
    COUNTRIES.map(c => `<option value="${esc(c)}"${c === value ? " selected" : ""}>${esc(__(c))}</option>`).join("") + `</select>`;
}

let ASK_BUSY = false;
// хранилище браузера бывает недоступно (приватный режим) — тогда просто без памяти
function loadAsk() {
  try { return JSON.parse(sessionStorage.getItem("noo-ask:" + ROOT) || "null"); } catch { return null; }
}
function saveAsk(v) {
  try { sessionStorage.setItem("noo-ask:" + ROOT, JSON.stringify(v)); } catch { /* без памяти */ }
}
function renderAsk() {
  const box = $("#ask-box");
  if (!ME) { box.innerHTML = __(`<a href="{0}">Войдите</a>, чтобы спросить. Читать сведения можно без входа.`, esc(loginUrl())); return; }
  box.innerHTML = __(`
    <label class="f">Ваш вопрос<textarea name="q" placeholder="Спросите своими словами — ИИ ответит по сведениям этого обсуждения"></textarea></label>
    <label class="f">Страна{0}</label>
    <div class="btns"><button class="btn primary" id="ask-go">Спросить</button>
      {1}</div>
    <div id="ask-out"></div>`, countrySelect("ask_country", CURRENT, __("любая страна")), CFG.ai ? "" : __(`<span class="muted">ИИ сейчас выключен — покажем сведения, где есть слова из вопроса.</span>`));
  const out0 = $("#ask-out");
  // номер в ответе — обычный шаг истории: «Назад» возвращает к ответу, а не
  // уводит со страницы (Alex 29.09: «при нажатии назад — совсем другая страница»)
  out0.addEventListener("click", (e) => {
    const a = e.target.closest("[data-go]");
    if (!a) return;
    e.preventDefault();
    history.replaceState(null, "", "#ask-out");
    history.pushState(null, "", "#f" + a.dataset.go);
    reveal(a.dataset.go);
  });
  // последний вопрос и ответ — пока открыта вкладка: уход в обсуждение и назад
  // больше не стирает ответ
  const saved = loadAsk();
  if (saved) {
    box.querySelector("[name=q]").value = saved.q || "";
    if (saved.country) box.querySelector("[name=ask_country]").value = saved.country;
    out0.innerHTML = saved.html || "";
  }
  $("#ask-go").onclick = async () => {
    // двойной клик отправлял два запроса — на проде это два платных вызова (QA 28.09)
    if (ASK_BUSY) return;
    ASK_BUSY = true;
    $("#ask-go").disabled = true;
    const out = $("#ask-out");
    const q = box.querySelector("[name=q]").value.trim();
    out.innerHTML = __(`<p class="msg">ищу…</p>`);
    try {
      const r = await api(`/api/info/${ROOT}/ask`, { method: "POST",
        body: { question: q, country: box.querySelector("[name=ask_country]").value || null } });
      const ans = r.answer ? esc(r.answer).replace(/#[сСcCsS](\d+)/g, '<a href="#f$1" data-go="$1">#с$1</a>') : "";
      const where = r.country ? __(`<p class="muted small">Искал по сведениям для всех и по стране: {0}.</p>`, esc(r.country.split(", ").map((c) => __(c)).join(", "))) : "";
      const note = __(`<p class="muted small">Это пересказ собранных сведений, сделанный ИИ, — не консультация. Проверяйте по источникам в карточках.</p>`);
      const list = r.facts?.length
        ? `<ul>${r.facts.map(f => `<li><a href="#f${+f.id}" data-go="${+f.id}">#с${+f.id}</a> ${esc(f.title)}${f.country ? " — " + esc(__(f.country)) : ""}${f.city ? ", " + esc(f.city) : ""}</li>`).join("")}</ul>`
        : "";
      out.innerHTML = r.ok && ans
        ? `<div class="answer">${ans}</div>${note}${where}` + (list ? __(`<p class="muted">Сведения, по которым искали:</p>{0}`, list) : "")
        : (list ? __(`<p class="msg">ИИ сейчас недоступен. Сведения, где есть слова из вашего вопроса:</p>{0}`, list)
                : __(`<p class="msg">Таких сведений не нашлось. Если знаете ответ — <a href="#add">добавьте сведение</a>.</p>`));
      if (r.gaps) out.insertAdjacentHTML("beforeend", __(`<p class="muted">Чего не хватает: {0}</p>`, esc(r.gaps)));
      saveAsk({ q, country: box.querySelector("[name=ask_country]").value || "", html: out.innerHTML });
    } catch (e) { out.innerHTML = `<p class="msg err">${esc(e.message)}</p>`; }
    finally { ASK_BUSY = false; $("#ask-go") && ($("#ask-go").disabled = false); }
  };
}

// ------------------------------------------------------------ добавить

function renderAdd() {
  const box = $("#add-box");
  if (!ME) { box.innerHTML = __(`<a href="{0}">Войдите</a>, чтобы добавить сведение.`, esc(loginUrl())); return; }
  box.innerHTML = __(`
    <div id="step1">
      <p class="muted" id="add-country-hint">{0}</p>
      <label class="f">Расскажите своими словами<textarea name="text" placeholder="Что произошло, где и когда. Если это из статьи или закона — ссылка ниже."></textarea></label>
      <label class="f">Ссылка на источник, если есть<input name="url" inputmode="url" placeholder="https://…" /></label>
      <div class="btns">
        <button class="btn primary" id="intake"{1}>Разложить по полям</button>
        <button class="btn{2}" id="manual">Заполнить вручную</button>
      </div>
      <p class="msg" id="add-msg"></p>
    </div>
    <div id="step2" hidden></div>
    <p class="msg" id="pub-msg"></p>`, PRESET_COUNTRY ? __("Страна: " + "{0}", esc(PRESET_COUNTRY)) : "", CFG.ai ? "" : " hidden", CFG.ai ? "" : " primary");
  if (FLASH) { const m = $("#pub-msg"); m.className = "msg " + FLASH.cls; m.innerHTML = FLASH.html; FLASH = null; }
  // ИИ выключен — свободный рассказ разложить некому: сразу поля (текст над
  // формой говорит то же самое)
  if (!CFG.ai) {
    $("#step1").hidden = true;
    fields({}, false);
    return;
  }
  $("#intake").onclick = async (ev) => {
    const b = ev.currentTarget; b.disabled = true;
    const text = box.querySelector("[name=text]").value.trim();
    const url = box.querySelector("[name=url]").value.trim();
    const msg = $("#add-msg");
    msg.className = "msg"; msg.textContent = __("разбираю…");
    try {
      const r = await api(`/api/info/${ROOT}/intake`, { method: "POST", body: { text, url: url || null } });
      msg.textContent = r.ok
        ? __("ИИ заполнил подсвеченные поля — проверьте каждое, он мог ошибиться." + "{0}" +
          "{1}", (r.removed_personal ? __(" Личные данные убраны.") : ""), (r.page_read === false ? __(" Страницу по ссылке открыть не удалось — выдержку вставьте сами.") : ""))
        : __("ИИ недоступен — заполните поля сами.");
      if (r.same_source?.length) msg.textContent += __(" По этой ссылке уже есть: " +
        "{0}" + " — возможно, достаточно отметить «у меня так же».", r.same_source.map(x => "#с" + x.id + " «" + x.title + "»").join("; "));
      // если разбор ничего не дал, рассказ человека не пропадает — уходит в пояснение
      const d = r.draft || {};
      if (!d.title && !d.body) d.body = text;
      fields(d, true, r.ok);
    } catch (e) { msg.className = "msg err"; msg.textContent = e.message; }
    finally { b.disabled = false; }
  };
  $("#manual").onclick = () => fields({
    body: box.querySelector("[name=text]").value.trim(),
    source_url: box.querySelector("[name=url]").value.trim() });
}

function fields(d, scroll = true, byAI = false) {
  const s2 = $("#step2");
  const opt = (arr, val) => arr.map(([k, t]) => `<option value="${k}"${k === val ? " selected" : ""}>${esc(t)}</option>`).join("");
  const kind = d.kind || (d.source_url ? "report" : "experience");
  s2.hidden = false;
  s2.innerHTML = __(`
    <label class="f">Утверждение — одной фразой, что именно известно<textarea name="title" class="short" maxlength="200">{0}</textarea></label>
    <div class="grid2">
      <label class="f">Вид<select name="kind">{1}</select></label>
      <label class="f">Раздел<select name="section">
          <option value="">— выберите раздел —</option>
          {2}
          <option value="__own"{3}>свой раздел…</option>
        </select>
        <input name="section_own" maxlength="60" placeholder="название своего раздела" value="{4}" /></label>
      <label class="f">Страна (для опыта людей — обязательно){5}</label>
      <label class="f">Город (если так только в этом городе)<input name="city" maxlength="80" value="{6}" /></label>
      <label class="f">Ведомство<input name="office" maxlength="200" value="{7}" placeholder="кто это решает или сообщает" /></label>
      <label class="f">Кого касается<input name="applies_to" maxlength="200" value="{8}" placeholder="кого это касается, если известно" /></label>
      <label class="f">Когда<input name="when_text" maxlength="100" value="{9}" placeholder="например, 20.09.2026 или с 01.10.2026" /></label>
      <label class="f">Ссылка<input name="source_url" inputmode="url" value="{10}" /></label>
    </div>
    <label class="f">Выдержка из источника — дословно, на языке оригинала<textarea name="source_quote" maxlength="2000">{11}</textarea></label>
    <label class="f">Пояснение (необязательно)<textarea name="body" maxlength="4000">{12}</textarea></label>
    <p class="muted small">Сведение увидят все: вместе с ним показываются ваш логин и дата.</p>
    <div class="btns"><button class="btn primary" id="publish">Опубликовать</button></div>
    <p class="msg" id="fields-msg"></p>`, esc(d.title || ""), opt([
        ["experience", __("опыт людей — так было со мной или со знакомыми")],
        ["report", __("сообщают — пересказ СМИ, юриста, организации (нужна ссылка)")],
        ["norm", __("норма — текст закона или ведомства (нужны ссылка и выдержка)")]], kind), VIEW.suggested_sections.map(x => `<option value="${esc(x)}"${x === d.section ? " selected" : ""}>${esc(__(x))}${SECTION_NOTE[x] ? " — " + SECTION_NOTE[x] : ""}</option>`).join(""), d.section && !VIEW.suggested_sections.includes(d.section) ? " selected" : "", esc(d.section && !VIEW.suggested_sections.includes(d.section) ? d.section : ""), countrySelect("country", d.country || PRESET_COUNTRY || CURRENT, __("— для всех, без страны")), esc(d.city || ""), esc(d.office || ""), esc(d.applies_to || ""), esc(d.when_text || ""), esc(d.source_url || ""), esc(d.source_quote || ""), esc(d.body || ""));
  // раздел — список разделов обсуждения; «свой раздел…» открывает поле названия
  const secSel = s2.querySelector("[name=section]"), secOwn = s2.querySelector("[name=section_own]");
  const syncSec = () => { secOwn.hidden = secSel.value !== "__own"; };
  secSel.addEventListener("change", () => { syncSec(); if (!secOwn.hidden) secOwn.focus(); });
  syncSec();
  const tt = s2.querySelector("[name=title]");
  const grow = () => { tt.style.height = "auto"; tt.style.height = tt.scrollHeight + 2 + "px"; };
  tt.addEventListener("input", grow); grow();
  // что заполнил ИИ — видно: человек проверяет именно эти поля (UX 29.09)
  if (byAI) for (const [k, v] of Object.entries(d)) {
    if (!v || k === "source_url") continue;
    const f = s2.querySelector(`[name="${CSS.escape(k)}"]`);
    if (f) f.classList.add("by-ai");
  }
  $("#publish").onclick = async (ev) => {
    const b = ev.currentTarget;
    const get = (n) => (s2.querySelector(`[name=${n}]`).value || "").trim() || null;
    const body = Object.fromEntries(["title", "section", "kind", "country", "city", "office",
      "applies_to", "when_text", "source_url", "source_quote", "body"].map(n => [n, get(n)]));
    if (body.section === "__own") body.section = get("section_own");
    const msg = $("#fields-msg");
    if (!body.title) { msg.className = "msg err"; msg.textContent = __("Напишите утверждение — одной фразой, что известно."); return; }
    if (body.kind === "experience" && !body.country) { msg.className = "msg err"; msg.textContent = __("Опыт людей всегда в какой-то стране — выберите страну."); return; }
    b.disabled = true;
    await publishFact(body, b, msg);
  };
  if (scroll) s2.scrollIntoView({ behavior: "smooth", block: "start" });
}

async function publishFact(body, b, msg) {
  try {
    const r = await api(`/api/info/${ROOT}/facts`, { method: "POST", body });
    const st = { verified: __("Цитата найдена на странице дословно."),
      mismatch: __("Такой выдержки на странице нет — это видно на карточке."),
      unreachable: __("Сайт не пустил автоматическую проверку — это видно на карточке."),
      unchecked: __("Цитата ещё не сверена."), none: "" }[r.quote_status] || "";
    const downgraded = body.kind === "norm" && r.kind !== "norm"
      ? __(" Цитату не удалось сверить, поэтому сведение показано как «сообщают».") : "";
    // сообщение переживает перерисовку страницы (UX 28.09, М3)
    FLASH = { cls: "ok", html: __(`Опубликовано: <a href="#f{0}" data-go="{1}">#с{2}</a>. {3}`, +r.id, +r.id, +r.id, esc(st + downgraded)) };
    PRESET_COUNTRY = null;
    await reload();
    await reveal(String(r.id));
    $("#pub-msg [data-go]")?.addEventListener("click", (e) => { e.preventDefault(); reveal(String(r.id)); });
  } catch (e) {
    b.disabled = false;
    if (e.status === 409 && e.extra?.duplicate) {
      // похожее уже есть — предупреждение, а не запрет (Alex 29.09): показать его
      // и дать опубликовать всё равно
      const d = e.extra.duplicate;
      msg.className = "msg";
      msg.innerHTML = __("{0}" + ` <a href="#f{1}" data-go="{2}">открыть #с{3}</a> ` +
        `<button class="btn" type="button" data-force>Опубликовать всё равно</button>`, esc(e.message), d, d, d);
      msg.querySelector("[data-go]").onclick = (ev) => { ev.preventDefault(); reveal(String(d)); };
      msg.querySelector("[data-force]").onclick = () => publishFact({ ...body, force: true }, b, msg);
      return;
    }
    msg.className = "msg err"; msg.textContent = e.message;
  }
}
// ------------------------------------------------------------ старт

(async () => {
  try { CFG = await api("/api/config"); } catch { CFG = {}; }
  try { ME = await api("/api/auth/me"); } catch { ME = null; }
  const who = $("#who");
  if (ME) { who.textContent = ME.name || ME.username; who.href = "/profile.html"; }
  else { who.href = loginUrl(); }
  try { COUNTRIES = (await api("/api/taxonomy")).countries; } catch { COUNTRIES = []; }
  try { VIEW = await api(`/api/info/${ROOT}`); }
  catch (e) { $("main").innerHTML = `<p class="msg err">${esc(e.message)}</p>`; return; }
  document.title = __("Noosphere — сведения: " + "{0}", VIEW.topic.title);
  render();
  if (SINGLE) await openCountry(VIEW.countries[0].country, false);
  await followHash();
  // ссылки [#id] и «назад/вперёд» внутри страницы (QA 28.09)
  window.addEventListener("hashchange", followHash);
})();
