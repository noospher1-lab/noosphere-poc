// Карта мнений (vault: decisions/2026-09-25-opinion-map).
// Экран обсуждения (opinion.html?root=N) и экран позиции (position.html?id=N).
// Числа приходят готовыми из /api/opinion/*: здесь только показ и поток ответа.
// Любое число и любой довод ведут к тексту узла (/n/ID) — рассуждение в одно касание.
"use strict";

const RU = new Intl.NumberFormat("ru-RU");
const fmt = (n) => RU.format(n || 0);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const $ = (sel, root = document) => root.querySelector(sel);
const qs = new URLSearchParams(location.search);

async function api(path, opts = {}) {
  const r = await fetch(path, {
    credentials: "same-origin",
    headers: opts.body ? { "Content-Type": "application/json" } : {},
    ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(data.detail || __(`ошибка {0}`, r.status)), { status: r.status });
  return data;
}

let ME = null;
// вход с возвратом сюда же (А6)
const loginUrl = () => "/?login&next=" + encodeURIComponent(location.pathname + location.search);
let CFG = {};
async function loadConfig() {
  try { CFG = await api("/api/config"); } catch { CFG = {}; }
  return CFG;
}
async function whoami() {
  try { ME = await api("/api/auth/me"); } catch { ME = null; }
  // в шапке видно, кто вошёл, а гостю — «Войти» с возвратом сюда (А6)
  const who = $("#who");
  if (who) {
    if (ME) { who.textContent = ME.name || ME.username; who.href = "/profile.html"; }
    else { who.textContent = __("Войти"); who.href = loginUrl(); }
  }
  return ME;
}

// склонение по числу: plural(1, "довод", "довода", "доводов")
// склонение по числу — общий __n из i18n.js (любой язык, правила CLDR)
function plural(n, ...forms) { return __n(n, ...forms); }

function people(n) {
  return __n(n, "человек", "человека", "человек");
}

function tag(card) {
  if (!card) return "";
  const rel = card.rel || card.kind;
  return card.label ? `<span class="tag ${esc(rel)}">${esc(card.label)}</span>` : "";
}

function nodeLink(card, cls = "") {
  if (!card) return "";
  return `<a class="${cls}" href="/n/${+card.id}">${esc(card.text)}</a>`;
}

function short(text, n = 90) {
  const t = String(text || "");
  return t.length > n ? t.slice(0, n - 1).trimEnd() + "…" : t;
}

function bar3(x, cls = "") {
  const total = (x.stood || 0) + (x.unchecked || 0) + (x.converted || 0) || 1;
  const pct = (v) => `${(100 * (v || 0) / total).toFixed(2)}%`;
  return __(`<div class="bar3 {0}" role="img" aria-label="устояли {1}, не проверены {2}, переубеждены {3}">
    <span class="stood" style="width:{4}"></span>
    <span class="unchecked" style="width:{5}"></span>
    <span class="converted" style="width:{6}"></span></div>`, cls, fmt(x.stood), fmt(x.unchecked), fmt(x.converted), pct(x.stood), pct(x.unchecked), pct(x.converted));
}

function periodTabs(active, onPick) {
  const wrap = document.createElement("div");
  wrap.className = "tabs";
  wrap.setAttribute("role", "group");
  wrap.setAttribute("aria-label", __("Период"));
  for (const [id, label] of [["7", __("7 дней")], ["30", __("30 дней")], ["all", __("всё время")]]) {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = label;
    b.setAttribute("aria-pressed", String(id === active));
    b.onclick = () => onPick(id);
    wrap.appendChild(b);
  }
  return wrap;
}

const PERIOD_WORD = { "7": __("за 7 дней"), "30": __("за 30 дней"), all: __("за всё время") };

// ------------------------------------------------------------ поток ответа
// Нажал на элемент → выбрал действие → написал → маршрутизатор предлагает:
// «это уже сказано — присоединиться?» или место (к чему, какой тип, какая
// позиция). Решает человек: ИИ и система ничего не публикуют сами.
const ACTIONS = [
  ["support", __("согласен")], ["qualify", __("уточняю")], ["refute", __("возражаю")], ["question", __("спрашиваю")],
];

function composer({ topic, target, action = "refute", anchor = null, note = "" }) {
  if (!ME) { location.href = loginUrl(); return; }
  let dlg = $("#composer");
  if (!dlg) {
    dlg = document.createElement("dialog");
    dlg.id = "composer";
    document.body.appendChild(dlg);
  }
  const quote = anchor ? `<q>${esc(anchor.quote)}</q>` : "";
  dlg.innerHTML = __(`<form class="dlg" method="dialog">
    <h3>{0}</h3>
    {1}
    {2}
    {3}
    <label for="cmp-text" class="muted">Текст</label>
    <textarea id="cmp-text" required maxlength="4000"></textarea>
    <div id="cmp-sugg"></div>
    <div class="btns">
      <button type="button" class="btn primary" id="cmp-next">Дальше</button>
      <button type="button" class="btn" id="cmp-cancel">Отмена</button>
    </div>
    <p class="msg" id="cmp-msg" role="status"></p>
  </form>`, target ? __("Ответ") : __("Моей позиции здесь нет"), target ? `<div class="target">${tag(target)} ${quote || esc(short(target.text, 220))}</div>` : "", note ? `<p class="msg">${esc(note)}</p>` : "", target ? __(`<div class="choices" role="radiogroup" aria-label="Что вы делаете">
      {0}
    </div>`, ACTIONS.map(([v, l]) => `<label><input type="radio" name="act" value="${v}" ${v === action ? "checked" : ""}> ${l}</label>`).join("")) : __(`<p class="msg">Напишите свою позицию своими словами. Она появится в дереве обсуждения; позицией на карте она станет, когда вокруг неё соберутся люди.</p>`));
  dlg.showModal();
  $("#cmp-cancel", dlg).onclick = () => dlg.close();
  const sugg = $("#cmp-sugg", dlg);
  const msg = $("#cmp-msg", dlg);
  $("#cmp-next", dlg).onclick = async () => {
    const nextBtn = $("#cmp-next", dlg);
    if (nextBtn.disabled) return;
    const text = $("#cmp-text", dlg).value.trim();
    if (!text) { msg.textContent = __("Напишите текст."); return; }
    const act = target ? dlg.querySelector('input[name="act"]:checked').value : "support";
    msg.textContent = __("ищу, не сказано ли это уже…");
    let route;
    nextBtn.disabled = true;
    try {
      route = await api("/api/opinion/route", { method: "POST", body: {
        topic_root_id: topic, target_id: target ? target.id : null, action: act, text } });
    } catch (e) { msg.textContent = e.message; return; }
    finally { nextBtn.disabled = false; }
    msg.textContent = route.embed ? "" : __("Поиск похожего сейчас недоступен — можно публиковать.");
    const dup = route.duplicates || [];
    const place = route.placement;
    sugg.innerHTML = __(`
      {0}
      <div class="sugg"><div class="why">{1}Место в обсуждении:</div>
        <div>{2} → {3}</div>
        {4}
        {5}
        <div class="btns"><button type="button" class="btn primary" id="cmp-publish">Опубликовать</button></div>
        <div class="why">опубликованное не редактируется</div></div>`, dup.map((d) => __(`<div class="sugg"><div class="why">Это уже сказано (сходство {0}%):</div>
        <div>{1} {2}</div>
        <div class="btns"><button type="button" class="btn" data-join="{3}">Присоединиться — вместо нового текста</button></div></div>`, Math.round(d.sim * 100), tag(d), nodeLink(d), +d.id)).join(""), dup.length ? __("Или опубликовать своё — ") : "", esc(place.edge_label), place.target ? nodeLink(place.target) : __("обсуждение целиком"), place.position ? __(`<div class="why">Относится к позиции «{0}»</div>`, esc(place.position.title)) : "", place.alternatives && place.alternatives.length ? __(`<label class="why" for="cmp-where">Другое место:</label>
          <select class="select" id="cmp-where"><option value="">{0}</option>
          {1}</select>`, esc(short(place.target ? place.target.text : __("обсуждение"), 70)), place.alternatives.map((a) => `<option value="${+a.id}">${esc(short(a.text, 70))}</option>`).join("")) : "");
    for (const b of sugg.querySelectorAll("[data-join]")) {
      b.onclick = async () => {
        try {
          const r = await api("/api/opinion/join", { method: "POST", body: { node_id: Number(b.dataset.join) } });
          msg.textContent = __(`Вы присоединились. Теперь это сказали {0} {1}.`, fmt(r.joins + 1), people(r.joins + 1));
          setTimeout(() => { dlg.close(); refresh(); }, 1200);
        } catch (e) { msg.textContent = e.message; }
      };
    }
    $("#cmp-publish", dlg).onclick = async () => {
      const pub = $("#cmp-publish", dlg);
      if (pub.disabled) return;
      pub.disabled = true;                    // двойной клик — одна публикация (А2)
      if (!(await confirmIrreversible(sugg))) { pub.disabled = false; return; }
      const alt = $("#cmp-where", dlg);
      const connect = alt && alt.value ? Number(alt.value) : (place.target ? place.target.id : topic);
      const body = { text, connect_to: connect, edge_type: place.edge_type };
      if (act === "question") { body.kind = "question"; body.edge_type = "question"; }
      if (anchor && connect === (target && target.id)) body.anchor = anchor;
      try {
        const r = await api("/api/argument", { method: "POST", body });
        msg.innerHTML = __(`Опубликовано: <a href="/n/{0}">открыть в дереве</a>. В течение часа, пока нет ответов, его можно снять.`, +r.id);
        $("#cmp-next", dlg).disabled = true;
        setTimeout(refresh, 800);
      } catch (e) { pub.disabled = false; msg.textContent = e.message; }
    };
  };
}

// То же предупреждение, что в дереве (решение edit-delete-window), и тот же флаг:
// кто согласился в дереве, здесь не переспрашивается (А3).
function confirmIrreversible(where) {
  try { if (localStorage.getItem("noo_irrev_ok") === "1") return Promise.resolve(true); } catch {}
  return new Promise((resolve) => {
    const box = document.createElement("div");
    box.className = "sugg";
    box.innerHTML = __(`<b>Прежде чем опубликовать</b>
      <p class="msg">Опубликованный текст нельзя отредактировать — ни сейчас, ни потом. На нём строят ответы, и он остаётся в общем корпусе.
      Снять свой текст целиком можно в течение часа и только пока никто не ответил; позже — отзыв и примечание сбоку.</p>
      <div class="btns"><button type="button" class="btn primary">Понятно, публикую</button><button type="button" class="btn">Вернуться к тексту</button></div>`);
    const [ok, no] = box.querySelectorAll("button");
    ok.onclick = () => { try { localStorage.setItem("noo_irrev_ok", "1"); } catch {} box.remove(); resolve(true); };
    no.onclick = () => { box.remove(); resolve(false); };
    where.appendChild(box);
    ok.focus();
  });
}

// выделение фрагмента в тексте возражения → ответ на фрагмент
function fragmentable(el, card, topic) {
  // касание и изменение выделения — для телефона (А10)
  let st = null;
  document.addEventListener("selectionchange", () => {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount || !el.isConnected) return;
    if (!el.contains(sel.getRangeAt(0).commonAncestorContainer)) return;
    clearTimeout(st); st = setTimeout(() => el.dispatchEvent(new Event("mouseup")), 600);
  });
  el.addEventListener("mouseup", () => {
    const sel = window.getSelection();
    const quote = sel ? sel.toString().trim() : "";
    if (!quote || quote.length < 3) return;
    const start = card.text.indexOf(quote);
    if (start < 0) return;
    let pop = $("#frag-pop");
    if (!pop) {
      pop = document.createElement("div");
      pop.id = "frag-pop";
      pop.className = "btns";
      el.after(pop);
    }
    pop.innerHTML = __(`<button type="button" class="btn">Ответить на выделенное</button>`);
    pop.firstChild.onclick = () => {
      pop.remove();
      composer({ topic, target: card, action: "qualify",
                 anchor: { start, end: start + quote.length, quote } });
    };
  });
}

// ---------------------------------------------------------- экран позиции
let STATE = { period: "30", scrub: null };
let refresh = () => {};

async function renderPosition() {
  const pid = Number(qs.get("id"));
  const main = $("main");
  if (!pid) { main.innerHTML = __(`<p class="note">Не указана позиция.</p>`); return; }
  await whoami();
  refresh = async () => {
    let d;
    try { d = await api(`/api/opinion/position/${pid}?period=${STATE.period}`); }
    catch (e) { main.innerHTML = `<p class="note">${esc(e.message)}</p>`; return; }
    drawPosition(d);
  };
  await refresh();
}

function drawPosition(d) {
  const p = d.position;
  const topic = p.topic.id;
  document.title = `${p.title} — Noosphere`;
  const main = $("main");
  const since = new Date(p.created_at).toLocaleDateString("ru-RU", { day: "numeric", month: "long" });
  let status = "";
  if (p.status === "forming") status = __(`<p class="note">Позиция складывается: на карту она выйдет, когда в ней встанут трое.</p>`);
  if (p.status === "empty") status = __(`<p class="note">Сейчас в этой позиции никого нет. Она остаётся — любой может в неё вернуться.</p>`);
  if (p.status === "merged" && p.merged_into) status = __(`<p class="note">Позиция слита с «<a href="position.html?id={0}">{1}</a>».</p>`, +p.merged_into.id, esc(p.merged_into.title));
  if (p.status === "split") status = __(`<p class="note">Позиция раскололась на: {0}. Кто ещё не выбрал часть, считается здесь с пометкой «не уточнил».</p>`, p.parts.map((x) => `<a href="position.html?id=${+x.id}">${esc(x.title)}</a>`).join(" · "));
  const head = __(`
    <div class="crumbs"><a href="opinion.html?root={0}">{1}</a><span class="sep">›</span><span>позиция</span></div>
    <h1>{2}</h1>
    <div class="meta">Позиция собрана из {3} {4} · существует с {5} · держится, пока в ней есть хотя бы один человек</div>
    {6}`, +topic, esc(p.topic.title), esc(p.title), fmt(p.members), __n(p.members, "довода", "доводов", "доводов"), since, status);
  if (d.blind) {
    main.innerHTML = __("{0}" + `<p class="note">Сначала напишите свой ответ в обсуждении — после этого откроются числа.
      Так ваш ответ не подстраивается под большинство. <a href="/n/{1}">К обсуждению</a></p>
      <p class="caption">{2}</p>`, head + membersBlock(p), +topic, esc(d.caption));
    return;
  }
  main.innerHTML = __("{0}" + `
    <section class="card" style="margin-top:18px" aria-label="Числа позиции" id="numbers">{1}</section>
    <section id="personal"></section>` + "{2}", head + membersBlock(p), numbersHtml(d), restHtml(d));
  afterDraw(d);
}

function numbersHtml(d) {
  const n = d.numbers, delta = d.delta;
  return __(`
      <div class="nums">
        <div class="num"><div class="k">Сейчас в позиции</div><div class="v">{0}</div>
          <div class="d {1}">{2}</div></div>
        <div class="num"><div class="k"><span class="dot stood"></span>Устояли</div><div class="v">{3}</div>
          <div class="d">видели главные возражения и ответили «не убедило» или «частично»</div></div>
        <div class="num"><div class="k"><span class="dot unchecked"></span>Не проверены</div><div class="v">{4}</div>
          <div class="d">на главные возражения ещё не ответили</div></div>
        <div class="num"><div class="k"><span class="dot converted"></span>Переубеждены</div><div class="v">{5}</div>
          <div class="d">были здесь и ушли в другие позиции</div></div>
      </div>
      {6}
      <div class="msg">Все, кто когда-либо держался этой позиции: {7}</div>`, fmt(n.in_now), delta > 0 ? "up" : delta < 0 ? "down" : "", delta ? (delta > 0 ? "+" : "") + fmt(delta) + " " + PERIOD_WORD[d.period] : __("без изменений " + "{0}", PERIOD_WORD[d.period]), fmt(n.stood), fmt(n.unchecked), fmt(n.converted), bar3(n), fmt(n.ever));
}

// числа позиции — заново с сервера, без перерисовки остального экрана (Б10):
// после «не убедило» человек видел старые числа до перезагрузки
async function refreshNumbers(pid) {
  try {
    const d = await api(`/api/opinion/position/${pid}?period=${STATE.period}`);
    const box = $("#numbers");
    if (box && d.numbers) box.innerHTML = numbersHtml(d);
  } catch (_) { /* числа обновятся при следующем открытии */ }
}

function restHtml(d) {
  return __(`
    <div class="grid2">
      <section class="card" aria-labelledby="mv-h"><div class="row-head"><h2 id="mv-h">Движение</h2><span id="tabs"></span></div>
        <div id="movement"></div></section>
      <section class="card" aria-labelledby="ch-h"><div class="row-head"><h2 id="ch-h">Состав во времени</h2></div>
        <div id="chart" class="chart"></div></section>
    </div>
    <div class="grid2">
      <section class="card" aria-labelledby="cx-h"><h2 id="cx-h">Точки расхождения</h2>
        <p class="sub" style="margin-top:4px">Вопросы и возражения «не доказывает», на которых сторонники делятся или уходят</p><div id="cruxes"></div></section>
      <section class="card" aria-labelledby="mo-h"><h2 id="mo-h">Что сдвигало людей</h2>
        <p class="sub" style="margin-top:4px">Доводы по числу вызванных переходов, а не по реакциям</p><div id="movers"></div></section>
    </div>
    <section class="card" style="margin-top:18px" aria-labelledby="er-h" id="errors-card"><h2 id="er-h">Признанные ошибки</h2><div id="errors" style="margin-top:10px"></div></section>
    <p class="caption">{0}</p>`, esc(d.caption));
}

function afterDraw(d) {
  $("#tabs").appendChild(periodTabs(d.period, (id) => { STATE.period = id; refresh(); }));
  drawPersonal(d);
  drawMovement(d);
  drawChart(d);
  drawCruxes(d);
  drawMovers(d);
  drawErrors(d);
}

// Из каких доводов позиция состоит — чтобы решать, встать ли в неё, прочитав её (А8)
function membersBlock(p) {
  const args = p.arguments || [];
  if (!args.length) return "";
  return __(`<section class="card" style="margin-top:18px" aria-labelledby="ar-h"><h2 id="ar-h">Доводы позиции</h2>
    {0}
  </section>`, args.map((a) => `<div class="item"><div class="head">${tag(a)}</div><div class="text">${nodeLink(a)}</div></div>`).join(""));
}

function drawPersonal(d) {
  const box = $("#personal");
  const p = d.position;
  const me = d.personal;
  const open = ["forming", "active", "empty"].includes(p.status);
  if (!ME) {
    box.innerHTML = open ? __(`<div class="card personal"><span class="lbl"><a href="{0}">Войдите</a>, чтобы встать в эту позицию или ответить на её возражения.</span></div>`, esc(loginUrl())) : "";
    return;
  }
  if (!me) {
    if (!open) { box.innerHTML = ""; return; }
    box.innerHTML = __(`<div class="card personal"><div class="lbl">Вы не в этой позиции.</div>
      <div class="btns"><button type="button" class="btn primary" id="join-pos">Это моя позиция</button></div>
      <div class="msg" id="pmsg" role="status"></div></div>`);
    $("#join-pos").onclick = async () => {
      try {
        await api("/api/opinion/stance", { method: "POST", body: { topic_root_id: p.topic.id, position_id: p.id } });
        refresh();
      } catch (e) { $("#pmsg").textContent = e.message; }
    };
    return;
  }
  if (me.unclarified) {
    box.innerHTML = __(`<div class="card personal"><div class="lbl">Позиция раскололась — уточните, какая часть ваша:</div>
      <div class="btns">{0}</div>
      <div class="msg" id="pmsg" role="status"></div></div>`, me.choices.map((c) => `<button type="button" class="btn" data-part="${+c.id}">${esc(c.title)}</button>`).join(""));
    for (const b of box.querySelectorAll("[data-part]")) {
      b.onclick = async () => {
        await api("/api/opinion/stance", { method: "POST", body: { topic_root_id: p.topic.id, position_id: Number(b.dataset.part) } });
        location.href = `position.html?id=${b.dataset.part}`;
      };
    }
    return;
  }
  const o = me.objection;
  if (!o) {
    box.innerHTML = __(`<div class="card personal"><div class="lbl">Вы в этой позиции · все главные возражения вы уже видели и ответили на них.</div></div>`);
    return;
  }
  box.innerHTML = __(`<div class="card personal">
    <div class="lbl">Вы в этой позиции · главное возражение, которое вы ещё не видели</div>
    <div class="objection">{0}<div class="text" id="obj-text">{1}</div></div>
    <div class="msg">Этот довод увёл отсюда {2} {3}. {4} прочитали его и остались. <a href="/n/{5}">открыть в дереве</a></div>
    <div class="btns" id="obj-btns">
      <button type="button" class="btn" data-r="not_convinced">Не убедило</button>
      <button type="button" class="btn" data-r="partial">Частично — уточню</button>
      <button type="button" class="btn warn" data-r="convinced">Убедило</button>
    </div>
    <div class="msg" id="pmsg" role="status"></div></div>`, tag(o), esc(o.text), fmt(o.led_away), people(o.led_away), fmt(o.stayed), +o.id);
  fragmentable($("#obj-text"), o, p.topic.id);
  api("/api/opinion/exposure", { method: "POST", body: { node_id: o.id, response: "shown" } }).catch(() => {});
  for (const b of box.querySelectorAll("[data-r]")) {
    b.onclick = () => answerObjection(d, o, b.dataset.r);
  }
}

async function answerObjection(d, o, response) {
  const p = d.position;
  const msg = $("#pmsg");
  try { await api("/api/opinion/exposure", { method: "POST", body: { node_id: o.id, response } }); }
  catch (e) { msg.textContent = e.message; return; }
  refreshNumbers(p.id);
  const undo = __(`<button type="button" class="btn link" id="undo">Отменить</button>`);
  const btns = $("#obj-btns");
  if (response === "not_convinced") {
    btns.innerHTML = __(`<button type="button" class="btn" id="why">Объяснить почему</button>{0}`, undo);
    msg.textContent = __("Учтено: вы среди устоявших. Объяснение станет доводом в обсуждении.");
    $("#why").onclick = () => composer({ topic: p.topic.id, target: o, action: "refute" });
  } else if (response === "partial") {
    btns.innerHTML = __(`<button type="button" class="btn" id="why">Написать уточнение</button>{0}`, undo);
    msg.textContent = __("Выделите фрагмент возражения, с которым согласны не полностью, или ответьте на него целиком.");
    $("#why").onclick = () => composer({ topic: p.topic.id, target: o, action: "qualify" });
  } else {
    const me = await api(`/api/opinion/me/${+p.topic.id}`);
    const opts = me.open_positions.filter((x) => x.id !== p.id);
    btns.innerHTML = undo;
    msg.innerHTML = __(`Выберите позицию, в которую переходите. Переход запишется с этим доводом как причиной.
      <div class="poslist">{0}
      <button type="button" class="btn" data-to="">Моей позиции здесь нет — выйти без позиции</button></div>`, opts.map((x) => `<button type="button" class="btn" data-to="${+x.id}">${esc(x.title)}</button>`).join(""));
    for (const b of msg.querySelectorAll("[data-to]")) {
      b.onclick = async () => {
        const to = b.dataset.to ? Number(b.dataset.to) : null;
        await api("/api/opinion/stance", { method: "POST", body: {
          topic_root_id: p.topic.id, position_id: to, cause_node_id: o.id } });
        if (to) location.href = `position.html?id=${to}`;
        else composer({ topic: p.topic.id, target: null });
      };
    }
  }
  $("#undo").onclick = async () => {
    await api("/api/opinion/undo", { method: "POST", body: { node_id: o.id } });
    refresh();
  };
}

function flowRows(side, max, dir) {
  if (!side.groups.length && !side.rest) return __(`<div class="muted">никого {0}</div>`, PERIOD_WORD[STATE.period]);
  const rows = side.groups.map((g) => {
    const name = g.position_id ? `<a href="position.html?id=${+g.position_id}">${esc(g.title)}</a>`
      : (dir === "in" ? __("Новые участники без прежней позиции") : __("Ушли без позиции"));
    return `<div class="flow ${dir}"><div class="top"><span>${name}</span><span class="n">${fmt(g.n)}</span></div>
      <div class="track"><span style="width:${Math.max(2, Math.round(100 * g.n / max))}%"></span></div>
      ${g.cause ? __(`<div class="via">главный довод: «{0}»</div>`, nodeLink({ id: g.cause.id, text: short(g.cause.text, 110) })) : ""}</div>`;
  }).join("");
  return rows + (side.rest ? __(`<div class="rest">ещё {0} — небольшими группами</div>`, fmt(side.rest)) : "");
}

function drawMovement(d) {
  const m = d.movement;
  const max = Math.max(1, ...m.in.groups.map((g) => g.n), ...m.out.groups.map((g) => g.n));
  $("#movement").innerHTML = __(`
    <div class="flow-h"><span>Пришли</span><span>{0}</span></div>{1}
    <div class="sep-line"></div>
    <div class="flow-h"><span>Ушли</span><span>{2}</span></div>{3}`, fmt(m.in.total), flowRows(m.in, max, "in"), fmt(m.out.total), flowRows(m.out, max, "out"));
}

function drawChart(d) {
  const s = d.series;
  const box = $("#chart");
  if (s.length < 2) { box.innerHTML = __(`<p class="muted">История появится через день.</p>`); return; }
  const W = 560, H = 230, L = 44, B = 22;
  const maxY = Math.max(1, ...s.map((x) => x.stood + x.unchecked + x.converted));
  const x = (i) => L + (W - L - 6) * i / (s.length - 1);
  const y = (v) => H - B - (H - B - 8) * v / maxY;
  const area = (lo, hi) => {
    const top = s.map((p, i) => `${x(i)},${y(hi(p))}`).join(" ");
    const bot = s.map((p, i) => `${x(i)},${y(lo(p))}`).reverse().join(" ");
    return `${top} ${bot}`;
  };
  const ticks = [0, Math.round(maxY / 2), maxY];
  const lbl = (i) => new Date(s[i].day).toLocaleDateString("ru-RU", { day: "numeric", month: "short" });
  // прокрутка — по неделям от конца (сегодня) назад
  const weeks = [];
  for (let i = s.length - 1; i >= 0; i -= 7) weeks.unshift(i);
  box.innerHTML = __(`
    <div class="legend"><span><span class="dot stood"></span>устояли</span><span><span class="dot unchecked"></span>не проверены</span><span><span class="dot converted"></span>ушли, накопительно</span></div>
    <svg viewBox="0 0 {0} {1}" role="img" aria-label="Состав позиции по дням: устояли, не проверены, ушли">
      {2}
      <polygon points="{3}" fill="var(--converted)" opacity=".85"/>
      <polygon points="{4}" fill="var(--unchecked)"/>
      <polygon points="{5}" fill="var(--stood)"/>
      <line id="cursor" x1="{6}" x2="{7}" y1="6" y2="{8}" stroke="#edeef2" stroke-dasharray="3 3"/>
      <text x="{9}" y="{10}" fill="#828a9c" font-size="11">{11}</text>
      <text x="{12}" y="{13}" fill="#828a9c" font-size="11" text-anchor="end">{14}</text>
    </svg>
    <div class="scrub"><label for="scrub">Прокрутить назад по неделям</label>
      <input id="scrub" type="range" min="0" max="{15}" value="{16}">
      <div class="scrub-out" id="scrub-out" aria-live="polite"></div></div>`, W, H, ticks.map((t) => `<line x1="${L}" x2="${W}" y1="${y(t)}" y2="${y(t)}" stroke="#272c39"/><text x="${L - 6}" y="${y(t) + 4}" fill="#828a9c" font-size="11" text-anchor="end">${fmt(t)}</text>`).join(""), area((p) => p.stood + p.unchecked, (p) => p.stood + p.unchecked + p.converted), area((p) => p.stood, (p) => p.stood + p.unchecked), area(() => 0, (p) => p.stood), x(s.length - 1), x(s.length - 1), H - B, L, H - 5, lbl(0), W - 4, H - 5, lbl(s.length - 1), weeks.length - 1, weeks.length - 1);
  const out = $("#scrub-out");
  const show = (k) => {
    const i = weeks[k];
    const p = s[i];
    $("#cursor").setAttribute("x1", x(i));
    $("#cursor").setAttribute("x2", x(i));
    out.textContent = __(`{0}: в позиции {1} · устояли {2} · не проверены {3} · ушли {4}`, lbl(i), fmt(p.in_now), fmt(p.stood), fmt(p.unchecked), fmt(p.converted));
  };
  $("#scrub").oninput = (e) => show(Number(e.target.value));
  show(weeks.length - 1);
}

function cruxStat(c) {
  if (c.kind === "question" && c.question) {
    const q = c.question;
    const base = q.status === "found"
      ? __(`ответ принят {0} из {1} спросивших · {2} ответ не устроил`, fmt(q.accepted), fmt(q.askers), fmt(q.not_satisfied))
      : __(`спросили {0} · ни один ответ не принят большинством`, fmt(q.askers));
    const led = c.led_to ? __(` · отсюда ушло {0} в «{1}»`, fmt(c.led_to.n), esc(c.led_to.title)) : "";
    return base + led;
  }
  return __(`не убедило {0} · частично {1} · убедило {2}`, fmt(c.not_convinced), fmt(c.partial), fmt(c.convinced));
}

function cruxBadge(c) {
  if (c.kind !== "question" || !c.question) return "";
  return c.question.status === "found"
    ? __(`<span class="tag ok">ответ найден</span>`)
    : `<span class="tag open">${c.question.open_days ? __("открыт " + "{0}" + " " + "{1}", fmt(c.question.open_days), __n(c.question.open_days, "день", "дня", "дней")) : __("открыт сегодня")}</span>`;
}

function cruxBar(c) {
  if (c.kind === "question" && c.question) {
    const q = c.question;
    const pct = q.askers ? Math.round(100 * q.accepted / q.askers) : 0;
    return `<div class="bar3 thin"><span class="stood" style="width:${pct}%"></span><span class="unchecked" style="width:${100 - pct}%"></span></div>`;
  }
  return bar3({ stood: c.not_convinced + c.partial, unchecked: 0, converted: c.convinced }, "thin");
}

function drawCruxes(d, sel = "#cruxes", topic = d.position && d.position.topic.id) {
  const box = $(sel);
  if (!d.cruxes.length) { box.innerHTML = __(`<p class="muted">Пока нет вопросов и возражений «не доказывает».</p>`); return; }
  // видны все вопросы, а не первые восемь: остальные — по «показать ещё» (Б10)
  const SHOW = 8;
  box.innerHTML = d.cruxes.map((c, i) => __(`<div class="item"{0}>
    <div class="head">{1}{2}</div>
    <div class="text">{3}</div>
    {4}
    <div class="stat">{5}</div>
    <div class="btns" style="margin-top:6px">
      {6}
      <button type="button" class="act" data-reply="{7}">ответить</button></div>
  </div>`, i >= SHOW ? " hidden" : "", tag(c), cruxBadge(c), nodeLink(c), cruxBar(c), cruxStat(c), c.kind === "question" ? __(`<button type="button" class="act" data-same="{0}">у меня тот же вопрос</button>`, +c.id) : "", +c.id)).join("");
  if (d.cruxes.length > SHOW) {
    const more = document.createElement("button");
    more.type = "button"; more.className = "btn";
    more.textContent = __(`показать ещё {0}`, d.cruxes.length - SHOW);
    more.onclick = () => { box.querySelectorAll(".item[hidden]").forEach((x) => { x.hidden = false; }); more.remove(); };
    box.appendChild(more);
  }
  const byId = Object.fromEntries(d.cruxes.map((c) => [c.id, c]));
  for (const b of box.querySelectorAll("[data-reply]")) {
    b.onclick = () => composer({ topic, target: byId[b.dataset.reply],
      action: byId[b.dataset.reply].kind === "question" ? "support" : "refute" });
  }
  for (const b of box.querySelectorAll("[data-same]")) {
    b.onclick = async () => {
      if (!ME) { location.href = loginUrl(); return; }
      try {
        await api("/api/opinion/join", { method: "POST", body: { node_id: Number(b.dataset.same) } });
        refresh();
      } catch (e) { b.textContent = e.message; }
    };
  }
}

function drawMovers(d) {
  const box = $("#movers");
  if (!d.movers.length) { box.innerHTML = __(`<p class="muted">Пока никто не переходил, назвав причину.</p>`); return; }
  box.innerHTML = d.movers.map((m) => `<div class="item mover ${esc(m.direction)}">
    <div><div class="big">${fmt(m.n)}</div><div class="dir">${m.direction === "in" ? __("привёл сюда") : __("увёл отсюда")}</div></div>
    <div><div class="head">${tag(m)}${m.poi != null ? `<span class="tag">PoI ${fmt(m.poi)}</span>` : ""}</div>
      <div class="text">${nodeLink(m)}</div></div></div>`).join("");
}

function drawErrors(d) {
  if (!d.errors.length) { $("#errors-card").hidden = true; return; }
  $("#errors").innerHTML = d.errors.map((e) => __(`<div class="item err">
    <div><div class="text">{0}</div>
      <div class="stat"><b>Примечание автора:</b> {1} Довод остаётся в графе, но больше не держит позицию.</div></div>
    <div><div class="big" style="font-size:22px;font-weight:650">{2}</div>
      <div class="stat">изменили мнение после примечания</div></div></div>`, nodeLink(e), esc(e.note), fmt(e.moved_after))).join("");
}

// -------------------------------------------------------- экран обсуждения
let TSTATE = { period: "30", sort: null };

async function renderTopic() {
  const root = Number(qs.get("root"));
  const main = $("main");
  if (!root) { main.innerHTML = __(`<p class="note">Не указано обсуждение.</p>`); return; }
  await Promise.all([whoami(), loadConfig()]);
  refresh = async () => {
    let d;
    try {
      const sort = TSTATE.sort ? `&sort=${encodeURIComponent(TSTATE.sort)}` : "";
      d = await api(`/api/opinion/topic/${root}?period=${TSTATE.period}${sort}`);
    } catch (e) { main.innerHTML = `<p class="note">${esc(e.message)}</p>`; return; }
    drawTopic(d);
  };
  await refresh();
}

function drawTopic(d) {
  const main = $("main");
  const t = d.topic;
  document.title = __(`{0} — карта позиций`, t.title);
  TSTATE.sort = d.sort;
  const head = __(`<div class="crumbs"><a href="/n/{0}">Дерево обсуждения</a><span class="sep">›</span><span>карта позиций</span></div>
    <h1>{1}</h1>`, +t.id, esc(t.title));
  if (d.cold_start) {
    main.innerHTML = __("{0}" + `<p class="note">Позиции ещё складываются: на карте {1} из {2} нужных.
      Позиция выходит на карту, когда в ней встанут {3} человека. Пока главное здесь — <a href="/n/{4}">дерево обсуждения</a>.</p>
      {5}
      {6}
      {7}
      <div class="btns"><button type="button" class="btn" id="no-pos">Моей позиции здесь нет</button></div>
      {8}
      <p class="caption">{9}</p>`, head, fmt(d.active_positions), fmt(d.min_positions), fmt(d.min_supporters), +t.id, unassignedNote(d), d.positions.length ? `<div class="plist" id="plist"></div>` : "", formingList(d), d.cruxes.length ? __(`<section class="card" style="margin-top:18px"><h2>Открытые вопросы и возражения</h2><div id="tcruxes" style="margin-top:10px"></div></section>`) : "", esc(d.caption));
    if (d.positions.length) drawPositionCards(d);
    if (d.cruxes.length) drawCruxes(d, "#tcruxes", t.id);
    wireAssign(t.id);
    $("#no-pos").onclick = () => composer({ topic: t.id, target: null });
    return;
  }
  if (d.blind) {
    main.innerHTML = __("{0}" + `<p class="note">В этом обсуждении сначала пишут свой ответ, а потом видят, кто где стоит, —
      чтобы ответ не подстраивался под большинство.</p>
      <div class="btns"><button type="button" class="btn primary" id="first">Написать свой ответ</button></div>
      <div class="plist" id="plist"></div><p class="caption">{1}</p>`, head, esc(d.caption));
    $("#first").onclick = () => composer({ topic: t.id, target: null });
    drawPositionCards(d);
    return;
  }
  main.innerHTML = __("{0}" + `
    <div class="toolbar"><span id="tabs"></span>
      <label class="meta">Порядок <select class="select" id="sort">
        <option value="size">по размеру</option><option value="movement">по движению</option><option value="random">случайный</option>
      </select></label></div>
    <div class="plist" id="plist"></div>
    <div class="btns"><button type="button" class="btn" id="no-pos">Моей позиции здесь нет</button></div>
    <section class="card" style="margin-top:18px"><h2>Точки расхождения</h2>
      <p class="sub" style="margin-top:4px">Вопросы и возражения «не доказывает», на которых люди чаще всего уходят или стоят на своём</p>
      <div id="tcruxes"></div></section>
    <p class="caption">{1}</p>`, head + unassignedNote(d), esc(d.caption));
  $("#tabs").appendChild(periodTabs(d.period, (id) => { TSTATE.period = id; refresh(); }));
  $("#sort").value = d.sort;
  $("#sort").onchange = (e) => { TSTATE.sort = e.target.value; refresh(); };
  $("#no-pos").onclick = () => composer({ topic: t.id, target: null });
  drawPositionCards(d);
  drawCruxes(d, "#tcruxes", t.id);
  wireAssign(t.id);
}

// Р-2 (Alex 25.09): позиции собирает ИИ. Если он был недоступен, часть
// доводов лежит без позиции — говорим это прямо и даём разложить повторно.
function unassignedNote(d) {
  const n = d.unassigned || 0;
  if (!n) return "";
  const what = __n(n, "{0} довод ещё не разложен по позициям", "{0} довода ещё не разложены по позициям",
                   "{0} доводов ещё не разложены по позициям").replace(String(n), fmt(n));
  if (!CFG.ai) return __(`<p class="note">{0}: их раскладывает ИИ, а он сейчас недоступен. Когда вернётся, их можно будет разложить одной кнопкой.</p>`, what);
  if (!ME) return __(`<p class="note">{0}. <a href="{1}">Войди</a>, чтобы разложить.</p>`, what, esc(loginUrl()));
  return __(`<p class="note">{0}. <button type="button" class="btn" id="assign-now">Разложить сейчас</button> <span class="muted">(вызов ИИ)</span></p>`, what);
}
function wireAssign(root) {
  const b = $("#assign-now");
  if (!b) return;
  b.onclick = async () => {
    b.disabled = true; b.textContent = __("ИИ раскладывает…");
    try { await api(`/api/positions/${root}/recompute`, { method: "POST" }); refresh(); }
    catch (e) { b.disabled = false; b.textContent = __("Разложить сейчас"); b.after(" " + e.message); }
  };
}

function formingList(d) {
  if (!d.forming || !d.forming.length) return "";
  return __(`<section class="card" style="margin-top:16px" aria-labelledby="fm-h"><h2 id="fm-h">Складываются</h2>
    <p class="sub" style="margin-top:4px">Откройте позицию, прочитайте её доводы и возражения — и встаньте в неё, если она ваша.</p>
    {0}
  </section>`, d.forming.map((f) => __(`<div class="item"><div class="head"><a class="title" href="position.html?id={0}">{1}</a>
      {2}</div>
      <div class="stat">в позиции {3} из {4} нужных для карты</div></div>`, +f.id, esc(f.title), f.mine ? __(`<span class="tag ok">вы здесь</span>`) : "", fmt(f.in_now), fmt(d.min_supporters))).join(""));
}

function drawPositionCards(d) {
  const box = $("#plist");
  box.innerHTML = d.positions.map((p) => {
    if (d.blind) return `<div class="card pcard"><div class="title">${esc(p.title)}</div></div>`;
    const fl = p.flows;
    const line = (g, dir) => `<div>${dir === "in" ? "← " : "→ "}${fmt(g.n)} ${dir === "in" ? __("из") : __("в")} ${g.position_id
      ? `«${esc(short(g.title, 50))}»` : (dir === "in" ? __("новых") : __("без позиции"))}${g.cause ? `: <a href="/n/${+g.cause.id}">${esc(short(g.cause.text, 60))}</a>` : ""}</div>`;
    return __(`<article class="card pcard {0}">
      <div><a class="title" href="position.html?id={1}">{2}</a>{3}
        {4}
        <div class="counts"><span>сейчас <b>{5}</b></span>
          <span class="{6}">{7}{8} {9}</span>
          <span><span class="dot stood"></span> устояли <b>{10}</b></span>
          <span><span class="dot unchecked"></span> не проверены <b>{11}</b></span>
          <span><span class="dot converted"></span> переубеждены <b>{12}</b></span></div>
        {13}</div>
      <div class="flows">{14}{15}
        {16}</div>
    </article>`, p.mine ? "mine" : "", +p.id, esc(p.title), p.mine ? __(` <span class="tag ok">вы здесь</span>`) : "", p.status === "split" ? __(` <span class="tag">раскалывается · не уточнили {0}</span>`, fmt(p.unclarified)) : "", fmt(p.in_now), p.delta >= 0 ? "" : "", p.delta > 0 ? "+" : "", fmt(p.delta), PERIOD_WORD[d.period], fmt(p.stood), fmt(p.unchecked), fmt(p.converted), bar3(p, "thin"), fl.in.groups.slice(0, 2).map((g) => line(g, "in")).join(""), fl.out.groups.slice(0, 2).map((g) => line(g, "out")).join(""), !fl.in.groups.length && !fl.out.groups.length ? __(`<span class="muted">без заметного движения {0}</span>`, PERIOD_WORD[d.period]) : "");
  }).join("");
}

document.addEventListener("DOMContentLoaded", () => {
  if (document.body.dataset.page === "position") renderPosition();
  else renderTopic();
});
