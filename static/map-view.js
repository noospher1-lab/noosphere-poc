// Каталог обсуждений как ВИД внутри основного приложения (index.html), а не
// отдельная страница: поиск, фильтры по направлениям, странам и тегам,
// сортировка.
//
// Раньше здесь был второй режим — «пейзаж» (цветные пятна направлений с
// кружками тем на холсте). Убран 15.09 (vault: decisions/2026-09-15-catalog-only):
// при двух обсуждениях он показывал пустые пятна, держался на свечениях и
// приближении — ровно то, что Alex убрал из графа как нечитаемое, — а его
// работу уже делают другие экраны: стрелки «порождает» есть на карте проблем в
// графе, найти тему быстрее здесь. Единственное, что стоило сохранить — где
// обсуждений нет совсем, — осталось нулями у направлений в фильтрах.
//
// Данные грузятся ЛЕНИВО, при первом открытии вида: 196 стран и список тем не
// нужны тому, кто зашёл почитать одну ветку.

const MapView = (() => {
  // Считаем ОБСУЖДЕНИЯ, а не проблемы: запрос (db.map_topics) фильтра по виду не
  // имеет и отдаёт любой корень — вопрос, предложение, тезис, разбор.
  // Склонение обязательно, иначе выйдет «4 обсуждений».
  const plural = (n) => __n(n, "{0} обсуждение", "{0} обсуждения", "{0} обсуждений");
  let host = null, loaded = false, facets = null, hooks = {};
  let WS = new Set();                       // что уже в рабочем дереве

  function shell() {
    host.innerHTML = __(`
      <div class="mv-bar">
        <span class="btn mv-fx">☰ фильтры<span class="badge mv-fxn" style="display:none"></span></span>
        <input type="search" class="mv-q" placeholder="Поиск по обсуждениям, тегам и странам…" />
        <select class="mv-sort">
          <option value="nodes">сначала активные</option>
          <option value="people">больше участников</option>
          <option value="poi">выше PoI текста</option>
          <option value="title">по алфавиту</option>
        </select>
        <span class="mv-hits"></span>
      </div>
      <div class="mv-stage">
        <aside class="drawer mv-drawer">
          <div class="drawer-head"><b>Фильтры</b><span class="drawer-close">×</span></div>
          <div class="mv-facets"></div>
        </aside>
        <div class="mv-rows"></div>
      </div>`);

    const $ = s => host.querySelector(s);
    $(".mv-fx").onclick = () => $(".mv-drawer").classList.toggle("open");
    $(".drawer-close").onclick = () => $(".mv-drawer").classList.remove("open");
    $(".mv-q").addEventListener("input", e => {
      setQuery(e.target.value); facets && facets.render(); refresh();
    });
    $(".mv-sort").addEventListener("change", refresh);
  }

  // Подсветка — escHighlight из safe.js: режет сырой текст и экранирует куски.
  const hl = (text) => escHighlight(text, QUERY);

  function renderRows() {
    const box = host.querySelector(".mv-rows");
    const sortBy = host.querySelector(".mv-sort").value;
    const out = MAP_TOPICS.filter(t => matchTopic(t));
    out.sort((a, b) => sortBy === "title"
      ? a.title.localeCompare(b.title, "ru") : b[sortBy] - a[sortBy]);

    if (!MAP_TOPICS.length) {
      // Ни проблем, ни вопросов, ни чего-либо ещё: каталог отдаёт любые корни.
      box.innerHTML = __(`<div class="mv-none">Здесь пока пусто — ни одного обсуждения. Заведи первое кнопкой «+ Создать» сверху.</div>`);
      return;
    }
    if (!out.length) {
      box.innerHTML = __(`<div class="mv-none">Ничего не нашлось. Сними часть фильтров — или заведи своё кнопкой «+ Создать».</div>`);
      return;
    }
    box.innerHTML = out.map(t => {
      const d = DOM_BY_ID[t.domain];
      const meta = [
        ...t.geo.slice(0, 4).map(g => `<span class="mv-tag">📍 ${escHtml(__(g))}</span>`),
        ...t.tags.map(x => `<span class="mv-tag">#${escHtml(x)}</span>`),
      ].join("");
      // «+ в дерево» — отдельное действие от «открыть». Если бы открытие само
      // добавляло, подборка забилась бы всем, во что человек заглянул.
      const inWs = WS.has(t.id);
      const btn = hooks.onToggleWorkspace && t.id > 0
        ? `<span class="mv-ws${inWs ? " on" : ""}" data-ws="${+t.id}"
             title="${inWs ? __("Убрать из рабочего дерева") : __("Добавить в рабочее дерево")}"
           >${inWs ? __("✓ в дереве") : __("+ в дерево")}</span>`
        : "";
      return __(`<div class="mv-card" data-id="{0}">
        <div class="mv-top">
          <span class="mv-dot" style="background:{1}"></span>
          <span class="mv-dom" style="color:{2}">{3}</span>
          {4}
          {5}
          {6}
        </div>
        <div class="mv-title">{7}</div>
        {8}
        <div class="mv-bot">{9}
          <span class="mv-stats"><b>{10}</b> узлов · <b>{11}</b> уч.{12}</span>
        </div>
      </div>`, +t.id, escHtml(d.color), escHtml(d.color), escHtml(d.name), t.sub ? `<span class="mv-sub">· ${escHtml(__(t.sub))}</span>` : "", t.unsorted ? __(`<span class="mv-warn">без рубрики</span>`) : "", btn, hl(t.title), (t.causes.length || t.effects.length) ? `<div class="mv-links">${[
          ...t.causes.map(c => __(`<span class="mv-link up" data-go="{0}">↑ причина: {1}</span>`, +c.id, escHtml(c.title))),
          ...t.effects.map(c => __(`<span class="mv-link" data-go="{0}">↓ порождает: {1}</span>`, +c.id, escHtml(c.title))),
        ].join("")}</div>` : "", meta, +t.nodes, +t.people, t.poi ? ` · PoI <b>${+t.poi}</b>` : "");
    }).join("");
    box.querySelectorAll(".mv-card").forEach(c => {
      const id = +c.dataset.id;
      c.onclick = () => hooks.onOpenTopic &&
        hooks.onOpenTopic(id, MAP_TOPICS.find(t => t.id === id));
    });
    box.querySelectorAll("[data-go]").forEach(el => {
      el.onclick = (e) => {
        e.stopPropagation();               // ссылка ведёт к той проблеме, не к этой
        const id = +el.dataset.go;
        hooks.onOpenTopic && hooks.onOpenTopic(id, MAP_TOPICS.find(t => t.id === id));
      };
    });
    box.querySelectorAll("[data-ws]").forEach(el => {
      el.onclick = (e) => {
        e.stopPropagation();               // «+» не должен открывать тему
        const id = +el.dataset.ws;
        hooks.onToggleWorkspace(id, !WS.has(id));
      };
    });
  }

  function refresh() {
    const n = MAP_TOPICS.filter(t => matchTopic(t)).length;
    const filtered = QUERY || selectionCount();
    host.querySelector(".mv-hits").textContent =
      filtered ? __(`{0} из {1}`, n, MAP_TOPICS.length) : plural(MAP_TOPICS.length);
    const badge = host.querySelector(".mv-fxn"), c = selectionCount();
    badge.style.display = c ? "" : "none";
    badge.textContent = c;
    renderRows();
  }

  // ------------------------------------------------------------ публичное
  async function open(el, h) {
    host = el; hooks = h || {};
    if (hooks.workspace) WS = hooks.workspace;
    host.style.display = "";
    if (!loaded) {
      host.innerHTML = __(`<div class="mv-none">загружаю каталог…</div>`);
      try { await loadMapData(); }
      catch (e) {
        host.innerHTML = __(`<div class="mv-none">каталог не загрузился: {0}</div>`, escHtml(e.message));
        return;
      }
      shell();
      facets = buildFacets(host.querySelector(".mv-facets"), refresh);
      loaded = true;
    }
    refresh();
  }

  // Пересобрать после создания темы: она должна появиться в каталоге сразу,
  // иначе человек решит, что тема не создалась, и напишет её второй раз.
  async function reload() {
    if (!loaded) return;
    await loadMapData();
    facets && facets.render();
    refresh();
  }

  // Дерево — источник правды о подборке; каталог только перерисовывает кнопки.
  function syncWorkspace(ids) {
    WS = ids || new Set();
    if (loaded) renderRows();
  }

  return { open, reload, syncWorkspace,
           // название по id — чтобы сообщение о действии называло проблему,
           // а не говорило безлично «добавлено»
           titleOf: (id) => (MAP_TOPICS.find(t => t.id === id) || {}).title || null,
           close: () => { if (host) host.style.display = "none"; } };
})();
