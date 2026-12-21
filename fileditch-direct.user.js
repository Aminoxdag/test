// ==UserScript==
// @name         Fileditch Direct Link Extractor
// @namespace    aminoxdag.test
// @version      1.0
// @description  Extracts the signed direct (alpha) link on Fileditch file pages: copy it or open in external player
// @match        https://fileditchvids.st/*
// @match        https://embedditch.st/*
// @run-at       document-idle
// @grant        none
// ==/UserScript==
(function () {
  'use strict';
  function findDirect() {
    var links = document.querySelectorAll('a[href]');
    for (var i = 0; i < links.length; i++) {
      var h = links[i].href || '';
      if (/^https:\/\/alpha\.[^/]+\/[A-Za-z0-9_-]+$/.test(h)) return h;
    }
    return null;
  }
  function show(url) {
    if (document.getElementById('fd-direct-bar')) return;
    var bar = document.createElement('div');
    bar.id = 'fd-direct-bar';
    bar.style.cssText = 'position:fixed;left:0;right:0;bottom:0;z-index:999999;background:#111;color:#fff;padding:12px;display:flex;gap:8px;flex-wrap:wrap;justify-content:center;font-family:sans-serif';
    function btn(label, fn) {
      var b = document.createElement('button');
      b.textContent = label;
      b.style.cssText = 'background:#f5c518;color:#000;border:0;border-radius:10px;padding:14px 18px;font-size:16px;font-weight:bold';
      b.onclick = fn;
      bar.appendChild(b);
      return b;
    }
    btn('نسخ الرابط المباشر', function () {
      var done = function () { bar.firstChild.textContent = 'تم النسخ ✓'; };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(url).then(done, function () { prompt('انسخ الرابط المباشر:', url); });
      } else { prompt('انسخ الرابط المباشر:', url); }
    });
    btn('فتح في مشغّل خارجي', function () {
      var u = new URL(url);
      location.href = 'intent://' + u.host + u.pathname +
        '#Intent;scheme=https;action=android.intent.action.VIEW;type=video/mp4;S.browser_fallback_url=' +
        encodeURIComponent(url) + ';end';
    });
    document.body.appendChild(bar);
  }
  var tries = 0;
  var t = setInterval(function () {
    var url = findDirect();
    if (url) { clearInterval(t); show(url); }
    if (++tries > 40) clearInterval(t);
  }, 500);
})();
