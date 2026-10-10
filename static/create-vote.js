// Вынесено из create-vote.html: CSP script-src 'self' не допускает встроенных скриптов.
const $ = (s) => document.querySelector(s);

async function api(path, body) {
  const r = await fetch(path, body === undefined ? {} : {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || r.status);
  return r.json();
}

function err(m) {
  const e = $("#err");
  e.textContent = m;
  e.classList.remove("hidden");
  window.scrollTo(0, 0);
  setTimeout(() => e.classList.add("hidden"), 7000);
}

// ---- Варианты (строки ввода) ----
function addOptionRow(value = "") {
  const row = document.createElement("div");
  row.className = "opt-row";
  const inp = document.createElement("input");
  inp.type = "text";
  inp.placeholder = __("Текст варианта");
  inp.value = value;
  const x = document.createElement("button");
  x.className = "opt-x";
  x.type = "button";
  x.textContent = "×";
  x.title = __("Убрать вариант");
  x.onclick = () => { row.remove(); ensureMinRows(); };
  row.append(inp, x);
  $("#options").append(row);
}
function ensureMinRows() {
  while ($("#options").children.length < 2) addOptionRow();
}
function optionLabels() {
  return [...document.querySelectorAll("#options input")]
    .map((i) => i.value.trim()).filter(Boolean);
}

// ---- Инициализация ----
async function boot() {
  addOptionRow(); addOptionRow();
  $("#add-opt").onclick = () => addOptionRow();
  $("#submit").onclick = submit;

  let me = null;
  try { me = await api("/api/auth/me"); } catch (_) {}
  if (me && me.name) {
    $("#user").textContent = me.name;
  } else {
    $("#auth-msg").classList.remove("hidden");
    $("#submit").disabled = true;
  }

  try {
    const topics = await api("/api/topics");
    const sel = $("#topic");
    sel.innerHTML = __("<option value=\"\">— выбери обсуждение —</option>");
    for (const t of topics) {
      const o = document.createElement("option");
      o.value = t.id;
      const name = (t.title && t.title.trim()) || (t.text || "").trim();
      o.textContent = name.length > 80 ? name.slice(0, 80) + "…" : name;
      sel.append(o);
    }
  } catch (e) {
    $("#topic").innerHTML = __("<option value=\"\">— не удалось загрузить список —</option>");
    err(__("Обсуждения не загрузились: " + "{0}", e.message));
  }
}

// ---- Создание: decision -> options -> open ----
async function submit() {
  const topicId = Number($("#topic").value);
  const question = $("#question").value.trim();
  const labels = optionLabels();

  if (!topicId) return err(__("Выбери обсуждение."));
  if (!question) return err(__("Впиши вопрос голосования."));
  if (labels.length < 2) return err(__("Нужно минимум два непустых варианта."));

  const btn = $("#submit");
  btn.disabled = true;
  const restore = btn.textContent;
  btn.textContent = __("Создаю…");

  try {
    const dec = await api("/api/decisions", { topic_root_id: topicId, question });
    for (const label of labels) {
      await api(`/api/decisions/${dec.id}/options`, { label, origin: "initial" });
    }
    await api(`/api/decisions/${dec.id}/open`, {}); // {} → POST (у /open нет тела, но метод POST)
    const view = await api(`/api/decisions/${dec.id}`);
    showResult(view);
    $("#form").classList.add("hidden");
  } catch (e) {
    err(__("Не получилось: " + "{0}", e.message));
    btn.disabled = false;
    btn.textContent = restore;
  }
}

function showResult(view) {
  const d = view.decision || {};
  const opts = view.options || [];
  const box = $("#result");
  box.classList.remove("hidden");
  box.innerHTML = __(`
    <div class="ok-title">✓ Голосование открыто</div>
    <div><b>{0}</b></div>
    <div class="tally">id <code>{1}</code> · статус {2} ·
      вариантов: {3}</div>
    <div class="note" style="margin-top:14px">
      Голосование открыто. Участники разбирают вопрос с ИИ и голосуют на
      <a href="/vote.html?id={4}">странице голосования</a>; результат виден
      по головам и по весу.
    </div>
    <a class="btn-ghost" href="/vote.html?id={5}" style="text-decoration:none">Перейти к голосованию →</a>
    <button class="btn-ghost" id="again">Создать ещё одно</button>`, escapeHtml(d.question || ""), +d.id, escapeHtml(d.status || "open"), opts.length, +d.id, +d.id);
  box.querySelector("#again").onclick = () => location.reload();
  window.scrollTo(0, 0);
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

boot();
