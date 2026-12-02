// Знак Noosphere: мини-сфера Вернадского (тёмная планета, корона, ободок, слой
// точек). Тот же рисунок, что brand.js на noosphere.live — менять вместе.
// Рисует во все canvas.brand-mark; data-still — стоит неподвижно.
(function () {
  var rm = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  var TAU = Math.PI * 2, G = [246,222,170], B = [120,172,255], S = 44, RES = 3;
  function ss(k) { k = Math.min(1, Math.max(0, k)); return k * k * (3 - 2 * k); }
  function run(canvas) {
    var still = rm || canvas.hasAttribute('data-still'); // граф: ни одной анимации
    canvas.width = canvas.height = S * RES;
    var ctx = canvas.getContext('2d'), P = [];
    function add(n, r0, r1) {
      for (var i = 0; i < n; i++) {
        var u = Math.random()*2 - 1, a = Math.random()*TAU, s = Math.sqrt(1 - u*u), r = r0 + (r1 - r0) * Math.random();
        P.push({ x: s*Math.cos(a)*r, y: u*r, z: s*Math.sin(a)*r, r: r });
      }
    }
    add(260, .5, .7); add(50, .7, .98);
    var cx = S / 2, cy = S / 2, R = S * .47, pr = R * .4;
    var sun = ctx.createRadialGradient(cx, cy, pr * .9, cx, cy, pr * 2);
    sun.addColorStop(0, 'rgba(255,240,210,.9)'); sun.addColorStop(.15, 'rgba(246,214,160,.5)'); sun.addColorStop(1, 'rgba(217,168,95,0)');
    var rim = ctx.createLinearGradient(cx - pr, 0, cx + pr, 0);
    rim.addColorStop(0, 'rgba(120,172,255,.95)'); rim.addColorStop(.5, 'rgba(255,250,235,.7)'); rim.addColorStop(1, 'rgba(246,222,170,.95)');
    function frame(now) {
      var ang = still ? 0 : now / 1000 * .12, co = Math.cos(ang), si = Math.sin(ang);
      ctx.setTransform(RES, 0, 0, RES, 0, 0); ctx.clearRect(0, 0, S, S);
      ctx.fillStyle = sun; ctx.beginPath(); ctx.arc(cx, cy, pr * 2, 0, TAU); ctx.fill();
      ctx.fillStyle = '#03050a'; ctx.beginPath(); ctx.arc(cx, cy, pr, 0, TAU); ctx.fill();
      ctx.strokeStyle = rim; ctx.lineWidth = .7; ctx.beginPath(); ctx.arc(cx, cy, pr, 0, TAU); ctx.stroke();
      for (var i = 0; i < P.length; i++) {
        var p = P[i], x = p.x*co - p.z*si, z = p.x*si + p.z*co, px = cx + x*R, py = cy + p.y*R;
        if (z < 0 && Math.hypot(px - cx, py - cy) < pr) continue;
        var k = ss((x / p.r) * .9 + .5), a = .45 + .5 * (z / p.r + 1) / 2;
        ctx.fillStyle = 'rgba(' + Math.round(G[0]+(B[0]-G[0])*k) + ',' + Math.round(G[1]+(B[1]-G[1])*k) + ',' + Math.round(G[2]+(B[2]-G[2])*k) + ',' + a + ')';
        ctx.fillRect(px - .4, py - .4, .8, .8);
      }
      if (!still) requestAnimationFrame(frame); // в скрытой вкладке браузер сам ставит на паузу
    }
    requestAnimationFrame(frame);
  }
  document.querySelectorAll('.brand-mark').forEach(run);
})();
