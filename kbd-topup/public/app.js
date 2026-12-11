/* KBD TopUp — shared helpers. ES5 only (old Android baseline).
 * No backticks, no optional chaining, no nullish coalescing,
 * no arrow functions, no const/let, no modern syntax. */
var TOPUP_TOKEN_KEY = 'topup_token';
var TOPUP_ADMIN_TOKEN_KEY = 'topup_admin_token';
var SITE_SETTINGS = null;

function getToken() {
  try { return localStorage.getItem(TOPUP_TOKEN_KEY) || ''; } catch (e) { return ''; }
}
function setToken(t) {
  try { if (t) { localStorage.setItem(TOPUP_TOKEN_KEY, t); } else { localStorage.removeItem(TOPUP_TOKEN_KEY); } } catch (e) {}
}
function getAdminToken() {
  try { return localStorage.getItem(TOPUP_ADMIN_TOKEN_KEY) || ''; } catch (e) { return ''; }
}
function setAdminToken(t) {
  try { if (t) { localStorage.setItem(TOPUP_ADMIN_TOKEN_KEY, t); } else { localStorage.removeItem(TOPUP_ADMIN_TOKEN_KEY); } } catch (e) {}
}

/* api(method, path, body, token) -> Promise resolving to parsed JSON.
 * Server errors come back as {success:false, msg:'...'} — callers show msg. */
function api(method, path, body, token) {
  var opts = { method: method, headers: { 'Content-Type': 'application/json' } };
  if (token) { opts.headers.Authorization = 'Bearer ' + token; }
  if (body !== undefined && body !== null) { opts.body = JSON.stringify(body); }
  return fetch(path, opts).then(function (r) {
    return r.json().then(function (d) { return d; }).catch(function () {
      return { success: false, msg: 'সার্ভার থেকে সাড়া পাওয়া যায়নি' };
    });
  }).catch(function () {
    return { success: false, msg: 'ইন্টারনেট সংযোগ পাওয়া যাচ্ছে না' };
  });
}
function apiUser(method, path, body) { return api(method, path, body, getToken()); }
function apiAdmin(method, path, body) { return api(method, path, body, getAdminToken()); }

function esc(s) {
  return String(s === undefined || s === null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function fmtTk(n) {
  var v = parseInt(n, 10);
  if (isNaN(v)) { v = 0; }
  var s = String(v < 0 ? -v : v);
  var out = '';
  while (s.length > 3) { out = ',' + s.slice(-3) + out; s = s.slice(0, -3); }
  out = s + out;
  return '৳' + (v < 0 ? '-' : '') + out;
}
function fmtPriceTk(n) {
  var v = parseInt(n, 10);
  if (isNaN(v)) { v = 0; }
  return v + ' TK';
}
function fmtCoins(n) {
  var v = parseInt(n, 10);
  if (isNaN(v)) { v = 0; }
  var s = String(v);
  var out = '';
  while (s.length > 3) { out = ',' + s.slice(-3) + out; s = s.slice(0, -3); }
  out = s + out;
  return out + ' কয়েন';
}
function fmtDate(iso) {
  if (!iso) { return ''; }
  var d = new Date(iso);
  if (isNaN(d.getTime())) { return String(iso).slice(0, 10); }
  var day = d.getDate();
  var mon = d.getMonth() + 1;
  var y = d.getFullYear();
  var hh = d.getHours();
  var mm = d.getMinutes();
  if (mm < 10) { mm = '0' + mm; }
  var ap = hh >= 12 ? 'PM' : 'AM';
  var h12 = hh % 12; if (h12 === 0) { h12 = 12; }
  return day + '/' + mon + '/' + y + ' ' + h12 + ':' + mm + ' ' + ap;
}
function statusBn(s) {
  if (s === 'pending') { return 'পেন্ডিং'; }
  if (s === 'approved') { return 'অ্যাপ্রুভড'; }
  if (s === 'completed') { return 'সম্পন্ন'; }
  if (s === 'rejected') { return 'বাতিল'; }
  return String(s || '');
}
function statusBadge(s) {
  var cls = 'pending';
  if (s === 'approved' || s === 'completed') { cls = 'approved'; }
  if (s === 'rejected') { cls = 'rejected'; }
  return '<span class="badge ' + cls + '">' + esc(statusBn(s)) + '</span>';
}
function packPrice(p) {
  if (p.price !== undefined && p.price !== null) { return parseInt(p.price, 10) || 0; }
  if (p.price_tk !== undefined && p.price_tk !== null) { return parseInt(p.price_tk, 10) || 0; }
  return 0;
}
function packCoins(p) {
  if (p.price_coins !== undefined && p.price_coins !== null) { return parseInt(p.price_coins, 10) || 0; }
  return 0;
}
function packCoinEarn(p) {
  if (p.coin_earn !== undefined && p.coin_earn !== null) { return parseInt(p.coin_earn, 10) || 0; }
  if (p.coin !== undefined && p.coin !== null) { return parseInt(p.coin, 10) || 0; }
  return 0;
}
function packStockText(p) {
  if (p.in_stock === false) { return 'STOCK OUT'; }
  return '5.0M pcs available';
}
function minPackPrice(p) {
  var packs = p.packs || [];
  var min = 0;
  var i;
  for (i = 0; i < packs.length; i++) {
    var pr = packPrice(packs[i]);
    if (pr > 0 && (min === 0 || pr < min)) { min = pr; }
  }
  return min;
}
/* Cheapest coin price across packs (coins-only products, e.g. FREE
 * DIAMOND TOPUP, have no Tk price — their card shows this instead). */
function minPackCoins(p) {
  var packs = p.packs || [];
  var min = 0;
  var i;
  for (i = 0; i < packs.length; i++) {
    var c = packCoins(packs[i]);
    if (c > 0 && (min === 0 || c < min)) { min = c; }
  }
  return min;
}
/* Card price line: Tk "থেকে X TK", else coin "থেকে X কয়েন", else the
 * coins-only label (never a blank price). */
function cardPriceHtml(p) {
  var min = minPackPrice(p);
  if (min > 0) { return '<div class="from"><small>থেকে</small> ' + fmtPriceTk(min) + '</div>'; }
  var mc = minPackCoins(p);
  if (mc > 0) { return '<div class="from"><small>থেকে</small> ' + fmtCoins(mc) + '</div>'; }
  return '<div class="from">কয়েন দিয়ে কিনুন</div>';
}
function queryParam(name) {
  var q = window.location.search || '';
  var parts = q.replace(/^\?/, '').split('&');
  var i, kv;
  for (i = 0; i < parts.length; i++) {
    kv = parts[i].split('=');
    if (decodeURIComponent(kv[0]) === name) { return decodeURIComponent(kv[1] || ''); }
  }
  return '';
}
/* Pretty-URL support: /category/9, /topup/69/slug, /about ... */
function pathSegment(n) {
  var parts = window.location.pathname.split('/');
  var out = [];
  var i;
  for (i = 0; i < parts.length; i++) { if (parts[i]) { out.push(decodeURIComponent(parts[i])); } }
  return out[n] || '';
}
function pageFromPath() {
  var seg = pathSegment(0);
  if (seg === 'about' || seg === 'terms' || seg === 'privacy' || seg === 'refund') { return seg; }
  if (seg === 'page' && pathSegment(1) === 'delete-account-policy') { return 'delete'; }
  return '';
}
/* Referral capture (live: ?ref= saved to localStorage, sent on
 * login/register via POST /api/updaterefrl). */
function captureRef() {
  var ref = queryParam('ref');
  if (!ref) { return; }
  try { localStorage.setItem('topup_ref', ref); } catch (e) {}
}
function getStoredRef() {
  try { return localStorage.getItem('topup_ref') || ''; } catch (e) { return ''; }
}
function postRefIfAny() {
  var ref = getStoredRef();
  if (!ref || !getToken()) { return; }
  apiUser('POST', '/api/updaterefrl', { ref: ref }).then(function () {
    try { localStorage.removeItem('topup_ref'); } catch (e) {}
  });
}
/* Levels / tiers (EXACT live thresholds): Bronze 2000, Silver 5000,
 * Gold 10000, Platinum 20000, Premium 50000. Below 2000 = no tier. */
function tierForSpend(spend) {
  spend = parseInt(spend, 10) || 0;
  if (spend >= 50000) { return 'Premium'; }
  if (spend >= 20000) { return 'Platinum'; }
  if (spend >= 10000) { return 'Gold'; }
  if (spend >= 5000) { return 'Silver'; }
  if (spend >= 2000) { return 'Bronze'; }
  return '';
}
/* PWA install prompt (live: pwa_popup_enabled "1"). */
var deferredInstallPrompt = null;
window.addEventListener('beforeinstallprompt', function (e) {
  e.preventDefault();
  deferredInstallPrompt = e;
  maybeShowInstallPopup();
});
function maybeShowInstallPopup() {
  if (!deferredInstallPrompt) { return; }
  if (document.getElementById('pwa-install-popup')) { return; }
  try { if (sessionStorage.getItem('pwa_popup_shown')) { return; } } catch (e) {}
  api('GET', '/api/settings').then(function (d) {
    var enabled = d && d.settings && String(d.settings.pwa_popup_enabled) === '1';
    if (!enabled || !deferredInstallPrompt) { return; }
    try { sessionStorage.setItem('pwa_popup_shown', '1'); } catch (e) {}
    var box = document.createElement('div');
    box.id = 'pwa-install-popup';
    box.className = 'pwa-popup';
    box.innerHTML = '<div class="pwa-popup-in"><img src="/images/icon-192.jpg" alt="KBD TopUp">'
      + '<div><b>KBD TopUp অ্যাপ ইনস্টল করুন</b><p>হোম স্ক্রিন থেকে দ্রুত টপ-আপ করুন।</p></div>'
      + '<button class="btn small" id="pwa-install-btn">ইনস্টল করুন</button>'
      + '<button class="btn small ghost" id="pwa-dismiss-btn">পরে</button></div>';
    document.body.appendChild(box);
    document.getElementById('pwa-install-btn').onclick = function () {
      var p = deferredInstallPrompt;
      deferredInstallPrompt = null;
      if (box.parentNode) { box.parentNode.removeChild(box); }
      if (p && p.prompt) { p.prompt(); }
    };
    document.getElementById('pwa-dismiss-btn').onclick = function () {
      if (box.parentNode) { box.parentNode.removeChild(box); }
    };
  });
}
function installApp() {
  if (deferredInstallPrompt && deferredInstallPrompt.prompt) {
    var p = deferredInstallPrompt;
    deferredInstallPrompt = null;
    p.prompt();
    return;
  }
  toast('ব্রাউজারের মেনু থেকে "Add to Home screen" চাপুন');
}
function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) { return; }
  try {
    navigator.serviceWorker.register('/sw.js').catch(function () {});
  } catch (e) {}
}
function showMsg(el, text, type) {
  if (!el) { return; }
  el.textContent = text;
  el.className = 'msg show ' + (type || 'info');
}
function hideMsg(el) { if (el) { el.className = 'msg'; el.textContent = ''; } }
function toast(msg) {
  var old = document.getElementById('toast-el');
  if (old) { old.parentNode.removeChild(old); }
  var d = document.createElement('div');
  d.id = 'toast-el';
  d.className = 'toast';
  d.textContent = msg;
  document.body.appendChild(d);
  setTimeout(function () { if (d.parentNode) { d.parentNode.removeChild(d); } }, 2500);
}

/* Product image: seed carries the exact path in product.image
 * (e.g. /images/42.jpeg, /images/72.webp). Fallback: /images/<id>.jpg */
function productImgSrc(p) {
  if (p.image) { return p.image; }
  return '/images/' + encodeURIComponent(p.id) + '.jpg';
}
function thumbHtml(product) {
  var letter = String(product.name || '?').charAt(0);
  var src = productImgSrc(product);
  return '<div class="thumb">'
    + '<img src="' + esc(src) + '" alt="' + esc(product.name) + '" loading="lazy" onerror="this.parentNode.className += \' noimg\';">'
    + '<div class="thumb-fallback">' + esc(letter) + '</div></div>';
}
function requireLogin(next) {
  if (!getToken()) {
    window.location.href = 'login.html?next=' + encodeURIComponent(next || 'account.html');
    return false;
  }
  return true;
}

/* ---------- header / footer / bottom nav (live layout) ---------- */
function renderHeader(activeCatId) {
  var host = document.getElementById('site-header');
  if (!host) { return; }
  var html = '<div class="container"><div class="header-in">';
  html += '<a class="brand" href="index.html"><img src="/images/logo.jpg" alt="KBD TopUp" onerror="this.style.display=\'none\';this.parentNode.innerHTML=\'<span class=&quot;brand-text&quot;>KBD <span>TopUp</span></span>\';"><span class="brand-text" style="display:none">KBD <span>TopUp</span></span></a>';
  html += '<nav class="desktop" id="desktop-nav"></nav>';
  html += '<div class="header-right">';
  html += '<div class="header-search"><input type="text" id="header-search" placeholder="পণ্য খুঁজুন..." autocomplete="off"><div class="search-sugg" id="header-sugg" style="display:none"></div></div>';
  html += '<label class="lang-pill"><span>ভাষা</span><select id="lang-select" aria-label="ভাষা"><option value="bn" selected>বাংলা</option><option value="en">English</option></select></label>';
  html += '<span id="header-auth"><a class="btn" href="login.html">লগইন</a></span>';
  html += '</div></div></div>';
  host.innerHTML = html;
  var searchInput = document.getElementById('header-search');
  var suggBox = document.getElementById('header-sugg');
  if (searchInput) {
    var suggTimer = null;
    searchInput.oninput = function () {
      var q = searchInput.value.replace(/^\s+|\s+$/g, '');
      if (suggTimer) { clearTimeout(suggTimer); }
      if (q.length < 2) { suggBox.style.display = 'none'; suggBox.innerHTML = ''; return; }
      suggTimer = setTimeout(function () {
        api('GET', '/api/search-suggestions?q=' + encodeURIComponent(q)).then(function (d) {
          var list = (d && d.products) || [];
          if (!list.length) { suggBox.style.display = 'none'; suggBox.innerHTML = ''; return; }
          var h = '';
          var i;
          for (i = 0; i < list.length && i < 6; i++) {
            h += '<a href="product.html?id=' + encodeURIComponent(list[i].id) + '">' + esc(list[i].name) + '</a>';
          }
          suggBox.innerHTML = h;
          suggBox.style.display = 'block';
        });
      }, 250);
    };
    searchInput.onkeydown = function (e) {
      if (e.keyCode === 13) { window.location.href = 'search.html?q=' + encodeURIComponent(searchInput.value); }
    };
    searchInput.onblur = function () {
      setTimeout(function () { suggBox.style.display = 'none'; }, 200);
    };
  }
  var sel = document.getElementById('lang-select');
  if (sel) {
    sel.onchange = function () {
      if (sel.value === 'en') { sel.value = 'bn'; toast('ইংরেজি ভাষা শীঘ্রই আসছে'); }
    };
  }
  api('GET', '/api/products').then(function (d) {
    var nav = document.getElementById('desktop-nav');
    if (!nav || !d || !d.categories) { return; }
    var cats = d.categories.slice(0, 5);
    var h = '';
    var i;
    for (i = 0; i < cats.length; i++) {
      h += '<a href="category.html?id=' + cats[i].id + '">' + esc(cats[i].name) + '</a>';
    }
    nav.innerHTML = h;
  });
  refreshHeaderAuth();
}
function refreshHeaderAuth() {
  var box = document.getElementById('header-auth');
  if (!box) { return; }
  var token = getToken();
  if (!token) {
    box.innerHTML = '<a class="btn" href="login.html">লগইন</a>';
    return;
  }
  apiUser('GET', '/api/me').then(function (d) {
    if (!d || d.success === false || !d.user) {
      setToken('');
      box.innerHTML = '<a class="btn" href="login.html">লগইন</a>';
      return;
    }
    var u = d.user;
    var letter = String(u.name || '?').charAt(0).toUpperCase();
    box.innerHTML = '<span class="avatar-circle">' + esc(letter) + '</span>'
      + '<span class="wallet-pill"><a href="account.html" style="color:inherit;display:inline-flex;align-items:center;gap:6px;text-decoration:none"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="1" y="4" width="22" height="16" rx="2"></rect><line x1="1" y1="10" x2="23" y2="10"></line></svg>' + fmtTk(u.wallet) + '</a>'
      + '<a class="wp-plus" href="addmoney.html" aria-label="অ্যাড মানি">+</a></span>';
  });
}
function renderFooter() {
  var host = document.getElementById('site-footer');
  if (!host) { return; }
  api('GET', '/api/settings').then(function (d) {
    var s = (d && d.settings) || {};
    SITE_SETTINGS = s;
    var wa = s.whatsapp || 'https://wa.me/8801817850826';
    var tg = s.telegram || 'https://t.me/crackffpanel';
    var msgr = s.messenger || 'https://t.me/khelobangladesh_live';
    var tgch = s.telegram_channel || 'https://t.me/khelobangladesh_live';
    var hours = s.support_hours || '8:00AM - 12:00PM';
    var html = '';
    html += '<div class="footer-video"><div class="container"><div class="fv-in">'
      + '<iframe src="https://www.youtube.com/embed/JeG9JSmOmDs" title="কিভাবে টপআপ করবেন" allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture" allowfullscreen loading="lazy"></iframe>'
      + '</div></div></div>';
    html += '<div class="container"><div class="support-head"><h2>যোগাযোগ ও সাপোর্ট</h2>';
    html += '<p>একটি চ্যানেল বেছে নিন — আমরা যত দ্রুত সম্ভব উত্তর দেব</p>';
    html += '<div class="support-btns">';
    html += '<a class="sb-wa" href="' + esc(wa) + '" target="_blank" rel="noopener">হোয়াটসঅ্যাপ</a>';
    html += '<a class="sb-msgr" href="' + esc(msgr) + '" target="_blank" rel="noopener">মেসেঞ্জার</a>';
    html += '<a class="sb-tg" href="' + esc(tg) + '" target="_blank" rel="noopener">টেলিগ্রাম</a>';
    html += '<a class="sb-tgc" href="' + esc(tgch) + '" target="_blank" rel="noopener">টেলিগ্রাম চ্যানেল</a>';
    html += '</div></div></div>';
    html += '<div class="container footer-shell"><div class="footer-grid"><div class="footer-main-grid">';
    html += '<div class="footer-panel"><div class="footer-title">Stay Connected</div>';
    html += '<p class="footer-copy">কোন সমস্যায় পড়লে হোয়াটসঅ্যাপ এ যোগাযোগ করবেন। তাহলে দ্রুত সমাধান পেয়ে যাবেন।</p>';
    html += '<div class="social-list">';
    html += '<a class="social-icon" href="https://t.me/khelobangladesh_live" target="_blank" rel="noopener" aria-label="Facebook">' + FOOT_SVG_FACEBOOK + '</a>';
    html += '<a class="social-icon" href="https://youtube.com/@khelobangladesh_live" target="_blank" rel="noopener" aria-label="YouTube">' + FOOT_SVG_YOUTUBE + '</a>';
    html += '<a class="social-icon" href="mailto:khelobangladeshtopup@gmail.com" target="_blank" rel="noopener" aria-label="Email">' + FOOT_SVG_MAIL + '</a>';
    html += '</div></div>';
    html += '<div class="footer-panel"><div class="footer-title">Our Mobile App</div>';
    html += '<p class="footer-copy">KBD TopUp অ্যাপটি হোম স্ক্রিনে ইনস্টল করুন — দ্রুত টপ-আপ, নোটিফিকেশন ও অফার।</p>';
    html += '<a class="app-badge play-badge" href="/" onclick="installApp(); return false;" aria-label="Get it on Google Play"><svg width="26" height="26" viewBox="0 0 24 24" aria-hidden="true"><path fill="#00D9FF" d="M3.6 2.3c-.3.3-.5.8-.5 1.4v16.6c0 .6.2 1.1.5 1.4l.1.1 9.3-9.3v-.2L3.7 2.2l-.1.1z"/><path fill="#FFCE00" d="M16.4 8.6 13 12l3.4 3.4 4.1-2.3c1.2-.7 1.2-2.4 0-3.1l-4.1-2.4z"/><path fill="#FF3A44" d="M16.4 15.4 13 12 3.6 21.7c.4.4 1 .5 1.7.1l11.1-6.4z"/><path fill="#00F076" d="M16.4 8.6 5.3 2.1c-.7-.4-1.3-.3-1.7.1L13 12l3.4-3.4z"/></svg><span><small>GET IT ON</small><b>Google Play</b></span></a>';
    html += '<div style="margin-top:10px"><button class="btn" type="button" onclick="installApp()">অ্যাপ ইনস্টল করুন</button></div>';
    html += '</div>';
    html += '<div class="footer-panel"><div class="footer-title">Support Center</div>';
    html += '<a class="footer-support" href="' + esc(wa) + '" target="_blank" rel="noopener"><div class="ficon">' + FAB_SVG_WHATSAPP + '</div><div class="fcopy"><p>' + esc(hours) + '</p><span class="number">হোয়াটসঅ্যাপ সাপোর্ট</span></div></a>';
    html += '<a class="footer-support" href="' + esc(tg) + '" target="_blank" rel="noopener"><div class="ficon">' + FAB_SVG_TELEGRAM + '</div><div class="fcopy"><p>' + esc(hours) + '</p><span class="number">টেলিগ্রামে সাপোর্ট</span></div></a>';
    html += '</div>';
    html += '</div>';
    html += '<div class="footer-panel"><div class="footer-title">গুরুত্বপূর্ণ লিংক</div>';
    html += '<ul class="footer-links">';
    html += '<li><a href="page.html?p=about">আমাদের সম্পর্কে</a></li>';
    html += '<li><a href="page.html?p=terms">শর্তাবলী</a></li>';
    html += '<li><a href="page.html?p=privacy">গোপনীয়তা নীতি</a></li>';
    html += '<li><a href="page.html?p=refund">রিফান্ড ও রিটার্ন নীতি</a></li>';
    html += '<li><a href="page.html?p=delete">অ্যাকাউন্ট ডিলিট নীতি</a></li>';
    html += '</ul></div>';
    html += '</div></div>';
    html += '<div class="footer-bottom"><div class="container"><p>© KBD TopUp 2026 | All Rights Reserved</p></div></div>';
    host.innerHTML = html;
  });
}
var BN_ITEMS = [
  { href: 'index.html', key: 'home', label: 'হোম', icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 21v-8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v8"></path><path d="M3 10a2 2 0 0 1 .709-1.528l7-5.999a2 2 0 0 1 2.582 0l7 5.999A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"></path></svg>' },
  { href: 'categories.html', key: 'categories', label: 'ক্যাটাগরি', icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1"></rect><rect x="14" y="3" width="7" height="7" rx="1"></rect><rect x="3" y="14" width="7" height="7" rx="1"></rect><rect x="14" y="14" width="7" height="7" rx="1"></rect></svg>' },
  { href: 'wishlist.html', key: 'wishlist', label: 'উইশলিস্ট', icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z"></path></svg>' },
  { href: 'cart.html', key: 'cart', label: 'কার্ট', center: true, icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="21" r="1"></circle><circle cx="19" cy="21" r="1"></circle><path d="M2.05 2.05h2l2.66 12.42a2 2 0 0 0 2 1.58h9.78a2 2 0 0 0 1.95-1.57l1.65-7.43H5.12"></path></svg>' },
  { href: 'account.html', key: 'profile', label: 'অ্যাকাউন্ট', icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2"></path><circle cx="12" cy="7" r="4"></circle></svg>' }
];
/* Bottom nav when logged in (old site, video): হোম / আমার অর্ডার /
 * অ্যাড মানি (centre +) / ওয়ালেট / প্রোফাইল. Guests keep BN_ITEMS. */
var BN_ITEMS_LOGGED = [
  { href: 'index.html', key: 'home', label: 'হোম', icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 21v-8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v8"></path><path d="M3 10a2 2 0 0 1 .709-1.528l7-5.999a2 2 0 0 1 2.582 0l7 5.999A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"></path></svg>' },
  { href: 'orders.html', key: 'orders', label: 'আমার অর্ডার', icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16.5 9.4L7.55 4.24"></path><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"></path><polyline points="3.27 6.96 12 12.01 20.73 6.96"></polyline><line x1="12" y1="22.08" x2="12" y2="12"></line></svg>' },
  { href: 'addmoney.html', key: 'addmoney', label: 'অ্যাড মানি', center: true, icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><line x1="12" y1="5" x2="12" y2="19"></line><line x1="5" y1="12" x2="19" y2="12"></line></svg>' },
  { href: 'account.html', key: 'wallet', label: 'ওয়ালেট', icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="1" y="4" width="22" height="16" rx="2"></rect><line x1="1" y1="10" x2="23" y2="10"></line></svg>' },
  { href: 'account.html', key: 'profile', label: 'প্রোফাইল', icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2"></path><circle cx="12" cy="7" r="4"></circle></svg>' }
];
function renderBottomNav(activeKey) {
  var host = document.getElementById('bottom-nav');
  if (!host) { return; }
  var items = getToken() ? BN_ITEMS_LOGGED : BN_ITEMS;
  var html = '<div class="bottom-nav-in">';
  var i;
  for (i = 0; i < items.length; i++) {
    var it = items[i];
    var act = (it.key === activeKey) ? ' active' : '';
    if (it.center) {
      html += '<div class="bn-center"><a href="' + it.href + '" class="' + act + '"><span class="bn-circle">' + it.icon + '</span><span>' + it.label + '</span></a></div>';
    } else {
      html += '<a class="bn-item' + act + '" href="' + it.href + '">' + it.icon + '<span>' + it.label + '</span></a>';
    }
  }
  html += '</div>';
  host.innerHTML = html;
}
/* Floating support FAB — old site "buttonizer" (video f_001/f_018/f_022, live
 * layout chunk module 33074 + its CSS): white 60px circle, dark-blue line
 * headphone icon (pulsing ring, wiggling icon); tap opens Messenger /
 * WhatsApp / Telegram brand-logo buttons that pop in step by step, and the
 * launcher becomes a dark-blue X. Links come from settings, same 3 services. */
var FAB_SVG_HEADPHONES = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 18v-6a9 9 0 0 1 18 0v6"></path><path d="M21 19a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3zM3 19a2 2 0 0 0 2 2h1a2 2 0 0 0 2-2v-3a2 2 0 0 0-2-2H3z"></path></svg>';
var FAB_SVG_X = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"></path></svg>';
var FAB_SVG_MESSENGER = '<svg viewBox="0 0 256 256" aria-hidden="true"><path fill="currentColor" d="M128 16C65.1 16 16 62.2 16 124.6c0 32.7 13.4 61.1 35.3 80.8V240l32.3-17.7c9.1 2.5 18.8 3.8 28.9 3.8 62.9 0 112-46.2 112-108.6S190.9 16 128 16Zm12.1 146.2-28.5-30.4-55.6 30.4 61.1-64.9 29.2 30.4 54.8-30.4-61 64.9Z"></path></svg>';
var FAB_SVG_WHATSAPP = '<svg viewBox="0 0 448 512" aria-hidden="true"><path fill="currentColor" d="M380.9 97.1C339 55.1 283.2 32 223.9 32c-122.4 0-222 99.6-222 222 0 39.1 10.2 77.3 29.6 111L0 480l117.7-30.9c32.4 17.7 68.9 27 106.1 27h.1c122.3 0 224.1-99.6 224.1-222 0-59.3-25.2-115-67.1-157zm-157 341.6c-33.2 0-65.7-8.9-94-25.7l-6.7-4-69.8 18.3L72 359.2l-4.4-7c-18.5-29.4-28.2-63.3-28.2-98.2 0-101.7 82.8-184.5 184.6-184.5 49.3 0 95.6 19.2 130.4 54.1 34.8 34.9 56.2 81.2 56.1 130.5 0 101.8-84.9 184.6-186.6 184.6zm101.2-138.2c-5.5-2.8-32.8-16.2-37.9-18-5.1-1.9-8.8-2.8-12.5 2.8-3.7 5.6-14.3 18-17.6 21.8-3.2 3.7-6.5 4.2-12 1.4-32.6-16.3-54-29.1-75.5-66-5.7-9.8 5.7-9.1 16.3-30.3 1.8-3.7.9-6.9-.5-9.7-1.4-2.8-12.5-30.1-17.1-41.2-4.5-10.8-9.1-9.3-12.5-9.5-3.2-.2-6.9-.2-10.6-.2-3.7 0-9.7 1.4-14.8 6.9-5.1 5.6-19.4 19-19.4 46.3 0 27.3 19.9 53.7 22.6 57.4 2.8 3.7 39.1 59.7 94.8 83.8 35.2 15.2 49 16.5 66.6 13.9 10.7-1.6 32.8-13.4 37.4-26.4 4.6-13 4.6-24.1 3.2-26.4-1.3-2.5-5-3.9-10.5-6.6z"></path></svg>';
var FAB_SVG_TELEGRAM = '<svg viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M16 8A8 8 0 1 1 0 8a8 8 0 0 1 16 0zM8.287 5.906c-.778.324-2.334.994-4.666 2.01-.378.15-.577.298-.595.442-.03.243.275.339.69.47l.175.055c.408.133.958.288 1.243.294.26.006.549-.1.868-.32 2.179-1.471 3.304-2.214 3.374-2.23.05-.012.12-.026.166.016.047.041.042.12.037.141-.03.129-1.227 1.241-1.846 1.817-.193.18-.33.307-.358.336a8.154 8.154 0 0 1-.188.186c-.38.366-.664.64.015 1.088.327.216.589.393.85.571.284.194.568.387.936.629.093.06.183.125.27.187.331.236.63.448.997.414.214-.02.435-.22.547-.82.265-1.417.786-4.486.906-5.751a1.426 1.426 0 0 0-.013-.315.337.337 0 0 0-.114-.217.526.526 0 0 0-.31-.093c-.3.005-.763.166-2.984 1.09z"></path></svg>';
/* Footer "Stay Connected" icons — the OLD site's own Lucide line SVGs (24x24,
 * stroke currentColor, white on dark), copied from its live footer. The old
 * list is exactly: Facebook glyph -> t.me/khelobangladesh_live, YouTube glyph
 * -> youtube.com/@khelobangladesh_live, Email glyph -> the contact email. */
var FOOT_SVG_FACEBOOK = '<svg viewBox="0 0 24 24" width="24" height="24" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 2h-3a5 5 0 0 0-5 5v3H7v4h3v8h4v-8h3l1-4h-4V7a1 1 0 0 1 1-1h3z"></path></svg>';
var FOOT_SVG_YOUTUBE = '<svg viewBox="0 0 24 24" width="24" height="24" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22.54 6.42a2.78 2.78 0 0 0-1.94-2C18.88 4 12 4 12 4s-6.88 0-8.6.46a2.78 2.78 0 0 0-1.94 2A29 29 0 0 0 1 11.75a29 29 0 0 0 .46 5.33A2.78 2.78 0 0 0 3.4 19c1.72.46 8.6.46 8.6.46s6.88 0 8.6-.46a2.78 2.78 0 0 0 1.94-2 29 29 0 0 0 .46-5.25 29 29 0 0 0-.46-5.33z"></path><polygon points="9.75 15.02 15.5 11.75 9.75 8.48 9.75 15.02"></polygon></svg>';
var FOOT_SVG_MAIL = '<svg viewBox="0 0 24 24" width="24" height="24" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 4h16c1.1 0 2 .9 2 2v12c1.1 0 2-.9 2-2V6c0-1.1-.9-2-2-2z"></path><polyline points="22,6 12,13 2,6"></polyline></svg>';
function renderSupportFab() {
  if (document.getElementById('support-fab')) { return; }
  api('GET', '/api/settings').then(function (d) {
    var s = (d && d.settings) || {};
    var wa = s.whatsapp || 'https://wa.me/8801817850826';
    var tg = s.telegram || 'https://t.me/crackffpanel';
    var msgr = s.messenger || 'https://t.me/khelobangladesh_live';
    var box = document.createElement('div');
    box.id = 'support-fab';
    box.className = 'buttonizer';
    box.innerHTML = '<div class="help-icon-stack">'
      + '<a class="help-icon-btn help-icon-messenger" href="' + esc(msgr) + '" target="_blank" rel="noopener noreferrer" aria-label="Messenger">' + FAB_SVG_MESSENGER + '</a>'
      + '<a class="help-icon-btn help-icon-whatsapp" href="' + esc(wa) + '" target="_blank" rel="noopener noreferrer" aria-label="WhatsApp">' + FAB_SVG_WHATSAPP + '</a>'
      + '<a class="help-icon-btn help-icon-telegram" href="' + esc(tg) + '" target="_blank" rel="noopener noreferrer" aria-label="Telegram">' + FAB_SVG_TELEGRAM + '</a>'
      + '</div>'
      + '<button class="help-launcher" id="fab-main-btn" type="button" aria-expanded="false" aria-label="সাহায্য লাগবে ?"><span class="help-launcher-icon open">' + FAB_SVG_HEADPHONES + '</span></button>';
    document.body.appendChild(box);
    var btn = document.getElementById('fab-main-btn');
    var icon = btn.getElementsByClassName('help-launcher-icon')[0];
    btn.onclick = function () {
      var open = btn.getAttribute('aria-expanded') === 'true';
      btn.setAttribute('aria-expanded', open ? 'false' : 'true');
      btn.setAttribute('aria-label', open ? 'সাহায্য লাগবে ?' : 'Close support menu');
      box.className = open ? 'buttonizer' : 'buttonizer open';
      icon.className = open ? 'help-launcher-icon open' : 'help-launcher-icon close';
      icon.innerHTML = open ? FAB_SVG_HEADPHONES : FAB_SVG_X;
      icon.style.animation = 'none';
      void icon.offsetWidth;
      icon.style.animation = '';
    };
    renderChatRow(s);
  });
}
/* Chat buttons under the homepage banner (old site, video f_001): WhatsApp /
 * Telegram / Messenger wide buttons with a white circle + brand logo. The host
 * <div class="chat-row" id="chat-row"> lives in index.html; filled from the
 * same settings the FAB uses, so Admin controls the links. */
function renderChatRow(s) {
  var host = document.getElementById('chat-row');
  if (!host) { return; }
  var wa = (s && s.whatsapp) || 'https://wa.me/8801817850826';
  var tg = (s && s.telegram) || 'https://t.me/crackffpanel';
  var msgr = (s && s.messenger) || 'https://t.me/khelobangladesh_live';
  host.innerHTML = '<a class="chat-btn chat-wa" href="' + esc(wa) + '" target="_blank" rel="noopener"><span class="cb-ico">' + FAB_SVG_WHATSAPP + '</span><span><small>চ্যাট</small><b>হোয়াটসঅ্যাপ</b></span></a>'
    + '<a class="chat-btn chat-tg" href="' + esc(tg) + '" target="_blank" rel="noopener"><span class="cb-ico">' + FAB_SVG_TELEGRAM + '</span><span><small>সাপোর্ট</small><b>টেলিগ্রাম</b></span></a>'
    + '<a class="chat-btn chat-ms" href="' + esc(msgr) + '" target="_blank" rel="noopener"><span class="cb-ico">' + FAB_SVG_MESSENGER + '</span><span><small>চ্যাট</small><b>মেসেঞ্জার</b></span></a>';
}
function initPage(bottomKey) {
  captureRef();
  registerServiceWorker();
  renderHeader();
  renderFooter();
  renderBottomNav(bottomKey || 'home');
  renderSupportFab();
}
/* Load the notice ticker from settings + notices. Host element id="ticker". */
function loadTicker() {
  var host = document.getElementById('ticker');
  if (!host) { return; }
  var texts = [];
  api('GET', '/api/settings').then(function (s) {
    if (s && s.settings && s.settings.notice) { texts.push(s.settings.notice); }
    return api('GET', '/api/notices');
  }).then(function (n) {
    if (n && n.notices) {
      var i;
      for (i = 0; i < n.notices.length && i < 5; i++) { texts.push(n.notices[i].text); }
    }
    if (!texts.length) { host.style.display = 'none'; return; }
    var one = esc(texts.join('  '));
    var half = '<span>' + one + '</span><span class="star" aria-hidden="true">✦</span>';
    host.innerHTML = '<div class="container"><div class="notice-in">'
      + '<span class="notice-label"><span class="dot">●</span> নোটিশ</span>'
      + '<div class="notice-mask"><div class="notice-marquee">' + half + half + '</div></div>'
      + '<a class="notice-more" href="notice.html">আরও দেখুন</a>'
      + '<button class="notice-close" type="button" onclick="document.getElementById(\'ticker\').style.display=\'none\';" aria-label="বন্ধ করুন">✕</button>'
      + '</div></div>';
  });
}
/* Leaderboard card (home preview). period: 'all' | 'monthly'. */
function loadLeaderboardCard(hostId, period, title, sub, linkHref) {
  var host = document.getElementById(hostId);
  if (!host) { return; }
  api('GET', '/api/leaderboard?period=' + period).then(function (d) {
    var users = (d && d.users) || [];
    var html = '<section class="lb-card"><div class="lb-head"><div><h3>' + esc(title) + '</h3><p>' + esc(sub) + '</p></div></div>';
    if (!users.length) {
      html += '<div class="empty" style="border:none">এখনো কেউ নেই — প্রথম টপার হোন!</div>';
    } else {
      html += '<div class="lb-body">';
      var i;
      for (i = 0; i < users.length && i < 8; i++) {
        var u = users[i];
        var letter = String(u.name || '?').charAt(0).toUpperCase();
        var tier = u.tier || tierForSpend(u.total);
        html += '<div class="lb-user"><div class="lb-avatar">' + esc(letter) + '<span class="rank-badge">' + (i + 1) + '</span></div>'
          + '<p class="lb-name">' + esc(u.name) + '</p>'
          + (tier ? '<p class="lb-tier">' + esc(tier) + '</p>' : '')
          + '<p class="lb-val">' + fmtTk(u.total) + '</p></div>';
      }
      html += '</div>';
    }
    html += '<a class="lb-link" href="' + linkHref + '">View Full Leaderboard ›</a></section>';
    host.innerHTML = html;
  });
}
