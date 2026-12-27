// Shows the right download first, and keeps the version, links and release date up to date with the store's own list.
(function () {
  var all = function (s) { return [].slice.call(document.querySelectorAll(s)); }, ua = navigator.userAgent;
  var kind = /OculusBrowser|Quest/i.test(ua) ? 'quest' : /Android/i.test(ua) ? 'android' : /Windows/i.test(ua) ? 'windows' : '';
  var get = document.getElementById('get'), when = document.getElementById('apexwhen');
  if (get && kind === 'windows') { get.insertBefore(get.children[1], get.children[0]); get.children[0].classList.remove('two'); get.children[1].classList.add('two'); }
  function date(t) { if (when && t && new Date(t) > Date.now()) when.textContent = 'Out ' + new Date(t).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' }); }
  if (when) date(when.dataset.opens);
  var ours = /^https:\/\/raw\.githubusercontent\.com\/OfficialMrVolta\/volta-store\/main\/app\/[\w.-]+$/;
  fetch('https://raw.githubusercontent.com/OfficialMrVolta/volta-store/main/catalog.json').then(function (r) { return r.ok ? r.json() : null; }).then(function (c) {
    if (!c || !c.store) return; var s = c.store, w = s.windows || {};
    all('[data-get]').forEach(function (a) { var u = a.dataset.get === 'windows' ? w.url : s.apk; if (ours.test(u)) a.href = u; });
    if (/^[\d.]+$/.test(s.version)) all('[data-version]').forEach(function (x) { x.textContent = s.version; });
    var g = (c.games || []).filter(function (x) { return x.id === 'apex-jungle'; })[0], box = document.getElementById('apex');
    if (box) { if (!g) box.remove(); else { when.textContent = g.status || ''; date(g.opens); } }
  }).catch(function () { /* the links in the page still work */ });
})();
