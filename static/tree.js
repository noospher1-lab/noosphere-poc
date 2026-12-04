// Noosphere — tree UI, lazy edition.
//
// Read contract (scaling draft, principle 3): the client NEVER loads the whole
// graph. It reads /api/topics (roots) and, per expanded node, a ranked page of
// children from /api/nodes/{id}/children. Expanding a folder = fetching a page.
// /api/graph feeds the flat graph (/graph.html via /api/graph/map and /topic).

const PAGE = 20; // children per page

const $ = (s, r = document) => r.querySelector(s);
const el = (tag, cls, txt) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (txt != null) n.textContent = txt;
  return n;
};
async function api(path, opts) {
  const r = await fetch(path, opts);
  if (!r.ok) {
    // FastAPI отдаёт ошибку как {"detail": "..."} — и до сих пор это тело
    // уезжало в тост целиком, вместе со скобками и кавычками. Человек читал
    // «не вышло: {"detail":"требуется вход"}» и справедливо считал, что
    // сломалось что-то другое, а не что ему просто надо войти.
    const body = await r.text();
    let msg = body || String(r.status), source = null;
    try {
      const j = JSON.parse(body);
      if (typeof j.detail === "string") msg = j.detail;
      else if (Array.isArray(j.detail) && j.detail[0]?.msg) msg = j.detail[0].msg;
      // сервер переводит detail на язык интерфейса; для логики — исходник
      if (typeof j.source === "string") source = j.source;
    } catch (_) { /* не JSON — показываем как есть */ }
    const err = new Error(msg);
    err.status = r.status;
    err.source = source || msg;
    throw err;
  }
  return r.status === 204 ? null : r.json();
}
function toast(msg) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove("show"), 1800);
}

// Черновик растёт вместе с текстом (потолок — max-height в CSS, дальше прокрутка):
// в окне на две строки свой же довод не перечитать целиком перед отправкой.
// Где браузер знает field-sizing, это делает CSS в index.html, здесь — запасной
// путь. focusin — для черновика, восстановленного из хранилища без ввода.
if (!CSS.supports("field-sizing", "content")) {
  const grow = (e) => {
    const ta = e.target;
    if (ta.tagName !== "TEXTAREA") return;
    ta.style.height = "auto";
    ta.style.height = ta.scrollHeight + ta.offsetHeight - ta.clientHeight + "px";
  };
  document.addEventListener("input", grow);
  document.addEventListener("focusin", grow);
}

// ---- state
let TOPICS = [];
let ME = null;              // the logged-in author (from the session cookie)
const KIDS = new Map();     // nodeId -> {total, children:[...]}  (fetched pages)
const ROOT = new Map();     // nodeId -> topic root id (learned while walking down)
const expanded = new Set();
let selectedId = null;
// ответ на фрагмент: форма ответа регистрирует здесь свой хэндл, а всплывающее
// меню выделения через него ставит тип ребра, якорь и чип «в ответ на …».
let replyHandle = null;
// Поколение отрисовки правой панели. Она собирается из нескольких запросов, и
// часть блоков дописывается ПОЗЖЕ, когда их ответ пришёл. Без счётчика
// запоздавший ответ от прошлого узла дописывался в панель, собранную уже для
// другого: на экране висело два «Голосование по этой проблеме», а при двух
// одновременных selectNode — вся панель целиком в двух экземплярах.
// Поколение поднимает каждый, кто забирает панель себе: selectNode, форма
// создания и пустая панель.
let detailGen = 0;

// ---- hints: contextual tips, toggled from the header, remembered per browser
let HINTS = localStorage.getItem("noo_hints") !== "off";   // on by default
function hint(html) {
  if (!HINTS) return null;
  const h = el("div", "hint");
  h.innerHTML = html;
  return h;
}
// показать что-то один раз на этом устройстве: true, если уже видели
function seenOnce(key) {
  try {
    if (localStorage.getItem(key) === "1") return true;
    localStorage.setItem(key, "1");
  } catch (_) { /* нет хранилища — показываем каждый раз */ }
  return false;
}
function appendHint(container, html) {
  const h = hint(html);
  if (h) container.appendChild(h);
}
function updateHintsBtn() {
  const b = $("#hintsBtn");
  if (b) b.textContent = HINTS ? __("💡 Подсказки: вкл") : __("💡 Подсказки: выкл");
}
function toggleHints() {
  HINTS = !HINTS;
  localStorage.setItem("noo_hints", HINTS ? "on" : "off");
  updateHintsBtn();
  renderTree();
  if (selectedId != null) selectNode(selectedId);
  else renderEmptyDetail();
}

// The empty detail panel doubles as the "how it works" guide when hints are on.
function renderEmptyDetail() {
  detailGen++;                  // см. newTopicForm: панель забираем себе
  const d = $("#detail");
  d.innerHTML = "";
  d.appendChild(HINTS ? guidePanel() : shortEmpty());
}
function shortEmpty() {
  const e = el("div", "empty");
  e.innerHTML =
    __("<h3>Выбери обсуждение слева</h3><p>Верхняя ветка — проблема, вопрос, предложение, тезис или разбор. Разворачивай её, чтобы читать доводы за и против, задавать вопросы и добавлять свои.</p><p class='muted'>Или начни своё — кнопка «Создать» сверху. Подсказки можно выключить в меню ☰ вверху.</p>");
  return e;
}
function guidePanel() {
  const g = el("div", "guide");
  g.appendChild(el("h3", null, __("Как здесь всё устроено")));
  g.appendChild(el("p", "lead",
    __("Noosphere показывает не «кто победил в споре», а как устроено рассуждение: каждый довод виден отдельно и связан с тем, к чему относится.")));
  const steps = [
    ["1", __("Читай дерево слева"),
      __("Верхние ветки открывают обсуждение — чаще всего это <b>проблема</b>, но наверху может стоять и вопрос, предложение, тезис или разбор. Вложенные — ответы, и цветная метка показывает связь с родителем: <b>за</b>, <b>против</b>, <b>уточнение</b>, <b>вопрос</b>, <b>предложение</b>, <b>разбор</b>. У проблемы вдобавок есть состояние: причины, масштаб и накопитель попыток решения — у остальных видов его нет.")],
    ["2", __("PoI — это качество довода"),
      __("PoI оценивает, насколько довод проработан: логика, полнота, работа с неопределённостью и с возражениями. Высокий PoI не значит «прав», значит «сделан добросовестно» — поэтому <b>порядок доводов не зависит от PoI</b>: внутри одного родителя они идут по времени, иначе первый в списке читался бы как ответ.{0}", (VOTES_HIDDEN ? "" : __(" <b>Вес в голосовании</b> — отдельное: его даёт разбор проблемы с ИИ в момент голосования, а не PoI твоих доводов.")))],
    ["3", __("Реагируй: ▲ согласен / ▼ не согласен"),
      __("Так ты показываешь своё отношение к доводу. Согласие и несогласие — это не оценка качества: сильный довод остаётся сильным, даже когда с ним не согласны.")],
    ["4", __("Отвечай или заводи своё"),
      __("Выбери тип ответа (за/против/уточнение/вопрос/предложение/разбор) и напиши. Своё сверху заводится кнопкой «Создать», там же выбирается вид. Перед отправкой ИИ-компаньон разберёт черновик и с ним можно поспорить — а опубликованный текст уже неизменен, поэтому думать стоит здесь. Решаешь всё равно ты.")],
    ["5", __("Позиции — общая карта по обсуждению"),
      __("ИИ группирует близкие доводы в позиции. В позицию можно встать, оспорить её, развить или сделать вывод. Если тебя свели не туда — можно выйти в свою отдельную позицию (дословно твоими словами).")],
    ["6", __("Тренажёр рассуждения"),
      __("Короткий разговор с ИИ по одному вопросу. Это не экзамен на «правоту»: разговор показывает <b>сильные и слабые стороны твоего рассуждения</b>, чтобы было видно, что стоит подтянуть. Проходить можно с любым мнением."),
      "trainer"],
  ];
  // Шаг про закрытый раздел — тупик: он рассказывает о том, чего на экране
  // нет. Сам шаг об этом не знает: помечаем его разделом, а прячет points.js
  // (он же гасит ссылки в шапке). Так работает и когда дерево отрисовалось
  // раньше, чем пришёл /api/config.
  for (const [n, title, body, section] of steps) {
    const s = el("div", "step");
    if (section) s.dataset.section = section;
    s.appendChild(el("div", "n", n));
    const col = el("div");
    col.appendChild(el("div", "b", title));
    const p = el("p"); p.innerHTML = body;
    col.appendChild(p);
    s.appendChild(col);
    g.appendChild(s);
  }
  const foot = el("p", "muted");
  foot.style.marginTop = "16px";
  foot.innerHTML = __("Выбери обсуждение слева, чтобы начать. Эти подсказки можно выключить в меню ☰ вверху.");
  g.appendChild(foot);
  return g;
}

// ---- auth: the author of every write is the session, not a dropdown
function renderAuthUI() {
  const u = $("#user");
  const badge = $("#poiBadge");
  badge.innerHTML = "";
  document.body.classList.toggle("authed", !!ME);
  $("#registerBtn").style.display = ME ? "none" : "";
  if (ME) {
    u.textContent = ME.name;
    u.title = "@" + ME.username;
    if (ME.color) u.style.color = ME.color;
    $("#loginBtn").style.display = "none";
    $("#logoutBtn").style.display = "";
    // Раньше здесь была вторая ссылка на ту же страницу — рядом со ссылкой
    // «Тренажёр» в шапке она читалась как две разные кнопки. Вход теперь один,
    // бейдж только показывает балл.
    badge.textContent = ME.dialogue_poi == null
      ? "PoI 10"
      : __("PoI диалога: {0}", Math.round(ME.dialogue_poi));
  } else {
    u.textContent = "";
    u.style.color = "";
    $("#loginBtn").style.display = "";
    $("#logoutBtn").style.display = "none";
  }
}

// ---- фактическая высота ВСЕГО, что стоит над рабочей областью → --hdr.
// Карта позиционируется от неё (position:fixed). Высота непостоянна: на узком
// экране шапка переносится на две-три строки, на поворот телефона число
// меняется, а под шапкой может появиться полоса «условия изменились» — поэтому
// наблюдатель, а не разовый замер, и считаем сумму, а не одну шапку: иначе
// карта залезала бы под полосу.
let hdrObserver = null;
function trackHeaderHeight() {
  const h = document.querySelector("header");
  if (!h) return;
  const bar = $("#termsBar");
  const apply = () => {
    let px = h.getBoundingClientRect().height;
    if (bar && !bar.hidden) px += bar.getBoundingClientRect().height;
    document.documentElement.style.setProperty("--hdr", Math.round(px) + "px");
  };
  apply();
  // Наблюдатель ставится ОДИН раз: функцию зовут повторно, когда полоса
  // появляется или уходит, и каждый вызов заводил бы ещё один.
  if (!hdrObserver && window.ResizeObserver) {
    hdrObserver = new ResizeObserver(apply);
    hdrObserver.observe(h);
    if (bar) hdrObserver.observe(bar);
    addEventListener("orientationchange", () => setTimeout(apply, 150));
  }
}

// ---- присутствие: сколько всего зарегистрировано и сколько здесь сейчас.
// Открытая ручка, работает и для наблюдателя. Молча пропускаем ошибку: счётчик
// — украшение шапки, и упавший запрос не должен ронять загрузку дерева.
async function loadPresence() {
  const box = $("#presence");
  if (!box) return;
  try {
    const s = await api("/api/stats");
    const online = s.online
      ? __(`<span class="live"><span class="dot"></span><b>{0}</b> сейчас</span> · `, +s.online)
      : "";
    box.innerHTML = online + `<b>${+s.registered}</b> ` + __n(s.registered,
      "участник", "участника", "участников");
    box.title = __("Зарегистрировано: {0}. Онлайн — те, кто был активен за последние {1} минут.", s.registered, s.online_window_min);
  } catch (_) { box.innerHTML = ""; }
}

// склонение по числу — общий __n из i18n.js (любой язык, правила CLDR)
function plural(n, ...forms) { return __n(n, ...forms); }

async function loadMe() {
  try { ME = await api("/api/auth/me"); } catch (_) { ME = null; }
  renderAuthUI();
  termsNotice();
}

// «Существенные изменения покажем при входе» — это обещание стоит в самом п. 12
// условий, но выполнить его было нечем: согласие спрашивалось один раз при
// регистрации, сервер не знал, какую редакцию человек читал, а клиент не знал
// текущую. Теперь знают оба, и разошедшиеся версии дают эту полосу.
//
// Полоса не блокирует работу: закрыть площадку человеку, который не успел
// дочитать, — не то же самое, что сообщить ему. Но и молча проставить согласие
// нельзя: «прочитал» нажимает он сам.
async function termsNotice() {
  const bar = $("#termsBar");
  if (!bar) return;
  bar.hidden = true;
  if (!ME) return;
  let cfg;
  try { cfg = await api("/api/config"); } catch (_) { return; }
  const current = cfg && cfg.terms_version;
  if (!current || ME.terms_version === current) return;

  bar.innerHTML = "";
  const t = el("span");
  t.appendChild(el("b", null, __("Условия участия изменились. ")));
  t.appendChild(document.createTextNode(
    __("С 10 сентября черновики и твой разговор с ИИ до публикации сохраняются на сервере и видны оператору. ")));
  const link = el("a", null, __("Прочитать условия →"));
  link.href = "/tos.html";
  link.target = "_blank";
  link.rel = "noopener";
  t.appendChild(link);
  bar.appendChild(t);
  bar.appendChild(el("div", "spacer"));

  const ok = el("button", "mini", __("прочитал, согласен"));
  ok.onclick = async () => {
    ok.disabled = true;
    try {
      await api("/api/account/terms", { method: "POST" });
      ME.terms_version = current;
      bar.hidden = true;
      // Пересчитать сразу: полоса ушла, и без этого карта осталась бы
      // опущенной на её высоту — наблюдатель на display:none не срабатывает.
      trackHeaderHeight();
      toast(__("спасибо — согласие записано"));
    } catch (e) {
      ok.disabled = false;
      toast(__("ошибка: {0}", e.message));
    }
  };
  bar.appendChild(ok);
  bar.hidden = false;
  trackHeaderHeight();          // полоса меняет высоту шапки — пересчитать
}

// Граф открыт только вошедшим: гостю сервер отдаёт эту же страницу с меткой
// locked, и на ней есть только окно входа (app/main.py, members_only).
const LOCKED = document.body.classList.contains("locked");
let LEGEND_OPEN = null;   // «обозначения» над деревом: null — ещё не читали выбор

// Вход и регистрация — два режима одной формы, а не одна форма с полями
// «при регистрации». Пришедший войти видит два поля и кнопку «Войти»;
// пришедший заводить аккаунт — пять полей, согласие и «Создать аккаунт».
let AUTH_MODE = "login";
// капча регистрации: объявлена здесь, выше setAuthMode — иначе вызов до
// строки объявления падал бы на «нельзя обратиться до инициализации»
let CAPTCHA_KEY = null, CAPTCHA_WIDGET = null;

function setAuthMode(mode) {
  AUTH_MODE = mode === "register" ? "register" : "login";
  const reg = AUTH_MODE === "register";
  for (const id of ["authName", "authEmail", "authInvite"]) {
    $("#" + id).style.display = reg ? "" : "none";
  }
  // у строки согласия свой display (flex) — его нельзя затирать пустой строкой
  $("#authTermsLine").style.display = reg ? "flex" : "none";
  // подсказка о псевдонимности — над логином, только при регистрации
  const anon = $("#authAnonNote");
  if (anon) anon.style.display = reg ? "" : "none";
  // капча — только когда человек открыл регистрацию: скрипт Cloudflare не
  // должен грузиться у каждого читателя (ревью 28.09, С-7)
  if (reg) mountCaptcha();
  $("#doLogin").style.display = reg ? "none" : "";
  $("#doRegister").style.display = reg ? "" : "none";
  $("#forgotLine").style.display = reg ? "none" : "";
  $("#toRegister").style.display = reg ? "none" : "";
  $("#toLogin").style.display = reg ? "" : "none";
  $("#authTitle").textContent = reg ? __("Регистрация") : __("Вход");
  // Браузеру важно, какое это поле: во входе он подставляет сохранённый пароль,
  // в регистрации — предлагает новый вместо чужого сохранённого.
  $("#authPass").setAttribute("autocomplete", reg ? "new-password" : "current-password");
  $("#authErr").textContent = "";
  hideResend();
}

function hideResend() {
  const line = $("#resendLine");
  if (line) { line.style.display = "none"; line.innerHTML = ""; }
}

function openAuth(msg, mode) {
  $("#authModal").style.display = "flex";
  const ce = $("#checkEmailBox");
  if (ce) { ce.style.display = "none"; ce.innerHTML = ""; }
  AUTH_MODE = mode === "register" ? "register" : "login";
  showForgot(false);
  // ПОСЛЕ showForgot, а не до: он чистит строку ошибки, и написанная раньше
  // причина стиралась молча. Форма открывалась без единого слова о том, зачем
  // её открыли, — «нажал добавить, а мне показали вход» вместо «войди, чтобы
  // собирать своё дерево».
  $("#authErr").textContent = msg || "";
  $("#authUser").focus();
}
function closeAuth() { $("#authModal").style.display = "none"; }

// ---- восстановление доступа
// Серверная часть (/api/auth/forgot + reset.html) была с самого начала, а входа
// в неё из интерфейса не было: забывший пароль упирался в тупик.
function showForgot(on) {
  for (const id of ["authUser", "authPass", "authName", "authEmail",
                    "authInvite", "authTermsLine"]) {
    const el = $("#" + id);
    if (el && on) el.style.display = "none";
  }
  $("#authModal .actions").style.display = on ? "none" : "";
  $("#authSwitchLine").style.display = on ? "none" : "";
  $("#forgotBox").style.display = on ? "" : "none";
  if (on) {
    $("#authTitle").textContent = __("Восстановление доступа");
    $("#forgotLine").style.display = "none";
    $("#authErr").textContent = "";
    hideResend();
    // перенести уже введённую почту, чтобы не набирать заново
    const typed = ($("#authEmail").value || "").trim();
    if (typed) $("#forgotEmail").value = typed;
    $("#forgotEmail").focus();
  } else {
    // Что показать обратно — решает режим, а не список «всё, что пряталось»:
    // иначе возврат со страницы восстановления выкладывал поля регистрации
    // тому, кто просто входит.
    $("#authUser").style.display = "";
    $("#authPass").style.display = "";
    setAuthMode(AUTH_MODE);
  }
  const ce = $("#checkEmailBox");
  if (ce && !on) { ce.style.display = "none"; ce.innerHTML = ""; }
}

async function requestReset() {
  const email = ($("#forgotEmail").value || "").trim();
  if (!email) { $("#authErr").textContent = __("укажи почту"); return; }
  const btn = $("#doForgot");
  btn.disabled = true; btn.textContent = __("отправляю…");
  try {
    const r = await api("/api/auth/forgot", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ email }),
    });
    // Ответ намеренно одинаков и для существующего адреса, и для чужого —
    // иначе форма превращается в проверку «есть ли тут аккаунт у такого-то».
    $("#authErr").textContent = (r && r.detail)
      || __("если аккаунт с такой почтой есть, ссылка отправлена");
  } catch (e) {
    $("#authErr").textContent = errText(e);
  } finally {
    btn.disabled = false; btn.textContent = __("Прислать ссылку");
  }
}

// every write goes through this: logged in → proceed, otherwise → modal
function requireAuth() {
  if (ME) return true;
  openAuth(__("для этого действия нужен аккаунт"));
  return false;
}

// Двойной клик по «Создать аккаунт» / «Войти» отправлял два запроса (QA М-1).
let AUTH_BUSY = false;
async function doAuth(path) {
  if (AUTH_BUSY) return;
  AUTH_BUSY = true;
  try { await doAuthOnce(path); } finally { AUTH_BUSY = false; }
}
async function doAuthOnce(path) {
  const body = {
    username: $("#authUser").value.trim(),
    password: $("#authPass").value,
  };
  if (path.endsWith("register")) {
    body.name = $("#authName").value.trim() || undefined;
    body.invite = $("#authInvite").value.trim() || undefined;
    body.email = $("#authEmail").value.trim() || undefined;
    // Сервер требует явного согласия. Проверяем и здесь, чтобы человек увидел
    // причину рядом с чекбоксом, а не общей ошибкой формы после запроса.
    body.accept_terms = $("#authTerms").checked;
    if (!body.accept_terms) {
      $("#authErr").textContent = __("нужно принять условия и политику данных");
      return;
    }
    if (CAPTCHA_KEY && window.turnstile && CAPTCHA_WIDGET !== null && CAPTCHA_WIDGET !== "loading") {
      body.captcha = window.turnstile.getResponse(CAPTCHA_WIDGET) || undefined;
    }
  }
  try {
    const out = await api(path, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    // Регистрация теперь НЕ впускает: аккаунт заработает, когда человек
    // откроет ссылку из письма. Показываем это вместо молчаливого «привет».
    if (out && out.check_email) {
      showCheckEmail(body.username, body.password);
      return;
    }
    ME = out;
    if (AUTH_NEXT) { location.href = AUTH_NEXT; return; }
    if (LOCKED) { location.reload(); return; }   // теперь сервер отдаст граф
    renderAuthUI();
    closeAuth();
    // Вход ничего не перезагружает, а бейдж вклада читается один раз на
    // загрузке страницы — без этой строки человек входит и не видит своих
    // баллов до обновления (points.js).
    if (window.refreshPointsBadge) window.refreshPointsBadge();
    toast(__("привет, {0}", ME.name));
  } catch (e) {
    let msg = e.message;
    try { msg = JSON.parse(msg).detail || msg; } catch (_) { /* raw */ }
    $("#authErr").textContent = msg;
    if (CAPTCHA_WIDGET !== null && CAPTCHA_WIDGET !== "loading" && window.turnstile) window.turnstile.reset(CAPTCHA_WIDGET);
    // «адрес не подтверждён» — не тупик: даём выслать письмо заново прямо тут,
    // войти-то человек всё равно не может
    if (/не подтверждён/i.test(msg)) offerResend(body.username, body.password);
  }
}

// Экран «проверьте почту»: единственное, что должно быть видно после
// регистрации. Логин и пароль держим в замыкании, чтобы кнопка повторной
// отправки работала без входа — до подтверждения сессии у человека нет.
function showCheckEmail(username, password) {
  // прячем и вход, и восстановление — на этом шаге они только мешают
  showForgot(false);
  for (const id of ["authUser", "authPass", "authName", "authEmail",
                    "authInvite", "authTermsLine", "forgotLine",
                    "authSwitchLine"]) {
    const el = $("#" + id);
    if (el) el.style.display = "none";
  }
  $("#authModal .actions").style.display = "none";
  $("#authTitle").textContent = __("Проверьте почту");
  $("#authErr").textContent = "";
  const box = $("#checkEmailBox");
  box.style.display = "";
  box.innerHTML = "";
  const p = el("div", "muted");
  p.style.fontSize = "12.5px";
  p.textContent = __("Мы отправили письмо со ссылкой. Аккаунт заработает, когда вы её откроете: до этого войти нельзя.");
  box.appendChild(p);
  const acts = el("div", "actions");
  acts.style.marginTop = "8px";
  const again = el("button", "mini", __("выслать письмо ещё раз"));
  again.onclick = () => resendVerification(username, password, again);
  const done = el("button", "mini primary", __("Готово"));
  done.onclick = () => { closeAuth(); location.reload(); };
  acts.append(done, again);
  box.appendChild(acts);
}

function offerResend(username, password) {
  const line = $("#resendLine");
  line.style.display = "";
  line.innerHTML = "";
  const b = el("a", "muted", __("выслать письмо с подтверждением ещё раз"));
  b.href = "#";
  b.style.fontSize = "12.5px";
  b.onclick = (e) => { e.preventDefault(); resendVerification(username, password, b); };
  line.appendChild(b);
}

async function resendVerification(username, password, btn) {
  const label = btn.textContent;
  btn.textContent = __("отправляю…");
  try {
    await api("/api/auth/verify/resend", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ username, password }),
    });
    $("#authErr").textContent = __("письмо отправлено — проверьте почту и спам");
  } catch (e) {
    $("#authErr").textContent = errText(e);
  } finally {
    btn.textContent = label;
  }
}

async function doLogout() {
  await api("/api/auth/logout", { method: "POST" });
  location.href = "/";          // без входа читать нельзя — сервер покажет окно входа
}

// Дерево — рабочий экран, а не каталог всего: показываются темы, которые
// человек держит у себя. Искать — работа карты. Гость подборки не имеет,
// поэтому видит все темы (и по умолчанию попадает на карту).
let WS_IDS = new Set();          // что уже в подборке — для кнопок на карте
let PREVIEW = null;              // открытая, но НЕ добавленная тема

async function loadTopics() {
  if (ME) {
    TOPICS = await api("/api/workspace");
    WS_IDS = new Set(TOPICS.map(t => t.id));
  } else {
    TOPICS = await api("/api/topics");
    WS_IDS = new Set();
  }
  // Тема, открытая с карты без добавления, живёт в дереве до ухода со
  // страницы — иначе прочитать её было бы негде, а тихо добавлять всё,
  // во что заглянули, значит обессмыслить подборку.
  if (PREVIEW && !WS_IDS.has(PREVIEW.id)) TOPICS = [PREVIEW, ...TOPICS];
  for (const t of TOPICS) ROOT.set(t.id, t.id); // a root is its own topic
  renderTree();
  await openDeepLink();
}

async function workspaceToggle(id, want) {
  // Рабочее дерево — у аккаунта, поэтому без входа кнопка работать не может.
  // Говорим это прямо и открываем форму входа, а не сообщаем об ошибке.
  if (!ME) {
    openAuth(__("рабочее дерево — у аккаунта: войди, чтобы собирать своё"));
    return;
  }
  const title = (MAP_TOPICS_TITLE && MAP_TOPICS_TITLE(id)) || __("проблема");
  try {
    await api(`/api/workspace/${id}`, { method: want ? "POST" : "DELETE" });
    if (want) { WS_IDS.add(id); if (PREVIEW && PREVIEW.id === id) PREVIEW = null; }
    else WS_IDS.delete(id);
    await loadTopics();
    if (typeof MapView !== "undefined") MapView.syncWorkspace(WS_IDS);
    // Название в тосте, а не безличное «проблема»: когда добавляешь подряд
    // несколько карточек, только оно и отвечает на вопрос «а эту добавил?».
    toast(want ? __(`добавлено в дерево: {0}`, title)
               : __(`убрано из дерева: {0} — в графе проблема осталась`, title));
  } catch (e) { toast(__("не вышло: {0}", e.message)); }
}

// Название проблемы по id — для сообщений о действии. Живёт здесь, а не в
// MapView: тост показывает дерево, и оно же знает, что вообще открыто.
function MAP_TOPICS_TITLE(id) {
  const t = (typeof MapView !== "undefined" && MapView.titleOf)
    ? MapView.titleOf(id) : null;
  if (t) return t;
  const local = TOPICS.find(x => x.id === id);
  return local ? (local.title || shortLabel(local.text, 40)) : null;
}

// ?topic=N и ?view=map — вход по ссылке извне. Внутри приложения виды
// переключаются без перезагрузки, но ссылкой поделиться всё равно должно быть
// можно, поэтому адрес читается один раз на старте.
// Раскрыть путь до узла и показать его. Родителей ищем по ROOT/дереву: узел
// может лежать глубоко, и без раскрытия предков ссылка приводила бы в
// свёрнутую ветку, где его не видно.
async function revealNode(id, rootId) {
  // Корень узла известен заранее (topic_root_id из карточки) — ставим сразу.
  // selectNode решает по ROOT, корень перед ним или ответ, и без этой записи
  // ответ, до которого дерево ещё не дошло, рисовался с карточками корня:
  // «позиции по обсуждению», размежевание, доска.
  if (rootId != null) ROOT.set(id, rootId);
  try {
    // Родителя карточка узла не отдаёт, поэтому цепочку предков строим по
    // рёбрам графа: без раскрытия предков ссылка приводила бы в свёрнутую
    // ветку, где нужного узла попросту не видно.
    const g = await api("/api/graph");
    const parentOf = new Map();
    (g.links || []).forEach((l) => parentOf.set(l.source, l.target));
    const chain = [];                 // родитель, дед, …, корень
    let cur = id;
    for (let i = 0; i < 50 && parentOf.has(cur); i++) {
      cur = parentOf.get(cur);
      chain.push(cur);
    }
    // Ответы грузим у КАЖДОГО предка сверху вниз и у самого узла, а не только у
    // корня: раньше промежуточные ветки помечались раскрытыми, но оставались
    // пустыми — под ними висело «загрузка…», а сам узел в дерево не попадал.
    for (const a of [...chain.reverse(), id]) {
      expanded.add(a);
      await fetchChildren(a);
    }
    renderTree();
  } catch (e) { /* не смогли раскрыть — узел всё равно откроем в панели */ }
  await selectNode(id);
  const row = document.querySelector(`[data-id="${id}"]`);
  if (row) row.scrollIntoView({ block: "center", behavior: "smooth" });
}

// У каждого узла свой постоянный адрес: /n/123. Старое /?node=123 остаётся
// рабочим — на него ссылаются письма, тексты и прежние ссылки, — но адресная
// строка нормализуется к /n/123, чтобы скопированный сверху адрес вёл туда же,
// куда кнопка «ссылка».
function nodeUrl(id) { return "/n/" + id; }

function urlNodeId() {
  const m = location.pathname.match(/^\/n\/(\d+)$/);
  if (m) return Number(m[1]);
  const q = Number(new URLSearchParams(location.search).get("node"));
  return q || null;
}

// Пока идём «назад»/«вперёд» по истории браузера, свои записи в неё не пишем:
// иначе возврат к родителю тут же добавлял бы его новой записью, и кнопка
// «назад» упиралась бы в саму себя.
let urlSync = true;

function syncUrl(id, { replace = false } = {}) {
  if (!urlSync || id == null) return;
  const path = nodeUrl(id);
  if (location.pathname === path && !location.search) return;
  history[replace ? "replaceState" : "pushState"]({ node: id }, "", path);
}

// Открыть узел по номеру: найти его проблему, раскрыть ветку, выделить.
// Одна дорога и для входа по ссылке, и для кнопки «назад».
async function openNode(id) {
  // Дорога к узлу лежит через его корень (openTopic), и каждый её шаг — вызов
  // selectNode. В историю они попадать не должны: человек просил одно место, а
  // «назад» уводило бы его по нашим внутренним шагам. Пишем один адрес в конце.
  const was = urlSync;
  urlSync = false;
  try {
    const n = await api(`/api/nodes/${id}`);
    const root = n.topic_root_id || id;
    showView("tree");
    await openTopic(root);
    await revealNode(id, root);
    urlSync = was;
    syncUrl(id, { replace: true });
    return true;
  } catch (e) { toast(__("узел #{0} не найден", id)); return false; }
  finally { urlSync = was; }
}

// Кнопки «назад»/«вперёд»: адрес — источник правды о том, что открыто.
window.addEventListener("popstate", async () => {
  const id = urlNodeId();
  urlSync = false;
  try {
    if (id) { if (id !== selectedId) await openNode(id); }
    else if (new URLSearchParams(location.search).get("view") === "map") showView("map");
  } finally { urlSync = true; }
});

let deepLinkDone = false;
async function openDeepLink() {
  if (deepLinkDone) return;
  deepLinkDone = true;
  const p = new URLSearchParams(location.search);
  if (p.get("view") === "map") { showView("map"); return; }
  if (p.get("newproblem")) { newTopicForm(); return; }
  // Прямая ссылка на узел: сами находим его проблему и открываем ветку. Без
  // этого номер, на который ссылаются в текстах, никуда не ведёт.
  const wantNode = urlNodeId();
  if (wantNode) {
    // Вход по ссылке — не новая запись в истории: заменяем текущую, чтобы
    // «назад» вело туда, откуда человек пришёл, а не по кругу.
    syncUrl(wantNode, { replace: true });
    if (await openNode(wantNode)) return;
  }
  const want = Number(p.get("topic"));
  if (!want || !TOPICS.some(t => t.id === want)) return;
  await openTopic(want);
}

async function fetchChildren(id, { more = false } = {}) {
  const cur = KIDS.get(id);
  const offset = more && cur ? cur.children.length : 0;
  const page = await api(`/api/nodes/${id}/children?limit=${PAGE}&offset=${offset}`);
  const merged = more && cur
    ? { total: page.total, children: cur.children.concat(page.children) }
    : page;
  KIDS.set(id, merged);
  const root = ROOT.get(id) ?? id;
  for (const c of merged.children) ROOT.set(c.id, root);
  return merged;
}

// refresh pages we already show (topics + every expanded node), nothing else
async function refreshVisible() {
  await loadTopics();
  await Promise.all([...expanded].map((id) => fetchChildren(id).catch(() => {})));
  renderTree();
}

// Посевной довод подписан именем персоны, под которой нельзя войти. Без метки
// читатель считает её участником — а это ровно то доверие, которое дороже
// красивой картинки: узнав правду потом, он не поверит и остальному.
// Убрать метку — поставить false здесь (посев от этого не изменится).
const SHOW_SEED_BADGE = true;

function seedBadge(node) {
  if (!SHOW_SEED_BADGE || !node.author_is_seed) return null;
  const b = el("span", "seedtag", __("посев"));
  b.title = __("Довод из посева: имя-персона, войти под ней нельзя, PoI не считался");
  return b;
}

// «Не доказывает» — единственная метка, которую по названию не угадать, и
// спутать её с «против» проще всего. Объяснение висело абзацем над деревом:
// четыре строки постоянного текста ради одного бейджа — несоразмерно, тем
// более что подписи строк легенды уже говорят, почему виды повторяются.
// Смысл переехал в подсказку при наведении — она ничего не занимает на экране.
const UNDERCUT_HINT =
  __("Вывод может быть верен, но вот этот кусок его не доказывает. Целится в выделенный фрагмент. Проверка на прочность, а не возражение автору.");

function undercutBadge() {
  const b = el("span", "rel undercut", __("не доказывает"));
  b.title = UNDERCUT_HINT;
  return b;
}

// Уступка (vault: decisions/2026-09-15-concession-act): ответ признаёт часть
// того, на что отвечает, и при этом возражает, уточняет или спрашивает про
// остальное. Отдельная метка, а не вид связи: у одного ответа их бывает две.
const CONCEDE_HINT =
  __("Ответ признаёт часть того, на что отвечает. Признанное между ними уже не спорно — спор идёт об остальном.");

function concedeBadge(quote) {
  const b = el("span", "rel concede", __("признаёт"));
  b.title = quote ? __(`{0}
Признано: «{1}»`, CONCEDE_HINT, quote) : CONCEDE_HINT;
  return b;
}

// ---- tree render
// Под ВОПРОСОМ «за» и «против» читались как согласие с самим вопросом (Alex
// 25.09, скрин посева о войне). У вопроса нет утверждения — ответ на него «да»
// или «нет». Тип связи в базе тот же (support / refute), меняется только слово.
const ANSWER_WORD = { support: __("да"), refute: __("нет") };
function relLabel(type, parentKind) {
  if (parentKind === "question" && ANSWER_WORD[type]) return ANSWER_WORD[type];
  return { support: __("за"), refute: __("против"), qualify: __("уточнение"), restate: __("пересказ"), question: __("вопрос"),
           proposal: __("предложение"), exploration: __("разбор"), atom: __("атом"),
           root: __("обсуждение"),
           undercut: __("не доказывает"), attribution: __("атрибуция") }[type] || type;
}
const KIND_CHIP = { question: __("вопрос"), proposal: __("предложение"), exploration: __("разбор") };
// Интерфейс русский, а ключи рубрик приходят с сервера латиницей (poi.py) —
// без словаря в панели узла висели бы «problem_fit» и «type: proposal».
const KIND_RU = {
  argument: __("тезис"), problem: __("проблема"), question: __("вопрос"),
  proposal: __("предложение"), exploration: __("разбор"), atom: __("атом разбора"),
  intervention: __("интервенция"), attribution: __("атрибуция"), detail: __("уточнение"),
};
const CRIT_RU = {
  clarity: __("ясность"),
  depth: __("глубина"),
  counterargument: __("работа с возражением"),
  evidence: __("обоснованность"),
  awareness_of_limits: __("видит свои границы"),
  relevance: __("по делу"),
  incisiveness: __("бьёт в слабое место"),
  generativity: __("двигает разговор"),
  informativeness: __("добавляет новое"),
  accuracy: __("точность"),
  concreteness: __("конкретность"),
  problem_fit: __("отвечает проблеме"),
  feasibility: __("выполнимость"),
  mechanism: __("механизм держится"),
  path: __("есть путь отсюда"),
  consequences: __("продуманы последствия"),
  evenhandedness: __("честность к обеим сторонам"),
  question_quality: __("качество вопросов"),
  fact_vs_guess: __("факты отделены от догадок"),
  coverage: __("охват проблемы"),
};
// one-sentence label for the tree row (shown in full, wraps up to 3 lines via CSS);
// full text lives in the detail panel. Only a safety cap for sentences without
// punctuation (or absurdly long ones) — normal sentences are never cut.
function shortLabel(text, safetyMax = 320) {
  if (!text) return "";
  const firstSentence = text.match(/^.*?[.!?](?=\s|$)/);
  let s = firstSentence ? firstSentence[0] : text;
  if (s.length > safetyMax) s = s.slice(0, safetyMax - 1).trimEnd() + "…";
  return s;
}
function nodeRow(node, type, parentKind) {
  const row = el("div", "row" + (node.id === selectedId ? " sel" : ""));
  row.dataset.id = node.id;
  const hasKids = (node.reply_count ?? 0) > 0;
  const tw = el("span", "tw", hasKids ? (expanded.has(node.id) ? "▾" : "▸") : "·");
  tw.onclick = (e) => { e.stopPropagation(); toggleExpand(node.id); };
  row.appendChild(tw);
  // Корень несёт ОДИН бейдж — свой вид (проблема / вопрос / предложение /
  // тезис / разбор). Раньше их было два: «тема» + вид, и первый ничего не
  // сообщал — корень и так виден отступом.
  // Класс = сам вид: у проблемы, вопроса, предложения и разбора разные цвета,
  // иначе корни разной природы выглядят на одно лицо.
  row.appendChild(type === "root"
    ? el("span", "rel " + (node.kind || "argument"),
         KIND_RU[node.kind] || __("обсуждение"))
    : el("span", "rel " + type, relLabel(type, parentKind)));
  // уступка — второе действие того же ответа: «против», но часть признаёт
  if (type !== "root" && node.concedes) row.appendChild(concedeBadge(node.concede_quote));
  // a topic root shows its own short title; replies fall back to a text excerpt
  // Название — то же, что в графе и в заголовке панели (vault: decisions/
  // 2026-09-15-one-label). Раньше дерево показывало начало текста, а граф —
  // короткую тему, и найденное в графе в дереве было не узнать. У ответа с
  // темой: название, под ним одна тихая строка текста — контекст не теряется.
  const label = type === "root" ? (node.title || shortLabel(node.text))
    : (node.label || shortLabel(node.text));
  let txt;
  if (type !== "root" && node.label && !node.text.startsWith(node.label.replace(/…$/, ""))) {
    txt = el("span", "txt named");
    txt.append(el("span", "lbl", label), el("span", "exc", shortLabel(node.text, 140)));
  } else {
    txt = el("span", "txt", label);
  }
  txt.title = node.text;
  // Связи между проблемами прямо в списке: без этого две проблемы, одна из
  // которых порождает другую, лежат рядом как равные, а уровень виден только
  // внутри карточки состояния — то есть нигде.
  if (type === "root" && ((node.causes || []).length || (node.effects || []).length)) {
    const pl = el("div", "plinks");
    const chip = (dir, p) => {
      const c = el("span", "pl " + dir, (dir === "up" ? __("↑ причина: ") : __("↓ порождает: ")) + p.title);
      c.title = dir === "up" ? __("эту проблему порождает: {0}", p.title)
                             : __("эта проблема порождает: {0}", p.title);
      c.onclick = (e) => { e.stopPropagation(); selectNode(p.id); };
      return c;
    };
    for (const p of node.causes || []) pl.appendChild(chip("up", p));
    for (const p of node.effects || []) pl.appendChild(chip("down", p));
    txt.appendChild(pl);
  }
  row.appendChild(txt);
  // отозванный довод виден в дереве как отозванный — иначе на него отвечают,
  // не зная, что автор от него уже отказался
  if (node.retracted_at) {
    const tag = el("span", "rtag", __("отозвано"));
    tag.title = node.retract_note || __("Автор больше не настаивает на этом доводе");
    row.appendChild(tag);
  }
  // помеченное как спам видно только при выключенном антиспаме или автору
  if (node.spam_reason && window.NooSpam) row.appendChild(NooSpam.tag(node.spam_reason));
  if (hasKids) row.appendChild(el("span", "poi", "(" + node.reply_count + ")"));
  const poi = el("span", "poi");
  // служебный текст платформы не оценивается вовсе — «…» здесь читалось бы как
  // «оценка вот-вот придёт», а она не придёт никогда. То же и с посевом: у
  // посевных доводов PoI не считался, и рисовать им правдоподобное число
  // значило бы повторить болезнь бота — оценку, которую никто не выставлял.
  // Проблему не оценивают по замыслу: это постановка вреда с состоянием, а не
  // довод, у которого есть вес.
  const unscored = node.author_is_service || node.author_is_seed
                || node.kind === "problem";
  poi.innerHTML = node.poi_score != null ? "PoI <b>" + escHtml(node.poi_score) + "</b>"
                : unscored ? "" : "…";
  if (unscored && node.poi_score == null)
    poi.title = node.author_is_service
      ? __("Служебная публикация платформы — в ранжировании не участвует")
      : node.kind === "problem"
      ? __("Проблема не оценивается — у неё состояние, а не PoI")
      : __("Посевной довод — PoI не считался");
  row.appendChild(poi);
  // имя автора → его публичный профиль (история голосований). Новая вкладка,
  // чтобы не терять обсуждение; клик не выбирает узел.
  let who;
  if (node.author_id) {
    who = el("a", "who", node.author || "—");
    who.href = "/profile.html?id=" + node.author_id;
    who.target = "_blank";
    who.title = (VOTES_HIDDEN ? __("профиль — ") : __("профиль и история голосований — ")) + (node.author || "");
    who.onclick = (e) => e.stopPropagation();
  } else {
    who = el("span", "who muted", node.author || "—");
  }
  if (node.author_color) who.style.color = node.author_color;
  row.appendChild(who);
  const sb = seedBadge(node);
  if (sb) row.appendChild(sb);

  // Управление подборкой — только у корней и только у вошедшего.
  if (type === "root" && ME) {
    if (PREVIEW && PREVIEW.id === node.id) {
      row.classList.add("preview");
      const keep = el("span", "ws keep", __("оставить у себя"));
      keep.title = __("Сейчас проблема открыта на просмотр и исчезнет при перезагрузке");
      keep.onclick = (e) => { e.stopPropagation(); workspaceToggle(node.id, true); };
      row.appendChild(keep);
    } else {
      // Подпись явная: голый «−» рядом с темой читается как «удалить тему»,
      // хотя убирает её только из ЛИЧНОЙ подборки и ни на кого не влияет.
      const drop = el("span", "ws", __("убрать у себя"));
      drop.title = __("Убрать проблему из своего рабочего дерева. В графе она остаётся — её видят все и найдёшь в каталоге");
      drop.onclick = (e) => { e.stopPropagation(); workspaceToggle(node.id, false); };
      row.appendChild(drop);
    }
  }
  row.onclick = async () => {
    await selectNode(node.id);
    // на телефоне дерево и панель идут друг за другом — едем к панели (А7)
    if (MOBILE.matches) $("#detail").scrollIntoView({ behavior: "smooth", block: "start" });
  };
  return row;
}
function renderSubtree(container, node, type, parentKind) {
  container.appendChild(nodeRow(node, type, parentKind));
  if (!expanded.has(node.id)) return;
  const page = KIDS.get(node.id);
  const box = el("div", "children");
  if (!page) {
    box.appendChild(el("div", "row muted", __("загрузка…")));
  } else {
    for (const c of page.children) renderSubtree(box, c, c.rel, node.kind);
    const left = page.total - page.children.length;
    if (left > 0) {
      const moreRow = el("div", "row muted", __(`▸ ещё {0}…`, left));
      moreRow.onclick = async () => {
        await fetchChildren(node.id, { more: true });
        renderTree();
      };
      box.appendChild(moreRow);
    }
  }
  container.appendChild(box);
}
function renderTree() {
  const tree = $("#tree");
  tree.innerHTML = "";
  if (HINTS) {
    // Две строки, а не одна: тип узла и связь с родителем — разные вещи, и в
    // общем ряду «проблема» читалась как ещё один вид ответа. Слова местами
    // совпадают («вопрос» есть и там, и там) — тем более их надо развести.
    const kinds = el("div", "legend");
    kinds.append(
      el("span", "legend-key", __("верхняя ветка — что это:")),
      el("span", "rel problem", __("проблема")),
      el("span", "rel question", __("вопрос")),
      el("span", "rel proposal", __("предложение")),
      el("span", "rel argument", __("тезис")),
      el("span", "rel exploration", __("разбор")),
    );
    const rels = el("div", "legend");
    rels.append(
      el("span", "legend-key", __("вложенная — как относится к тому, под чем стоит:")),
      el("span", "rel support", __("за")),
      el("span", "rel refute", __("против")),
      el("span", "rel qualify", __("уточнение")),
      el("span", "legend-key", __("(под вопросом: да / нет)")),
      el("span", "rel restate", __("пересказ")),
      el("span", "rel question", __("вопрос")),
      el("span", "rel proposal", __("предложение")),
      el("span", "rel exploration", __("разбор")),
      undercutBadge(),
      concedeBadge(),
    );
    // Обозначения — свёрнутым блоком: 14 меток над деревом занимали больше места,
    // чем само дерево (Б5 студии 25.09). Раскрыты только при первом визите;
    // дальше человек открывает их сам, и выбор запоминается.
    const box = el("details", "legend-box");
    if (LEGEND_OPEN === null) {
      // ключ новый: прежний "noo_legend_open" браузер портил сам — событие toggle
      // приходит и от раскрытия из кода, и «первый раз» записывался как выбор
      let saved = null;
      try {
        saved = localStorage.getItem("noo_legend");
        if (saved === null) localStorage.setItem("noo_legend", "0");
        // кто уже бывал здесь, первый визит прошёл
        if (saved === null && localStorage.getItem("noo_legend_open") !== null) saved = "0";
      } catch (_) {}
      LEGEND_OPEN = saved === null || saved === "1";
    }
    box.open = LEGEND_OPEN;
    const sum = el("summary", "legend-key", __("обозначения"));
    box.append(sum, kinds, rels);
    box.addEventListener("toggle", () => {
      if (box.open === LEGEND_OPEN) return;        // раскрыли мы сами, а не человек
      LEGEND_OPEN = box.open;
      try { localStorage.setItem("noo_legend", box.open ? "1" : "0"); } catch (_) {}
    });
    tree.append(box);
  }
  if (!TOPICS.length) {
    tree.appendChild(el("div", "muted",
      __("Пока пусто. Заведи первое кнопкой «+ Создать» сверху — проблему, вопрос, предложение, тезис или разбор.")));
    return;
  }
  for (const t of TOPICS) renderSubtree(tree, t, "root");
}
async function toggleExpand(id) {
  if (expanded.has(id)) {
    expanded.delete(id);
    renderTree();
    return;
  }
  expanded.add(id);
  renderTree();                      // shows "загрузка…" immediately
  if (!KIDS.has(id)) await fetchChildren(id);
  renderTree();
}

// ---- своё высказывание: снять / отозвать / приписать примечание
//
// Правки текста нет и не будет (vault: decisions/edit-delete-window). Работа над
// формулировкой идёт ДО отправки, с ИИ-компаньоном; опубликованное слово держит
// чужие ответы и уходит в цепочку. Автору остаются три разных действия:
//   СНЯТЬ — «я передумал это публиковать»: час, и только пока не ответили.
//   ОТОЗВАТЬ — «больше не настаиваю»: всегда, текст и ответы остаются на месте.
//   ПРИМЕЧАНИЕ — «уточняю / здесь ошибся»: всегда, ничего не переписывает.
function timeLeft(untilIso) {
  const mins = Math.ceil((new Date(untilIso) - new Date()) / 60000);
  if (mins <= 0) return null;
  return mins === 1 ? __("меньше минуты") : __(`{0} мин`, mins);
}

function retractionBanner(node) {
  const b = el("div", "retracted");
  b.append(el("b", null, __("Автор отозвал этот довод.")));
  if (node.retract_note) b.append(" " + node.retract_note);
  b.append(el("div", "muted",
    __("Текст и ответы на него остались: передумавший автор не уносит с собой чужие возражения.")));
  return b;
}

// Сила в споре (vault: decisions/2026-09-15-dialectic-strength). Словами, не
// числом: пороги условны, а число, которое потом поменяется, читается как оценка.
const DIALECTIC_WORD = {
  untested: __("не оспаривался"), holds: __("держится"),
  weakened: __("ослаблен"), shaken: __("сильно ослаблен"),
};
const DIALECTIC_HINT =
  __("Считается по ветке под доводом, без ИИ: возражения ослабляют его, поддержка укрепляет, а возражение, на которое ответили, бьёт слабее. PoI — про сам текст, это — про то, как он выдержал спор.");

function dialecticLine(dx) {
  const line = el("div", "dstat-line");
  line.append(__("в споре: "));
  const w = el("span", "dstat " + dx.verdict, DIALECTIC_WORD[dx.verdict] || dx.verdict);
  w.title = DIALECTIC_HINT;
  line.appendChild(w);
  if (dx.attacks || dx.supports) {
    const parts = [];
    if (dx.attacks) parts.push(__("возражений: {0}", dx.attacks));
    if (dx.supports) parts.push(__("за: {0}", dx.supports));
    line.append(" · " + parts.join(" · "));
  }
  if (dx.unanswered && dx.unanswered.length) {
    line.append(__(" · без ответа: "));
    dx.unanswered.forEach((id, i) => {
      if (i) line.append(", ");
      const a = el("a", null, "#" + id);
      a.href = "#";
      a.title = __("возражение, на которое ещё никто не ответил");
      a.onclick = (e) => { e.preventDefault(); selectNode(id); };
      line.appendChild(a);
    });
  }
  return line;
}

// РАЗМЕЖЕВАНИЕ (vault: decisions/2026-09-15-alignment-view). Фракция — похожий
// набор согласий; в неё не вступают, её считают. Всем — только размеры групп и
// доводы, по которым они расходятся, без имён: готовый список «кто с кем»
// становится ярлыком на человеке. С именами — только про себя самого.
// ЦЕННОСТИ (vault: decisions/2026-09-15-values). Список живой и приходит с
// сервера — в интерфейсе его не дублируем, иначе новая ценность появилась бы в
// базе и не появилась в формах.
let VALUES_CACHE = null;
function valuesList() {
  if (!VALUES_CACHE) VALUES_CACHE = api("/api/values").then((r) => r.values).catch(() => []);
  return VALUES_CACHE;
}

function valueLine(node, own) {
  if (!node.value && !own) return null;
  const line = el("div", "muted value-line");
  line.append(__("на что опирается: "));
  if (own) {
    const sel = el("select");
    sel.appendChild(new Option(__("не указана"), ""));
    valuesList().then((list) => {
      for (const v of list) sel.appendChild(new Option(v.name, v.id));
      sel.value = node.value || "";
    });
    sel.title = __("метка, а не текст — свою можно сменить или снять");
    sel.onchange = async () => {
      try {
        await api(`/api/nodes/${node.id}/value`, {
          method: "PUT", headers: { "content-type": "application/json" },
          body: JSON.stringify({ id: sel.value || null }),
        });
        toast(sel.value ? __("ценность обновлена") : __("ценность снята"));
        selectNode(node.id);
      } catch (e) { toast(__("ошибка: {0}", e.message)); }
    };
    line.appendChild(sel);
  } else {
    line.appendChild(el("b", null, node.value_name));
  }
  if (node.value_phrase) line.append(" · «" + node.value_phrase + "»");
  // что это за список и откуда берутся новые ценности — отдельная страница
  const about = el("a", null, __("список ценностей"));
  about.href = "/values.html";
  about.target = "_blank";
  line.append(" · ");
  line.appendChild(about);
  return line;
}

function alignmentItem(it) {
  if (it.kind === "node") {
    const a = el("a", null, "«" + shortLabel(it.label, 60) + "»");
    a.href = "#";
    a.title = "#" + it.id;
    a.onclick = (e) => { e.preventDefault(); selectNode(it.id); };
    return a;
  }
  return el("span", null, __("позиция «{0}»", shortLabel(it.label, 60)));
}

function renderAlignment(body, a) {
  body.textContent = "";
  body.className = "";
  const pub = el("div", "al-pub");
  if (!a.people) {
    pub.append(__("Отметок пока мало — картины размежевания нет."));
  } else {
    let s = __(`С отметками: {0} чел.`, a.people);
    if (a.groups.length >= 2) s += __(` · групп: {0} ({1})`, a.groups.length, a.groups.map((g) => g.size).join(", "));
    else if (a.groups.length === 1) s += __(` · одна группа из {0} — явного размежевания нет`, a.groups[0].size);
    else s += __(` · групп от {0} человек пока нет`, a.min_group);
    if (a.unplaced) s += __(` · вне групп: {0}`, a.unplaced);
    pub.append(s);
  }
  body.appendChild(pub);

  // на что опираются группы: ценности доводов, с которыми группа в большинстве
  // согласна — спор часто не о фактах, а о том, что важнее
  if (a.groups.length >= 2 && a.groups.some((g) => (g.values || []).length)) {
    body.appendChild(el("div", "al-sub", __("на что опираются группы")));
    a.groups.forEach((g, i) => {
      if (!(g.values || []).length) return;
      body.appendChild(el("div", "al-line",
        __("группа {0}: {1}", (i + 1), g.values.map((v) => __(v.name)).join(", "))));
    });
  }

  if (a.dividing && a.dividing.length) {
    body.appendChild(el("div", "al-sub", __("сильнее всего расходятся по")));
    for (const d of a.dividing) {
      const line = el("div", "al-line");
      line.appendChild(alignmentItem(d));
      const shares = d.agree_share.map((x, i) =>
        __("группа {0}: {1}", (i + 1), (x == null ? "—" : __("{0}% за", Math.round(x * 100))))).join(" · ");
      line.appendChild(el("span", "muted", "  " + shares));
      body.appendChild(line);
    }
  }

  if (!a.me) return;
  const me = el("div", "al-me");
  me.appendChild(el("div", "al-sub", __("ты — это видно только тебе")));
  if (a.me.marks < a.min_common) {
    me.appendChild(el("div", "muted",
      __("Твоих отметок здесь: {0}. Отметь «согласен / не согласен» хотя бы у {1} доводов — появится, с кем ты совпадаешь.", a.me.marks, a.min_common)));
    body.appendChild(me);
    return;
  }
  if (a.me.group != null) me.appendChild(el("div", null, __("ты ближе к группе {0}", (a.me.group + 1))));
  const people = (title, list) => {
    if (!list.length) return;
    me.appendChild(el("div", "al-sub2", title));
    for (const p of list) {
      const det = el("details", "al-person");
      det.appendChild(el("summary", null, __(`{0} — сходитесь в {1} из {2}`, p.name, p.same, p.common)));
      const row = (label, items) => {
        if (!items.length) return;
        const r = el("div", "al-items");
        r.append(label + ": ");
        items.forEach((it, i) => { if (i) r.append(", "); r.appendChild(alignmentItem(it)); });
        det.appendChild(r);
      };
      row(__("сходитесь"), p.agree_items);
      row(__("расходитесь"), p.differ_items);
      me.appendChild(det);
    }
  };
  people(__("чаще всего совпадаешь с"), a.me.closest);
  people(__("больше всего расходишься с"), a.me.farthest);
  if (!a.me.closest.length && !a.me.farthest.length)
    me.appendChild(el("div", "muted", __(`пока ни с кем нет {0} общих отметок`, a.min_common)));
  body.appendChild(me);
}

function alignmentCard(rootId, kind) {
  const card = el("div", "card align");
  card.appendChild(el("div", "section-title",
    kind === "problem" ? __("Размежевание в проблеме") : __("Размежевание в обсуждении")));
  appendHint(card, __("Считается по отметкам «согласен / не согласен» у доводов и позиций. Это вид, а не членство: в группу никто не вступает, ничего не начисляется. Всем видны только размеры групп и доводы, по которым они расходятся; с кем совпадаешь ты — видишь только ты."));
  const body = el("div", "muted");
  body.textContent = __("считаю…");
  card.appendChild(body);
  api(`/api/topics/${rootId}/alignment`)
    .then((a) => renderAlignment(body, a))
    .catch((e) => { body.textContent = __("не посчиталось: {0}", e.message); });
  return card;
}

function concededBlock(list) {
  const wrap = el("div", "conceded");
  wrap.appendChild(el("div", "section-title", __("признали часть этого довода")));
  for (const c of list) {
    const line = el("div");
    const who = el("a", null, c.author || "—");
    who.href = "#";
    who.title = __("открыть ответ #{0}", c.source_id);
    who.onclick = (e) => { e.preventDefault(); selectNode(c.source_id); };
    line.append(who, " ");
    if (c.rel) line.appendChild(el("span", "rel " + c.rel, relLabel(c.rel)));
    if (c.anchor_quote) line.append(__(" признаёт: «{0}»", c.anchor_quote));
    else line.append(__(" признаёт часть, не уточняя какую"));
    wrap.appendChild(line);
  }
  return wrap;
}

function addendaBlock(addenda) {
  const wrap = el("div", "addenda");
  wrap.appendChild(el("div", "section-title", __("Примечания автора")));
  for (const a of addenda) {
    const row = el("div", "addendum");
    row.appendChild(el("div", null, a.text));
    row.appendChild(el("div", "muted",
      new Date(a.created_at).toLocaleString("ru-RU")));
    wrap.appendChild(row);
  }
  return wrap;
}

function ownAuthorCard(node, redraw) {
  const c = el("div", "card");
  c.appendChild(el("div", "section-title", __("Это твой довод")));
  const rm = node.removability || {};
  const left = rm.removable_until ? timeLeft(rm.removable_until) : null;

  const note = el("div", "muted");
  if (rm.can_remove && left)
    note.textContent = __("Снять целиком можно ещё {0} — пока никто не ответил. Дальше текст остаётся в графе навсегда.", left);
  else
    note.textContent = rm.reason
      ? __(`Снять уже нельзя: {0}.`, rm.reason)
      : __("Текст зафиксирован.");
  c.appendChild(note);
  appendHint(c, __("Переписать опубликованное нельзя ни в какой момент — на нём строят ответы. Поэтому ИИ-компаньон разбирает черновик <b>до</b> отправки. Если передумал позже — <b>отзови</b> довод или добавь <b>примечание</b>."));

  const acts = el("div", "actions");
  if (rm.can_remove) {
    const del = el("button", "mini", __("снять целиком"));
    del.title = __("Довод исчезнет из графа. Пока на него никто не ответил");
    del.onclick = async () => {
      if (!confirm(__("Снять довод целиком? Отменить это будет нельзя."))) return;
      try {
        await api(`/api/nodes/${node.id}`, { method: "DELETE" });
        toast(__("довод снят"));
        const back = ROOT.get(node.id);
        expanded.delete(node.id);
        KIDS.delete(node.id);
        await refreshVisible();
        // снятый узел больше некому показывать — уходим к корню его темы
        if (back && back !== node.id) selectNode(back); else location.reload();
      } catch (e) { toast(errText(e)); }
    };
    acts.appendChild(del);
  }
  if (!node.retracted_at) {
    const retr = el("button", "mini", __("отозвать"));
    retr.title = __("«Больше не настаиваю» — текст и ответы остаются, но помечены");
    retr.onclick = async () => {
      const why = prompt(__("Почему отзываешь? (необязательно, одной строкой)"));
      if (why === null) return;
      try {
        await api(`/api/nodes/${node.id}/retract`, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ note: why || null }),
        });
        toast(__("довод отозван"));
        // дерево рисуется из кеша страниц — без обновления метка «отозвано»
        // появилась бы только после перезагрузки
        await refreshVisible();
        redraw();
      } catch (e) { toast(errText(e)); }
    };
    acts.appendChild(retr);
  }
  const add = el("button", "mini", __("добавить примечание"));
  add.title = __("Датированная приписка сбоку: уточнение или признание ошибки");
  add.onclick = async () => {
    const text = prompt(__("Примечание к своему доводу:"));
    if (!text || !text.trim()) return;
    try {
      await api(`/api/nodes/${node.id}/addendum`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ text }),
      });
      toast(__("примечание добавлено"));
      redraw();
    } catch (e) { toast(errText(e)); }
  };
  acts.appendChild(add);
  c.appendChild(acts);
  return c;
}

function errText(e) {
  let msg = e.message;
  try { msg = JSON.parse(msg).detail || msg; } catch (_) { /* raw */ }
  return msg;
}

// ---- detail panel
const MOBILE = window.matchMedia("(max-width: 860px)");
async function selectNode(id) {
  const gen = ++detailGen;
  selectedId = id;
  // Адрес всегда показывает открытый узел: скопированный из строки браузера
  // ведёт ровно в то место обсуждения, которое человек читал.
  syncUrl(id);
  renderTree();
  if (!expanded.has(id)) toggleExpand(id);

  let node;
  try { node = await api(`/api/nodes/${id}`); }
  catch (e) { toast(__("ошибка: {0}", e.message)); return; }
  if (gen !== detailGen) return;      // панель уже пересобрали под другой узел
  const root = ROOT.get(id) ?? id;
  const isRoot = root === id;
  const d = $("#detail");
  d.innerHTML = "";
  const toTree = el("a", "to-tree", __("↑ к дереву"));
  toTree.href = "#tree";
  toTree.onclick = (e) => {
    e.preventDefault();
    document.querySelector(`[data-id="${id}"]`)?.scrollIntoView({ block: "center", behavior: "smooth" });
  };
  d.appendChild(toTree);

  // node card — a topic root has a short title (heading) distinct from its
  // body text; a reply has no title, so the heading is its own text
  const card = el("div", "card");
  let textEl;      // основной текст узла — цель выделения для ответа на фрагмент
  // Заголовок — то же название, что в графе и в строке дерева: у корня его
  // заголовок, у ответа — тема от оценки. Пока оценки нет, название совпадает
  // с началом текста — тогда крупно сам текст, без повтора.
  const heading = isRoot ? node.title
    : (node.label && !node.text.startsWith(node.label.replace(/…$/, "")) ? node.label : null);
  if (heading) {
    card.appendChild(el("h2", null, heading));
    textEl = el("div", null, node.text);
    textEl.style.marginBottom = "8px";
  } else {
    textEl = el("h2", null, node.text);
  }
  // обёртка с левым полем под маркеры оспоренных участков
  const tw = el("div", "hasmargins");
  tw.appendChild(textEl);
  card.appendChild(tw);
  // «#с123» в тексте — ссылка на сведение обсуждения: карточки под текстом, а
  // сам текст не трогаем — по его точным позициям работает ответ на фрагмент
  const refs = factRefsBlock(node.text, node.id);
  if (refs) card.appendChild(refs);
  // отзыв виден сразу под текстом: читать довод, не зная, что автор от него
  // отказался, — значит спорить с призраком
  if (node.retracted_at) card.appendChild(retractionBanner(node));
  const meta = el("div", "muted");
  // имя автора ведёт на его публичный профиль — историю голосований, из которой
  // люди сами строят транзакционную репутацию
  let authorEl = node.author || "—";
  if (node.author_id) {
    authorEl = el("a", null, node.author || "—");
    authorEl.href = "/profile.html?id=" + node.author_id;
    authorEl.target = "_blank";
    authorEl.title = VOTES_HIDDEN ? __("профиль автора") : __("профиль и история голосований");
  }
  // an atom of an exploration is a point under investigation: it carries no
  // LLM base score (the разбор was scored as a whole) and no taken position
  const sbDetail = seedBadge(node);
  meta.append(
    __("автор: "), authorEl, ...(sbDetail ? [" ", sbDetail] : []),
    "  ·  PoI: " + (node.poi_score != null ? node.poi_score
                    : node.kind === "problem" ? __("— (проблема не оценивается: у неё состояние)")
                    : node.atom_group ? __("— (атом разбора, живёт реакциями)")
                    : node.author_is_service ? __("— (служебная публикация платформы)")
                    : node.author_is_seed ? __("— (посевной довод, PoI не считался)")
                    : scoringStalled(node) ? __("— (ИИ недоступен, оценки не будет)")
                    : __("оценивается…")),
    __("  ·  тип: {0}", (KIND_RU[node.kind] || node.kind || __("тезис"))),
    ...(node.atom_group ? [__("  ·  из разбора · {0}", node.atom_group)] : []),
    __("  ·  ответов: {0}", (node.reply_count ?? 0)),
    "  ·  "
  );
  // Номер — не украшение: агенты и люди ссылаются друг на друга номерами
  // ([91], [92]), и без ссылки по такому номеру не перейти. Клик копирует
  // прямую ссылку на узел, сам номер ведёт на него же.
  const idLink = el("a", null, "#" + node.id);
  idLink.href = nodeUrl(node.id);
  idLink.title = __("ссылка на этот узел — клик копирует её");
  idLink.onclick = (e) => {
    e.preventDefault();
    const url = location.origin + nodeUrl(node.id);
    if (navigator.clipboard) navigator.clipboard.writeText(url).then(
      () => toast(__("ссылка скопирована: {0}", url)), () => {});
  };
  meta.appendChild(idLink);
  card.appendChild(meta);
  // КАРТА МНЕНИЙ — отдельной кнопкой сразу под корнем (vault:
  // decisions/2026-09-25-opinion-map). Раньше ссылка жила внизу, в карточке
  // позиций под формой ответа, — Alex: «находится в недосягаемости».
  if (isRoot) {
    // «Сведения» — слой ЭТОГО обсуждения (законы, цифры, опыт людей), поэтому
    // рядом с картой позиций под корнем, а не в общей шапке сайта (Alex 28.09).
    const row = el("div", "root-btns");
    row.style.cssText = "display:flex;flex-wrap:wrap;gap:8px";
    const mapBtn = el("a", "map-btn", __("Карта позиций →"));
    mapBtn.href = `/opinion.html?root=${node.id}`;
    row.appendChild(mapBtn);
    card.appendChild(row);
    // сведения — слой любого обсуждения: кнопка есть всегда, число — если есть
    const infoBtn = el("a", "map-btn", __("Сведения →"));
    infoBtn.href = `/info.html?root=${node.id}`;
    infoBtn.title = __("Законы, цифры, сообщения и опыт людей по этому вопросу — по странам");
    row.appendChild(infoBtn);
    api(`/api/info/${node.id}/count`).then((c) => {
      if (c && c.facts) infoBtn.textContent = __(`Сведения · {0} →`, c.facts);
    }).catch(() => {});
  }
  // на что опирается довод — у своего можно сменить (метка, не текст)
  if (!isRoot || node.kind !== "problem") {
    const vl = valueLine(node, !!(ME && node.author_id === ME.id));
    if (vl) card.appendChild(vl);
  }
  // В СПОРЕ: выдержал ли довод ветку под собой. У проблемы и вопроса этого нет:
  // они не утверждение, с которым спорят.
  if (node.dialectic && !["problem", "question", "exploration"].includes(node.kind))
    card.appendChild(dialecticLine(node.dialectic));
  // справка про PoI — один раз, а не под каждым доводом (Б5 студии 25.09)
  if (!seenOnce("noo_poi_hint")) appendHint(card, __("<b>PoI</b> — насколько довод проработан, а не «правота». На порядок в дереве он не влияет: внутри одного родителя доводы идут по времени, иначе верхний читался бы как ответ.{0}", (VOTES_HIDDEN ? "" : __(" Вес в голосовании — отдельное: его даёт разбор проблемы с ИИ при голосовании, не PoI доводов."))));
  if (node.poi_breakdown && !node.poi_breakdown.seed) card.appendChild(critBreakdown(node.poi_breakdown));

  // reactions live INSIDE the argument card, right under the text — not a
  // separate block. Показываем простые счётчики: формула веса голоса после
  // poi-weight-restored (2026-07-21) ещё не зафиксирована, и рисовать «Σ PoI»
  // до этого — значит показывать число, которое потом изменится.
  const rwrap = el("div");
  rwrap.style.marginTop = "14px";
  rwrap.style.paddingTop = "12px";
  rwrap.style.borderTop = "1px solid var(--line)";
  const rbody = el("div", "muted"); rbody.textContent = __("загрузка…");
  rwrap.appendChild(rbody);
  appendHint(rwrap, __("Реакция — твоё отношение к доводу. На его PoI она не влияет: качество оценивается по самому рассуждению, а не по числу согласных."));
  const ract = el("div", "actions");
  const agree = el("button", "mini", __("▲ согласен"));
  const dis = el("button", "mini", __("▼ не согласен"));
  agree.dataset.rx = "agree";            // loadReactions подсвечивает свою сторону
  dis.dataset.rx = "disagree";
  agree.onclick = () => react(id, root, "agree");
  dis.onclick = () => react(id, root, "disagree");
  ract.append(agree, dis);
  rwrap.appendChild(ract);
  card.appendChild(rwrap);
  // примечания автора — единственное, что прирастает к зафиксированному тексту
  if (node.addenda && node.addenda.length)
    card.appendChild(addendaBlock(node.addenda));
  // кто признал часть этого довода: сближение видно на самом доводе, а не
  // только в ответах, которые ещё надо раскрыть
  if (node.conceded_by && node.conceded_by.length)
    card.appendChild(concededBlock(node.conceded_by));
  // принадлежность нескольким проблемам (домашняя + принесённые) и маркеры
  // оспоренных участков — до реакций визуально не мешают, кладём в конец карточки
  if (node.belongings && node.belongings.length > 1)
    card.appendChild(belongingBar(node.belongings));
  d.appendChild(card);
  // спам: причина видна тому, кто его видит; администратор может пометить
  // или снять пометку (app/spam.py)
  if (window.NooSpam && (node.spam_reason || (ME && ME.is_admin))) {
    const sp = el("div", "muted spam-line",
      node.spam_reason ? __("Помечено как спам: {0}. ", node.spam_reason) : "");
    if (ME && ME.is_admin)
      sp.appendChild(NooSpam.adminButton("node", node.id, !!node.spam_reason,
                                         () => selectNode(id)));
    d.appendChild(sp);
  }
  // распоряжаться своим доводом может только его автор
  if (ME && node.author_id === ME.id)
    d.appendChild(ownAuthorCard(node, () => selectNode(id)));
  // выделение текста узла → всплывающее меню типизированного ответа с якорем
  attachFragmentSelection(textEl);
  // маркеры оспоренных участков «на полях» — после вставки в DOM (нужен layout)
  if (node.fragment_replies && node.fragment_replies.length)
    renderMarginMarkers(tw, textEl, node.fragment_replies);
  loadReactions(id, root, rbody);

  // страница состояния — только у проблемы: причины, масштаб, накопитель
  // решений, атрибуции. У вопроса, предложения, тезиса и разбора состояния
  // нет по устройству — они живут деревом доводов и позициями.
  if (isRoot && node.kind === "problem") {
    const pcard = await problemCard(id);
    // Сторож нужен и ЗДЕСЬ, а не только после первого запроса: это второй и
    // последний await после очистки панели. Без него два одновременных
    // selectNode дописывали в одну панель по очереди, и на экране висело по
    // два «Проблема · состояние», «Решения на столе» и так далее.
    if (gen !== detailGen) return;
    d.appendChild(pcard);
  }
  // Голосование знает свой корень, а корень о голосовании молчал: войти в
  // него можно было только через отдельный раздел, зная, что оно вообще есть.
  // Привязывается голосование к ЛЮБОМУ корню (см. /api/decisions), поэтому и
  // показывается у любого — не только у проблемы.
  if (isRoot) {
    // Место под голосования занимается СРАЗУ, наполняется по приходе ответа —
    // иначе блок приезжал в самый низ панели, ниже позиций, куда его никто не
    // клал: он просто дописывался последним, когда запрос успевал вернуться.
    const vw = el("div");
    d.appendChild(vw);
    votesForProblem(id, node.kind).then((card) => card && vw.appendChild(card));
  }
  // Доска: решения на столе и открытые вопросы. Читается ПОСЛЕ состояния (у
  // проблемы) и ДО формы ответа — сначала видно, что уже предложено и что
  // осталось без ответа, потом пишешь своё.
  if (isRoot) d.appendChild(boardCards(id, node.kind));
  // Размежевание: как люди разделились и с кем совпадаешь ты. Тоже до формы
  // ответа — видно, где спор на самом деле идёт, прежде чем писать своё.
  if (isRoot) d.appendChild(alignmentCard(id, node.kind));

  // atomization: the author of an exploration can cut it into atoms
  if (node.kind === "exploration" && ME && node.author_id === ME.id)
    d.appendChild(atomizeCard(node));

  // position membership (п.10): show the author where their argument landed and
  // let them reject the composed text they were folded into
  if ((node.kind || "argument") === "argument" && node.position_id
      && !node.atom_group && node.position_headline)
    d.appendChild(positionMembershipCard(node));

  // reply form
  // У ВОПРОСА ответы — главное содержание: показываем их полным текстом прямо
  // в панели, над формой (А5 — новичок видел «пока нет реакций», хотя ответ был).
  if (node.kind === "question" && (node.reply_count ?? 0) > 0) d.appendChild(answersCard(id));
  d.appendChild(replyForm(id, node.kind));

  // positions (only for the discussion root)
  if (isRoot) {
    // «по проблеме» — только когда наверху действительно проблема: у корня-
    // вопроса или предложения этот заголовок обещал бы страницу, которой нет
    const isProblem = node.kind === "problem";
    const pc = el("div", "card");
    pc.appendChild(el("div", "section-title", isProblem ? __("Позиции по проблеме") : __("Позиции по обсуждению")));
    appendHint(pc, isProblem
      ? __("ИИ сводит близкие доводы в <b>позиции</b> — общую карту мнений по проблеме. В позицию можно встать (на её экране), оспорить её, развить или выйти из неё в свою, если тебя свели не туда.")
      : __("ИИ сводит близкие доводы в <b>позиции</b> — общую карту мнений по обсуждению. В позицию можно встать (на её экране), оспорить её, развить или выйти из неё в свою, если тебя свели не туда."));
    const pbody = el("div"); pbody.textContent = __("сборка позиций…");
    pc.appendChild(pbody);
    d.appendChild(pc);
    loadPositions(root, pbody);

    // Линза «участники · PoI в теме» убрана (решение 2026-07-22): система не
    // считает и не показывает постоянное «стояние» участника. PoI считает только
    // ИИ-судья при голосовании; транзакционную репутацию люди строят сами по
    // публичной истории голосований (профиль аккаунта). Накопительный слой под
    // капотом (author_topic_poi, сила поддержки позиций) — отдельная уборка,
    // сцеплен с редизайном позиций/реакций.
  }
}

function critBreakdown(bd) {
  const box = el("div", "crit");
  for (const [k, v] of Object.entries(bd)) {
    if (["topic", "comment", "kind", "seed"].includes(k)) continue;
    box.appendChild(el("span", "muted", CRIT_RU[k] || k));
    const bar = el("div", "bar");
    const span = el("span"); span.style.width = Math.max(0, Math.min(100, v)) + "%";
    bar.appendChild(span);
    box.appendChild(bar);
    box.appendChild(el("span", null, String(v)));
  }
  if (bd.comment) {
    const c = el("div", "muted"); c.style.gridColumn = "1/4"; c.style.marginTop = "4px";
    c.textContent = "“" + bd.comment + "”";
    box.appendChild(c);
  }
  return box;
}

// ---- atomization (vault: exploration-atomization): the AI proposes groups
// and atoms cut from the разбор in the author's own words; the author edits,
// unchecks, and confirms — nothing reaches the graph without their consent.
const ATOM_LABEL = { argument: __("тезис"), question: __("вопрос"),
                     detail: __("дополнение"), proposal: __("предложение") };

function positionMembershipCard(node) {
  const card = el("div", "card");
  const own = node.position_stance === "dissent" || node.dissented;
  card.appendChild(el("div", "section-title",
    own ? __("твоя отдельная позиция") : __("позиция, в которую вошёл довод")));
  card.appendChild(el("div", null, node.position_headline || ""));
  if (node.position_composed && !own) {
    const c = el("div", "muted", node.position_composed);
    c.style.marginTop = "6px";
    card.appendChild(c);
  }
  if (own) {
    card.appendChild(el("div", "muted",
      __("вынесено в собственную позицию — показывается твоими словами дословно.")));
    return card;
  }
  // only the author can dissent from how their own argument was composed
  if (ME && node.author_id === ME.id) {
    card.appendChild(el("div", "muted",
      __("это ИИ-композиция пула, включающая твой довод. Если она искажает твою мысль — вынеси довод в отдельную позицию (дословно).")));
    const act = el("div", "actions");
    const btn = el("button", "mini", __("не согласен с трактовкой — выйти"));
    btn.onclick = async () => {
      if (!confirm(__("Вынести твой довод в отдельную позицию? Пул будет перекомпонован без него."))) return;
      btn.disabled = true; btn.textContent = __("выношу…");
      try {
        await api(`/api/nodes/${node.id}/dissent`, { method: "POST" });
        toast(__("довод вынесен в собственную позицию"));
        selectNode(node.id);
      } catch (e) {
        toast(__("ошибка: {0}", e.message));
        btn.disabled = false; btn.textContent = __("не согласен с трактовкой — выйти");
      }
    };
    act.appendChild(btn);
    card.appendChild(act);
  }
  return card;
}

function atomizeCard(node) {
  const card = el("div", "card");
  card.appendChild(el("div", "section-title", __("атомизация разбора")));
  card.appendChild(el("div", "muted",
    __("ИИ предложит разбить разбор на группы и атомы (тезисы, вопросы, дополнения, предложения) твоими же словами; ты правишь и подтверждаешь — без подтверждения в граф ничего не попадает.")));
  const act = el("div", "actions");
  const go = el("button", "mini", __("⚛ предложить атомизацию"));
  const box = el("div");
  box.style.display = "none";
  go.onclick = async () => {
    go.disabled = true; go.textContent = __("ИИ читает разбор…");
    let pre;
    try { pre = await api(`/api/nodes/${node.id}/atomize`, { method: "POST" }); }
    catch (e) {
      toast(__("ошибка: {0}", e.message));
      go.disabled = false; go.textContent = __("⚛ предложить атомизацию");
      return;
    }
    go.disabled = false; go.textContent = __("⚛ предложить заново");
    if (pre.already_atomized) {
      go.disabled = true; go.textContent = __("разбор уже атомизирован");
      box.style.display = ""; box.innerHTML = "";
      box.appendChild(el("div", "muted", __("этот разбор уже разбит на атомы")));
      return;
    }
    renderAtomPreview(box, node, pre.groups || []);
  };
  act.appendChild(go);
  card.appendChild(act);
  card.appendChild(box);
  return card;
}

function renderAtomPreview(box, node, groups) {
  box.innerHTML = "";
  box.style.display = "";
  if (!groups.length) {
    box.appendChild(el("div", "muted", __("ИИ не нашёл, что атомизировать")));
    return;
  }
  const rows = [];
  for (const g of groups) {
    box.appendChild(el("div", "section-title", __("группа: {0}", g.title)));
    for (const a of g.atoms) {
      const line = el("div");
      const chk = el("input");
      chk.type = "checkbox"; chk.checked = true; chk.title = __("включить этот атом");
      line.appendChild(chk);
      line.appendChild(el("span", "rel " + (a.type === "question" ? "question" : "qualify"),
                          ATOM_LABEL[a.type] || a.type));
      const ta = el("textarea");
      ta.value = a.text; ta.rows = 2;
      line.appendChild(ta);
      box.appendChild(line);
      rows.push({ chk, ta, type: a.type, group: g.title });
    }
  }
  const act = el("div", "actions");
  const make = el("button", "primary", __("создать атомы"));
  make.onclick = async () => {
    const atoms = rows.filter((r) => r.chk.checked && r.ta.value.trim())
      .map((r) => ({ type: r.type, text: r.ta.value.trim(), group: r.group }));
    if (!atoms.length) { toast(__("не выбран ни один атом")); return; }
    make.disabled = true; make.textContent = __("создаю…");
    try {
      const res = await api(`/api/nodes/${node.id}/atomize/confirm`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ atoms }),
      });
      toast(res.already_atomized
        ? __("разбор уже был атомизирован — дубли не создаются")
        : __("создано атомов: {0}", res.created.length));
      box.style.display = "none";
      expanded.add(node.id);
      await fetchChildren(node.id);
      await loadTopics();
      selectNode(node.id);
    } catch (e) {
      toast(__("ошибка: {0}", e.message));
      make.disabled = false; make.textContent = __("создать атомы");
    }
  };
  const cancel = el("button", "mini", __("отмена"));
  cancel.onclick = () => { box.style.display = "none"; };
  act.append(make, cancel);
  box.appendChild(act);
}

// bucketRow (PoI-гистограмма поддержки) удалена 2026-07-22: поддержка позиции —
// число людей, не распределение по PoI-«стоянию».

// ИСТОРИЯ МНЕНИЙ (vault: decisions/2026-09-15-opinion-history). Ценно не только
// «сколько сейчас за и против», но и кто передумал и почему. История —
// информация, а не балл: за смену стороны ничего не начисляется.
// Своя нынешняя сторона по узлу: по ней клик по другой кнопке — смена стороны.
const REACT_MINE = new Map();
const STANCE_WORD = { agree: __("за"), disagree: __("против") };

// СВЕДЕНИЯ, на которые опирается довод (vault: decisions/2026-09-28-info-sector).
// «#с123» — кириллическая «с» (допустимы и латинские c/s): «#123» уже значит узел.
const FACT_REF = /#[сСcCsS](\d{1,9})\b/g;
const FACT_KIND = { norm: __("норма"), report: __("сообщают"), experience: __("опыт людей") };
function factRefsBlock(text, fromNode) {
  const ids = [...new Set([...String(text || "").matchAll(FACT_REF)].map(m => m[1]))].slice(0, 20);
  if (!ids.length) return null;
  const box = el("div", "fact-refs");
  box.appendChild(el("div", "section-title", __("Опирается на сведения")));
  const list = el("div", null, __("загрузка…"));
  box.appendChild(list);
  api(`/api/info/facts?ids=${ids.join(",")}`).then((facts) => {
    list.textContent = "";
    const found = new Set(facts.map(f => String(f.id)));
    for (const f of facts) {
      const c = el("a", "fact-ref");
      c.href = `/info.html?root=${f.topic_root_id}${fromNode ? "&from=" + fromNode : ""}#f${f.id}`;
      c.append(el("span", "fr-kind " + f.kind, FACT_KIND[f.kind] || f.kind),
               el("span", "fr-title", f.title));
      const where = [f.country && __(f.country), f.city, f.place_note].filter(Boolean).join(", ");
      const meta = [`#с${f.id}`, where, f.quote_status === "verified" ? __("цитата найдена на странице") : ""]
        .filter(Boolean).join(" · ");
      c.appendChild(el("span", "fr-meta", meta));
      if (f.source_quote) c.appendChild(el("span", "fr-quote", "«" + f.source_quote.slice(0, 280) +
        (f.source_quote.length > 280 ? "…" : "") + "»"));
      list.appendChild(c);
    }
    for (const id of ids) if (!found.has(id))
      list.appendChild(el("div", "muted", __(`#с{0} — такого сведения нет или его сняли`, id)));
  }).catch(() => { list.textContent = __("сведения не загрузились"); });
  return box;
}

// Выбор сведения для ссылки из довода: поиск по сведениям обсуждения, клик —
// «#с123» в текст на место курсора.
function factPicker(root, ta) {
  const wrap = el("div", "fact-picker");
  const open = el("button", "mini", __("＋ сослаться на сведение"));
  open.type = "button";
  const panel = el("div", "fp-panel");
  panel.style.display = "none";
  const q = el("input");
  q.placeholder = __("найти сведение: страна, слово из утверждения…");
  const list = el("div", "fp-list");
  panel.append(q, list);
  wrap.append(open, panel);
  let facts = null;
  const draw = () => {
    list.textContent = "";
    const needle = q.value.trim().toLowerCase().replace(/^#?[сc]?(?=\d+$)/, "");
    // поиск и по номеру: «109», «#с109» (UX 29.09)
    const all = (facts || []).filter(f => !needle || String(f.id) === needle ||
      (f.title + " " + (f.country || "") + " " + (f.city || "")).toLowerCase().includes(needle));
    const shown = all.slice(0, 30);
    if (!shown.length) list.appendChild(el("div", "muted",
      facts && facts.length ? __("ничего не нашлось") : __("у этого обсуждения сведений пока нет")));
    for (const f of shown) {
      const b = el("button", "fp-item");
      b.type = "button";
      b.append(el("span", "fr-kind " + f.kind, FACT_KIND[f.kind] || f.kind),
               el("span", null, " " + f.title + (f.country ? " — " + __(f.country) : "")));
      b.onclick = () => {
        const tag = "#с" + f.id;
        const at = ta.selectionStart ?? ta.value.length;
        const pad = at && !/\s$/.test(ta.value.slice(0, at)) ? " " : "";
        ta.value = ta.value.slice(0, at) + pad + tag + " " + ta.value.slice(at);
        ta.dispatchEvent(new Event("input"));
        ta.focus();
        panel.style.display = "none";
      };
      list.appendChild(b);
    }
    if (all.length > shown.length) list.appendChild(el("div", "muted",
      __(`показаны {0} из {1} — уточните поиск`, shown.length, all.length)));
  };
  open.onclick = async () => {
    const show = panel.style.display === "none";
    panel.style.display = show ? "" : "none";
    if (!show) return;
    if (!facts) {
      list.textContent = __("загрузка…");
      try {
        const v = await api(`/api/info/${root}`);
        facts = v.common.slice();
        for (const c of v.countries) {
          const cv = await api(`/api/info/${root}/country/${encodeURIComponent(c.country)}`);
          facts.push(...cv.national, ...cv.cities.flatMap(x => x.facts));
        }
      } catch (e) { list.textContent = __("не загрузилось: {0}", e.message); return; }
    }
    draw();
    q.focus();
    panel.scrollIntoView({ block: "nearest", behavior: "smooth" });
  };
  q.addEventListener("input", draw);
  return wrap;
}

// «#43» в тексте — ссылка на узел: люди и так ссылаются номерами
function appendWithNodeRefs(parent, text) {
  for (const part of String(text).split(/(#\d+)/)) {
    const m = /^#(\d+)$/.exec(part);
    if (m) {
      const a = el("a", null, part);
      a.href = "#";
      a.onclick = (e) => { e.preventDefault(); selectNode(Number(m[1])); };
      parent.appendChild(a);
    } else if (part) parent.append(part);
  }
}

function opinionHistory(changes) {
  const wrap = el("div", "ophist");
  wrap.appendChild(el("div", "section-title", __("история мнений")));
  for (const c of changes.slice().reverse()) {          // свежие сверху
    const line = el("div", "oph-line");
    line.append((c.author || "—") + ": " + STANCE_WORD[c.from] + " → " + STANCE_WORD[c.to]);
    const when = new Date(c.ts).toLocaleString("ru-RU",
      { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
    line.appendChild(el("span", "muted", " · " + when));
    if (c.why) {
      const w = el("div", "oph-why");
      w.append("«");
      appendWithNodeRefs(w, c.why);
      w.append("»");
      line.appendChild(w);
    }
    wrap.appendChild(line);
  }
  return wrap;
}

async function loadReactions(id, root, target) {
  try {
    const r = await api(`/api/reactions/${id}?topic=${root}`);
    REACT_MINE.set(id, r.mine || null);
    // своя отметка видна на кнопке: без этого непонятно, что нажатие другой — смена
    const box = target.parentNode;
    if (box) box.querySelectorAll("[data-rx]").forEach((b) => {
      const on = b.dataset.rx === r.mine;
      b.classList.toggle("on", on);
      b.title = on ? __("твоя отметка сейчас") : "";
    });
    target.textContent = "";
    // простые счётчики — формула веса ещё открыта (poi-weight-restored)
    if (!r.agree.count && !r.disagree.count) {
      target.append(__("Пока нет реакций — будь первым."));
    } else {
      const a = el("span"); a.style.color = "var(--green)";
      a.textContent = __(`▲ {0} согласны`, r.agree.count);
      const sep = el("span", "muted", "   ·   ");
      const dsp = el("span"); dsp.style.color = "var(--red)";
      dsp.textContent = __(`▼ {0} не согласны`, r.disagree.count);
      target.append(a, sep, dsp);
    }
    if ((r.changes || []).length) target.appendChild(opinionHistory(r.changes));
  } catch (e) { target.textContent = __("ошибка: {0}", e.message); }
}

// Смена стороны: одно необязательное «почему». null — человек передумал менять.
function askWhy(stance) {
  return new Promise((resolve) => {
    const back = el("div", "modal");
    back.style.display = "flex";
    const card = el("div", "card modal-card");
    card.appendChild(el("div", "section-title", __("Меняешь сторону на «{0}»", STANCE_WORD[stance])));
    card.appendChild(el("div", "muted",
      __("Почему — необязательно, можно оставить пустым. Строка попадёт в историю мнений у этого довода; на довод можно сослаться номером, например #43. Ничего не начисляется.")));
    const ta = el("textarea");
    ta.maxLength = 280;
    ta.rows = 3;
    ta.placeholder = __("что тебя переубедило (необязательно)");
    ta.style.width = "100%";
    ta.style.marginTop = "8px";
    card.appendChild(ta);
    const act = el("div", "actions");
    const done = (v) => { back.remove(); resolve(v); };
    const save = el("button", "primary mini", __("сохранить"));
    save.onclick = () => done(ta.value.trim());
    const skip = el("button", "mini", __("без объяснения"));
    skip.onclick = () => done("");
    const cancel = el("button", "mini", __("отмена"));
    cancel.onclick = () => done(null);
    act.append(save, skip, cancel);
    card.appendChild(act);
    back.appendChild(card);
    document.body.appendChild(back);
    ta.focus();
  });
}

// loadTopicPoi (линза «PoI в теме») удалена 2026-07-22: система не показывает
// постоянное «стояние» участника; репутацию люди строят по истории голосований.

async function react(id, root, stance) {
  if (!requireAuth()) return;
  const mine = REACT_MINE.get(id);
  const switching = !!mine && mine !== stance;
  let why = "";
  if (switching) {
    why = await askWhy(stance);
    if (why === null) return;                    // передумал менять
  }
  try {
    await api("/api/reactions", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ node_id: id, stance, why: why || undefined }),
    });
    toast(switching ? __("сторона изменена") : __("реакция учтена"));
    if (selectedId === id) selectNode(id);
  } catch (e) { toast(__("ошибка: {0}", e.message)); }
}


// ---- необратимость: сказать до, а не после
//
// Опубликованный текст неизменен (vault: decisions/edit-delete-window), и
// узнать об этом человек должен ДО отправки. Подсказки в форме для этого не
// годятся: их можно выключить, и тогда единственное упоминание исчезает. Один
// раз на браузер показываем явное окно, дальше — тихая строка у кнопки.
function irreversibleNote() {
  const n = el("div", "muted");
  n.style.fontSize = "12px";
  n.textContent = __("опубликованное не редактируется");
  n.title = __("Снять свой довод можно в течение часа, пока никто не ответил. Позже — только отозвать или добавить примечание");
  return n;
}

function confirmIrreversible() {
  if (localStorage.getItem("noo_irrev_ok") === "1") return Promise.resolve(true);
  return new Promise((resolve) => {
    const back = el("div", "modal");
    back.style.display = "flex";
    const card = el("div", "card modal-card");
    card.appendChild(el("div", "section-title", __("Прежде чем опубликовать")));
    card.appendChild(el("div", null,
      __("Опубликованный текст нельзя отредактировать — ни сейчас, ни потом. На нём строят ответы, и он остаётся в общем корпусе.")));
    const list = el("div", "muted");
    list.style.marginTop = "8px";
    list.textContent = __("Снять свой довод целиком можно в течение часа и только пока никто не ответил. Позже остаются отзыв («больше не настаиваю») и примечание сбоку.");
    card.appendChild(list);
    const acts = el("div", "actions");
    const ok = el("button", "primary", __("Понятно, публикую"));
    const no = el("button", null, __("Вернуться к тексту"));
    ok.onclick = () => { localStorage.setItem("noo_irrev_ok", "1"); back.remove(); resolve(true); };
    no.onclick = () => { back.remove(); resolve(false); };
    acts.append(ok, no);
    card.appendChild(acts);
    back.appendChild(card);
    document.body.appendChild(back);
    ok.focus();
  });
}

// ---- AI navigator: pre-publication check against the topic's positions.
// A suggestion, never a block — "отправить всё равно" is always available.
async function precheck(root, text) {
  try {
    return await api(`/api/topics/${root}/precheck`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ text }),
    });
  } catch (_) { return { verdict: "new" }; }   // fail-open
}

// ---- AI navigator, full pass (vault: ai-navigator-draft-review): BEFORE a
// draft is published, one call checks its type, suggests one improvement and
// looks for existing answers/counters in the graph. A suggestion, never a
// block — fail-open: any error means "post as is".
async function reviewDraft(payload) {
  try {
    return await api("/api/draft/review", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch (e) {
    // Still fail-open — a dead navigator never blocks publishing. But an
    // exhausted grant is the one error the author can act on, so it gets
    // said out loud instead of looking like the AI just went quiet.
    const msg = String(e && e.message || "");
    // 402 — грант аккаунта, 503 — общий бюджет инстанса (app/main.py, spend_llm)
    if (e && (e.status === 402 || e.status === 503))
      toast(__("ИИ-бюджет исчерпан — компаньон отключён, публиковать можно"));
    return null;
  }
}

// «оценивается…» не должно висеть вечно (А4): без общего ключа ИИ оценки не
// будет вовсе, а спустя 10 минут без оценки её уже не ждём.
let AI_OK = true;
let VOTES_HIDDEN = false;   // голосования закрыты (NOOSPHERE_HIDE) — о них не пишем (Б11)
// Капча регистрации (Turnstile). Скрипт Cloudflare грузится, только если на
// сервере задан ключ: без него регистрация работает как раньше, и чужой
// скрипт на страницу не тянется.
function mountCaptcha() {
  if (!CAPTCHA_KEY || CAPTCHA_WIDGET !== null) return;
  const draw = () => {
    CAPTCHA_WIDGET = window.turnstile.render("#authCaptcha",
      { sitekey: CAPTCHA_KEY, appearance: "interaction-only" });
  };
  if (window.turnstile) return draw();
  CAPTCHA_WIDGET = "loading";
  const sc = document.createElement("script");
  sc.src = "https://challenges.cloudflare.com/turnstile/v0/api.js";
  sc.async = true;
  sc.onload = draw;
  // заблокирован (блокировщик, сеть) — говорим прямо, а не «обновите страницу»
  sc.onerror = () => {
    CAPTCHA_WIDGET = null;
    $("#authErr").textContent = __("Не загрузилась проверка «я не робот» (Cloudflare). Отключите блокировщик для этого сайта или попробуйте другую сеть.");
  };
  document.head.appendChild(sc);
}
api("/api/config").then((c) => {
  CAPTCHA_KEY = (c && c.captcha_sitekey) || null;
  if (CAPTCHA_KEY && AUTH_MODE === "register") mountCaptcha();
  AI_OK = !!(c && c.ai);
  VOTES_HIDDEN = !!(c && (c.hidden || []).includes("votes"));
}).catch(() => {});
function scoringStalled(node) {
  if (!AI_OK) return true;
  const t = node.created_at ? Date.parse(node.created_at) : NaN;
  return Number.isFinite(t) && Date.now() - t > 10 * 60 * 1000;
}

// Разбора не было: модель недоступна или запрос сорвался. Публиковать можно, но
// человек должен знать, что текст уходит без проверки (А4, UX п.7).
function reviewUnavailable(rev) { return !rev || !!rev.unavailable; }
function renderUnavailable(hint, onSend) {
  hint.innerHTML = "";
  hint.style.display = "";
  hint.appendChild(el("div", "section-title", __("разбор сейчас недоступен")));
  hint.appendChild(el("div", "muted",
    __("ИИ не ответил, поэтому текст уйдёт без проверки. Опубликованное не редактируется.")));
  const acts = el("div", "actions");
  const go = el("button", "primary", __("опубликовать без проверки"));
  const back = el("button", null, __("вернуться к тексту"));
  go.onclick = async () => { go.disabled = true; hint.style.display = "none"; await onSend(); };
  back.onclick = () => { hint.style.display = "none"; };
  acts.append(go, back);
  hint.appendChild(acts);
}

function reviewHasNotes(rev) {
  return !!rev && (!rev.type_ok || !!rev.quality_note || rev.verdict !== "new"
                   || (rev.placement && rev.placement !== "here") || !!rev.think
                   || !!rev.concedes);
}

// ---- Черновик переживает обновление страницы.
//
// Опубликованное не правится (vault: decisions/edit-delete-window), поэтому вся
// работа над текстом происходит ДО отправки — и раньше она держалась в памяти
// вкладки: случайный F5 уносил и черновик, и весь разговор с компаньоном.
// Храним у себя, в браузере автора: на сервере черновиков по-прежнему нет
// (vault: decisions/ai-navigator-draft-review), запись видна только ему и
// стирается публикацией.
const DRAFT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function draftKey(id) {
  return `noo_draft_${(ME && ME.id) || "anon"}_${id ?? "root"}`;
}

function draftRead(id) {
  try {
    const raw = localStorage.getItem(draftKey(id));
    if (!raw) return null;
    const d = JSON.parse(raw);
    if (!d || Date.now() - (d.ts || 0) > DRAFT_TTL_MS) { draftDrop(id); return null; }
    return d;
  } catch (e) { return null; }
}

function draftWrite(id, patch) {
  try {
    const cur = draftRead(id) || {};
    localStorage.setItem(draftKey(id),
                         JSON.stringify({ ...cur, ...patch, ts: Date.now() }));
  } catch (e) { /* приватный режим или переполнение — молча живём дальше */ }
}

function draftDrop(id) {
  try { localStorage.removeItem(draftKey(id)); } catch (e) {}
}

function draftAge(ts) {
  const m = Math.round((Date.now() - ts) / 60000);
  if (m < 1) return __("только что");
  if (m < 60) return __(`{0} мин назад`, m);
  const h = Math.round(m / 60);
  return h < 24 ? __(`{0} ч назад`, h) : __(`{0} дн назад`, Math.round(h / 24));
}


// ---- ИИ-компаньон: разговор о ЧЕРНОВИКЕ, пока он ещё черновик.
//
// Разбор выше — один ход: ИИ сказал, автор послушался или нет. Здесь автор может
// возразить, и разговор продолжается. Это стало обязательным, когда мы убрали
// правку опубликованного текста (vault: decisions/edit-delete-window): думать
// вместе можно только ДО отправки.
//
// История живёт здесь, в замыкании формы, и умирает вместе с публикацией —
// на сервере черновиков не остаётся.
async function companionTurn(payload) {
  return await api("/api/draft/companion", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
}

function companionThread(hint, { getText, setText, connectTo, opening, restore }) {
  const history = [];
  const box = el("div", "companion-box");
  const log = el("div", "companion-log");
  box.appendChild(log);

  function say(role, text) {
    const line = el("div", "cmsg " + role);
    line.appendChild(el("div", "who", role === "author" ? __("ты") : __("компаньон")));
    line.appendChild(el("div", null, text));
    log.appendChild(line);
    log.scrollTop = log.scrollHeight;
  }
  // Сначала поднимаем сохранённое, потом — вступительную реплику, и только
  // если говорить ещё не начинали: иначе разговор открывался бы вопросом
  // компаньона поверх уже состоявшегося обсуждения.
  if (restore && restore.length) {
    restore.forEach((h) => {
      history.push(h);
      say(h.role === "author" ? "author" : "companion", h.text);
    });
  } else if (opening) {
    history.push({ role: "companion", text: opening });
    say("companion", opening);
  }

  const ta = el("textarea");
  ta.rows = 2;
  ta.placeholder = __("ответить компаньону — или спросить его самому");
  box.appendChild(ta);

  const acts = el("div", "actions");
  const send = el("button", "mini", __("ответить"));
  const wider = el("button", "mini", __("поискать шире по каталогу"));
  wider.title = __("Компаньон посмотрит не только эту проблему, но и остальные");
  let scope = "near";

  async function turn(msg) {
    if (!msg) return;
    say("author", msg);
    history.push({ role: "author", text: msg });
    draftWrite(connectTo, { text: getText(), history });
    ta.value = "";
    send.disabled = true; send.textContent = __("думает…");
    try {
      const out = await companionTurn({
        text: getText(), connect_to: connectTo, history, scope,
      });
      say("companion", out.reply);
      history.push({ role: "companion", text: out.reply });
      draftWrite(connectTo, { text: getText(), history });
      // Потолок разговора существует (он платный), но упираться в него молча —
      // значит получить ошибку вместо предупреждения. Считаем вслух с трёх.
      if (typeof out.turns_left === "number" && out.turns_left <= 3) {
        const left = el("div", "muted");
        left.style.fontSize = "12.5px";
        left.textContent = out.turns_left > 0
          ? __(`осталось ходов: {0} — дальше только публиковать`, out.turns_left)
          : __("ходы кончились — публикуй или начни разговор заново");
        log.appendChild(left);
      }
      if (out.suggestion) {
        const s = el("div", "csuggest");
        s.appendChild(el("div", "muted", __("предлагает формулировку:")));
        s.appendChild(el("div", null, out.suggestion));
        const take = el("button", "mini", __("взять её"));
        take.onclick = () => {
          setText(out.suggestion);
          s.appendChild(el("span", "muted", __(" — вставлено в черновик")));
          take.remove();
        };
        s.appendChild(take);
        log.appendChild(s);
        log.scrollTop = log.scrollHeight;
      }
    } catch (e) {
      say("companion", __("не отвечаю сейчас: {0} — можно публиковать и без меня", errText(e)));
    } finally {
      send.disabled = false; send.textContent = __("ответить");
    }
  }

  send.onclick = () => turn(ta.value.trim());
  ta.onkeydown = (e) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); send.click(); }
  };
  wider.onclick = () => {
    scope = "map";
    wider.remove();
    turn(__("Посмотри шире: может, этому месту в графе есть лучшая альтернатива?"));
  };
  acts.append(send, wider);
  box.appendChild(acts);
  hint.appendChild(box);
  return box;
}

const TYPE_LABEL = { support: __("за"), refute: __("против"), qualify: __("уточнение"), restate: __("пересказ"),
                     question: __("вопрос"), proposal: __("предложение"), exploration: __("разбор") };

// Renders the navigator's suggestions into `hint`. The author stays in charge:
// callbacks wire "switch type", "go to the node", "support the position",
// "post as is" and "cancel"; editing the draft and resending re-reviews it.
function renderReview(hint, rev, { root, onSend, onSwitch, onSupport, onSplit,
                                   onCause, onConcede, onValue, switchLabel, getText, setText,
                                   connectTo, rootTest }) {
  hint.innerHTML = "";
  hint.style.display = "";
  hint.className = "card";
  hint.style.borderColor = "var(--accent)";
  hint.appendChild(el("div", "section-title", __("ИИ-компаньон — разбор перед публикацией")));
  appendHint(hint, __("Опубликованный текст правится <b>только здесь</b>: после отправки он неизменен. Возражай компаньону, спрашивай его — он для этого."));

  const actions = el("div", "actions");

  if (rootTest && !rev.type_ok) {
    // Проблема проходит ТЕСТ на заявленный вред, а не классификацию по видам,
    // — поэтому кнопки «отправить как …» здесь нет: навигатор не называет
    // вид, он говорит только «вреда не видно». Переключить вид автор может
    // сам, списком слева от «опубликовать»; «отправить как есть» ниже.
    const t = el("div");
    t.appendChild(el("b", null, __("похоже, это пока не проблема. ")));
    t.appendChild(document.createTextNode(rev.type_note || ""));
    hint.appendChild(t);
    hint.appendChild(el("div", "muted",
      __("Это не запрет: можно дописать постановку, сменить вид в списке слева от «опубликовать» — вопрос, предложение, тезис, разбор — или отправить как есть.")));
  } else if (!rootTest && !rev.type_ok && rev.suggested_type) {
    const t = el("div");
    t.appendChild(el("b", null, __("похоже, тип не совпадает. ")));
    t.appendChild(document.createTextNode(rev.type_note || ""));
    hint.appendChild(t);
    // the quality note and verdict were already computed for the suggested
    // type (one LLM call covers both versions) — switching publishes right away
    const sw = el("button", "mini",
      __("отправить как «{0}»", (switchLabel || TYPE_LABEL[rev.suggested_type] || rev.suggested_type)));
    sw.onclick = () => { hint.style.display = "none"; onSwitch(rev.suggested_type); };
    actions.appendChild(sw);
  }

  if (rev.verdict === "answered" || rev.verdict === "countered" || rev.verdict === "said") {
    // «said» — тот же тезис уже есть (повтор, не возражение); свой узел — своя подпись
    hint.appendChild(el("div", "section-title",
      rev.verdict === "answered" ? __("на этот вопрос уже есть ответ")
      : rev.verdict === "countered" ? __("на этот тезис уже есть возражение")
      : rev.node_own ? __("ты это уже писал") : __("это уже сказано в обсуждении")));
    hint.appendChild(el("b", null, rev.target_text || ""));
    // узел может быть из ДРУГОГО обсуждения (найден по смыслу, на любом языке)
    const foreign = rev.node_root && rev.node_root !== root;
    if (foreign) hint.appendChild(el("div", "muted", __("в обсуждении «{0}»", (rev.node_topic || "#" + rev.node_root))));
    if (rev.note) hint.appendChild(el("div", "muted", rev.note));
    const go = el("button", "mini", foreign ? __("перейти к узлу в том обсуждении") : __("перейти к узлу"));
    go.onclick = () => {
      hint.style.display = "none";
      const r = rev.node_root ?? root;
      if (r != null) ROOT.set(rev.node_id, r);
      if (foreign) openTopic(r).catch(() => {}).then(() => selectNode(rev.node_id));
      else selectNode(rev.node_id);
    };
    actions.appendChild(go);
  } else if (rev.verdict === "similar" || rev.verdict === "covered") {
    hint.appendChild(el("div", "section-title",
      rev.verdict === "covered" ? __("это уже есть в обсуждении") : __("похожая позиция уже есть")));
    hint.appendChild(el("b", null, rev.headline || ""));
    if (rev.note) hint.appendChild(el("div", "muted", rev.note));
    if (onSupport) {
      const supp = el("button", "mini", __("это моя позиция"));
      supp.onclick = () => onSupport(rev.position_id);
      actions.appendChild(supp);
    }
  }

  // УСТУПКА. Разбор нашёл, что черновик, похоже, признаёт часть родителя.
  // ИИ только ПРЕДЛАГАЕТ: метка «признаёт» публичная, и ставить её должен
  // автор. Раньше форма отмечала её сама, и в проходе студии 29.09 довод
  // вышел «признающим» без ведома автора (Alex 29.09: «делай как предлагаешь»).
  if (rev.concedes && onConcede && (!onConcede.can || onConcede.can())) {
    hint.appendChild(el("div", "section-title", __("похоже, ты признаёшь часть довода")));
    hint.appendChild(el("b", null, "«" + rev.concedes + "»"));
    hint.appendChild(el("div", "muted",
      __("Если так — отметь: ответ выйдет с меткой «признаёт» и этой цитатой. Если нет — ничего не делай.")));
    const yes = el("button", "mini", __("да, признаю эту часть"));
    yes.type = "button";
    yes.onclick = () => {
      onConcede(rev.concedes);
      yes.disabled = true;
      yes.textContent = __("отмечено в форме");
    };
    hint.appendChild(yes);
  }

  // ценность — ПРЕДЛОЖЕНИЕ, как «признаёт»: ставит автор (Alex 29.09: «делай
  // как предлагаешь»; раньше ИИ отмечал её в форме сам, и она публиковалась
  // под доводом с формулировкой ИИ)
  if (rev.value && onValue) {
    const v = el("div", "muted");
    v.textContent = __("похоже, довод опирается на ценность «{0}»{1} ", rev.value_name, (rev.value_phrase ? " — " + rev.value_phrase : ""));
    const take = el("button", "mini", __("отметить"));
    take.type = "button";
    take.onclick = () => {
      onValue(rev.value, rev.value_phrase || "");
      take.disabled = true;
      take.textContent = __("отмечено в форме");
    };
    v.appendChild(take);
    hint.appendChild(v);
  }

  // two contributions glued together: editable split preview — the parts are
  // the author's own words, each will be its own node under its own rubric
  if (rev.split && onSplit) {
    hint.appendChild(el("div", "section-title", __("похоже, здесь два вклада")));
    const parts = [];
    for (const p of rev.split) {
      const line = el("div");
      line.appendChild(el("span", "rel " + (p.type === "question" ? "question" : p.type),
                          TYPE_LABEL[p.type] || p.type));
      const pta = el("textarea");
      pta.value = p.text; pta.rows = 2;
      line.appendChild(pta);
      hint.appendChild(line);
      parts.push({ type: p.type, ta: pta });
    }
    hint.appendChild(el("div", "muted",
      __("каждая часть станет отдельным узлом и получит оценку по своей рубрике")));
    const both = el("button", "mini", __("опубликовать оба"));
    both.onclick = () => {
      const out = parts.map((p) => ({ type: p.type, text: p.ta.value.trim() }))
                       .filter((p) => p.text);
      if (out.length < 2) { toast(__("обе части должны быть непустыми")); return; }
      hint.style.display = "none";
      onSplit(out);
    };
    actions.appendChild(both);
  }

  // МЕСТО. Не «ты не прав», а «кажется, это про другое» — и уйти туда можно
  // одним нажатием, вместе с уже написанным черновиком.
  if (rev.placement === "elsewhere" && rev.place_id) {
    hint.appendChild(el("div", "section-title", __("кажется, это к другой проблеме")));
    hint.appendChild(el("b", null, rev.place_title || ("#" + rev.place_id)));
    if (rev.place_note) hint.appendChild(el("div", "muted", rev.place_note));
    const go = el("button", "mini", __("открыть ту проблему"));
    go.onclick = () => {
      hint.style.display = "none";
      ROOT.set(rev.place_id, rev.place_id);
      openTopic(rev.place_id).catch(() => selectNode(rev.place_id));
    };
    actions.appendChild(go);
  } else if (rev.placement === "own_problem") {
    hint.appendChild(el("div", "section-title", __("это тянет на отдельную проблему")));
    if (rev.place_note) hint.appendChild(el("div", "muted", rev.place_note));
    const nt = el("button", "mini", __("завести отдельной проблемой"));
    nt.onclick = () => { hint.style.display = "none"; newTopicForm(getText && getText()); };
    actions.appendChild(nt);
  } else if (rev.placement === "cause" && onCause) {
    // ПРИЧИНА. Ответ соглашается, что вред есть, и называет ему причину
    // уровнем выше — это не «за» и не «против», а связь «Б порождает А».
    // Уровень нигде не хранится: он читается из таких связей. Ответ
    // публикуется как обычно и становится ОБОСНОВАНИЕМ связи — спор о ней
    // идёт под ним. Прежде чем заводить новую проблему, предлагаем сойтись
    // к уже существующей: иначе у одной первопричины будет 50 копий.
    hint.appendChild(el("div", "section-title", __("ты называешь причину этой проблемы")));
    if (rev.place_note) hint.appendChild(el("div", "muted", rev.place_note));
    // Памятка схемы «от причины к следствию» — постоянная, без модели: связь
    // «порождает» потом будут оспаривать ровно этими вопросами.
    const cq = el("div", "muted");
    cq.textContent = __("перед тем как связать, проверь: не совпадение ли это? нет ли третьей причины, которая порождает обе? не наоборот ли — не эта проблема порождает ту?");
    hint.appendChild(cq);
    const cbox = el("div", "causebox");
    let pick = null;                                  // id существующей или null = новая
    const rows = [];
    const mark = () => rows.forEach(({ row, id }) => row.classList.toggle("on", id === pick));
    for (const m of (rev.cause_matches || [])) {
      const row = el("div", "d");
      row.appendChild(el("span", "t", m.title));
      row.appendChild(el("span", "m", __("   · уже есть — связать с ней")));
      row.onclick = () => { pick = m.id; mark(); };
      rows.push({ row, id: m.id });
      cbox.appendChild(row);
    }
    const nrow = el("div", "d");
    nrow.appendChild(el("span", "t", __("новая проблема: ")));
    const tIn = el("input");
    tIn.type = "text"; tIn.value = rev.cause_title || "";
    tIn.placeholder = __("заголовок проблемы-причины");
    tIn.onfocus = () => { pick = null; mark(); };
    nrow.appendChild(tIn);
    nrow.onclick = () => { pick = null; mark(); };
    rows.push({ row: nrow, id: null });
    cbox.appendChild(nrow);
    mark();
    hint.appendChild(cbox);
    // Одна мысль — один узел. Новая причина: текст из поля выше становится
    // ПОСТАНОВКОЙ проблемы Б, ответа под А не остаётся — иначе одна запись
    // висела в двух местах. Схождение: у Б свой текст, а этот довод «А
    // порождается Б» — вклад в обсуждение А, он публикуется ответом здесь.
    const note = el("div", "muted");
    const syncNote = () => {
      note.textContent = pick != null
        ? __("твой текст опубликуется ответом здесь как обоснование связи; у той проблемы появится «следствие», у этой — «причина»")
        : __("твой текст станет ПОСТАНОВКОЙ новой проблемы — одной записью, без ответа здесь. Если он написан как ответ («согласен, но…»), перепиши его как описание вреда: кто страдает и в чём");
    };
    for (const r of rows) r.row.addEventListener("click", syncNote);
    tIn.addEventListener("focus", syncNote);
    syncNote();
    hint.appendChild(note);
    const link = el("button", "mini", __("опубликовать и связать как причину"));
    link.onclick = () => {
      const title = tIn.value.trim();
      if (pick == null && !title) { toast(__("дай заголовок проблеме-причине")); tIn.focus(); return; }
      hint.style.display = "none";
      onCause(pick != null ? { cause_id: pick } : { title });
    };
    actions.appendChild(link);
  }

  if (rev.quality_note) {
    const q = el("div");
    q.appendChild(el("b", null, __("как усилить: ")));
    q.appendChild(document.createTextNode(rev.quality_note));
    hint.appendChild(q);
    hint.appendChild(el("div", "muted", __("поправь текст и нажми «отправить» ещё раз — компаньон перечитает")));
  }

  // Вид рассуждения (vault: decisions/2026-09-15-argument-schemes): вопрос
  // компаньона ниже взят из проверочных вопросов этого вида, а не придуман с
  // нуля. Подпись объясняет, откуда вопрос, — без неё он читается придиркой.
  if (rev.scheme_name && rev.think) {
    const s = el("div", "muted");
    s.textContent = __("вид рассуждения: «{0}» — вопрос компаньона ниже из тех, на которых такие доводы обычно ломаются", rev.scheme_name);
    hint.appendChild(s);
  }

  const anyway = el("button", "mini", __("отправить как есть"));
  anyway.onclick = () => { hint.style.display = "none"; onSend(); };
  const cancel = el("button", "mini", __("отмена"));
  cancel.onclick = () => { hint.style.display = "none"; };
  actions.append(anyway, cancel);
  hint.appendChild(actions);

  // РАЗГОВОР. Открывается вопросом компаньона, если он его задал; иначе автор
  // начинает сам. Ниже кнопок — чтобы «отправить как есть» оставалось на виду
  // и разговор не выглядел обязательным этапом.
  // Разговор НЕ начинается заново на каждом «отправить». Раньше панель
  // перерисовывалась, companionThread получал пустую историю, и компаньон
  // заходил на новый круг замечаний, не помня, что уже разобрано с автором.
  // История лежит в черновике и поднимается вместе с ним.
  if (getText) {
    const kept = (draftRead(connectTo) || {}).history || [];
    companionThread(hint, {
      getText, setText, connectTo,
      restore: kept,
      // вступительный вопрос — только когда говорить ещё не начинали
      opening: kept.length ? null : (rev.think || null),
    });
  }
}

// ---- ответ на фрагмент: выделение текста → типизированное действие с якорем
// Глаголы действия, а метка связи потом называется иначе: возразил → «против».
// Раньше здесь стояло «Опровергнуть» — оно обещало больше, чем требует
// механика: refute это «спорю с этим доводом», а опровергнуть значит доказать
// ложность. И это было самое боевое слово в интерфейсе, выбиваясь из ряда
// «Уточнить / Поддержать / Спросить». «Оспорить» взять нельзя — им называется
// действие над ПОЗИЦИЕЙ (встречная позиция, другая механика).
const FRAG_ACTIONS = [
  ["refute", __("Возразить")], ["undercut", __("Показать, что не доказывает")],
  ["qualify", __("Уточнить")],
  ["support", __("Поддержать")], ["question", __("Спросить")],
];
let fragPopEl = null;
function killFragPop() { if (fragPopEl) { fragPopEl.remove(); fragPopEl = null; } }
addEventListener("scroll", killFragPop, true);
addEventListener("mousedown", (e) => {
  if (fragPopEl && !fragPopEl.contains(e.target)) killFragPop();
});

function attachFragmentSelection(textEl) {
  textEl.classList.add("selectable");
  // На телефоне нет mouseup: выделение ставят пальцем и потом тянут ручки —
  // слушаем касание и изменение выделения (с паузой, пока ручки двигают). А10.
  let lastQuote = "";
  const onSelect = () => {
    setTimeout(() => {                       // дать выделению устояться
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || !sel.rangeCount) return;
      const range = sel.getRangeAt(0);
      if (!textEl.contains(range.commonAncestorContainer)) return;
      const quote = sel.toString();
      if (!quote.trim()) return;
      // смещение начала выделения в тексте узла (устойчиво к нескольким текст-узлам)
      const pre = range.cloneRange();
      pre.selectNodeContents(textEl);
      pre.setEnd(range.startContainer, range.startOffset);
      const start = pre.toString().length;
      if (quote === lastQuote && fragPopEl) return;
      lastQuote = quote;
      showFragPop(range, { start, end: start + quote.length, quote });
    }, 0);
  };
  textEl.addEventListener("mouseup", onSelect);
  textEl.addEventListener("touchend", () => setTimeout(onSelect, 350));
  let st = null;
  document.addEventListener("selectionchange", () => {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return;
    if (!textEl.isConnected || !textEl.contains(sel.getRangeAt(0).commonAncestorContainer)) return;
    clearTimeout(st); st = setTimeout(onSelect, 600);
  });
}

function showFragPop(range, anchor) {
  killFragPop();
  if (!replyHandle) return;
  const pop = el("div", "fragpop");
  for (const [type, label] of FRAG_ACTIONS) {
    const b = el("button", "mini", label);
    b.onclick = () => {
      window.getSelection().removeAllRanges();
      killFragPop();
      replyHandle.setFragment(anchor, type);
    };
    pop.appendChild(b);
  }
  document.body.appendChild(pop);
  const r = range.getBoundingClientRect();
  pop.style.top = Math.max(6, r.top - pop.offsetHeight - 8) + "px";
  let left = r.left + r.width / 2 - pop.offsetWidth / 2;
  pop.style.left = Math.max(6, Math.min(left, innerWidth - pop.offsetWidth - 6)) + "px";
  fragPopEl = pop;
}

// маркеры оспоренных участков «на полях»: один маркер с ЧИСЛОМ у каждого участка,
// к которому есть ответы (не подсветка всего текста). Позиция берётся из реального
// прямоугольника участка в тексте — маркер стоит на строке своего фрагмента.
function renderMarginMarkers(wrap, textEl, replies) {
  const textNode = textEl.firstChild;
  if (!textNode || textNode.nodeType !== 3) return;
  const len = textNode.textContent.length;
  const groups = new Map();
  for (const a of replies) {
    if (a.anchor_start == null) continue;
    const key = a.anchor_start + ":" + a.anchor_end;
    (groups.get(key) || groups.set(key, { s: a.anchor_start, e: a.anchor_end, items: [] }).get(key))
      .items.push(a);
  }
  const wrect = wrap.getBoundingClientRect();
  for (const g of groups.values()) {
    let top;
    try {
      const r = document.createRange();
      r.setStart(textNode, Math.min(g.s, len));
      r.setEnd(textNode, Math.min(g.e, len));
      top = r.getBoundingClientRect().top - wrect.top;
    } catch (_) { continue; }
    const stale = g.items.every(x => x.stale);
    const mk = el("span", "margmark m-" + g.items[0].type + (stale ? " stale" : ""),
      String(g.items.length));
    mk.style.top = Math.max(0, top) + "px";
    mk.title = g.items.map(x => relLabel(x.type) + ": «" + shortLabel(x.anchor_quote, 60) + "»"
      + (x.author ? " — " + x.author : "") + (x.stale ? __(" · участок изменился") : "")).join("\n");
    mk.onclick = () => selectNode(g.items[0].source_id);
    wrap.appendChild(mk);
  }
}

// принадлежность узла нескольким проблемам (домашняя + принесённые)
function belongingBar(belongings) {
  const bar = el("div", "belong");
  for (const b of belongings) {
    const t = b.topic_title || shortLabel(b.topic_text, 40) || ("#" + b.topic_root_id);
    const chip = el("span", "b" + (b.is_home ? " home" : ""), (b.is_home ? "◆ " : "") + t);
    if (!b.is_home) chip.onclick = () => selectNode(b.topic_root_id);
    chip.title = b.is_home ? __("домашняя проблема")
      : __("принесён сюда{0}", (b.placed_by ? " · " + b.placed_by : ""));
    bar.appendChild(chip);
  }
  return bar;
}

// ---- доска обсуждения: решения на столе и открытые вопросы
//
// Предложения и вопросы лежали в графе с самого начала, но увидеть их можно
// было только развернув нужную ветку дерева — то есть уже зная, что они там
// есть. Накопитель на странице проблемы отвечает на другой вопрос: что УЖЕ
// пробовали в реальности и чем кончилось. Это факты; предложение — то, что
// ещё только предлагают сделать, и места у него не было вовсе.
//
// Порядок — по времени, как приходит с сервера. Предложения по одной проблеме
// взаимоисключающи, и сортировка по PoI читалась бы как «вот правильное»
// (то же решение, что и для детей узла).
function boardCards(rootId, rootKind) {
  // Контейнер возвращается СРАЗУ и наполняется по приходе ответа: иначе форма
  // ответа и позиции ниже ждали бы этот запрос, а он тут не главный.
  const wrap = el("div");
  api(`/api/topics/${rootId}/board`)
    .then((data) => fillBoard(wrap, rootId, rootKind, data))
    .catch(() => { /* доска не пришла — панель просто без неё */ });
  return wrap;
}

function fillBoard(frag, rootId, rootKind, data) {
  const props = data.proposals || [];
  const qs = data.questions || [];
  const openQs = qs.filter((q) => !q.reply_count);
  const answered = qs.filter((q) => q.reply_count);

  // строка доски: текст, автор, PoI и счётчики. Клик ведёт к самому узлу —
  // спорить с предложением надо там, где оно живёт, а не в списке.
  const row = (n, extra) => {
    const b = el("div", "b" + (n.retracted_at ? " retr" : ""));
    b.appendChild(el("div", "b-txt", shortLabel(n.text, 240)));
    const m = el("div", "b-meta");
    m.appendChild(el("span", null, n.author || "—"));
    const unscored = n.author_is_service || n.author_is_seed;
    if (n.poi_score != null) m.appendChild(el("span", null, "PoI " + n.poi_score));
    else if (!unscored) m.appendChild(el("span", null, "PoI …"));
    for (const x of extra(n)) m.appendChild(el("span", null, x));
    if (n.retracted_at) {
      const t = el("span", "rtag", __("отозвано"));
      t.title = n.retract_note || __("Автор больше не настаивает");
      m.appendChild(t);
    }
    b.appendChild(m);
    b.onclick = () => { ROOT.set(n.id, rootId); selectNode(n.id); };
    return b;
  };

  // кнопка «предложить решение» / «задать вопрос»: форма ответа на этой же
  // странице, тип в ней уже выбран — иначе совет «ответь предложением»
  // требует найти форму и вспомнить, какой пункт в списке нужен
  const jump = (type, label) => {
    const btn = el("button", "mini", label);
    btn.onclick = () => {
      if (!requireAuth()) return;
      if (replyHandle && replyHandle.parentId === rootId && replyHandle.setType)
        replyHandle.setType(type);
    };
    return btn;
  };

  const pc = el("div", "card board");
  pc.appendChild(el("div", "section-title",
    (rootKind === "problem" ? __("Решения на столе · ") : __("Предложения · ")) + props.length));
  appendHint(pc, rootKind === "problem"
    ? __("Это <b>предложения</b> — что сделать. Не путать с накопителем выше: там то, что уже пробовали, с исходом. Здесь то, что ещё только предлагают, и по каждому можно спорить внутри.")
    : __("Предложения, высказанные в этом обсуждении. По каждому можно спорить внутри — клик открывает сам довод."));
  if (!props.length)
    pc.appendChild(el("div", "muted", rootKind === "problem"
      ? __("пока ни одного — и это приглашение, а не недоделка")
      : __("пока ни одного")));
  for (const n of props)
    pc.appendChild(row(n, (x) => [__(`за {0} · против {1}`, x.agree, x.disagree),
                                  __(`возражений: {0}`, x.reply_count)]));
  const pa = el("div", "actions");
  pa.appendChild(jump("proposal", __("+ предложить решение")));
  pc.appendChild(pa);
  frag.appendChild(pc);

  const qc = el("div", "card board");
  qc.appendChild(el("div", "section-title", __("Открытые вопросы · {0}", openQs.length)));
  appendHint(qc, __("Вопросы, на которые в обсуждении ещё <b>никто не ответил</b>. Ответить — значит написать ответ этому вопросу: клик открывает его."));
  if (!openQs.length)
    qc.appendChild(el("div", "muted", __("без ответа не осталось ни одного")));
  for (const n of openQs) qc.appendChild(row(n, () => []));
  if (answered.length) {
    const more = el("button", "mini", __(`показать отвечённые ({0})`, answered.length));
    const box = el("div");
    box.style.display = "none";
    for (const n of answered)
      box.appendChild(row(n, (x) => [__(`ответов: {0}`, x.reply_count)]));
    more.onclick = () => {
      const open = box.style.display === "none";
      box.style.display = open ? "" : "none";
      more.textContent = open ? __("скрыть отвечённые")
                              : __(`показать отвечённые ({0})`, answered.length);
    };
    const qa = el("div", "actions");
    qa.appendChild(more);
    qc.appendChild(qa);
    qc.appendChild(box);
  }
  const qact = el("div", "actions");
  qact.appendChild(jump("question", __("+ задать вопрос")));
  qc.appendChild(qact);
  frag.appendChild(qc);
}


// ---- страница проблемы: причины, масштаб, реестр решений, атрибуции
const OC_LABEL = { success: __("успех"), partial: __("частично"), mixed: __("смешанно"),
                   failure: __("провал"), unclear: __("неясно") };
async function problemCard(nodeId) {
  const card = el("div", "card");
  card.appendChild(el("div", "section-title", __("Проблема · состояние")));
  const body = el("div", "muted", __("загрузка…"));
  card.appendChild(body);
  let p;
  try { p = await api(`/api/problems/${nodeId}`); }
  catch (e) { body.textContent = __("не загрузилось: {0}", e.message); return card; }
  body.className = ""; body.innerHTML = "";

  if (p.causes) {
    body.appendChild(el("div", "section-title", __("Причины и составные части")));
    body.appendChild(el("div", "causes", p.causes));
  }
  // Связи с другими проблемами: «Б порождает А». Уровень нигде не хранится —
  // он читается отсюда: причины — выше, следствия — ниже, а цепочка ведёт к
  // проблемам, у которых причин пока не названо. Каждая связь — спорное
  // утверждение с обоснованием-узлом; «оспорено» считается по рёбрам под ним.
  const links = p.links || { causes: [], effects: [] };
  if (links.causes.length || links.effects.length) {
    const lb = el("div", "prob-block");
    if (links.causes.length) {
      lb.appendChild(el("div", "section-title", __("Причины · проблемы уровнем выше")));
      for (const l of links.causes) lb.appendChild(problemLinkRow(l, "cause"));
    }
    if (links.effects.length) {
      const t = el("div", "section-title", __("Следствия · что эта проблема порождает"));
      if (links.causes.length) t.style.marginTop = "10px";
      lb.appendChild(t);
      for (const l of links.effects) lb.appendChild(problemLinkRow(l, "effect"));
    }
    const chain = (p.chain || []).filter((c) => c.depth > 1 || c.cycle);
    if (chain.length) {
      const ch = el("div", "chain");
      ch.appendChild(el("span", "m", __("цепочка выше: ")));
      for (const c of chain) {
        const a = el("span", "t" + (c.cycle ? " cyc" : ""),
                     "↑".repeat(c.depth) + " " + (c.title || shortLabel(c.text, 50))
                     + (c.cycle ? __(" (замкнутый круг)") : ""));
        a.onclick = () => selectNode(c.id);
        ch.appendChild(a);
      }
      lb.appendChild(ch);
    }
    body.appendChild(lb);
  }
  // Масштаб — где встречается и в каких объёмах. Строками: один регион, одна
  // цифра, свой источник у каждой. Старый сплошной абзац (scale_note/url)
  // показываем только пока строк нет — данные, записанные до разделения.
  const rows = p.scale || [];
  if (rows.length || p.scale_note || p.scale_url) {
    const s = el("div", "prob-block");
    s.appendChild(el("div", "section-title", __("Масштаб · где и в каких объёмах")));
    for (const r of rows) s.appendChild(scaleRow(r, nodeId));
    if (!rows.length) {
      if (p.scale_note) s.appendChild(el("div", "causes", p.scale_note));
      if (safeUrl(p.scale_url)) {
        const src = el("div", "scale-src");
        if (p.scale_excerpt) src.appendChild(el("span", "q", "«" + p.scale_excerpt + "» "));
        const a = el("a", null, __("источник ↗"));
        a.href = safeUrl(p.scale_url); a.target = "_blank"; a.rel = "noopener";
        src.appendChild(a);
        s.appendChild(src);
      }
    }
    body.appendChild(s);
  }

  const reg = el("div", "prob-block");
  reg.appendChild(el("div", "section-title",
    __("Накопитель решений · {0}", (p.interventions_total || 0))));
  if (p.outcomes && Object.keys(p.outcomes).length) {
    const sum = el("div", "outsum");
    for (const [k, n] of Object.entries(p.outcomes))
      sum.appendChild(el("span", "oc " + k, (OC_LABEL[k] || k) + " · " + n));
    reg.appendChild(sum);
  }
  const ivs = p.interventions || [];
  if (!ivs.length) reg.appendChild(el("div", "muted",
    __("пока нет записей — внеси первую попытку: где пробовали и чем кончилось")));
  for (const iv of ivs) reg.appendChild(await interventionCard(iv));
  body.appendChild(reg);

  // Чего не хватает — читается ПОСЛЕ реестра, потому что это про дыру именно в
  // нём: что ни одна из перечисленных попыток не закрыла и что не переносится.
  // Пустой блок показываем тоже — он говорит, куда писать следующий довод.
  const g = el("div", "prob-block");
  g.appendChild(el("div", "section-title", __("Чего не хватает")));
  g.appendChild(p.gap
    ? el("div", "causes", p.gap)
    : el("div", "muted", __("не описано — а это главное место для довода: что во всех попытках выше осталось незакрытым")));
  body.appendChild(g);

  // авторские действия: заполнить состояние и накопитель (иначе страница пустая)
  if (ME) {
    const foot = el("div", "actions"); foot.style.marginTop = "12px";
    const editBtn = el("button", "mini", __("✎ править состояние"));
    editBtn.onclick = () => {
      const f = problemEditForm(nodeId, p, () => selectNode(nodeId));
      if (f) { card.appendChild(f); editBtn.disabled = true; }
    };
    const ivBtn = el("button", "mini", __("+ вмешательство"));
    ivBtn.onclick = () => interventionForm(nodeId, card);
    const scBtn = el("button", "mini", __("+ строка масштаба"));
    scBtn.onclick = () => scaleForm(nodeId, card);
    foot.append(editBtn, scBtn, ivBtn);
    card.appendChild(foot);
  }
  return card;
}

// связь «Б порождает А» одной строкой: та проблема, кто заявил, обоснование
// (узел, под которым идёт спор о связи) и сводка этого спора
function problemLinkRow(l, side) {
  const row = el("div", "plink");
  const head = el("div", "pl-head");
  const t = el("span", "pl-title", (side === "cause" ? "↑ " : "↓ ")
               + (l.problem_title || shortLabel(l.problem_text, 60)));
  t.onclick = () => selectNode(side === "cause" ? l.cause_id : l.effect_id);
  head.appendChild(t);
  // Статус связи — по силе обоснования в споре, а не по голому числу
  // возражений: раньше «оспорено · 2» стояло и тогда, когда оба уже отбиты.
  const dx = l.dialectic;
  if (dx && dx.verdict !== "untested") {
    const open = (dx.unanswered || []).length;
    const word = dx.verdict === "holds" ? __("держится")
      : (dx.verdict === "weakened" ? __("ослаблена") : __("сильно ослаблена"))
        + (open ? __(" · без ответа {0}", open) : "");
    const s = el("span", "dstat " + dx.verdict, __("связь {0}", word));
    s.title = DIALECTIC_HINT;
    head.appendChild(s);
  } else if (l.disputed) head.appendChild(el("span", "oc failure", __("оспорено · {0}", l.disputed)));
  else if (l.supported) head.appendChild(el("span", "oc success", __("поддержано · {0}", l.supported)));
  row.appendChild(head);
  const meta = el("div", "pl-meta");
  meta.append(__("связал: {0}", (l.author || "—")));
  // обоснование = сама постановка причины (одна запись) — тогда ссылка на
  // «обоснование» вела бы туда же, куда и заголовок; показываем только текст
  const selfJust = l.node_id === l.cause_id;
  if (l.node_id && !selfJust) {
    meta.append(" · ");
    const j = el("a", null, l.node_retracted_at ? __("обоснование (отозвано)") : __("обоснование"));
    j.href = "#"; j.onclick = (e) => { e.preventDefault(); selectNode(l.node_id); };
    meta.appendChild(j);
  }
  if (l.node_text) meta.appendChild(el("span", "q", " «" + shortLabel(l.node_text, 110) + "»"));
  row.appendChild(meta);
  return row;
}

// строка масштаба: регион — цифра — источник. Цифра не правится: её снимают и
// вносят заново, иначе число меняется под уже написанными доводами.
function scaleRow(r, nodeId) {
  const row = el("div", "scale-row");
  const head = el("div", "sr-head");
  head.append(el("span", "sr-region", r.region), el("span", "sr-figure", r.figure));
  if (ME) {
    const x = el("button", "sr-x", "×");
    x.type = "button";
    x.title = __("снять строку для всех — рамку проблемы правит любой участник");
    x.setAttribute("aria-label", __("снять строку масштаба для всех"));
    x.onclick = async () => {
      // снимает для ВСЕХ, а выглядело как «удалить своё» (Б9 студии 25.09)
      if (!window.confirm(__("Снять строку «{0}» для всех? Рамку проблемы правит любой участник; в журнале снятие останется.", r.region))) return;
      try {
        await api(`/api/scale/${r.id}`, { method: "DELETE" });
        toast(__("строка снята")); selectNode(nodeId);
      } catch (e) { toast(__("ошибка: {0}", e.message)); }
    };
    head.appendChild(x);
  }
  row.appendChild(head);
  if (r.source_url || r.source_excerpt) {
    const src = el("div", "scale-src");
    if (r.source_excerpt) src.appendChild(el("span", "q", "«" + r.source_excerpt + "» "));
    if (safeUrl(r.source_url)) {
      const a = el("a", null, __("источник ↗"));
      a.href = safeUrl(r.source_url); a.target = "_blank"; a.rel = "noopener";
      src.appendChild(a);
      if (r.retrieved_at) src.appendChild(el("span", null,
        __(" · проверено {0}", new Date(r.retrieved_at).toLocaleDateString("ru-RU"))));
    }
    row.appendChild(src);
  }
  return row;
}

function scaleForm(nodeId, mount) {
  if (!requireAuth()) return;
  const f = el("div", "pedit prob-block");
  f.appendChild(el("div", "section-title", __("Добавить строку масштаба")));
  const two = el("div", "two");
  const region = el("input"); region.placeholder = __("Где — страна, город, площадка");
  const figure = el("input"); figure.placeholder = __("Сколько — цифра словами");
  two.append(region, figure);
  const url = el("input"); url.placeholder = __("Ссылка на источник цифры");
  const exc = el("textarea"); exc.placeholder = __("Выдержка из источника (текст)");
  f.append(two, url, exc);
  const act = el("div", "actions");
  const save = el("button", "primary mini", __("внести"));
  save.onclick = async () => {
    if (!region.value.trim() || !figure.value.trim())
      return toast(__("нужны и регион, и цифра"));
    try {
      await api(`/api/problems/${nodeId}/scale`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({
          region: region.value.trim(), figure: figure.value.trim(),
          source_url: url.value.trim() || null,
          source_excerpt: exc.value.trim() || null,
        }),
      });
      toast(__("строка внесена")); selectNode(nodeId);
    } catch (e) { toast(__("ошибка: {0}", e.message)); }
  };
  act.appendChild(save); f.appendChild(act);
  mount.appendChild(f);
}

// правка состояния проблемы: причины + масштаб (данные извне с выдержкой)
function problemEditForm(nodeId, p, rerender) {
  if (!requireAuth()) return null;
  const f = el("div", "pedit prob-block");
  f.appendChild(el("div", "section-title", __("Состояние проблемы")));
  const causes = el("textarea"); causes.placeholder = __("Причины и составные части");
  causes.value = p.causes || "";
  const gap = el("textarea");
  gap.placeholder = __("Чего не хватает: что ни одна из попыток не закрыла и что не переносится");
  gap.value = p.gap || "";
  f.append(causes, gap);
  const act = el("div", "actions");
  const save = el("button", "primary mini", __("сохранить состояние"));
  save.onclick = async () => {
    try {
      await api(`/api/problems/${nodeId}`, {
        method: "PUT", headers: { "content-type": "application/json" },
        body: JSON.stringify({
          causes: causes.value.trim() || null,
          gap: gap.value.trim() || null,
          // масштаб живёт строками (см. scaleForm) — здесь его больше нет,
          // но старые поля не затираем: шлём то, что уже лежит в базе
          scale_note: p.scale_note || null, scale_url: p.scale_url || null,
          scale_excerpt: p.scale_excerpt || null,
        }),
      });
      toast(__("состояние сохранено")); rerender();
    } catch (e) { toast(__("ошибка: {0}", e.message)); }
  };
  act.appendChild(save); f.appendChild(act);
  return f;
}

// запись в накопитель решений — факт (провал регистрируется наравне с успехом)
function interventionForm(nodeId, mount) {
  if (!requireAuth()) return;
  const f = el("div", "pedit prob-block");
  f.appendChild(el("div", "section-title", __("Внести вмешательство")));
  const what = el("input"); what.placeholder = __("Что пробовали (вмешательство)");
  const two1 = el("div", "two");
  const actor = el("input"); actor.placeholder = __("Кто");
  const geo = el("input"); geo.placeholder = __("Где — страна/регион (необязательно)");
  two1.append(actor, geo);
  const two2 = el("div", "two");
  const when = el("input"); when.placeholder = __("Когда (год/период)");
  const oc = el("select");
  for (const [v, l] of Object.entries(OC_LABEL)) oc.appendChild(new Option(l, v));
  two2.append(when, oc);
  const outcome = el("textarea"); outcome.placeholder = __("Что вышло (исход)");
  // условия — главный проверочный вопрос схемы «по прецеденту»: получится ли
  // так же в другом месте, зависит от того, похожи ли условия
  const cond = el("input");
  cond.placeholder = __("От каких условий зависело — чтобы другие поняли, похожи ли их условия");
  const url = el("input"); url.placeholder = __("Ссылка на источник (необязательно)");
  const exc = el("textarea"); exc.placeholder = __("Выдержка из источника (текст)");
  f.append(what, two1, two2, outcome, cond, url, exc);
  const act = el("div", "actions");
  const save = el("button", "primary mini", __("внести в реестр"));
  save.onclick = async () => {
    if (!what.value.trim()) { toast(__("опиши, что пробовали")); return; }
    try {
      await api(`/api/problems/${nodeId}/interventions`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({
          what: what.value.trim(), actor: actor.value.trim() || null,
          geo: geo.value.trim() || null, when_text: when.value.trim() || null,
          outcome: outcome.value.trim() || null, outcome_kind: oc.value,
          conditions: cond.value.trim() || null,
          source_url: url.value.trim() || null, source_excerpt: exc.value.trim() || null,
        }),
      });
      toast(__("вмешательство внесено")); selectNode(nodeId);
    } catch (e) { toast(__("ошибка: {0}", e.message)); }
  };
  act.appendChild(save); f.appendChild(act);
  mount.appendChild(f); what.focus();
}

async function interventionCard(iv) {
  const box = el("div", "iv");
  const head = el("div", "iv-head");
  head.appendChild(el("span", "iv-what", iv.what));
  head.appendChild(el("span", "oc " + iv.outcome_kind,
    OC_LABEL[iv.outcome_kind] || iv.outcome_kind));
  box.appendChild(head);
  const meta = [];
  if (iv.geo) meta.push("📍 " + __(iv.geo));    // значение из справочника — перевод при показе
  if (iv.when_text) meta.push("🕐 " + iv.when_text);
  if (iv.actor) meta.push("👤 " + iv.actor);
  if (meta.length) box.appendChild(el("div", "iv-meta", meta.join("    ")));
  if (iv.outcome) box.appendChild(el("div", "iv-out", iv.outcome));
  if (iv.conditions) box.appendChild(el("div", "iv-cond", __("условия: {0}", iv.conditions)));
  if (safeUrl(iv.source_url)) {
    const src = el("div", "scale-src");
    if (iv.source_excerpt) src.appendChild(el("span", "q", "«" + iv.source_excerpt + "» "));
    const a = el("a", null, __("источник ↗"));
    a.href = safeUrl(iv.source_url); a.target = "_blank"; a.rel = "noopener";
    src.appendChild(a);
    box.appendChild(src);
  }
  // атрибуции об этом факте — оспоримые причинные утверждения, живут в графе
  let det;
  try { det = await api(`/api/interventions/${iv.id}`); } catch (_) { det = null; }
  for (const at of (det && det.attributions) || []) {
    const a = el("div", "attr");
    a.appendChild(el("div", null, at.text));
    a.appendChild(el("div", "disp", __("атрибуция · {0}   · оспорено: {1}", (at.author || "—"), (at.reply_count || 0))));
    a.style.cursor = "pointer";
    a.onclick = () => selectNode(at.id);    // перейти к спору по атрибуции
    box.appendChild(a);
  }
  const act = el("div", "actions");
  const add = el("button", "mini", __("+ атрибуция"));
  add.onclick = () => attributionForm(iv.id, box);
  act.appendChild(add);
  box.appendChild(act);
  return box;
}

function attributionForm(interventionId, mount) {
  if (!requireAuth()) return;
  const f = el("div", "prob-block");
  const ta = el("textarea");
  ta.placeholder = __("Сработало благодаря… / переносимо на… (причинное утверждение)");
  f.appendChild(ta);
  const act = el("div", "actions");
  const send = el("button", "primary mini", __("заявить"));
  send.onclick = async () => {
    const text = ta.value.trim();
    if (!text) { toast(__("напиши причинное утверждение")); ta.focus(); return; }
    try {
      await api(`/api/interventions/${interventionId}/attribution`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ text }),
      });
      toast(__("атрибуция добавлена — по ней теперь можно спорить"));
      if (selectedId != null) selectNode(selectedId);
    } catch (e) { toast(__("ошибка: {0}", e.message)); }
  };
  act.appendChild(send);
  f.appendChild(act);
  mount.appendChild(f);
  ta.focus();
}

function answersCard(qid) {
  const card = el("div", "card");
  card.appendChild(el("div", "section-title", __("Ответы")));
  const body = el("div", "muted", __("загрузка…"));
  card.appendChild(body);
  api(`/api/nodes/${qid}/children?limit=100`).then((page) => {
    body.textContent = "";
    body.className = "";
    for (const c of page.children || []) {
      const row = el("div", "answer");
      row.style.cssText = "border-top:1px solid var(--line);padding:8px 0;cursor:pointer";
      row.appendChild(el("span", "rel " + c.rel, relLabel(c.rel, "question")));
      row.append(" ");
      row.appendChild(el("span", null, c.text));
      const meta = el("div", "muted", (c.author || "—") +
        (c.reply_count ? __(` · ответов на это: {0}`, c.reply_count) : ""));
      row.appendChild(meta);
      row.onclick = () => selectNode(c.id);
      body.appendChild(row);
    }
    if (!body.childNodes.length) body.appendChild(el("div", "muted", __("ответов пока нет")));
  }).catch((e) => { body.textContent = __("не загрузилось: {0}", e.message); });
  return card;
}

function replyForm(parentId, parentKind) {
  const card = el("div", "card");
  card.appendChild(el("div", "section-title", __("Ответить")));
  appendHint(card, __("{0}Перед отправкой ИИ-компаньон разберёт черновик — с ним можно спорить и переспрашивать. <b>После публикации текст изменить нельзя</b>: на нём строят ответы.", (parentKind === "question"
      ? __("Выбери, как отвечаешь на этот вопрос (да / нет / уточнение / вопрос / предложение / разбор), и напиши ответ. ")
      : __("Выбери, как твой довод относится к этому доводу (за / против / уточнение / вопрос / предложение / разбор), и напиши его. "))));
  const ta = el("textarea");
  // как сослаться на сведение обсуждения — прямо в поле, иначе о #с никто не узнает
  ta.placeholder = parentKind === "question" ? __("Твой ответ…") : __("Твой довод…");
  // чип якоря: показывает, на какой участок отвечаем (ответ на фрагмент)
  const chip = el("div", "anchor-chip");
  chip.style.display = "none";
  let anchor = null;              // {start, end, quote} либо null (ответ на весь узел)
  const clearAnchor = () => { anchor = null; chip.style.display = "none"; };
  card.appendChild(chip);
  card.appendChild(ta);
  // сослаться на сведение обсуждения — выбором из списка, а не поиском номера
  // на другой странице (UX 29.09); вставляет «#с123» в текст
  card.appendChild(factPicker(ROOT.get(parentId) ?? parentId, ta));
  const act = el("div", "actions");
  const typeSel = el("select");
  // «не доказывает» (undercut) целится в участок — доступно только с якорем.
  // Слово выбрано Alex 10.09 вместо «подрыв»: тот был калькой с undercut и
  // по-русски читался как диверсия. Здесь спорят не с выводом, а с опорой:
  // вывод может быть верен, но ЭТОТ кусок его не доказывает.
  const toQuestion = parentKind === "question";
  for (const [v, l] of [["support", toQuestion ? __("да") : __("за")], ["refute", toQuestion ? __("нет") : __("против")],
                        ["qualify", __("уточнение")],
                        ["restate", __("пересказ")],
                        ["undercut", __("не доказывает этот участок")], ["question", __("вопрос")],
                        ["proposal", __("предложение")], ["exploration", __("разбор")]])
    typeSel.appendChild(new Option(l, v));
  const send = el("button", "primary", __("отправить"));
  const hint = el("div");                       // the navigator's suggestion box
  hint.style.display = "none";

  // УСТУПКА: «признаю часть этого довода». Ставит автор или разбор (с цитатой
  // того, что признано). Не для «за» — «за» и так согласие.
  const concedeOpt = el("label", "concede-opt");
  const concedeBox = el("input");
  concedeBox.type = "checkbox";
  const concedeQ = el("span", "q");
  const concedeX = el("span", "x", "✕");
  concedeX.title = __("убрать цитату — признание останется без уточнения");
  let concedeQuote = null;
  const setConcede = (quote) => {
    concedeBox.checked = true;
    concedeQuote = quote || null;
    concedeQ.textContent = quote ? "«" + shortLabel(quote, 90) + "»" : "";
    concedeX.style.display = quote ? "" : "none";
  };
  const clearConcede = () => {
    concedeBox.checked = false;
    concedeQuote = null;
    concedeQ.textContent = "";
    concedeX.style.display = "none";
  };
  concedeX.onclick = (e) => { e.preventDefault(); setConcede(null); };
  concedeBox.onchange = () => { if (!concedeBox.checked) clearConcede(); };
  concedeX.style.display = "none";
  concedeOpt.append(concedeBox, __("признаю часть этого довода"), concedeQ, concedeX);
  concedeOpt.title = CONCEDE_HINT;
  const syncConcede = () => {
    const off = typeSel.value === "support";
    concedeOpt.style.display = off ? "none" : "";
    if (off) clearConcede();
  };
  typeSel.addEventListener("change", syncConcede);

  // ЦЕННОСТЬ (vault: decisions/2026-09-15-values): на что опирается довод.
  // Ставит разбор черновика, автор видит здесь и может сменить или снять.
  const valueOpt = el("div", "value-opt");
  const valueSel = el("select");
  valueSel.appendChild(new Option(__("не указана"), ""));
  const valuePh = el("span", "q");
  let valuePhrase = "", pendingValue = null;
  valuesList().then((list) => {
    for (const v of list) {
      const o = new Option(v.name, v.id);
      o.title = v.meaning;
      valueSel.appendChild(o);
    }
    if (pendingValue) valueSel.value = pendingValue;
  });
  const setValue = (id, phrase) => {
    pendingValue = id;
    valueSel.value = id;
    valuePhrase = phrase || "";
    valuePh.textContent = valuePhrase ? "«" + shortLabel(valuePhrase, 80) + "»" : "";
  };
  const clearValue = () => { pendingValue = null; valueSel.value = ""; valuePhrase = ""; valuePh.textContent = ""; };
  // формулировка ИИ относилась к его ценности — выбрал другую, она больше не про то
  valueSel.onchange = () => { pendingValue = valueSel.value || null; valuePhrase = ""; valuePh.textContent = ""; };
  valueOpt.append(__("на что опирается: "), valueSel, valuePh);
  valueOpt.title = __("Ценность, на которую опирается довод. Предлагает ИИ-разбор, решаешь ты; поменять можно и после публикации — это метка, а не текст.");

  // Черновик, переживший обновление страницы. Подставляется молча, но с
  // видимой пометкой: человек должен понимать, откуда в поле текст.
  const restored = draftRead(parentId);
  if (restored && (restored.text || (restored.history || []).length)) {
    ta.value = restored.text || "";
    if (restored.type) typeSel.value = restored.type;
    const bar = el("div", "muted");
    bar.style.fontSize = "12.5px";
    bar.style.margin = "6px 0";
    bar.append(__(`черновик восстановлен · {0} `, draftAge(restored.ts)));
    const hist = restored.history || [];
    if (hist.length) {
      const back = el("button", "mini", __(`вернуть разговор с компаньоном ({0})`, hist.length));
      back.onclick = () => {
        hint.style.display = "";
        hint.innerHTML = "";
        hint.className = "card";
        hint.appendChild(el("div", "section-title", __("ИИ-компаньон — разговор продолжается")));
        companionThread(hint, {
          getText: () => ta.value.trim(),
          setText: (t) => { ta.value = t; reviewedText = t.trim(); draftWrite(parentId, { text: t }); },
          connectTo: parentId, restore: hist,
        });
        back.remove();
      };
      bar.appendChild(back);
    }
    const fresh = el("button", "mini", __("начать заново"));
    fresh.onclick = () => {
      draftDrop(parentId);
      ta.value = "";
      hint.style.display = "none";
      bar.remove();
    };
    bar.appendChild(fresh);
    card.appendChild(bar);
  }

  // Пишем на каждый ввод: единственный момент, когда терять нечего, — это
  // когда ещё ничего не написано.
  let saveTimer = null;
  const rememberDraft = () => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(
      () => draftWrite(parentId, { text: ta.value, type: typeSel.value }), 400);
  };
  ta.addEventListener("input", rememberDraft);
  typeSel.addEventListener("change", rememberDraft);

  // форма показывает якорь и, для «не доказывает», требует его
  const showAnchor = (a, type) => {
    anchor = a;
    chip.innerHTML = "";
    chip.append(__("в ответ на: «{0}»", shortLabel(a.quote, 90)));
    const x = el("span", "x", "✕"); x.title = __("убрать привязку к участку");
    // без якоря «не доказывает» бессмысленно: оно целится в участок
    x.onclick = () => { clearAnchor(); if (typeSel.value === "undercut") typeSel.value = "refute"; };
    chip.appendChild(x);
    chip.style.display = "";
    if (type) typeSel.value = type;
    ta.focus();
    card.scrollIntoView({ behavior: "smooth", block: "nearest" });
  };
  // хэндл для всплывающего меню выделения и для кнопок доски («предложить
  // решение», «задать вопрос»): они выбирают тип прямо здесь, чтобы совет
  // «ответь предложением» не превращался в поиск формы и нужного пункта
  replyHandle = {
    parentId,
    setFragment: showAnchor,
    setType: (t) => {
      typeSel.value = t;
      rememberDraft();
      card.scrollIntoView({ behavior: "smooth", block: "center" });
      ta.focus();
    },
  };

  const doSend = async (text) => {
    if (typeSel.value === "undercut" && !anchor) {
      toast(__("«не доказывает» целится в участок — выдели фрагмент текста")); return;
    }
    if (!await confirmIrreversible()) return;
    try {
      const node = await api("/api/argument", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({
          text, connect_to: parentId, edge_type: typeSel.value,
          anchor: anchor || undefined,
          concedes: concedeBox.checked && typeSel.value !== "support"
            ? { quote: concedeQuote || undefined } : undefined,
          value: valueSel.value ? { id: valueSel.value, phrase: valuePhrase || undefined } : undefined,
        }),
      });
      const hadValue = valueSel.value
        ? valueSel.options[valueSel.selectedIndex].text : "";
      clearAnchor();
      clearConcede();
      clearValue();
      draftDrop(parentId);            // опубликовано — хранить больше нечего
      toast((AI_OK ? __("добавлено — PoI оценивается в фоне…") : __("добавлено — ИИ недоступен, оценки не будет")) + (hadValue
        ? __(" · опирается на «{0}», поменять можно в панели довода", hadValue) : ""));
      expanded.add(parentId);
      await fetchChildren(parentId);   // refresh just this branch
      await loadTopics();              // reply counts on roots may change
      selectNode(parentId);
      return node;                     // нужен тому, кто свяжет его дальше
    } catch (e) { toast(__("ошибка: {0}", e.message)); }
  };

  // Текст, который ИИ уже разобрал. Второй прогон того же текста стоит вызова
  // из гранта автора и не даёт ничего — а когда текст ЦЕЛИКОМ написан
  // компаньоном, разбор и вовсе превращается в проверку ИИ самого себя:
  // находится новое замечание, автор правит, круг повторяется. Разбирается
  // только то, что изменилось.
  let reviewedText = null;

  const runReview = async () => {
    const text = ta.value.trim();
    if (!text) { toast(__("напиши ответ")); ta.focus(); return; }
    if (!requireAuth()) return;
    if (text === reviewedText) { hint.style.display = "none"; await doSend(text); return; }
    send.disabled = true; send.textContent = __("ИИ читает черновик…");
    const root = ROOT.get(parentId) ?? parentId;
    const rev = await reviewDraft({ text, connect_to: parentId, edge_type: typeSel.value });
    reviewedText = text;
    // ценность из разбора в форму САМА не ставится: только предложение с кнопкой
    // (Alex 29.09). Здесь был второй путь — третий прогон студии поймал, что
    // ценность всё равно уходила в публикацию без нажатия.
    send.disabled = false; send.textContent = __("отправить");
    if (reviewUnavailable(rev)) { renderUnavailable(hint, () => doSend(ta.value.trim())); return; }
    // nothing to suggest → publish silently
    if (!reviewHasNotes(rev)) { hint.style.display = "none"; await doSend(text); return; }

    renderReview(hint, rev, {
      root,
      // компаньону нужен ЖИВОЙ текст: автор правит черновик прямо во время
      // разговора, и следующий ход должен читать то, что в поле сейчас
      getText: () => ta.value.trim(),
      // формулировку писал тот же ИИ и с полным контекстом ветки — гонять её
      // через разбор значит спрашивать его же мнение о собственном тексте
      setText: (t) => { ta.value = t; reviewedText = t.trim(); draftWrite(parentId, { text: t }); },
      connectTo: parentId,
      // разбор нашёл уступку — отмечаем в форме, автор видит и может снять
      onConcede: Object.assign(
        (quote) => { if (typeSel.value !== "support") setConcede(quote); },
        // у ответа «за» признавать нечего — кнопку не показываем (QA 29.09)
        { can: () => typeSel.value !== "support" }),
      onValue: (id, phrase) => setValue(id, phrase),
      onSend: async () => { await doSend(ta.value.trim()); },
      // advice on the card already applies to the suggested type — publish
      onSwitch: async (type) => {
        typeSel.value = type;
        await doSend(ta.value.trim());
      },
      // черновик уже сказан в позиции — встать в неё (одна модель, Р-1 25.09)
      onSupport: async (pid) => {
        hint.style.display = "none";
        ta.value = "";
        try {
          await api("/api/opinion/stance", { method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ topic_root_id: root, position_id: pid }) });
          toast(__("ты в этой позиции — её экран: карта позиций"));
        } catch (e) { toast(__("не получилось: {0}", e.message)); }
      },
      // ответ назвал причину: публикуем его как обычно, затем связываем
      // проблему-причину (существующую или новую) со следствием — этим
      // корнем. Если публикация сорвалась, связывать нечего.
      onCause: async (choice) => {
        const text = ta.value.trim();
        let payload;
        if (choice.cause_id != null) {
          // схождение: довод публикуется ответом здесь, связь ссылается на него
          const node = await doSend(text);
          if (!node) return;
          payload = { cause_id: choice.cause_id, node_id: node.id };
        } else {
          // новая причина: одна запись — корень проблемы Б, ответа здесь нет
          if (!await confirmIrreversible()) return;
          payload = { title: choice.title, text };
        }
        try {
          const link = await api(`/api/problems/${root}/causes`, {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify(payload),
          });
          const ct = (link.cause && link.cause.title) || "";
          if (choice.cause_id == null) { ta.value = ""; draftDrop(parentId); }
          toast(link.existed ? __("такая связь уже есть — твой ответ под ней")
                             : __("связано: «{0}» → причина", ct));
          await loadTopics();          // новая проблема появляется в списке
          selectNode(root);            // у следствия теперь виден блок «причины»
        } catch (e) {
          toast((choice.cause_id != null ? __("ответ опубликован, но связать не вышло: ")
                                         : __("не вышло завести причину: ")) + e.message);
        }
      },
      // two glued contributions, approved by the author → two sibling nodes
      onSplit: async (parts) => {
        try {
          for (const p of parts) {
            await api("/api/argument", {
              method: "POST", headers: { "content-type": "application/json" },
              body: JSON.stringify({ text: p.text, connect_to: parentId, edge_type: p.type }),
            });
          }
          toast(__("добавлено {0} узла — PoI оценивается в фоне…", parts.length));
          ta.value = "";
          expanded.add(parentId);
          await fetchChildren(parentId);
          await loadTopics();
          selectNode(parentId);
        } catch (e) { toast(__("ошибка: {0}", e.message)); }
      },
    });
  };
  send.onclick = runReview;
  act.append(typeSel, send);
  syncConcede();
  card.appendChild(concedeOpt);
  card.appendChild(valueOpt);
  card.appendChild(act);
  // видно всегда, в отличие от подсказок: их выключают, и тогда о
  // неизменности текста узнать негде
  card.appendChild(irreversibleNote());
  card.appendChild(hint);
  return card;
}

// ---- new topic: a root node, opened straight from the header
// prefill — черновик, принесённый из другой формы: компаньон сказал «это тянет
// на отдельную проблему», и терять уже написанное на переходе нельзя.
// Открытые голосования по этому корню — строкой со входом. Голосование
// привязывается к ЛЮБОМУ корню, поэтому слово в заголовке зависит от вида.
async function votesForProblem(rootId, rootKind) {
  let list;
  try { list = await api("/api/decisions?status=open"); }
  catch (e) { return null; }
  const mine = (list || []).filter((d) => d.topic_root_id === rootId);
  if (!mine.length) return null;
  const card = el("div", "card");
  // целыми фразами: падеж «по проблеме / по обсуждению» в других языках другой
  const title = rootKind === "problem"
    ? (mine.length > 1 ? __("Голосования по этой проблеме") : __("Голосование по этой проблеме"))
    : (mine.length > 1 ? __("Голосования по этому обсуждению") : __("Голосование по этому обсуждению"));
  card.appendChild(el("div", "section-title", title));
  mine.forEach((d) => {
    const row = el("div");
    row.style.margin = "6px 0";
    const a = el("a", null, d.question);
    a.href = "/vote.html?id=" + d.id;
    row.appendChild(a);
    const meta = el("div", "muted");
    meta.style.fontSize = "12.5px";
    meta.textContent = __("голосов: {0} · вариантов: {1} — можно проголосовать или предложить свой вариант", d.voters ?? 0, d.options ?? 0);
    row.appendChild(meta);
    card.appendChild(row);
  });
  return card;
}

function newTopicForm(prefill) {
  selectedId = null;
  detailGen++;                  // панель теперь наша: запоздавший selectNode её не тронет
  renderTree();
  const d = $("#detail");
  d.innerHTML = "";
  const card = el("div", "card");
  card.appendChild(el("div", "section-title", __("Создать")));
  const titleIn = el("input");
  titleIn.type = "text";
  titleIn.placeholder = __("Проблема — заявленный вред, коротко");   // см. syncKind
  titleIn.style.width = "100%";
  titleIn.style.marginBottom = "8px";
  card.appendChild(titleIn);
  // подсказка дублей: по мере ввода заголовка показываем соседние проблемы —
  // ПРЕДЛОЖЕНИЕ, не гейт. Создать своё всё равно можно.
  const dupes = el("div", "dupes");
  card.appendChild(dupes);
  let dupT;
  const checkDupes = async () => {
    const q = titleIn.value.trim();
    if (q.length < 3) { dupes.innerHTML = ""; return; }
    let hits;
    try { hits = await api("/api/problems/suggest?title=" + encodeURIComponent(q)); }
    catch (_) { return; }
    dupes.innerHTML = "";
    if (!hits || !hits.length) return;
    dupes.appendChild(el("div", "section-title",
      kindSel.value === "problem" ? __("похожие проблемы уже есть — может, сюда?")
                                  : __("есть проблемы про то же — может, ответить внутри?")));
    for (const h of hits) {
      const row = el("div", "d");
      row.appendChild(el("span", "t", h.title || shortLabel(h.text, 60)));
      row.appendChild(el("span", "m", __("   · {0} узлов", (h.nodes || 0))));
      row.onclick = () => selectNode(h.id);
      dupes.appendChild(row);
    }
  };
  titleIn.addEventListener("input", () => { clearTimeout(dupT); dupT = setTimeout(checkDupes, 350); });
  const ta = el("textarea");
  ta.placeholder = __("Постановка: в чём вред, кого касается, каков масштаб…");
  if (prefill) ta.value = prefill;                                // см. syncKind

  // Новая проблема пишется дольше ответа — терять её при обновлении страницы
  // тем более нечего. Ключ "root": черновиков проблем одновременно один.
  const savedRoot = draftRead("root");
  // Вид применяется НЕ здесь: kindSel объявлен ниже, и обращение к нему до
  // объявления упало бы ReferenceError. Держим до syncKind().
  let savedKind = null;
  if (!prefill && savedRoot && (savedRoot.text || savedRoot.title)) {
    savedKind = savedRoot.kind || null;
    if (savedRoot.title) titleIn.value = savedRoot.title;
    if (savedRoot.text) ta.value = savedRoot.text;
    const bar = el("div", "muted");
    bar.style.fontSize = "12.5px";
    bar.append(__(`черновик проблемы восстановлен · {0} `, draftAge(savedRoot.ts)));
    const fresh = el("button", "mini", __("начать заново"));
    fresh.onclick = () => { draftDrop("root"); titleIn.value = ""; ta.value = ""; bar.remove(); };
    bar.appendChild(fresh);
    card.appendChild(bar);
  }
  // как и в форме ответа: один и тот же текст не разбирается дважды. У корня
  // к тексту добавлен вид: у проблемы рамка разбора другая, чем у остальных.
  let reviewedRoot = null;
  let reviewedKind = null;
  let rootTimer = null;
  const rememberRoot = () => {
    clearTimeout(rootTimer);
    rootTimer = setTimeout(
      () => draftWrite("root", { title: titleIn.value, text: ta.value,
                                 kind: kindSel.value }), 400);
  };
  ta.addEventListener("input", rememberRoot);
  titleIn.addEventListener("input", rememberRoot);

  // Черновик, принесённый с карты: там форма проблемы есть, а разбора и
  // компаньона нет, поэтому она отдаёт написанное сюда. Ключ снимается сразу
  // — второй раз тот же текст подставляться не должен.
  //
  // Рубрика применяется НЕ здесь: domSel/subSel объявлены ниже, и обращение к
  // ним отсюда уходило в TDZ — ReferenceError молча съедался catch'ем, и
  // принесённая с карты рубрика терялась КАЖДЫЙ раз. А по своей же логике
  // (см. ниже) проблема без рубрики не находится ни одним фильтром карты —
  // то есть переносом с карты человек ровно её и лишался.
  let carriedFacets = null;
  try {
    const carried = sessionStorage.getItem("noo_draft_problem");
    if (carried) {
      sessionStorage.removeItem("noo_draft_problem");
      const dr = JSON.parse(carried);
      if (dr.title) titleIn.value = dr.title;
      if (dr.text) ta.value = dr.text;
      carriedFacets = dr;
    }
  } catch (e) { /* черновик не пережил перенос — форма просто пустая */ }
  card.appendChild(ta);
  // Рубрика спрашивается ЗДЕСЬ, в единственной форме создания темы. Пока их
  // было две — на карте и тут, — эта не спрашивала ничего, и всё созданное
  // основным путём падало в «без рубрики» и не находилось ни одним фильтром.
  const rub = el("div");
  rub.style.margin = "10px 0 2px";
  const rubRow = el("div");
  rubRow.style.display = "flex";
  rubRow.style.gap = "8px";
  const domSel = el("select"), subSel = el("select");
  domSel.style.flex = subSel.style.flex = "1 1 0";
  domSel.appendChild(new Option(__("— направление —"), ""));
  rubRow.appendChild(domSel); rubRow.appendChild(subSel);
  rub.appendChild(rubRow);

  const geoIn = el("input");
  geoIn.type = "text";
  geoIn.placeholder = __("География — страна, регион или союз (необязательно)");
  geoIn.style.width = "100%"; geoIn.style.marginTop = "8px";
  const geoHits = el("div"); geoHits.className = "cmp-geo-hits";
  const geoChosen = el("div"); geoChosen.className = "cmp-chosen";
  const chosen = new Set();
  rub.appendChild(geoIn); rub.appendChild(geoHits); rub.appendChild(geoChosen);

  const tagsIn = el("input");
  tagsIn.type = "text";
  tagsIn.placeholder = __("Теги через запятую (необязательно)");
  tagsIn.style.width = "100%"; tagsIn.style.marginTop = "8px";
  rub.appendChild(tagsIn);
  card.appendChild(rub);

  let TAX = null;
  const geoAll = () => !TAX ? [] : [
    ...TAX.unions.map(u => u.name),
    ...TAX.geo_tree.map(c => c.name),
    ...TAX.geo_tree.flatMap(c => c.regions.map(r => r.name)),
    ...TAX.countries,
  ];
  function renderChosen() {
    geoChosen.innerHTML = [...chosen]
      .map(n => `<span class="cmp-chip" data-v="${escHtml(n)}">${escHtml(__(n))}<i>×</i></span>`).join("");
    geoChosen.querySelectorAll(".cmp-chip i").forEach(x => {
      x.onclick = () => { chosen.delete(x.parentElement.dataset.v); renderChosen(); };
    });
  }
  geoIn.addEventListener("input", () => {
    const q = geoIn.value.trim().toLowerCase();
    if (!q) { geoHits.innerHTML = ""; return; }
    const hits = [...new Set(geoAll())]
      .filter(n => (n + " " + __(n)).toLowerCase().includes(q) && !chosen.has(n)).slice(0, 8);
    geoHits.innerHTML = hits.map(n => `<span class="cmp-hit" data-v="${escHtml(n)}">${escHtml(__(n))}</span>`).join("");
    geoHits.querySelectorAll(".cmp-hit").forEach(x => {
      x.onclick = () => { chosen.add(x.dataset.v); geoIn.value = ""; geoHits.innerHTML = ""; renderChosen(); };
    });
  });
  function fillSubs() {
    const d = TAX && TAX.domains.find(x => x.id === domSel.value);
    subSel.innerHTML = "";
    subSel.appendChild(new Option(d ? __("— подветвь необязательна —") : "—", ""));
    (d ? d.subs : []).forEach(s => subSel.appendChild(new Option(__(s), s)));
    subSel.disabled = !d;
  }
  domSel.onchange = fillSubs;
  // Справочник тянем лениво и молча: без него форма всё равно работает, тема
  // просто уйдёт без рубрики — это хуже, но не повод не дать её создать.
  api("/api/taxonomy").then(t => {
    TAX = t;
    t.domains.forEach(d => domSel.appendChild(new Option(d.name, d.id)));
    fillSubs();
    // Рубрика принесённого черновика — только теперь: до загрузки справочника
    // в domSel нет ни одного варианта, и присваивание не удержалось бы.
    if (carriedFacets) {
      if (carriedFacets.domain) { domSel.value = carriedFacets.domain; fillSubs(); }
      if (carriedFacets.sub) subSel.value = carriedFacets.sub;
      for (const g of carriedFacets.geo || []) chosen.add(g);
      renderChosen();
      if (carriedFacets.tags && carriedFacets.tags.length)
        tagsIn.value = carriedFacets.tags.join(", ");
    }
  }).catch(() => { rub.style.display = "none"; });
  fillSubs();

  const act = el("div", "actions");
  // ВИД КОРНЯ. Вернулся 2026-09-09: убрать просили слово «тема», а ушла вместе
  // с ним и возможность завести наверху что-либо, кроме проблемы — человек с
  // вопросом на руках упирался в тупик. Слово «тема» не вернулось ни в одном
  // пункте: виды называются проблема / вопрос / предложение / тезис / разбор.
  //
  // Проблема остаётся первой и по умолчанию — она одна несёт состояние
  // (причины, масштаб, накопитель попыток). Остальные виды живут деревом
  // доводов и позициями; страницы состояния у них нет, и бейдж в дереве
  // честно называет вид, чтобы два сорта корней не выглядели одинаково.
  const kindSel = el("select");
  for (const [v, l] of [["problem", __("проблема")], ["question", __("вопрос")],
                        ["proposal", __("предложение")], ["argument", __("тезис")],
                        ["exploration", __("разбор")]])
    kindSel.appendChild(new Option(l, v));
  const send = el("button", "primary", __("опубликовать"));
  const PLACEHOLDER = {
    problem:     [__("Проблема — заявленный вред, коротко"),
                  __("Постановка: в чём вред, кого касается, каков масштаб…")],
    question:    [__("Вопрос — коротко, одним предложением"),
                  __("Что именно непонятно и почему это важно выяснить…")],
    proposal:    [__("Предложение — что сделать, коротко"),
                  __("Что предлагается, зачем и что должно измениться…")],
    argument:    [__("Тезис — утверждение, коротко"),
                  __("Утверждение и на чём оно держится…")],
    exploration: [__("Разбор — о чём он, коротко"),
                  __("Разбор: что известно, что спорно, что осталось открытым…")],
  };
  const syncKind = () => {
    const [t, b] = PLACEHOLDER[kindSel.value] || PLACEHOLDER.problem;
    titleIn.placeholder = t;
    ta.placeholder = b;
    // подсказка дублей ищет ПРОБЛЕМЫ, и её заголовок читается по-разному в
    // зависимости от вида — перерисовываем, если она уже на экране
    if (dupes.childNodes.length) checkDupes();
  };
  kindSel.onchange = () => { syncKind(); rememberRoot(); };
  const cancel = el("button", "mini", __("отмена"));
  cancel.onclick = () => { renderEmptyDetail(); };
  const hint = el("div");                       // карточка разбора компаньона
  hint.style.display = "none";

  const doCreate = async (text) => {
    const title = titleIn.value.trim();
    if (!title) { toast(__("укажи название")); titleIn.focus(); return; }
    if (!await confirmIrreversible()) return;
    send.disabled = true; send.textContent = __("создаю…");
    try {
      // no connect_to => a new root; the review has no topic to compare
      // against yet, so only the type/quality checks apply here
      const node = await api("/api/argument", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({
          text, kind: kindSel.value, title,
          domain: domSel.value || null,
          sub: subSel.value || null,
          geo: [...chosen],
          tags: tagsIn.value.split(",").map(s => s.trim()).filter(Boolean),
        }),
      });
      // Состояние (причины, масштаб, накопитель) есть ТОЛЬКО у проблемы —
      // звать заполнять его у вопроса или предложения означало бы обещать
      // страницу, которой там нет.
      const noun = KIND_RU[kindSel.value] || __("узел");
      toast(!domSel.value
        ? __("{0} создан(а), но без рубрики — в каталоге найдут только поиском", noun)
        : kindSel.value === "problem"
        ? __("проблема создана — заполни состояние ниже")
        : __("{0} создан(а) — PoI оценивается в фоне…", noun));
      draftDrop("root");                // создано — черновик не нужен
      ROOT.set(node.id, node.id);
      await loadTopics();
      MapView.reload();                 // карта должна увидеть проблему сразу
      selectNode(node.id);
    } catch (e) {
      toast(__("ошибка: {0}", e.message));
      send.disabled = false; send.textContent = __("опубликовать");
    }
  };

  const submit = async () => {
    const text = ta.value.trim();
    // Молчаливый return читался как «кнопка не работает»: название заполнено,
    // жмёшь — ничего. Пустой текст объясняем так же, как пустое название.
    if (!text) { toast(__("напиши постановку — одним-двумя абзацами")); ta.focus(); return; }
    if (!titleIn.value.trim()) { toast(__("укажи название")); titleIn.focus(); return; }
    if (!requireAuth()) return;
    // Проблему навигатор проверяет ОДНИМ тестом (заявлен ли вред и не стоит
    // ли такая уже на доске), остальные виды — как ответы, по форме текста.
    // Как и везде, это предложение, а не запрет: «отправить как есть» на
    // карточке остаётся.
    const isProblem = kindSel.value === "problem";
    send.disabled = true; send.textContent = __("ИИ читает черновик…");
    // Переключение вида МЕНЯЕТ рамку разбора у проблемы: тест на вред и
    // классификация по видам — разные вопросы. Поэтому «этот текст уже
    // разобран» помнит и вид, с которым разбирали.
    if (text === reviewedRoot && kindSel.value === reviewedKind) {
      hint.style.display = "none"; await doCreate(text); return;
    }
    const rev = await reviewDraft({ text, kind: kindSel.value });
    reviewedRoot = text; reviewedKind = kindSel.value;
    send.disabled = false; send.textContent = __("опубликовать");
    if (reviewUnavailable(rev)) { renderUnavailable(hint, () => doCreate(ta.value.trim())); return; }
    if (!reviewHasNotes(rev)) { hint.style.display = "none"; await doCreate(text); return; }
    renderReview(hint, rev, {
      root: null,
      // тест на вред — только у проблемы; у остальных видов обычная карточка
      // «похоже, тип не совпадает» с кнопкой переключения
      rootTest: isProblem,
      switchLabel: KIND_RU[rev.suggested_type],
      getText: () => ta.value.trim(),
      setText: (t) => { ta.value = t; reviewedRoot = t.trim(); draftWrite("root", { text: t }); },
      connectTo: null,
      onSend: async () => { await doCreate(ta.value.trim()); },
      // «отправить как «предложение»» — переключить вид и опубликовать: совет
      // о качестве на карточке уже относится к предложенному виду
      onSwitch: async (type) => {
        if (PLACEHOLDER[type]) { kindSel.value = type; syncKind(); }
        await doCreate(ta.value.trim());
      },
    });
  };
  send.onclick = submit;
  if (savedKind && PLACEHOLDER[savedKind]) kindSel.value = savedKind;
  syncKind();                      // плейсхолдеры под выбранный вид
  act.append(kindSel, send, cancel);
  card.appendChild(act);
  card.appendChild(irreversibleNote());
  // Второй путь, а не запасной выход: завести своё сверху можно любым видом,
  // но ответ ВНУТРИ уже стоящей проблемы почти всегда прочитают больше людей
  // — там есть, к чему относиться. Предложение, не гейт.
  //
  // И только когда таким проблемам есть чем быть. На пустом графе эта строка
  // отправляла на пустую карту: «найди проблему» — а их ноль. Ровно тот тупик,
  // из-за которого сегодня вернули выбор вида, только зайдённый с другой
  // стороны. Первому человеку показывать нечего — он и есть первый.
  if (TOPICS.some((t) => t.kind === "problem")) {
    const other = el("div", "muted");
    other.style.marginTop = "10px";
    other.style.fontSize = "12.5px";
    other.appendChild(document.createTextNode(
      __("Это про проблему, которая уже стоит? Ответ внутри неё прочитают скорее. ")));
    const toMap = el("a", "", __("Найти проблему в каталоге →"));
    toMap.href = "#";
    toMap.onclick = (e) => {
      e.preventDefault();
      showView("map");
      toast(__("выбери проблему и ответь внутри неё — вопросом, тезисом или предложением"));
    };
    other.appendChild(toMap);
    card.appendChild(other);
  }
  card.appendChild(hint);
  d.appendChild(card);
  ta.focus();
}

// ---- positions
async function loadPositions(root, target) {
  try {
    const data = await api(`/api/positions/${root}`);
    target.innerHTML = "";
    if (!data.positions.length) { renderNoPositions(root, target); return; }
    const byId = new Map(data.positions.map((p) => [p.id, p]));
    for (const p of data.positions) target.appendChild(positionCard(p, root, byId, data.links || []));
  } catch (e) { target.textContent = __("ошибка: {0}", e.message); }
}

// Позиций ещё нет. Раньше их собирал сам сервер при первом чтении — и платил
// за это общий ключ, кто бы страницу ни открыл, хоть не входя. Теперь это
// заказ: его делает вошедший и со своего гранта, как «развить», «оспорить» и
// «сделать вывод» рядом.
function renderNoPositions(root, target) {
  if (!ME) {
    target.appendChild(el("div", "muted",
      __("Позиции ещё не собраны. Их сводит ИИ по просьбе участника — войди, чтобы собрать.")));
    return;
  }
  target.appendChild(el("div", "muted", __("Позиции ещё не собраны.")));
  const act = el("div", "actions");
  const btn = el("button", "mini", __("собрать позиции"));
  btn.title = __("вызов ИИ — оплачивается из твоего гранта");
  btn.onclick = async () => {
    btn.disabled = true; btn.textContent = __("ИИ сводит доводы…");
    try {
      await api(`/api/positions/${root}/recompute`, { method: "POST" });
      await loadPositions(root, target);
      toast(__("позиции собраны"));
    } catch (e) {
      btn.disabled = false; btn.textContent = __("собрать позиции");
      toast(__("ошибка: {0}", e.message));
    }
  };
  act.appendChild(btn);
  target.appendChild(act);
  target.appendChild(el("div", "muted",
    __("Это вызов ИИ: он прочитает доводы и сведёт близкие в общие позиции. Списывается с твоего гранта.")));
}

function positionCard(p, root, byId, links) {
  const box = el("div"); box.style.borderTop = "1px solid var(--line)";
  box.style.padding = "10px 0";
  const head = el("div");
  // подпись позиции по-русски: латинское "support" в русском интерфейсе
  // читается как непереведённый техномусор
  const STANCE_RU = { support: __("за"), oppose: __("против"), mixed: __("смешанная"),
                      dissent: __("отдельная"), conclusion: __("вывод") };
  const st = p.stance || "mixed";
  head.append(el("span", "pill stance-" + st, STANCE_RU[st] || st), " ");
  head.appendChild(el("b", null, p.headline || __("(без заголовка)")));
  box.appendChild(head);
  if (p.composed) box.appendChild(el("div", "muted", p.composed));
  if (p.author) box.appendChild(el("div", "muted", __("✍ вывод подписал: {0}", p.author)));
  // Р-1 (Alex 25.09): «быть в позиции» — одна модель, как на карте позиций.
  // Сколько людей стоит в ней сейчас — из журнала; встать — на экране позиции.
  const where = el("div", "muted meta-poi");
  where.append(__(`в позиции: {0} · `, p.in_position ?? 0));
  const open = el("a", null, __("открыть позицию →"));
  open.href = `/position.html?id=${p.id}`;
  where.appendChild(open);
  box.appendChild(where);

  // inter-position links, both directions (oppose / conclusion)
  const LINK_OUT = { oppose: __("⚔ оспаривает: "), conclusion: __("✦ вывод из: ") };
  const LINK_IN = { oppose: __("⚔ оспорена: "), conclusion: __("→ есть вывод: ") };
  for (const l of links || []) {
    let label = null, other = null;
    if (l.from_position === p.id) { label = LINK_OUT[l.type]; other = byId.get(l.to_position); }
    else if (l.to_position === p.id) { label = LINK_IN[l.type]; other = byId.get(l.from_position); }
    if (!label || !other) continue;  // link to a position dropped by a re-cluster
    box.appendChild(el("div", "muted", label + "«" + (other.headline || __("позиция #{0}", other.id)) + "»"));
  }

  const act = el("div", "actions");
  const cont = el("button", "mini", __("развить"));
  cont.onclick = () => positionText(p.id, root, "continue", __("чем развить позицию?"));
  const opp = el("button", "mini", __("оспорить"));
  opp.onclick = () => positionText(p.id, root, "oppose", __("контр-довод:"));
  const q = el("button", "mini", __("вопрос"));
  q.onclick = () => positionText(p.id, root, "question", __("острый вопрос к позиции:"));
  act.append(cont, opp, q);
  const cbox = el("div"); cbox.style.display = "none";
  if (p.stance !== "conclusion") {
    // two steps (п.9): ИИ ПРЕДЛАГАЕТ вывод (ничего не пишет), автор правит и
    // подписывает — вывод входит в карту как ЕГО оценённый аргумент, не как
    // анонимный ИИ-текст
    const concl = el("button", "mini", __("сделать вывод"));
    concl.onclick = async () => {
      if (!requireAuth()) return;
      concl.disabled = true; concl.textContent = __("ИИ предлагает вывод…");
      let pre;
      try { pre = await api(`/api/positions/${p.id}/conclude`, { method: "POST" }); }
      catch (e) {
        toast(__("ошибка: {0}", e.message));
        concl.disabled = false; concl.textContent = __("сделать вывод");
        return;
      }
      concl.disabled = false; concl.textContent = __("предложить заново");
      renderConcludeDraft(cbox, p, root, pre);
    };
    act.append(concl);
  }
  box.appendChild(act);
  box.appendChild(cbox);

  if (p.planets && p.planets.length) {
    const pl = el("div", "muted"); pl.style.marginTop = "6px";
    pl.textContent = __("спутники: {0}", p.planets
      .map((x) => `${KIND_RU[x.kind] || x.kind}·PoI${x.poi ?? "—"}`).join(", "));
    box.appendChild(pl);
  }
  return box;
}

function renderConcludeDraft(box, p, root, pre) {
  box.style.display = ""; box.innerHTML = "";
  box.appendChild(el("div", "muted",
    __("ИИ предложил вывод — отредактируй и подпиши своим именем; он войдёт в карту как ТВОЙ оценённый аргумент, а не как анонимный ИИ-текст:")));
  const hl = el("input"); hl.type = "text";
  hl.value = pre.headline || ""; hl.placeholder = __("заголовок вывода");
  hl.style.width = "100%"; hl.style.margin = "6px 0";
  const ta = el("textarea"); ta.value = pre.composed || ""; ta.rows = 4;
  box.appendChild(hl); box.appendChild(ta);
  const act = el("div", "actions");
  const sign = el("button", "primary", __("подписать и опубликовать"));
  sign.onclick = async () => {
    const composed = ta.value.trim();
    if (!composed) { toast(__("вывод пустой")); return; }
    sign.disabled = true; sign.textContent = __("публикую…");
    try {
      await api(`/api/positions/${p.id}/conclude/confirm`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ headline: hl.value.trim(), composed }),
      });
      toast(__("вывод опубликован — PoI оценивается в фоне…"));
      selectNode(root);
    } catch (e) {
      toast(__("ошибка: {0}", e.message));
      sign.disabled = false; sign.textContent = __("подписать и опубликовать");
    }
  };
  act.appendChild(sign);
  box.appendChild(act);
}

async function positionVote(pid, root, stance) {
  if (!requireAuth()) return;
  try {
    await api(`/api/positions/${pid}/vote`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ stance }),
    });
    toast(__("голос учтён"));
    selectNode(root);
  } catch (e) { toast(__("ошибка: {0}", e.message)); }
}

async function positionText(pid, root, action, prompt_) {
  if (!requireAuth()) return;
  const text = prompt(prompt_);
  if (!text || !text.trim()) return;
  // navigator pre-check (suggestion, not a block) — skip for "continue",
  // which by definition builds on the position it belongs to
  if (action !== "continue") {
    const pre = await precheck(root, text.trim());
    if (pre.verdict !== "new" && pre.position_id !== pid) {
      const msg = __(`{0}»
{1}

Всё равно отправить?`, (pre.verdict === "covered"
        ? __("Это уже есть в обсуждении: «") : __("Похожая позиция уже есть: «"))
        + (pre.headline || ""), (pre.note || ""));
      if (!confirm(msg)) return;
    }
  }
  try {
    await api(`/api/positions/${pid}/${action}`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: text.trim() }),
    });
    toast(__("отправлено — PoI оценивается в фоне…"));
    if (KIDS.has(root)) await fetchChildren(root);
    selectNode(root);
  } catch (e) { toast(__("ошибка: {0}", e.message)); }
}

// ---- live updates: refresh only what is on screen (topics + expanded pages)
function listenEvents() {
  try {
    const es = new EventSource("/api/events");
    es.onmessage = (ev) => {
      let data = {};
      try { data = JSON.parse(ev.data); } catch (_) { /* ignore */ }
      // scoring finished for the node open in the detail panel → redraw it
      if (data.type === "node_scored" && data.node_id === selectedId) {
        selectNode(selectedId);
      }
      if (data.type === "node_score_failed") {
        toast(__("оценка узла #{0} не удалась", data.node_id));
      }
      if (data.type === "position_updated" && selectedId != null) {
        selectNode(selectedId); // re-render positions with the composed headline
      }
      // topic_poi_updated больше не перерисовывает панель: линза «PoI в теме»
      // убрана (2026-07-22), система не показывает постоянное «стояние»
      clearTimeout(listenEvents._t);
      listenEvents._t = setTimeout(() => refreshVisible(), 500);
    };
  } catch (e) { /* SSE optional */ }
}

// ---- boot
$("#refresh").onclick = () => refreshVisible();
$("#hintsBtn").onclick = () => toggleHints();
$("#newTopic").onclick = () => { showView("tree"); newTopicForm(); };

// ---- переключение видов. Одна страница: переход не рвёт живое соединение,
// не перелогинивает и не заводит вторую форму создания темы.
function showView(v) {
  const map = v === "map";
  $("#mapView").style.display = map ? "" : "none";
  $("#wrap").style.display = map ? "none" : "";
  $("#tagline").textContent = map ? __("каталог обсуждений") : __("дерево обсуждений");
  document.querySelectorAll("#viewSeg .seg-i").forEach(b =>
    b.classList.toggle("on", b.dataset.view === v));
  if (map) {
    MapView.open($("#mapView"), {
      workspace: WS_IDS,
      onOpenTopic: (id, topic) => { showView("tree"); openTopic(id, topic); },
      onToggleWorkspace: (id, want) => workspaceToggle(id, want),
    });
  }
  // Каталог — свой адрес; дерево возвращает адрес открытого узла, иначе после
  // «каталог → дерево» в строке оставалось ?view=map или чужой /n/.
  // Адрес узла из ссылки не трогаем: showView("tree") бежит раньше, чем узел
  // выбран, и затёрло бы адрес, по которому человек пришёл, — а при «назад»
  // (urlSync выключен) переписало бы адрес, который только что дал браузер.
  const keep = !map && selectedId == null && urlNodeId();
  if (!keep && urlSync) history.replaceState(null, "",
    map ? "/?view=map" : (selectedId != null ? nodeUrl(selectedId) : "/"));
}
document.querySelectorAll("#viewSeg .seg-i").forEach(b => {
  b.onclick = () => showView(b.dataset.view);
});

// Открыть тему из карты: раскрыть и выделить, без перезагрузки страницы.
// Если темы нет в подборке — она показывается как временная, а не добавляется
// молча: открыть и оставить у себя должны остаться разными действиями.
async function openTopic(id, topic) {
  if (ME && !WS_IDS.has(id)) {
    PREVIEW = topic
      ? { id, title: topic.title, text: topic.text || topic.title,
          kind: "argument", poi_score: null, reply_count: topic.nodes || 0,
          author: topic.author || null, author_color: null }
      : (await api(`/api/nodes/${id}`).catch(() => null));
    if (PREVIEW) PREVIEW.id = id;
    await loadTopics();
  }
  expanded.add(id);
  await fetchChildren(id).catch(() => {});
  selectNode(id);
  document.querySelector(`[data-id="${id}"]`)
    ?.scrollIntoView({ block: "center", behavior: "smooth" });
}
$("#loginBtn").onclick = () => openAuth();
$("#logoutBtn").onclick = () => doLogout();
$("#registerBtn").onclick = $("#registerMenuBtn").onclick = () => openAuth(null, "register");

// Приход с лендинга: ?login открывает вход, ?register — регистрацию. Без этого
// человек, уже нажавший «Войти» на noosphere.live, попадал на дерево и должен
// был нажать «Войти» второй раз — шаг, которого он не просил.
const AUTH_INTENT = (() => {
  const p = new URLSearchParams(location.search);
  return p.has("register") ? "register" : p.has("login") ? "login" : null;
})();
// Куда вернуть после входа (А6): карта позиций шлёт «/?login&next=/opinion.html?…».
// Только относительный путь этого же сайта — иначе ссылкой можно было бы увести
// человека на чужой адрес сразу после ввода пароля.
const AUTH_NEXT = (() => {
  const n = new URLSearchParams(location.search).get("next") || "";
  return /^\/(?!\/)[^\s\\]*$/.test(n) ? n : null;
})();
// Параметр убирается из адреса сразу, чтобы «назад» и обновление страницы не
// открывали форму снова у того, кто её закрыл. САМО открытие — в boot(), после
// loadMe(): здесь, на верхнем уровне, ME ещё null, и вошедшему показывали
// форму входа поверх его же дерева.
if (AUTH_INTENT) history.replaceState(null, "", location.pathname);

$("#doLogin").onclick = () => doAuth("/api/auth/login");
$("#doRegister").onclick = () => doAuth("/api/auth/register");
$("#toRegister").onclick = (e) => {
  e.preventDefault(); setAuthMode("register"); $("#authUser").focus();
};
$("#toLogin").onclick = (e) => {
  e.preventDefault(); setAuthMode("login"); $("#authUser").focus();
};
$("#authCancel").onclick = () => closeAuth();
$("#forgotLink").onclick = (e) => { e.preventDefault(); showForgot(true); };
$("#forgotBack").onclick = () => showForgot(false);
$("#doForgot").onclick = () => requestReset();
$("#forgotEmail").onkeydown = (e) => { if (e.key === "Enter") requestReset(); };
$("#authPass").addEventListener("keydown", (e) => {
  if (e.key !== "Enter") return;
  doAuth(AUTH_MODE === "register" ? "/api/auth/register" : "/api/auth/login");
});
(async function boot() {
  if (LOCKED) { openAuth(null, AUTH_INTENT); return; }
  try {
    updateHintsBtn();
    renderEmptyDetail();
    await loadMe();
    await loadTopics();
    listenEvents();
    trackHeaderHeight();
    loadPresence();                       // не ждём: шапка догрузится сама
    setInterval(loadPresence, 60000);     // «онлайн» с точностью до минуты
    // Гостю показываем карту: рабочего дерева у него нет, а карта честно
    // отвечает «вот что здесь есть» — это лучший первый экран.
    // Явная ссылка (/n/123, ?topic=, ?view=) сильнее умолчания и уже
    // отработала: гостя, пришедшего по ссылке на узел, каталог бы её и лишил.
    if (!ME && !location.search && !urlNodeId()) showView("map");
    // Форма — только гостю: у вошедшего сессия уже есть, и модалка поверх его
    // дерева читается как «тебя разлогинили».
    if (AUTH_INTENT && !ME) openAuth(null, AUTH_INTENT);
  } catch (e) {
    $("#tree").innerHTML = __("<div class=\"muted\" style=\"padding:10px\">не удалось загрузить: {0}<br>Обнови страницу через минуту.</div>", escHtml(e.message));
  }
})();
