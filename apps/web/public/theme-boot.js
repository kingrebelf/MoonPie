/* Moon-Pie theme boot: stamps the saved theme on <html> before first paint. Classic script, no dependencies.
   Source: packages/ui/src/theme/theme-boot.js (apps copy it to their public folder; a test keeps them equal). */
(function () {
  var d = document.documentElement, s = d.style, c = {}, q = null, m, r, p, b, v, k, n;
  var id = /^[a-z0-9-]{1,32}$/, hex = /^#[0-9a-f]{6}$/i;
  try { c = JSON.parse(localStorage.getItem('moonpie.ui.theme')) || {}; } catch (e) { c = {}; }
  try { if (!c.mode) c.mode = localStorage.getItem('moonpie.theme'); } catch (e) {}
  try { q = new URLSearchParams(location.search); } catch (e) {}
  function ok(x) { return x === 'light' || x === 'dark' || x === 'system'; }
  m = q && q.get('theme');
  if (!ok(m)) m = ok(c.mode) ? c.mode : 'dark';
  r = m === 'system' ? (window.matchMedia && matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark') : m;
  p = typeof c.palette === 'string' ? c.palette : 'moonpie';
  b = c.boot || {};
  v = p.indexOf('custom:') === 0 && b.vars ? b.vars[r === 'dark' ? 0 : 1] : null;
  if (v) p = 'custom';
  k = q && q.get('palette');
  if (k && id.test(k)) { p = k; v = b = null; }
  d.setAttribute('data-theme', r);
  d.setAttribute('data-mode', m);
  d.setAttribute('data-palette', id.test(p) ? p : 'moonpie');
  function attr(name, value) { if (typeof value === 'string' && id.test(value)) d.setAttribute(name, value); }
  attr('data-mp-bg', c.background);
  attr('data-mp-circuit', c.circuit);
  attr('data-mp-density', c.density);
  attr('data-mp-radius', c.radius);
  if (c.motion === 'reduced') d.setAttribute('data-mp-motion', 'reduce');
  n = +c.fontScale;
  if (n >= 90 && n <= 120 && n !== 100) s.setProperty('--mp-font-scale', String(n / 100));
  if (v) for (k in v) if (/^--mp-[a-z0-9-]+$/.test(k) && typeof v[k] === 'string' && v[k].length < 240 && !/[;{}<>\\]|url\(/i.test(v[k])) s.setProperty(k, v[k]);
  k = b && b.bg && b.bg[r === 'dark' ? 0 : 1];
  if (typeof k === 'string' && hex.test(k)) {
    s.backgroundColor = k;
    n = document.querySelector('meta[name="theme-color"]');
    if (n) n.setAttribute('content', k);
  } else if (r === 'light') {
    n = document.querySelector('meta[name="theme-color"]');
    if (n && p === 'moonpie') n.setAttribute('content', '#f7efe0');
  }
})();
