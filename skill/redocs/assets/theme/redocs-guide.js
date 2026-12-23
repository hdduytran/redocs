/* Guide layout: the role filter hides contents entries written for other roles. The choice is kept on this device. */
(function () {
  'use strict';
  var select = document.getElementById('rd-audience');
  if (!select) return;
  function apply() {
    var items = document.querySelectorAll('[data-rd-audiences]');
    for (var i = 0; i < items.length; i += 1) {
      var ids = items[i].getAttribute('data-rd-audiences').split(' ').filter(Boolean);
      // A page for everyone names no role; the page being read always stays in the contents.
      items[i].hidden = Boolean(select.value) && ids.length > 0 && ids.indexOf(select.value) < 0 && !items[i].querySelector('.is-active');
    }
    var chapters = document.querySelectorAll('.rd-nav__chapter, .rd-home__chapter');
    for (var j = 0; j < chapters.length; j += 1) chapters[j].hidden = !chapters[j].querySelector('li:not([hidden])');
  }
  try { select.value = localStorage.getItem('redocs-audience') || ''; } catch (e) { /* file:// may block storage */ }
  if (select.selectedIndex < 0) select.value = '';
  select.addEventListener('change', function () {
    try { localStorage.setItem('redocs-audience', select.value); } catch (e) { /* ignore */ }
    apply();
  });
  apply();
}());
