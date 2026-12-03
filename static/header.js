/* Общая шапка внутренних страниц (вид — header.css). В HTML страницы лежат логотип
 * и название, остальное дописывается здесь: виды слева, язык, вход и меню справа.
 * На главной разметка своя — оттуда нужно только закрывание меню. */
(function () {
  const $ = (id) => document.getElementById(id);
  const header = document.querySelector("header");
  if (!header) return;

  if (!$("hdrMenu")) {
    header.querySelector(".home").insertAdjacentHTML("afterend", `
      <span class="seg" id="viewSeg">
        <a class="seg-i" href="/">${__("дерево")}</a>
        <a class="seg-i" href="/?view=map" data-section="catalog">${__("каталог")}</a>
      </span>`);
    header.insertAdjacentHTML("beforeend", `
      <span class="spacer"></span>
      <span id="poiBadge" class="muted"></span>
      <span id="pointsBadge" class="muted" data-section="points" style="display:none"></span>
      <span id="lang-switch"></span>
      <a id="user" href="/profile.html"></a>
      <a id="loginBtn" class="hdr-link" href="/?login">${__("Войти")}</a>
      <a id="registerBtn" href="/?register">${__("Регистрация")}</a>
      <details id="hdrMenu">
        <summary aria-label="${__("Меню")}" title="${__("Меню")}"><span></span><span></span><span></span></summary>
        <div class="hdr-pop">
          <a id="registerMenuBtn" href="/?register">${__("Регистрация")}</a>
          <a href="/profile.html" data-section="profile">${__("Кабинет")}</a>
          <a href="/graph.html">${__("Граф")}</a>
          <a href="/values.html" data-section="values">${__("Ценности")}</a>
          <a href="/dialogue.html" data-section="trainer">${__("Тренажёр")}</a>
          <a href="/vote.html" data-section="votes">${__("Голосования")}</a>
          <hr>
          <button id="logoutBtn" type="button" style="display:none">${__("Выйти")}</button>
        </div>
      </details>`);

    // после входа человек возвращается туда, где читал; адрес считается при
    // нажатии — страницы меняют его на ходу (#сведение, ?node=)
    for (const [id, what] of [["loginBtn", "login"], ["registerBtn", "register"], ["registerMenuBtn", "register"]])
      $(id).addEventListener("click", (e) => {
        e.currentTarget.href = "/?" + what + "&next=" +
          encodeURIComponent(location.pathname + location.search + location.hash);
      });
    $("logoutBtn").onclick = async () => {
      await fetch("/api/auth/logout", { method: "POST" }).catch(() => {});
      location.reload();
    };
    fetch("/api/auth/me").then((r) => (r.ok ? r.json() : null)).catch(() => null).then((me) => {
      if (!me || !me.username) return;
      document.body.classList.add("authed");
      $("user").textContent = me.name || me.username;
      $("user").title = "@" + me.username;
      $("loginBtn").style.display = $("registerBtn").style.display = "none";
      $("logoutBtn").style.display = "";
    });
  }

  // меню закрывается выбором пункта, щелчком мимо и Esc
  const menu = $("hdrMenu");
  document.addEventListener("click", (e) => {
    if (menu.open && (!menu.contains(e.target) || e.target.closest(".hdr-pop a, .hdr-pop button"))) menu.open = false;
  });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") menu.open = false; });
})();
