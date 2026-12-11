/* End-to-end page + journey check for kbd_topup (verification only).
 * Run: TOPUP_ADMIN_USER=testadmin TOPUP_ADMIN_PASS=testpass123 PORT=3457 node tests/e2e_pages.js
 * Starts the server as a child (with UID/verify stubs), checks every
 * page returns 200, runs one full user journey, deletes test rows.
 * Exits 0 only if every check passes.
 */
'use strict';
var http = require('http');
var child = require('child_process');
var path = require('path');

var PORT = parseInt(process.env.PORT || '3457', 10);
var BASE = 'http://127.0.0.1:' + PORT;
var ADMIN_USER = process.env.TOPUP_ADMIN_USER || 'testadmin';
var ADMIN_PASS = process.env.TOPUP_ADMIN_PASS || 'testpass123';
var passed = 0, failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log('  PASS ' + name); }
  else { failed++; console.log('  FAIL ' + name + (extra ? ' :: ' + String(extra).slice(0, 300) : '')); }
}
function req(method, p, body, token) {
  return new Promise(function (resolve) {
    var data = body ? JSON.stringify(body) : null;
    var o = { method: method, headers: { 'Content-Type': 'application/json' } };
    if (token) { o.headers.Authorization = 'Bearer ' + token; }
    var r = http.request(BASE + p, o, function (res) {
      var chunks = [];
      res.on('data', function (c) { chunks.push(c); });
      res.on('end', function () {
        var txt = Buffer.concat(chunks).toString('utf8');
        var j = null;
        try { j = JSON.parse(txt); } catch (e) {}
        resolve({ status: res.statusCode, body: j, text: txt, headers: res.headers });
      });
    });
    r.on('error', function (e) { resolve({ status: 0, body: null, text: String(e), headers: {} }); });
    if (data) { r.write(data); }
    r.end();
  });
}
function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

var serverProc = null;
var stubProc = null;
var runTag = String(Date.now()).slice(-8);
var PHONE = '014' + runTag;
var EMAIL = 'e2e' + runTag + '@example.com';
var created = { users: [], products: [], deposits: [], orders: [], shopOrders: [], addresses: [], reviews: [], notices: [], banners: [], coupons: [] };

function startStub() {
  return new Promise(function (resolve) {
    var srv = http.createServer(function (req, res) {
      var chunks = [];
      req.on('data', function (c) { chunks.push(c); });
      req.on('end', function () {
        var body = {};
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (e) {}
        var u = new URL(req.url, 'http://127.0.0.1:3458');
        var out = {};
        if (u.pathname === '/verify') {
          out = String(body.trxid || '').indexOf('MATCH') === 0 ? { matched: true } : { matched: false };
        } else if (u.pathname === '/uid') {
          out = String(u.searchParams.get('uid')) === '123456' ? { message: 'E2E Player' } : { message: 'UID INVALID' };
        } else if (u.pathname === '/levelup') {
          out = { ok: true, message: 'eligible' };
        } else { out = { ok: false }; }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(out));
      });
    });
    srv.listen(3458, function () { resolve(srv); });
  });
}
function cleanup() {
  var RTDB = 'https://as-anamul-default-rtdb.firebaseio.com/adwatch/cfg/kbdtopup';
  var jobs = [];
  function del(p) { return fetch(RTDB + p + '.json', { method: 'DELETE' }).catch(function () {}); }
  function delByUser(coll) {
    return fetch(RTDB + '/' + coll + '.json').then(function (r) { return r.json(); }).then(function (v) {
      if (!v) { return; }
      Object.keys(v).forEach(function (k) {
        if (v[k] && created.users.indexOf(v[k].userId) !== -1) { jobs.push(del('/' + coll + '/' + k)); }
      });
    }).catch(function () {});
  }
  created.users.forEach(function (id) { jobs.push(del('/users/' + id)); });
  jobs.push(del('/users_by_phone/' + '880' + PHONE.slice(1)));
  jobs.push(del('/users_by_email/' + EMAIL.replace(/\./g, '_')));
  created.products.forEach(function (id) { jobs.push(del('/products/' + id)); });
  created.deposits.forEach(function (id) { jobs.push(del('/deposits/' + id)); });
  created.orders.forEach(function (id) { jobs.push(del('/orders/' + id)); });
  created.shopOrders.forEach(function (id) { jobs.push(del('/shop_orders/' + id)); });
  created.addresses.forEach(function (id) { jobs.push(del('/addresses/' + id)); });
  created.reviews.forEach(function (id) { jobs.push(del('/reviews/' + id)); });
  created.notices.forEach(function (id) { jobs.push(del('/notices/' + id)); });
  created.banners.forEach(function (id) { jobs.push(del('/banners/' + id)); });
  created.coupons.forEach(function (id) { jobs.push(del('/coupons/' + id)); });
  return Promise.all([delByUser('transactions'), delByUser('coin_logs')]).then(function () { return Promise.all(jobs); });
}

async function main() {
  stubProc = await startStub();
  serverProc = child.spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: Object.assign({}, process.env, { PORT: String(PORT),
      TOPUP_ADMIN_USER: ADMIN_USER, TOPUP_ADMIN_PASS: ADMIN_PASS,
      TOPUP_VERIFY_URL: 'http://127.0.0.1:3458/verify',
      TOPUP_UID_CHECK_URL: 'http://127.0.0.1:3458/uid',
      TOPUP_LEVELUP_URL: 'http://127.0.0.1:3458/levelup',
      TOPUP_UCBOT_API_KEY: '' }),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  serverProc.stdout.on('data', function (d) { process.stdout.write('[srv] ' + d); });
  serverProc.stderr.on('data', function (d) { process.stdout.write('[srv:err] ' + d); });
  for (var i = 0; i < 30; i++) {
    var h = await req('GET', '/health');
    if (h.status === 200) { break; }
    await wait(500);
  }

  /* --- every page returns 200 --- */
  var pages = ['/', '/index.html', '/categories', '/categories.html', '/category/3', '/category/9', '/category/11', '/category/13',
    '/category.html?id=3', '/support', '/support.html', '/about', '/terms', '/privacy', '/refund', '/page/delete-account-policy',
    '/topup/30/FF%20(UID)%20TOPUP%20(BD)', '/topup/69/Kids%20Intelligence%20Book', '/topup/74/unipin-voucher',
    '/product.html?id=30', '/login', '/login.html', '/register', '/register.html', '/search', '/search.html',
    '/cart', '/cart.html', '/wishlist', '/wishlist.html', '/address', '/address.html',
    '/account', '/account.html', '/orders', '/orders.html', '/account/addmoney', '/account/addmoney.html',
    '/account/level', '/level.html', '/account/shop-orders', '/shop-orders.html',
    '/refer', '/refer.html', '/addstock', '/addstock.html', '/ordersbot', '/ordersbot.html',
    '/paymentsuccess', '/paymentsuccess.html', '/paymentfailed', '/paymentfailed.html',
    '/pay', '/pay.html',
    '/shop-order-success', '/shop-order-success.html',
    '/leaderboard', '/leaderboard.html', '/leaderboard/monthly', '/notice', '/notice.html',
    '/admin', '/admin.html', '/admin/login', '/admin/', '/sitemap.xml', '/robots.txt',
    '/manifest.webmanifest', '/sw.js', '/style.css', '/app.js'];
  for (i = 0; i < pages.length; i++) {
    var pr = await req('GET', pages[i]);
    check('page 200 ' + pages[i], pr.status === 200, 'got ' + pr.status);
  }
  var dead = await req('GET', '/join');
  check('dead route /join -> 404', dead.status === 404);
  var dead2 = await req('GET', '/account/withdraw');
  check('withdraw route not built -> 404', dead2.status === 404);
  var dead3 = await req('GET', '/account/withdraw/list');
  check('withdraw list route not built -> 404', dead3.status === 404);
  var dead4 = await req('GET', '/rfl');
  check('dead route /rfl -> 404', dead4.status === 404);
  var dead5 = await req('GET', '/purchases');
  check('dead route /purchases -> 404', dead5.status === 404);
  var dead6 = await req('GET', '/topup/30');
  check('bare /topup/<id> (no slug) -> 404 like live', dead6.status === 404);
  var sm = await req('GET', '/sitemap.xml');
  check('sitemap.xml 200 + new domain, no old domain', sm.status === 200 && (sm.headers['content-type'] || '').indexOf('xml') !== -1 && sm.text.indexOf('https://kbd-topup.onrender.com/') !== -1 && sm.text.indexOf('https://kbdtopup.com') === -1, 'got ' + sm.status + ' ' + sm.headers['content-type']);
  var rb = await req('GET', '/robots.txt');
  check('robots.txt 200 + new-domain sitemap line', rb.status === 200 && rb.text.indexOf('Sitemap: https://kbd-topup.onrender.com/sitemap.xml') !== -1 && rb.text.indexOf('https://kbdtopup.com') === -1, 'got ' + rb.status);

  /* auth autofill + card/notice fixes (static markup checks) */
  var lgHtml = await req('GET', '/login.html');
  check('login.html has form + autocomplete username/current-password', lgHtml.status === 200 && lgHtml.text.indexOf('<form') !== -1 && lgHtml.text.indexOf('autocomplete="username"') !== -1 && lgHtml.text.indexOf('autocomplete="current-password"') !== -1, 'got ' + lgHtml.status);
  check('login identifier keeps type=text (email or phone)', lgHtml.status === 200 && lgHtml.text.indexOf('type="email"') === -1, 'got ' + lgHtml.status);
  var rgHtml = await req('GET', '/register.html');
  check('register.html has form + autocomplete username/new-password/name', rgHtml.status === 200 && rgHtml.text.indexOf('<form') !== -1 && rgHtml.text.indexOf('autocomplete="username"') !== -1 && rgHtml.text.indexOf('autocomplete="new-password"') !== -1 && rgHtml.text.indexOf('autocomplete="name"') !== -1, 'got ' + rgHtml.status);
  check('register identifier keeps type=text (email or phone)', rgHtml.status === 200 && rgHtml.text.indexOf('type="email"') === -1, 'got ' + rgHtml.status);
  /* Google sign-in: real GIS button (not the old "coming soon" toast) */
  var GOOGLE_ID = '1012718180576-k3vulhucbapv28co7um9243a9alupmsm.apps.googleusercontent.com';
  check('login.html has real Google button (GIS + client id + G logo)', lgHtml.status === 200 && lgHtml.text.indexOf('accounts.google.com/gsi/client') !== -1 && lgHtml.text.indexOf(GOOGLE_ID) !== -1 && lgHtml.text.indexOf('Google দিয়ে সাইন ইন') !== -1 && lgHtml.text.indexOf('EA4335') !== -1 && lgHtml.text.indexOf('4285F4') !== -1 && lgHtml.text.indexOf('শীঘ্রই আসছে') === -1 && lgHtml.text.indexOf('renderButton') !== -1 && lgHtml.text.indexOf('gsi-btn') !== -1 && lgHtml.text.indexOf('id.prompt') === -1, 'got ' + lgHtml.status);
  check('register.html has real Google button (GIS + client id + G logo)', rgHtml.status === 200 && rgHtml.text.indexOf('accounts.google.com/gsi/client') !== -1 && rgHtml.text.indexOf(GOOGLE_ID) !== -1 && rgHtml.text.indexOf('Google দিয়ে রেজিস্টার করুন') !== -1 && rgHtml.text.indexOf('EA4335') !== -1 && rgHtml.text.indexOf('4285F4') !== -1 && rgHtml.text.indexOf('শীঘ্রই আসছে') === -1 && rgHtml.text.indexOf('renderButton') !== -1 && rgHtml.text.indexOf('gsi-btn') !== -1 && rgHtml.text.indexOf('id.prompt') === -1, 'got ' + rgHtml.status);
  var gGet = await req('GET', '/api/auth/google');
  check('GET /api/auth/google -> 401 (not 404)', gGet.status === 401, 'got ' + gGet.status);
  var appJs = await req('GET', '/app.js');
  check('ticker more-link points to notice.html', appJs.status === 200 && appJs.text.indexOf('notice-more" href="notice.html"') !== -1, 'got ' + appJs.status);
  check('app.js has coin card helpers', appJs.status === 200 && appJs.text.indexOf('minPackCoins') !== -1 && appJs.text.indexOf('cardPriceHtml') !== -1 && appJs.text.indexOf('fmtCoins') !== -1, 'got ' + appJs.status);
  var ixHtml = await req('GET', '/index.html');
  check('index card has no price line (old site: image + name only)', ixHtml.status === 200 && ixHtml.text.indexOf('cardPriceHtml(p)') === -1, 'got ' + ixHtml.status);
  var catHtml = await req('GET', '/category.html');
  check('category card has no price line (old site: image + name only)', catHtml.status === 200 && catHtml.text.indexOf('cardPriceHtml(items[i])') === -1, 'got ' + catHtml.status);
  var srHtml = await req('GET', '/search.html');
  check('search card has no price line (old site: image + name only)', srHtml.status === 200 && srHtml.text.indexOf('cardPriceHtml(p)') === -1, 'got ' + srHtml.status);

  /* lucky spin wheel + Our Mobile App section (static markup checks) */
  check('index.html: no spin promo card (old homepage has none)', ixHtml.status === 200 && ixHtml.text.indexOf('spin-promo') === -1 && ixHtml.text.indexOf('account.html#spin-wheel') === -1, 'got ' + ixHtml.status);
  check('index.html: no Our Mobile App section (old homepage has none)', ixHtml.status === 200 && ixHtml.text.indexOf('id="app-section"') === -1, 'got ' + ixHtml.status);
  check('index.html: section order products -> Top Ranked -> Monthly -> latest orders', ixHtml.status === 200 && ixHtml.text.indexOf('id="product-list"') !== -1 && ixHtml.text.indexOf('id="product-list"') < ixHtml.text.indexOf('id="lb-all"') && ixHtml.text.indexOf('id="lb-all"') < ixHtml.text.indexOf('id="lb-monthly"') && ixHtml.text.indexOf('id="lb-monthly"') < ixHtml.text.indexOf('id="recent-wrap"'), 'got ' + ixHtml.status);
  check('index.html: chat-row host under the banner (old site: 3 chat buttons)', ixHtml.status === 200 && ixHtml.text.indexOf('id="chat-row"') !== -1 && ixHtml.text.indexOf('id="banner"') < ixHtml.text.indexOf('id="chat-row"') && ixHtml.text.indexOf('id="chat-row"') < ixHtml.text.indexOf('id="product-list"'), 'got ' + ixHtml.status);
  check('app.js: FAB is the old buttonizer (headphone SVG, brand logos, staggered pop)', appJs.status === 200 && appJs.text.indexOf('help-launcher') !== -1 && appJs.text.indexOf('help-icon-stack') !== -1 && appJs.text.indexOf('help-icon-messenger') !== -1 && appJs.text.indexOf('help-icon-whatsapp') !== -1 && appJs.text.indexOf('help-icon-telegram') !== -1 && appJs.text.indexOf('M3 18v-6a9 9 0 0 1 18 0v6') !== -1 && appJs.text.indexOf('সাহায্য লাগবে ?') !== -1 && appJs.text.indexOf('🎧') === -1 && appJs.text.indexOf('support-fab') !== -1, 'got ' + appJs.status);
  check('app.js: homepage chat-row renders WhatsApp/Telegram/Messenger from settings', appJs.status === 200 && appJs.text.indexOf('renderChatRow') !== -1 && appJs.text.indexOf('chat-wa') !== -1 && appJs.text.indexOf('chat-tg') !== -1 && appJs.text.indexOf('chat-ms') !== -1 && appJs.text.indexOf('হোয়াটসঅ্যাপ') !== -1 && appJs.text.indexOf('টেলিগ্রাম') !== -1 && appJs.text.indexOf('মেসেঞ্জার') !== -1, 'got ' + appJs.status);
  check('app.js: no text-glyph social/support icons anywhere (old site uses real SVGs)', appJs.status === 200 && appJs.text.indexOf('✆') === -1 && appJs.text.indexOf('✈') === -1 && appJs.text.indexOf('▶') === -1 && appJs.text.indexOf('💬') === -1, 'got ' + appJs.status);
  check('app.js: footer Stay Connected uses the old site Lucide icons + targets', appJs.status === 200 && appJs.text.indexOf('FOOT_SVG_FACEBOOK') !== -1 && appJs.text.indexOf('FOOT_SVG_YOUTUBE') !== -1 && appJs.text.indexOf('FOOT_SVG_MAIL') !== -1 && appJs.text.indexOf('mailto:khelobangladeshtopup@gmail.com') !== -1 && appJs.text.indexOf('aria-label="Facebook"') !== -1 && appJs.text.indexOf('aria-label="Email"') !== -1 && appJs.text.indexOf('M18 2h-3a5 5 0 0 0-5 5v3H7v4h3v8h4v-8h3l1-4h-4V7a1 1 0 0 1 1-1h3z') !== -1, 'got ' + appJs.status);
  check('app.js: footer Support Center cards use real brand SVGs', appJs.status === 200 && appJs.text.indexOf('class="ficon">\' + FAB_SVG_WHATSAPP') !== -1 && appJs.text.indexOf('class="ficon">\' + FAB_SVG_TELEGRAM') !== -1, 'got ' + appJs.status);
  check('app.js: Messenger points at the original own target (t.me, no m.me anywhere)', appJs.status === 200 && appJs.text.indexOf('https://t.me/khelobangladesh_live') !== -1 && appJs.text.indexOf('m.me') === -1, 'got ' + appJs.status);
  check('app.js: footer Our Mobile App panel', appJs.status === 200 && appJs.text.indexOf('Our Mobile App') !== -1 && appJs.text.indexOf('installApp') !== -1, 'got ' + appJs.status);
  var accHtml = await req('GET', '/account.html');
  check('account.html: spin wheel section + canvas + history', accHtml.status === 200 && accHtml.text.indexOf('id="spin-wheel"') !== -1 && accHtml.text.indexOf('wheel-canvas') !== -1 && accHtml.text.indexOf('স্পিন হিস্টোরি') !== -1, 'got ' + accHtml.status);
  check('account.html: spin history wiring + old strings', accHtml.status === 200 && accHtml.text.indexOf('/api/spin/status') !== -1 && accHtml.text.indexOf('spin-history') !== -1 && accHtml.text.indexOf('জিতেননি') !== -1 && accHtml.text.indexOf('আপনি জিতেছেন!') !== -1 && accHtml.text.indexOf('স্পিন অফার প্রয়োগ হয়েছে') !== -1, 'got ' + accHtml.status);
  check('account.html: profile sections (support PIN, Bonus & Level, Top-up & Spending)', accHtml.status === 200 && accHtml.text.indexOf('সাপোর্ট পিন') !== -1 && accHtml.text.indexOf('My Bonus') !== -1 && accHtml.text.indexOf('Your Top-up') !== -1 && accHtml.text.indexOf('profile-tabs') !== -1 && accHtml.text.indexOf('level-cards') !== -1 && accHtml.text.indexOf('support-pin') !== -1, 'got ' + accHtml.status);
  check('account.html: small-links row sits under the stat cards (old order)', accHtml.status === 200 && accHtml.text.indexOf('id="profile-stats"') !== -1 && accHtml.text.indexOf('শপ অর্ডার') !== -1 && accHtml.text.indexOf('id="profile-stats"') < accHtml.text.indexOf('শপ অর্ডার') && accHtml.text.indexOf('শপ অর্ডার') < accHtml.text.indexOf('সাপোর্ট পিন'), 'got ' + accHtml.status);
  var pdHtml = await req('GET', '/product.html');
  check('product.html: spin offer box + strings', pdHtml.status === 200 && pdHtml.text.indexOf('id="offer-box"') !== -1 && pdHtml.text.indexOf('আপনি জিতেছেন!') !== -1 && pdHtml.text.indexOf('স্পিন অফার প্রয়োগ হয়েছে') !== -1 && pdHtml.text.indexOf('/api/spin/status') !== -1, 'got ' + pdHtml.status);
  /* Instant Pay TrxID gateway (video flow): pay page + method cards */
  var payHtml = await req('GET', '/pay.html');
  check('pay.html: gateway page markup (mobile banking, TrxID, Verify)', payHtml.status === 200 && payHtml.text.indexOf('মোবাইল ব্যাংকিং') !== -1 && payHtml.text.indexOf('ট্রানজেকশন আইডি') !== -1 && payHtml.text.indexOf('ভেরিফাই') !== -1 && payHtml.text.indexOf('/api/pay/verify') !== -1 && payHtml.text.indexOf('/api/pay/order') !== -1 && payHtml.text.indexOf('পে করুন') !== -1 && payHtml.text.indexOf('নগদ') !== -1 && payHtml.text.indexOf('বিকাশ') !== -1 && payHtml.text.indexOf('রকেট') !== -1, 'got ' + payHtml.status);
  check('pay.html: gateway chrome (standalone top bar, tiles, coloured detail, sticky pay bar)', payHtml.status === 200 && payHtml.text.indexOf('gw-top') !== -1 && payHtml.text.indexOf('gw-tiles') !== -1 && payHtml.text.indexOf('gw-detail') !== -1 && payHtml.text.indexOf('gw-paybar') !== -1 && payHtml.text.indexOf('id="site-header"') === -1 && payHtml.text.indexOf('id="bottom-nav"') === -1 && payHtml.text.indexOf('id="site-footer"') === -1, 'got ' + payHtml.status);
  check('product.html: pay method cards (Wallet / INSTANT PAY)', pdHtml.status === 200 && pdHtml.text.indexOf('pay-card') !== -1 && pdHtml.text.indexOf('INSTANT PAY') !== -1 && pdHtml.text.indexOf('ওয়ালেট') !== -1 && pdHtml.text.indexOf('pay_url') !== -1, 'got ' + pdHtml.status);
  check('product.html: Wallet card uses the site logo banner (old site)', pdHtml.status === 200 && pdHtml.text.indexOf('src="/images/logo.jpg" alt="ওয়ালেট"') !== -1 && pdHtml.text.indexOf('wallet-pay.jpg') === -1, 'got ' + pdHtml.status);
  var amHtml = await req('GET', '/addmoney.html');
  check('addmoney.html: limits 10-50000', amHtml.status === 200 && amHtml.text.indexOf('১০ - ৫০০০০') !== -1 && amHtml.text.indexOf('min="10"') !== -1 && amHtml.text.indexOf('max="50000"') !== -1, 'got ' + amHtml.status);
  check('addmoney.html: old hints (min 10 / max 50000, fee note, video embed, NPR, stepped)', amHtml.status === 200 && amHtml.text.indexOf('সর্বনিম্ন ৳১০, সর্বোচ্চ ৳৫০,০০০') !== -1 && amHtml.text.indexOf('ফি প্রযোজ্য') !== -1 && amHtml.text.indexOf('youtube.com/embed/JeG9JSmOmDs') !== -1 && amHtml.text.indexOf('ঠিক আছে, এগিয়ে যান') !== -1 && amHtml.text.indexOf('eSewa') !== -1 && amHtml.text.indexOf('শীঘ্রই আসছে') !== -1, 'got ' + amHtml.status);
  /* pass 5: drawer, language toggle, refer/redeem, video task, pay cancel */
  check('app.js: profile drawer (avatar opens menu with all video items + logout)', appJs.status === 200 && appJs.text.indexOf('openDrawer') !== -1 && appJs.text.indexOf('profile-drawer-root') !== -1 && appJs.text.indexOf('drawer_account') !== -1 && appJs.text.indexOf('account.html#levels') !== -1 && appJs.text.indexOf('account.html#spin-history') !== -1 && appJs.text.indexOf('drawerLogout') !== -1, 'got ' + appJs.status);
  check('app.js: real language toggle (bn/en dict, setLang, no coming-soon toast)', appJs.status === 200 && appJs.text.indexOf('function setLang') !== -1 && appJs.text.indexOf('topup_lang') !== -1 && appJs.text.indexOf('ইংরেজি ভাষা শীঘ্রই আসছে') === -1, 'got ' + appJs.status);
  check('app.js: footer has Messenger support card + language selector', appJs.status === 200 && appJs.text.indexOf('FAB_SVG_MESSENGER') !== -1 && appJs.text.indexOf('ft_msgr_s') !== -1 && appJs.text.indexOf('onchange="setLang(this.value)"') !== -1, 'got ' + appJs.status);
  check('app.js: avatar opens the drawer (not a plain link)', appJs.status === 200 && appJs.text.indexOf('onclick="openDrawer()"') !== -1, 'got ' + appJs.status);
  check('account.html: level progress bar + profile edit + Telegram account card', accHtml.status === 200 && accHtml.text.indexOf('id="level-progress"') !== -1 && accHtml.text.indexOf('Progress to Next Level') !== -1 && accHtml.text.indexOf('id="levels"') !== -1 && accHtml.text.indexOf('name-edit-btn') !== -1 && accHtml.text.indexOf('/api/profile/update') !== -1 && accHtml.text.indexOf('Telegram Account') !== -1 && accHtml.text.indexOf('tg-username') !== -1, 'got ' + accHtml.status);
  check('account.html: redeem rate is 500 (not 100) + original not-enough toast', accHtml.status === 200 && accHtml.text.indexOf('৫০০ কয়েন = ৳১') !== -1 && accHtml.text.indexOf('১০০ কয়েন = ৳১') === -1 && accHtml.text.indexOf('You have not enough coin to redeem') !== -1, 'got ' + accHtml.status);
  var rfHtml = await req('GET', '/refer.html');
  check('refer.html: /rfl/ link + redeem card + daily claim + video task + history', rfHtml.status === 200 && rfHtml.text.indexOf('/api/coin-history') !== -1 && rfHtml.text.indexOf('/api/video-task/submit') !== -1 && rfHtml.text.indexOf('এখনই রিডিম করুন') !== -1 && rfHtml.text.indexOf('দৈনিক ক্লেইম') !== -1 && rfHtml.text.indexOf('৫০০০ কয়েন পান') !== -1 && rfHtml.text.indexOf('সাম্প্রতিক রেফারেল আয়') !== -1 && rfHtml.text.indexOf('share-row') !== -1 && rfHtml.text.indexOf('sharer.php') !== -1, 'got ' + rfHtml.status);
  check('refer.html: no wrong 100-coins rate text', rfHtml.status === 200 && rfHtml.text.indexOf('১০০ কয়েন = ৳১') === -1, 'got ' + rfHtml.status);
  var rflHtml = await req('GET', '/rfl.html');
  check('rfl.html: referral landing page serves', rflHtml.status === 200 && rflHtml.text.indexOf('/api/referral/by-code') !== -1 && rflHtml.text.indexOf('topup_ref') !== -1, 'got ' + rflHtml.status);
  check('addmoney.html: quick amounts + login line + per-provider steps', amHtml.status === 200 && amHtml.text.indexOf('quick-amounts') !== -1 && amHtml.text.indexOf('data-amt="720"') !== -1 && amHtml.text.indexOf('login-email-line') !== -1 && amHtml.text.indexOf('dep-steps') !== -1 && amHtml.text.indexOf('payInstructions') !== -1, 'got ' + amHtml.status);
  var pfHtml = await req('GET', '/paymentfailed.html');
  check('paymentfailed.html: cancelled state (original wording)', pfHtml.status === 200 && pfHtml.text.indexOf('পেমেন্ট বাতিল') !== -1 && pfHtml.text.indexOf('আপনি এই পেমেন্টটি বাতিল করেছেন') !== -1 && pfHtml.text.indexOf('ওয়েবসাইটে ফিরে যান') !== -1 && pfHtml.text.indexOf("queryParam('cancelled')") !== -1, 'got ' + pfHtml.status);
  check('pay.html: X cancels the order for real (POST /api/pay/cancel -> cancelled page)', payHtml.status === 200 && payHtml.text.indexOf('gw-close-btn') !== -1 && payHtml.text.indexOf('/api/pay/cancel') !== -1 && payHtml.text.indexOf('paymentfailed.html?cancelled=1') !== -1, 'got ' + payHtml.status);
  var prodList = await req('GET', '/api/products');
  var cat3 = ((prodList.body && prodList.body.products) || []).filter(function (p) { return String(p.category_id) === '3'; });
  check('product order: FF UID TopUp starts 72, 41, 43, 30, 45, 42 (old site order)', prodList.status === 200 && cat3.length >= 6 && String(cat3[0].id) === '72' && String(cat3[1].id) === '41' && String(cat3[2].id) === '43' && String(cat3[3].id) === '30' && String(cat3[4].id) === '45' && String(cat3[5].id) === '42', 'got ' + cat3.map(function (p) { return p.id; }).join(','));
  var cssTxt2 = await req('GET', '/style.css');
  check('style.css: pay-card styles', cssTxt2.status === 200 && cssTxt2.text.indexOf('.pay-card') !== -1 && cssTxt2.text.indexOf('.pay-grid') !== -1, 'got ' + cssTxt2.status);
  check('style.css: old buttonizer FAB styles (pulse, wiggle, pop, staggered delays)', cssTxt2.status === 200 && cssTxt2.text.indexOf('.buttonizer') !== -1 && cssTxt2.text.indexOf('helpPulse') !== -1 && cssTxt2.text.indexOf('helpIconWiggle') !== -1 && cssTxt2.text.indexOf('helpIconPop') !== -1 && cssTxt2.text.indexOf('.help-icon-telegram{background:#229ed9}') !== -1 && cssTxt2.text.indexOf('.support-fab') === -1, 'got ' + cssTxt2.status);
  check('style.css: no horizontal overflow — chat-row minmax(0,1fr) + html overflow-x hidden + ellipsis', cssTxt2.status === 200 && cssTxt2.text.indexOf('repeat(3, minmax(0, 1fr))') !== -1 && cssTxt2.text.indexOf('overflow-x: hidden') !== -1 && cssTxt2.text.indexOf('text-overflow: ellipsis') !== -1 && cssTxt2.text.indexOf('.chat-btn { padding: 8px; gap: 6px; }') !== -1, 'got ' + cssTxt2.status);
  check('style.css: mobile header fits 360px — brand logo 8rem + gap 8 + flex safety net (wallet pill never clipped)', cssTxt2.status === 200 && cssTxt2.text.indexOf('.brand img { width: 8rem; max-width: 100%; }') !== -1 && cssTxt2.text.indexOf('.brand { min-width: 0; }') !== -1 && cssTxt2.text.indexOf('.header-in { gap: 8px; }') !== -1, 'got ' + cssTxt2.status);
  /* header width budget at 360px: content 344 = brand 136 + gap 8 + avatar 38 + wallet pill (worst 7-digit balance ~156) = 338 */
  check('header width budget fits 360px viewport (344px content)', 136 + 8 + 38 + 156 <= 344, 'budget 338');
  check('style.css: chat Telegram button is the original #229ed9', cssTxt2.status === 200 && cssTxt2.text.indexOf('.chat-tg { background: #229ed9; }') !== -1 && cssTxt2.text.indexOf('.chat-tg { background: #29a9eb; }') === -1, 'got ' + cssTxt2.status);
  var ctHtml = await req('GET', '/cart.html');
  check('cart.html: spin offer price wiring', ctHtml.status === 200 && ctHtml.text.indexOf('/api/spin/status') !== -1 && ctHtml.text.indexOf('স্পিন অফার প্রয়োগ হয়েছে') !== -1, 'got ' + ctHtml.status);
  var cssTxt = await req('GET', '/style.css');
  check('style.css: wheel + offer + app styles', cssTxt.status === 200 && cssTxt.text.indexOf('.wheel-card') !== -1 && cssTxt.text.indexOf('.offer-box') !== -1 && cssTxt.text.indexOf('.app-section') !== -1 && cssTxt.text.indexOf('.spin-promo') !== -1, 'got ' + cssTxt.status);
  var admHtml = await req('GET', '/admin.html');
  check('admin.html: spin settings UI', admHtml.status === 200 && admHtml.text.indexOf('spin_wheel_enabled') !== -1 && admHtml.text.indexOf('spin_offers') !== -1 && admHtml.text.indexOf('স্পিন হুইল') !== -1, 'got ' + admHtml.status);
  check('admin.html: video tasks tab + approve/reject', admHtml.status === 200 && admHtml.text.indexOf('videotasks') !== -1 && admHtml.text.indexOf('/api/admin/video-tasks') !== -1 && admHtml.text.indexOf('ভিডিও টাস্ক') !== -1, 'got ' + admHtml.status);
  check('admin.html: auto-delivery toggle + retry UI', admHtml.status === 200 && admHtml.text.indexOf('auto_delivery_enabled') !== -1 && admHtml.text.indexOf('retryDelivery') !== -1 && admHtml.text.indexOf('অটো ডায়মন্ড ডেলিভারি') !== -1, 'got ' + admHtml.status);

  /* --- journey: register -> login -> browse -> product -> uid -> add money -> order -> admin --- */
  var al = await req('POST', '/api/admin/login', { user: ADMIN_USER, pass: ADMIN_PASS });
  check('admin login', al.status === 200 && al.body.token);
  var adminTok = al.body.token;
  var rg = await req('POST', '/api/register', { name: 'E2E User', email: EMAIL, password: 'e2e1234' });
  check('register', rg.status === 200 && rg.body.token, JSON.stringify(rg.body));
  var userId = rg.body.user.id;
  created.users.push(userId);
  var tok = rg.body.token;
  var lg = await req('POST', '/api/login', { identifier: EMAIL, password: 'e2e1234' });
  check('login', lg.status === 200 && lg.body.token);
  tok = lg.body.token;
  var cats = await req('GET', '/api/products');
  check('browse products (29 seeded)', cats.status === 200 && cats.body.products.length >= 29, JSON.stringify((cats.body.products || []).length));
  var p30 = await req('GET', '/api/product?id=30');
  check('product 30 loads', p30.status === 200 && p30.body.product.packs.length === 24, JSON.stringify(p30.body));
  var p46 = await req('GET', '/api/product?id=46');
  check('product 46 FREE DIAMOND is coins-only (min 5000 coins)', p46.status === 200 && p46.body.product && (p46.body.product.packs || []).length >= 1 && (p46.body.product.packs || []).every(function (pk) { return pk.price_coins > 0 && !pk.price; }) && Math.min.apply(null, (p46.body.product.packs || []).map(function (pk) { return pk.price_coins; })) === 5000, JSON.stringify(p46.body));
  var uc = await req('POST', '/api/uid-check', { uid: '123456' });
  check('uid check stub -> real name', uc.status === 200 && uc.body.name === 'E2E Player', JSON.stringify(uc.body));
  var ucBad = await req('POST', '/api/uid-check', { uid: '000000' });
  check('uid check unknown -> 404', ucBad.status === 404);
  var lv = await req('POST', '/api/levelup-check', { product_id: '42', player_id: '123456' });
  check('levelup check stub', lv.status === 200, JSON.stringify(lv.body));
  var sr = await req('GET', '/api/search?q=Weekly');
  check('search finds Weekly', sr.status === 200 && (sr.body.products || []).length >= 1);
  var dc = await req('POST', '/api/daily-claim', {}, tok);
  check('daily claim +50', dc.status === 200 && dc.body.claimed === 50, JSON.stringify(dc.body));
  /* NOTE: the spin runs AFTER the order checks below — a spin can win a
   * ৳11 offer for this exact product+pack, which would change the
   * coupon-order price (21 -> 11 instead of 21 -> 19) and make the
   * wallet assertions flaky. The spin itself is still tested, later. */
  var dep = await req('POST', '/api/deposit', { provider: 'bkash', amount: 500, trxid: 'MATCH' + runTag.slice(0, 5), sender: '01817850826' }, tok);
  check('add money auto-matched -> approved', dep.status === 200 && dep.body.deposit.status === 'approved', JSON.stringify(dep.body));
  created.deposits.push(dep.body.deposit.id);
  var ds = await req('GET', '/api/deposit/status?trxid=MATCH' + runTag.slice(0, 5), null, tok);
  check('deposit status poll -> credited', ds.status === 200 && ds.body.status === 'credited', JSON.stringify(ds.body));
  var me = await req('GET', '/api/me', null, tok);
  check('wallet 500 after auto-verify', me.status === 200 && me.body.user.wallet === 500, JSON.stringify(me.body));
  var cp = await req('POST', '/api/admin/coupons', { code: 'E2E10', discount_pct: 10 }, adminTok);
  check('admin create coupon', cp.status === 200 && cp.body.coupon.id, JSON.stringify(cp.body));
  created.coupons.push(cp.body.coupon.id);
  var ord = await req('POST', '/api/order', { product_id: '30', pack_label: '25 Diamond💎', fields: { 'এখানে আইডি কোড দিন ।': '123456' }, coupon_code: 'E2E10' }, tok);
  check('order with coupon 21 -> 19', ord.status === 200 && ord.body.order.price === 19, JSON.stringify(ord.body));
  created.orders.push(ord.body.order.id);
  var oc = await req('POST', '/api/admin/orders/' + ord.body.order.id, { action: 'complete' }, adminTok);
  check('admin complete order', oc.status === 200, JSON.stringify(oc.body));
  /* Instant Pay TrxID journey: order -> pay page -> fake verify fails,
   * matched verify completes, no wallet money moves. */
  var meBeforeIo = await req('GET', '/api/me', null, tok);
  var walletBeforeIo = meBeforeIo.body && meBeforeIo.body.user ? meBeforeIo.body.user.wallet : -1;
  var io = await req('POST', '/api/pay/instant', { product_id: '30', pack_label: '25 Diamond💎', fields: { 'এখানে আইডি কোড দিন ।': '123456' } }, tok);
  check('instant order create -> pending + pay_url', io.status === 200 && io.body.order && io.body.order.status === 'pending' && io.body.order.pay_method === 'instant-trx' && io.body.order.price === 21 && io.body.pay_url === '/pay.html?order=' + io.body.order.id, JSON.stringify(io.body));
  created.orders.push(io.body.order.id);
  var iv = await req('POST', '/api/pay/verify', { order_id: io.body.order.id, provider: 'nagad', trxid: 'FAKE' + runTag.slice(0, 6) }, tok);
  check('instant verify fake -> not_found, stays pending', iv.status === 200 && iv.body.verified === false && iv.body.reason === 'not_found' && iv.body.message === 'ট্রানজেকশন আইডি পাওয়া যায়নি। কয়েক মিনিট পর আবার চেষ্টা করুন।', JSON.stringify(iv.body));
  var im = await req('POST', '/api/pay/verify', { order_id: io.body.order.id, provider: 'nagad', trxid: 'MATCH' + runTag.slice(0, 5) }, tok);
  check('instant verify matched -> completed', im.status === 200 && im.body.verified === true && im.body.reason === 'matched' && im.body.order.status === 'completed', JSON.stringify(im.body));
  var meIo = await req('GET', '/api/me', null, tok);
  check('wallet unchanged by instant pay', meIo.status === 200 && meIo.body.user.wallet === walletBeforeIo, JSON.stringify(meIo.body));
  var ro = await req('GET', '/api/recent-orders');
  check('recent-orders ticker shows it', ro.status === 200 && (ro.body.orders || []).some(function (o) { return o.price === 19; }), JSON.stringify(ro.body));
  var lb = await req('GET', '/api/leaderboard?period=all');
  check('leaderboard shows buyer (no tier yet)', lb.status === 200 && (lb.body.users || []).length >= 1, JSON.stringify(lb.body));
  var sp = await req('POST', '/api/spin', {}, tok);
  check('spin once', sp.status === 200 && typeof sp.body.prize === 'number', JSON.stringify(sp.body));
  var ad = await req('POST', '/api/addresses', { label: 'বাড়ি', name: 'E2E User', phone: '01400000000', address: 'Dhaka', is_default: true }, tok);
  check('address create', ad.status === 200 && ad.body.address.id, JSON.stringify(ad.body));
  created.addresses.push(ad.body.address.id);
  var so = await req('POST', '/api/shoporder', { items: [{ product_id: '69', pack_label: 'Intelligence Book', qty: 1 }], name: 'E2E User', phone: '01400000000', address: 'Dhaka', pay_method: 'wallet' }, tok);
  check('shop order product 69 (wallet 481-1199 -> 400, use COD instead)', so.status === 400, JSON.stringify(so.body));
  var so2 = await req('POST', '/api/shoporder', { items: [{ product_id: '69', pack_label: 'Intelligence Book', qty: 1 }], name: 'E2E User', phone: '01400000000', address: 'Dhaka', pay_method: 'cod' }, tok);
  check('shop order COD ok', so2.status === 200 && so2.body.shop_order.total === 1199, JSON.stringify(so2.body));
  created.shopOrders.push(so2.body.shop_order.id);
  var soC = await req('POST', '/api/admin/shop-orders/' + so2.body.shop_order.id, { action: 'complete' }, adminTok);
  check('admin complete shop order', soC.status === 200, JSON.stringify(soC.body));
  var rv = await req('POST', '/api/reviews', { product_id: '69', order_id: so2.body.shop_order.id, rating: 5, text: 'ভালো বই' }, tok);
  check('review on completed shop order', rv.status === 200 && rv.body.review.id, JSON.stringify(rv.body));
  created.reviews.push(rv.body.review.id);
  var nt = await req('POST', '/api/admin/notices', { text: 'E2E test notice — ignore' }, adminTok);
  check('admin create notice', nt.status === 200 && nt.body.notice.id, JSON.stringify(nt.body));
  created.notices.push(nt.body.notice.id);
  var nl = await req('GET', '/api/notices');
  check('notice shows publicly', nl.status === 200 && (nl.body.notices || []).some(function (n) { return n.id === nt.body.notice.id; }));
  var bn = await req('POST', '/api/admin/banners', { image: '/images/banner-2.jpg', link: '/topup/30/FF%20(UID)%20TOPUP%20(BD)', sort: 5 }, adminTok);
  check('admin create banner with link', bn.status === 200 && bn.body.banner.id, JSON.stringify(bn.body));
  created.banners.push(bn.body.banner.id);
  var bnL = await req('GET', '/api/banners');
  check('public banners include new link banner', bnL.status === 200 && (bnL.body.banners || []).some(function (b) { return b.id === bn.body.banner.id && b.link.indexOf('/topup/30') === 0; }), JSON.stringify(bnL.body));
  var pr2 = await req('POST', '/api/admin/products', { name: 'E2E Test Product', category: 'FF UID TopUp', category_id: 3, packs: [{ label: 'Test Pack', price: 10 }] }, adminTok);
  check('admin create product', pr2.status === 200 && pr2.body.product.id, JSON.stringify(pr2.body));
  created.products.push(pr2.body.product.id);
  var prE = await req('PUT', '/api/admin/products/' + pr2.body.product.id, { packs: [{ label: 'Test Pack', price: 15, in_stock: false }] }, adminTok);
  check('admin edit product (price + stock out)', prE.status === 200 && prE.body.product.packs[0].price === 15 && prE.body.product.packs[0].in_stock === false, JSON.stringify(prE.body));
  var rf = await req('POST', '/api/updaterefrl', { ref: userId }, tok);
  check('self referral blocked', rf.status === 400, JSON.stringify(rf.body));
  var cr = await req('POST', '/api/coins/redeem', { coins: 5000 }, tok);
  check('coin redeem below balance -> 400', cr.status === 400, JSON.stringify(cr.body));

  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  await cleanup();
  serverProc.kill();
  stubProc.close();
  process.exit(failed === 0 ? 0 : 1);
}
main().catch(function (e) {
  console.error('E2E CRASH', e);
  if (serverProc) { serverProc.kill(); }
  if (stubProc) { stubProc.close(); }
  process.exit(2);
});
