/* global window, document */
// Same-origin and small (T-1109). Opens /r#<token>: reads the token from the URL fragment (never sent to a server), asks the public
// preview for the requester's first name and last initial and the amount, and writes them with textContent only (never as markup).
// Nothing is kept and no third party is called; the request omits credentials and the referrer, and sends only the safelisted Accept header so the browser makes a simple CORS request (no preflight). Any answer but 200 shows "no longer valid"
// for a 404 and leaves the generic text for anything else (a busy preview must not claim a good link is dead).
(function () {
  var root = document.getElementById('request-link');
  if (!root) return;
  var SYMBOL = { ILS: '₪', USD: '$' };
  var show = function (state) {
    var nodes = root.querySelectorAll('[data-rl]');
    for (var i = 0; i < nodes.length; i += 1) nodes[i].hidden = nodes[i].getAttribute('data-rl') !== state;
  };
  var money = function (a) {
    if (!a || typeof a.minor !== 'string' || !/^[0-9]{1,15}$/.test(a.minor)) return '';
    var digits = a.minor.length < 3 ? ('00' + a.minor).slice(-3) : a.minor;
    var whole = digits.slice(0, -2).replace(/^0+(?=\d)/, '').replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    return (SYMBOL[a.currency] || a.currency + ' ') + whole + '.' + digits.slice(-2);
  };
  var m = /^#([A-Za-z0-9_-]{43})$/.exec(window.location.hash);
  if (!m) return show('gone');
  var base = root.getAttribute('data-api') || '';
  fetch(base + '/p2p/request-links/' + m[1] + '/preview', { method: 'GET', credentials: 'omit', referrerPolicy: 'no-referrer', headers: { accept: 'application/json' } })
    .then(function (r) {
      if (r.status === 404) return show('gone');
      if (!r.ok) return undefined;
      return r.json().then(function (p) {
        var text = money(p && p.amount);
        if (!text) return undefined;
        var names = root.querySelectorAll('[data-rl-name]');
        for (var i = 0; i < names.length; i += 1) names[i].textContent = typeof p.requesterDisplayName === 'string' && p.requesterDisplayName ? p.requesterDisplayName : names[i].getAttribute('data-fallback') || '';
        var amounts = root.querySelectorAll('[data-rl-amount]');
        for (var j = 0; j < amounts.length; j += 1) amounts[j].textContent = text;
        return show('preview');
      });
    })
    .catch(function () {
      /* offline or blocked: the generic text stays */
    });
})();
