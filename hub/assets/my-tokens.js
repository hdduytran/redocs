// "My tokens" page: create and revoke personal read tokens through /api/tokens.
// Requests carry the x-redocs-hub header the hub requires for cookie-authenticated changes.
(function () {
  'use strict';
  var headers = { 'content-type': 'application/json', 'x-redocs-hub': '1' };
  var output = document.getElementById('token-output');

  function show(text) {
    output.textContent = text;
  }

  var form = document.getElementById('new-token');
  if (form) {
    form.addEventListener('submit', function (event) {
      event.preventDefault();
      var body = { label: form.elements.label.value, days: Number(form.elements.days.value) };
      fetch('/api/tokens', { method: 'POST', headers: headers, credentials: 'same-origin', body: JSON.stringify(body) })
        .then(function (r) { return r.json().then(function (data) { return { ok: r.ok, data: data }; }); })
        .then(function (result) {
          if (!result.ok) return show('Could not create the token: ' + result.data.error);
          show('New token (copy it now, it is not shown again): ' + result.data.token);
        })
        .catch(function (error) { show('Could not create the token: ' + error.message); });
    });
  }

  document.addEventListener('click', function (event) {
    var id = event.target && event.target.getAttribute && event.target.getAttribute('data-revoke');
    if (!id) return;
    fetch('/api/tokens/' + encodeURIComponent(id), { method: 'DELETE', headers: { 'x-redocs-hub': '1' }, credentials: 'same-origin' })
      .then(function (r) {
        if (r.status === 204) location.reload();
        else show('Could not revoke the token (' + r.status + ').');
      })
      .catch(function (error) { show('Could not revoke the token: ' + error.message); });
  });
})();
