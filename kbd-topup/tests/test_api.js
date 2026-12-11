/* Local end-to-end API test for kbd_topup server.js (zero deps).
 * Run: TOPUP_ADMIN_USER=testadmin TOPUP_ADMIN_PASS=testpass123 PORT=3456 node tests/test_api.js
 * Starts the server as a child process, exercises the full money flow
 * against the LIVE Firebase RTDB subtree (test rows are cleaned up),
 * then kills the server. Exits 0 only if every check passes.
 * NOTE: uses the real RTDB — test users/deposits/orders are created
 * under adwatch/cfg/kbdtopup and deleted at the end.
 */
'use strict';
var http = require('http');
var child = require('child_process');
var path = require('path');

var PORT = parseInt(process.env.PORT || '3456', 10);
var BASE = 'http://127.0.0.1:' + PORT;
var ADMIN_USER = process.env.TOPUP_ADMIN_USER || 'testadmin';
var ADMIN_PASS = process.env.TOPUP_ADMIN_PASS || 'testpass123';

var passed = 0, failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log('  PASS ' + name); }
  else { failed++; console.log('  FAIL ' + name + (extra ? ' :: ' + extra : '')); }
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
    r.on('error', function (e) { resolve({ status: 0, body: null, text: String(e) }); });
    if (data) { r.write(data); }
    r.end();
  });
}
function reqTimeout(method, p, body, ms) {
  /* like req() but resolves {status:0, timedOut:true} if no answer in ms */
  return new Promise(function (resolve) {
    var data = body ? JSON.stringify(body) : null;
    var o = { method: method, headers: { 'Content-Type': 'application/json' } };
    var done = false;
    var timer = setTimeout(function () { if (!done) { done = true; try { r.destroy(); } catch (e) {} resolve({ status: 0, timedOut: true, body: null, text: 'client-timeout' }); } }, ms);
    var r = http.request(BASE + p, o, function (res) {
      var chunks = [];
      res.on('data', function (c) { chunks.push(c); });
      res.on('end', function () {
        if (done) { return; }
        done = true; clearTimeout(timer);
        var txt = Buffer.concat(chunks).toString('utf8');
        var j = null;
        try { j = JSON.parse(txt); } catch (e) {}
        resolve({ status: res.statusCode, body: j, text: txt, headers: res.headers });
      });
    });
    r.on('error', function (e) { if (!done) { done = true; clearTimeout(timer); resolve({ status: 0, body: null, text: String(e) }); } });
    if (data) { r.write(data); }
    r.end();
  });
}
function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

var serverProc = null;
var stubProc = null;
var runTag = String(Date.now()).slice(-8);
var PHONE = '013' + runTag; /* unique per run — a crashed run never blocks the next */
var EMAIL = 'testuser' + runTag + '@example.com';
var created = { users: [], products: [], deposits: [], orders: [], notices: [], banners: [], coupons: [],
  shopOrders: [], addresses: [], reviews: [], codes: [] };
var EMAIL2 = 'testuser2' + runTag + '@example.com';
var EMAIL3 = 'testuser3' + runTag + '@example.com';
var GOOG_EMAIL = 'googleonly' + runTag + '@example.com';

/* Stub gateway + UID-lookup server: mimics the original gateway's verify
 * endpoint and UID lookup so the hook is tested for real. */
/* Mock UcBot supplier: records every call; UIDs in ucbotFailUids get a
 * Baki-limit error until removed (retry test). No real supplier calls. */
var ucbotCalls = [];
var ucbotFailUids = {};
function startStub() {
  return new Promise(function (resolve) {
    var srv = http.createServer(function (req, res) {
      var chunks = [];
      req.on('data', function (c) { chunks.push(c); });
      req.on('end', function () {
        var body = {};
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (e) {}
        var u = new URL(req.url, 'http://127.0.0.1:3457');
        var out = {};
        if (u.pathname === '/verify') {
          if (String(body.trxid || '').indexOf('MATCH') === 0) { out = { matched: true }; }
          else { out = { matched: false, reason: 'not_found' }; }
        } else if (u.pathname === '/uid') {
          /* live checkuid shape: GET ?uid=... -> {message} is the name */
          var uid = u.searchParams.get('uid') || body.uid;
          if (String(uid) === 'HANGME') { return; /* never respond: stalled upstream */ }
          if (String(uid) === '123456') { out = { message: 'Test Player' }; }
          else { out = { message: 'UID INVALID' }; }
        } else if (u.pathname === '/levelup') {
          if (String(body.productId) === 'HANGME') { return; /* never respond: stalled upstream */ }
          if (String(body.productId) === '42' && String(body.playerid) === '123456') { out = { ok: true, message: 'eligible' }; }
          else { out = { ok: false, message: 'not found' }; }
        } else if (u.pathname === '/api/topup' || u.pathname === '/api/indo') {
          ucbotCalls.push({ path: u.pathname, body: body,
            auth: req.headers.authorization || '' });
          if (ucbotFailUids[String(body.uid)]) {
            res.writeHead(402, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ status: 'error', message: 'Baki limit exceeded' }));
            return;
          }
          out = { status: 'success', nickname: 'Stub Player',
            diamonds_sent: 25, order_id: 'UCB-' + body.orderid };
        } else { out = { ok: false }; }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(out));
      });
    });
    srv.listen(3457, function () { resolve(srv); });
  });
}

function cleanup() {
  /* best-effort: delete test rows via direct RTDB DELETE */
  var RTDB = 'https://as-anamul-default-rtdb.firebaseio.com/adwatch/cfg/kbdtopup';
  var jobs = [];
  function del(p) {
    return fetch(RTDB + p + '.json', { method: 'DELETE' }).catch(function () {});
  }
  created.users.forEach(function (id) { jobs.push(del('/users/' + id)); });
  jobs.push(del('/users_by_phone/' + '880' + PHONE.slice(1)));
  jobs.push(del('/users_by_email/' + EMAIL.replace(/\./g, '_')));
  jobs.push(del('/users_by_email/' + EMAIL2.replace(/\./g, '_')));
  jobs.push(del('/users_by_email/' + EMAIL3.replace(/\./g, '_')));
  jobs.push(del('/users_by_email/' + GOOG_EMAIL.replace(/\./g, '_')));
  jobs.push(del('/users_by_email/' + ('nohook' + runTag + '@example.com').replace(/\./g, '_')));
  created.products.forEach(function (id) { jobs.push(del('/products/' + id)); });
  created.deposits.forEach(function (id) { jobs.push(del('/deposits/' + id)); });
  created.orders.forEach(function (id) { jobs.push(del('/orders/' + id)); });
  created.notices.forEach(function (id) { jobs.push(del('/notices/' + id)); });
  created.banners.forEach(function (id) { jobs.push(del('/banners/' + id)); });
  created.coupons.forEach(function (id) { jobs.push(del('/coupons/' + id)); });
  created.shopOrders.forEach(function (id) { jobs.push(del('/shop_orders/' + id)); });
  created.addresses.forEach(function (id) { jobs.push(del('/addresses/' + id)); });
  created.reviews.forEach(function (id) { jobs.push(del('/reviews/' + id)); });
  function delByUser(coll) {
    return fetch(RTDB + '/' + coll + '.json').then(function (r) { return r.json(); }).then(function (v) {
      if (!v) { return; }
      Object.keys(v).forEach(function (k) {
        if (v[k] && created.users.indexOf(v[k].userId) !== -1) { jobs.push(del('/' + coll + '/' + k)); }
      });
    }).catch(function () {});
  }
  created.codes.forEach(function (c) { jobs.push(del('/referral_codes/' + c)); });
  return Promise.all([delByUser('transactions'), delByUser('coin_logs'), delByUser('video_tasks'), delByUser('referral_codes')]).then(function () {
    return Promise.all(jobs);
  });
}

async function main() {
  stubProc = await startStub();
  serverProc = child.spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: Object.assign({}, process.env, { PORT: String(PORT),
      TOPUP_ADMIN_USER: ADMIN_USER, TOPUP_ADMIN_PASS: ADMIN_PASS,
      TOPUP_VERIFY_URL: 'http://127.0.0.1:3457/verify',
      TOPUP_UID_CHECK_URL: 'http://127.0.0.1:3457/uid',
      TOPUP_LEVELUP_URL: 'http://127.0.0.1:3457/levelup',
      TOPUP_UCBOT_API_KEY: 'ucapi_testkey',
      TOPUP_UCBOT_BASE_URL: 'http://127.0.0.1:3457' }),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  serverProc.stdout.on('data', function (d) { process.stdout.write('[srv] ' + d); });
  serverProc.stderr.on('data', function (d) { process.stdout.write('[srv:err] ' + d); });
  for (var i = 0; i < 30; i++) {
    var h = await req('GET', '/health');
    if (h.status === 200) { break; }
    await wait(500);
  }
  var h0 = await req('GET', '/health');
  check('health 200', h0.status === 200 && h0.body && h0.body.ok === true, JSON.stringify(h0.body));

  /* admin login (wrong + right) */
  var bad = await req('POST', '/api/admin/login', { user: ADMIN_USER, pass: 'wrong' });
  check('admin login wrong -> 401', bad.status === 401);
  var al = await req('POST', '/api/admin/login', { user: ADMIN_USER, pass: ADMIN_PASS });
  check('admin login ok', al.status === 200 && al.body && al.body.token, JSON.stringify(al.body));
  var adminTok = al.body && al.body.token;
  var noAuth = await req('GET', '/api/admin/stats');
  check('admin stats without token -> 401', noAuth.status === 401);

  /* settings */
  var st = await req('GET', '/api/settings');
  check('settings defaults (bkash 01817850826)', st.status === 200 && st.body.settings.bkash === '01817850826', JSON.stringify(st.body));

  /* admin creates a test product */
  var pr = await req('POST', '/api/admin/products',
    { name: 'TEST Diamond Pack', category: 'FF UID TopUp', category_id: 3,
      description: 'test product', fields: ['FF UID'],
      packs: [{ label: '25 Diamond', price: 25 }, { label: '100 Diamond', price: 90 }] }, adminTok);
  check('admin create product', pr.status === 200 && pr.body.product && pr.body.product.id, JSON.stringify(pr.body));
  var pid = pr.body.product.id;
  created.products.push(pid);

  /* public product list shows it */
  var pl = await req('GET', '/api/products');
  var found = (pl.body.products || []).some(function (p) { return p.id === pid; });
  check('public list shows test product', pl.status === 200 && found);

  /* register + login */
  var phone = PHONE;
  var rg = await req('POST', '/api/register', { name: 'Test User', phone: phone, password: 'test1234' });
  check('register ok', rg.status === 200 && rg.body.token, JSON.stringify(rg.body));
  var userId = rg.body.user && rg.body.user.id;
  created.users.push(userId);
  var dup = await req('POST', '/api/register', { name: 'Test User', phone: phone, password: 'test1234' });
  check('duplicate register -> 400', dup.status === 400);
  /* email register + login via identifier (live site uses email login) */
  var rgE = await req('POST', '/api/register', { name: 'Email User', email: EMAIL, password: 'test1234' });
  check('email register ok', rgE.status === 200 && rgE.body.token && rgE.body.user.email === EMAIL, JSON.stringify(rgE.body));
  created.users.push(rgE.body.user.id);
  var lgE = await req('POST', '/api/login', { identifier: EMAIL, password: 'test1234' });
  check('login with email identifier', lgE.status === 200 && lgE.body.token);
  var lgBadE = await req('POST', '/api/login', { identifier: EMAIL, password: 'wrong' });
  check('email login wrong pw -> 401', lgBadE.status === 401);
  var lg = await req('POST', '/api/login', { phone: phone, password: 'test1234' });
  check('login ok', lg.status === 200 && lg.body.token);
  var tok = lg.body.token;
  var badPw = await req('POST', '/api/login', { phone: phone, password: 'nope' });
  check('login wrong pw -> 401', badPw.status === 401);

  /* Google sign-in: POST /api/auth/google (GIS ID token, verified
   * server-side against Google tokeninfo) */
  var gNoBody = await req('POST', '/api/auth/google', {});
  check('google auth missing token -> 400', gNoBody.status === 400, JSON.stringify(gNoBody.body));
  var gGet = await req('GET', '/api/auth/google');
  check('google auth GET -> 401 (not 404)', gGet.status === 401, JSON.stringify(gGet.body));
  var admBefore = await req('GET', '/api/admin/users', null, adminTok);
  var usersBefore = (admBefore.body.users || []).length;
  var gBad = await req('POST', '/api/auth/google', { credential: 'garbage-token' });
  check('google auth garbage token -> 401', gBad.status === 401, JSON.stringify(gBad.body));
  var gBad2 = await req('POST', '/api/auth/google', { credential: 'eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJodHRwczovL2FjY291bnRzLmdvb2dsZS5jb20iLCJhdWQiOiJ3cm9uZy1jbGllbnQtaWQiLCJzdWIiOiIxMjM0NTY3ODkwIiwiZW1haWwiOiJmYWtlQGV4YW1wbGUuY29tIiwiZW1haWxfdmVyaWZpZWQiOnRydWUsImV4cCI6OTk5OTk5OTk5OX0.fake-signature' });
  check('google auth fake JWT -> 401', gBad2.status === 401, JSON.stringify(gBad2.body));
  var admAfter = await req('GET', '/api/admin/users', null, adminTok);
  check('google auth failures create no user', admAfter.status === 200 && (admAfter.body.users || []).length === usersBefore, 'before ' + usersBefore + ' after ' + ((admAfter.body.users || []).length));
  /* Google-only account (empty password_hash) can never use password login */
  var GOOG_UID = 'u_googleonly_' + runTag;
  await fetch('https://as-anamul-default-rtdb.firebaseio.com/adwatch/cfg/kbdtopup/users/' + GOOG_UID + '.json', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: GOOG_UID, name: 'Google Only', phone: '', email: GOOG_EMAIL, password_hash: '', wallet: 0, coins: 0, created_at: new Date().toISOString() }) });
  await fetch('https://as-anamul-default-rtdb.firebaseio.com/adwatch/cfg/kbdtopup/users_by_email/' + GOOG_EMAIL.replace(/\./g, '_') + '.json', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(GOOG_UID) });
  created.users.push(GOOG_UID);
  var lgGoog = await req('POST', '/api/login', { identifier: GOOG_EMAIL, password: 'anything123' });
  check('google-only user password login -> 401', lgGoog.status === 401, JSON.stringify(lgGoog.body));

  /* order with empty wallet -> 400 */
  var o0 = await req('POST', '/api/order', { product_id: pid, pack_label: '25 Diamond', fields: { 'FF UID': '123456' } }, tok);
  check('order without wallet -> 400', o0.status === 400, JSON.stringify(o0.body));

  /* deposit: bad trxid, then good */
  var dBad = await req('POST', '/api/deposit', { provider: 'bkash', amount: 100, trxid: 'ABC', sender: '01817850826' }, tok);
  check('deposit bad trxid -> 400', dBad.status === 400);
  var dOk = await req('POST', '/api/deposit', { provider: 'bkash', amount: 100, trxid: 'T1' + runTag, sender: '01817850826' }, tok);
  check('deposit submit -> pending', dOk.status === 200 && dOk.body.deposit && dOk.body.deposit.status === 'pending', JSON.stringify(dOk.body));
  var depId = dOk.body.deposit.id;
  created.deposits.push(depId);
  var dDup = await req('POST', '/api/deposit', { provider: 'bkash', amount: 100, trxid: 'T1' + runTag, sender: '01817850826' }, tok);
  check('duplicate trxid -> 400', dDup.status === 400);

  /* admin approves deposit -> wallet credited */
  var da = await req('POST', '/api/admin/deposits/' + depId, { action: 'approve' }, adminTok);
  check('admin approve deposit', da.status === 200, JSON.stringify(da.body));
  var me = await req('GET', '/api/me', null, tok);
  check('wallet credited 100', me.status === 200 && me.body.user.wallet === 100, JSON.stringify(me.body));

  /* order now succeeds, wallet deducted */
  var o1 = await req('POST', '/api/order', { product_id: pid, pack_label: '25 Diamond', fields: { 'FF UID': '123456' } }, tok);
  check('order ok', o1.status === 200 && o1.body.order && o1.body.order.status === 'pending', JSON.stringify(o1.body));
  var ordId = o1.body.order.id;
  created.orders.push(ordId);
  var me2 = await req('GET', '/api/me', null, tok);
  check('wallet now 75', me2.status === 200 && me2.body.user.wallet === 75, JSON.stringify(me2.body));

  /* order missing required field -> 400 (wallet untouched) */
  var o2 = await req('POST', '/api/order', { product_id: pid, pack_label: '25 Diamond', fields: {} }, tok);
  check('order missing UID -> 400', o2.status === 400);

  /* admin completes order; admin rejects a second order with refund */
  var oc = await req('POST', '/api/admin/orders/' + ordId, { action: 'complete' }, adminTok);
  check('admin complete order', oc.status === 200, JSON.stringify(oc.body));
  var o3 = await req('POST', '/api/order', { product_id: pid, pack_label: '25 Diamond', fields: { 'FF UID': '999' } }, tok);
  created.orders.push(o3.body.order.id);
  var or = await req('POST', '/api/admin/orders/' + o3.body.order.id, { action: 'reject' }, adminTok);
  check('admin reject order refunds', or.status === 200, JSON.stringify(or.body));
  var me3 = await req('GET', '/api/me', null, tok);
  check('wallet back to 75 after refund', me3.status === 200 && me3.body.user.wallet === 75, JSON.stringify(me3.body));

  /* auto-verify hook (stub gateway): matched TrxID credits instantly,
   * unmatched stays pending for Admin review (fallback only). */
  var dMatch = await req('POST', '/api/deposit', { provider: 'bkash', amount: 50, trxid: 'MATCH' + runTag.slice(0, 5), sender: '01817850826' }, tok);
  check('verify matched -> approved instantly', dMatch.status === 200 && dMatch.body.deposit && dMatch.body.deposit.status === 'approved' && dMatch.body.verify && dMatch.body.verify.state === 'matched', JSON.stringify(dMatch.body));
  created.deposits.push(dMatch.body.deposit.id);
  var meA = await req('GET', '/api/me', null, tok);
  check('wallet credited immediately (75+50=125)', meA.status === 200 && meA.body.user.wallet === 125, JSON.stringify(meA.body));
  var dBad = await req('POST', '/api/deposit', { provider: 'bkash', amount: 50, trxid: 'BAD' + runTag.slice(0, 7), sender: '01817850826' }, tok);
  check('verify mismatch -> stays pending', dBad.status === 200 && dBad.body.deposit && dBad.body.deposit.status === 'pending' && dBad.body.verify && dBad.body.verify.state === 'checking', JSON.stringify(dBad.body));
  created.deposits.push(dBad.body.deposit.id);

  /* deposit reverify: late SMS -> a pending deposit can be checked
   * again with one fast call (no polling). Uses a third user so the
   * main user's exact wallet math below is untouched. */
  var rg3 = await req('POST', '/api/register', { name: 'Reverify User', phone: '014' + runTag, password: 'test1234' });
  check('reverify user register ok', rg3.status === 200 && rg3.body.token, JSON.stringify(rg3.body));
  var tok3 = rg3.body.token;
  var user3Id = rg3.body.user.id;
  created.users.push(user3Id);
  var dRvBad = await req('POST', '/api/deposit', { provider: 'bkash', amount: 40, trxid: 'BADRV' + runTag.slice(0, 5), sender: '01817850826' }, tok3);
  check('reverify setup: mismatch deposit pending', dRvBad.status === 200 && dRvBad.body.deposit && dRvBad.body.deposit.status === 'pending', JSON.stringify(dRvBad.body));
  created.deposits.push(dRvBad.body.deposit.id);
  var rvBad = await req('POST', '/api/deposits/reverify', { deposit_id: dRvBad.body.deposit.id }, tok3);
  check('reverify mismatch stays pending, clear message', rvBad.status === 200 && rvBad.body.deposit && rvBad.body.deposit.status === 'pending' && rvBad.body.verify && rvBad.body.verify.state === 'mismatch' && rvBad.body.message === 'আপনার ট্রানজেকশন আইডি ভুল হয়েছে, আবার চেষ্টা করুন', JSON.stringify(rvBad.body));
  var meRv0 = await req('GET', '/api/me', null, tok3);
  check('reverify mismatch: wallet still 0', meRv0.status === 200 && meRv0.body.user.wallet === 0, JSON.stringify(meRv0.body));
  var rvOther = await req('POST', '/api/deposits/reverify', { deposit_id: dRvBad.body.deposit.id }, tok);
  check('reverify another user deposit -> 404', rvOther.status === 404, JSON.stringify(rvOther.body));
  var rvNoAuth = await req('POST', '/api/deposits/reverify', { deposit_id: dRvBad.body.deposit.id });
  check('reverify without login -> 401', rvNoAuth.status === 401, JSON.stringify(rvNoAuth.body));
  var rvNoId = await req('POST', '/api/deposits/reverify', {}, tok3);
  check('reverify without deposit_id -> 400', rvNoId.status === 400, JSON.stringify(rvNoId.body));
  /* matched on reverify: SMS arrived late — seed a pending row with a
   * MATCH trxid directly (submit would auto-approve it at once). */
  var depRvId = 'dep_rv' + runTag;
  var putRv = await fetch('https://as-anamul-default-rtdb.firebaseio.com/adwatch/cfg/kbdtopup/deposits/' + depRvId + '.json', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: depRvId, userId: user3Id, provider: 'bkash', amount: 30, trxid: 'MATCHRV' + runTag.slice(0, 2), sender: '01817850826', status: 'pending', created_at: new Date().toISOString() }) });
  check('reverify setup: pending MATCH row seeded', putRv.ok, 'put status ' + putRv.status);
  created.deposits.push(depRvId);
  var rvMatch = await req('POST', '/api/deposits/reverify', { deposit_id: depRvId }, tok3);
  check('reverify matched -> approved + credited', rvMatch.status === 200 && rvMatch.body.deposit && rvMatch.body.deposit.status === 'approved' && rvMatch.body.verify && rvMatch.body.verify.state === 'matched', JSON.stringify(rvMatch.body));
  var meRv1 = await req('GET', '/api/me', null, tok3);
  check('reverify matched: wallet 0+30=30', meRv1.status === 200 && meRv1.body.user.wallet === 30, JSON.stringify(meRv1.body));
  var rvAgain = await req('POST', '/api/deposits/reverify', { deposit_id: depRvId }, tok3);
  check('reverify after match -> 400', rvAgain.status === 400, JSON.stringify(rvAgain.body));
  var meRv2 = await req('GET', '/api/me', null, tok3);
  check('reverify twice: wallet still 30 (credited once)', meRv2.status === 200 && meRv2.body.user.wallet === 30, JSON.stringify(meRv2.body));
  var rvNonPending = await req('POST', '/api/deposits/reverify', { deposit_id: depId }, tok);
  check('reverify approved deposit -> 400', rvNonPending.status === 400, JSON.stringify(rvNonPending.body));
  /* clean up the third user's phone index (cleanup() only knows the first) */
  await fetch('https://as-anamul-default-rtdb.firebaseio.com/adwatch/cfg/kbdtopup/users_by_phone/88014' + runTag + '.json', { method: 'DELETE' }).catch(function () {});

  /* UID lookup (stub): real name for a known UID, 404 for unknown */
  var uc1 = await req('POST', '/api/uid-check', { uid: '123456' });
  check('uid-check known UID -> real name', uc1.status === 200 && uc1.body.name === 'Test Player', JSON.stringify(uc1.body));
  var uc2 = await req('POST', '/api/uid-check', { uid: '999999' });
  check('uid-check unknown UID -> 404', uc2.status === 404);
  /* hanging upstream must answer within ~8 s (lookup timeout), never hang */
  var tHang = Date.now();
  var ucHang = await reqTimeout('POST', '/api/uid-check', { uid: 'HANGME' }, 15000);
  var ucHangMs = Date.now() - tHang;
  check('uid-check stalled upstream -> 502 within 12s', ucHang.status === 502 && ucHangMs < 12000, 'status ' + ucHang.status + ' in ' + ucHangMs + 'ms');

  /* banners: admin create -> public list -> admin delete */
  var bn = await req('POST', '/api/admin/banners', { image: '/images/banner-1.jpg', link: '', sort: 9 }, adminTok);
  check('admin create banner', bn.status === 200 && bn.body.banner && bn.body.banner.id, JSON.stringify(bn.body));
  created.banners.push(bn.body.banner.id);
  var bnL = await req('GET', '/api/banners');
  var bnFound = (bnL.body.banners || []).some(function (b) { return b.id === bn.body.banner.id; });
  check('public banners show it', bnL.status === 200 && bnFound);
  var bnD = await req('DELETE', '/api/admin/banners/' + bn.body.banner.id, null, adminTok);
  check('admin delete banner', bnD.status === 200);

  /* block/unblock: blocked user cannot log in; unblocked can */
  var blk = await req('POST', '/api/admin/users/' + userId, { action: 'block' }, adminTok);
  check('admin block user', blk.status === 200, JSON.stringify(blk.body));
  var lgBlk = await req('POST', '/api/login', { phone: phone, password: 'test1234' });
  check('blocked login -> 403', lgBlk.status === 403);
  var ordBlk = await req('POST', '/api/order', { product_id: pid, pack_label: '25 Diamond', fields: { 'FF UID': '123456' } }, tok);
  check('blocked order -> 403', ordBlk.status === 403);
  var unblk = await req('POST', '/api/admin/users/' + userId, { action: 'unblock' }, adminTok);
  check('admin unblock user', unblk.status === 200);
  var lgUn = await req('POST', '/api/login', { phone: phone, password: 'test1234' });
  check('login works after unblock', lgUn.status === 200 && lgUn.body.token);
  tok = lgUn.body.token;

  /* stock: out-of-stock pack cannot be ordered */
  var prS = await req('POST', '/api/admin/products',
    { name: 'TEST Stock Pack', category: 'FF UID TopUp', category_id: 3,
      packs: [{ label: 'Gone Pack', price: 10, in_stock: false }] }, adminTok);
  check('admin create out-of-stock product', prS.status === 200 && prS.body.product.id, JSON.stringify(prS.body));
  created.products.push(prS.body.product.id);
  var oS = await req('POST', '/api/order', { product_id: prS.body.product.id, pack_label: 'Gone Pack', fields: { 'FF UID': '1' } }, tok);
  check('out-of-stock order -> 400', oS.status === 400, JSON.stringify(oS.body));

  /* admin search: orders + deposits by text */
  var sq1 = await req('GET', '/api/admin/orders?q=25%20Diamond', null, adminTok);
  check('admin order search finds test order', sq1.status === 200 && (sq1.body.orders || []).length >= 1, JSON.stringify(sq1.body).slice(0, 200));
  var sq2 = await req('GET', '/api/admin/deposits?q=MATCH' + runTag.slice(0, 5) + '', null, adminTok);
  check('admin deposit search finds matched deposit', sq2.status === 200 && (sq2.body.deposits || []).length >= 1);

  /* leaderboard + notices */
  var lb = await req('GET', '/api/leaderboard?period=monthly');
  check('leaderboard lists completed buyer', lb.status === 200 && (lb.body.users || []).length >= 1, JSON.stringify(lb.body));
  var nt = await req('POST', '/api/admin/notices', { text: 'TEST notice' }, adminTok);
  check('admin create notice', nt.status === 200 && nt.body.notice && nt.body.notice.id, JSON.stringify(nt.body));
  created.notices.push(nt.body.notice.id);
  var nl = await req('GET', '/api/notices');
  var nfound = (nl.body.notices || []).some(function (n) { return n.id === nt.body.notice.id; });
  check('public notices show it', nl.status === 200 && nfound);

  /* admin edit product price */
  var pe = await req('PUT', '/api/admin/products/' + pid, { packs: [{ label: '25 Diamond', price: 30 }] }, adminTok);
  check('admin edit product price', pe.status === 200 && pe.body.product.packs[0].price === 30, JSON.stringify(pe.body));

  /* user change password */
  var cp = await req('POST', '/api/change-password', { old_password: 'test1234', new_password: 'test5678' }, tok);
  check('change password', cp.status === 200, JSON.stringify(cp.body));
  var lg2 = await req('POST', '/api/login', { phone: phone, password: 'test5678' });
  check('login with new password', lg2.status === 200 && lg2.body.token);

  /* Binance deposit (live Add Money method): TrxID min 6 chars, pending */
  var dBin = await req('POST', '/api/deposit', { provider: 'binance', amount: 100, trxid: 'BIN' + runTag.slice(0, 7), sender: 'binance-addr' }, tok);
  check('binance deposit -> pending', dBin.status === 200 && dBin.body.deposit && dBin.body.deposit.status === 'pending', JSON.stringify(dBin.body));
  created.deposits.push(dBin.body.deposit.id);

  /* deposit status poll (live: GET /api/addmoney/status?trxid=, 5 s poll) */
  var ds1 = await req('GET', '/api/deposit/status?trxid=MATCH' + runTag.slice(0, 5), null, tok);
  check('deposit status matched -> credited', ds1.status === 200 && ds1.body.status === 'credited', JSON.stringify(ds1.body));
  var ds2 = await req('GET', '/api/deposit/status?trxid=NOPE123456', null, tok);
  check('deposit status unknown -> 404', ds2.status === 404);

  /* level-up check (stub, live: POST /api/checkbdlevelup) */
  var lv = await req('POST', '/api/levelup-check', { product_id: '42', player_id: '123456' });
  check('levelup-check eligible', lv.status === 200 && lv.body.data && lv.body.data.ok === true, JSON.stringify(lv.body));
  var tLvHang = Date.now();
  var lvHang = await reqTimeout('POST', '/api/levelup-check', { product_id: 'HANGME', player_id: '123456' }, 15000);
  var lvHangMs = Date.now() - tLvHang;
  check('levelup-check stalled upstream -> 502 within 12s', lvHang.status === 502 && lvHangMs < 12000, 'status ' + lvHang.status + ' in ' + lvHangMs + 'ms');

  /* coupons: admin create -> validate -> order with 10% off (pack now 30) */
  var cp1 = await req('POST', '/api/admin/coupons', { code: 'TEST10', discount_pct: 10 }, adminTok);
  check('admin create coupon', cp1.status === 200 && cp1.body.coupon && cp1.body.coupon.id, JSON.stringify(cp1.body));
  created.coupons.push(cp1.body.coupon.id);
  var cpv = await req('POST', '/api/coupon/validate', { code: 'test10' });
  check('coupon validate (case-insensitive)', cpv.status === 200 && cpv.body.valid === true && cpv.body.discount_pct === 10, JSON.stringify(cpv.body));
  var cpvBad = await req('POST', '/api/coupon/validate', { code: 'NOPE' });
  check('coupon validate bad -> 404', cpvBad.status === 404);
  var oCp = await req('POST', '/api/order', { product_id: pid, pack_label: '25 Diamond', fields: { 'FF UID': '123456' }, coupon_code: 'TEST10' }, tok);
  check('order with coupon 30 -> 27', oCp.status === 200 && oCp.body.order && oCp.body.order.price === 27, JSON.stringify(oCp.body));
  created.orders.push(oCp.body.order.id);
  var meCp = await req('GET', '/api/me', null, tok);
  check('wallet 125-27=98 after coupon order', meCp.status === 200 && meCp.body.user.wallet === 98, JSON.stringify(meCp.body));
  var oCpDone = await req('POST', '/api/admin/orders/' + oCp.body.order.id, { action: 'complete' }, adminTok);
  check('admin complete coupon order', oCpDone.status === 200);

  /* search + recent orders (live homepage feed) */
  var sr = await req('GET', '/api/search?q=FF');
  var srFound = (sr.body.products || []).some(function (p) { return String(p.name).indexOf('FF') !== -1; });
  check('search FF finds products', sr.status === 200 && srFound, JSON.stringify(sr.body).slice(0, 200));
  var ro = await req('GET', '/api/recent-orders');
  var roFound = (ro.body.orders || []).some(function (o) { return o.packLabel === '25 Diamond' && o.price === 27; });
  check('recent-orders shows completed order', ro.status === 200 && roFound, JSON.stringify(ro.body).slice(0, 300));

  /* Instant Pay (TrxID gateway, video flow): order create -> pay page,
   * verify with the stub hook (MATCH* = matched, anything else = not
   * found). The SSLCommerz hosted checkout stays in the code for later
   * use but is NOT the live Instant Pay route anymore. */
  var ip = await req('POST', '/api/pay/instant', { product_id: pid, pack_label: '25 Diamond', fields: { 'FF UID': '123456' } }, tok);
  check('instant order create -> pending + pay_url', ip.status === 200 && ip.body.order && ip.body.order.status === 'pending' && ip.body.order.pay_method === 'instant-trx' && ip.body.pay_url === '/pay.html?order=' + ip.body.order.id, JSON.stringify(ip.body));
  var instOrdId = ip.body.order.id;
  created.orders.push(instOrdId);
  check('instant order price 30 (no wallet debit)', ip.body.order.price === 30, JSON.stringify(ip.body.order));
  var meIp = await req('GET', '/api/me', null, tok);
  check('wallet unchanged by instant order (still 98)', meIp.status === 200 && meIp.body.user.wallet === 98, JSON.stringify(meIp.body));
  var st = await req('GET', '/api/settings');
  check('settings instant_pay_enabled true (TrxID flow always on)', st.status === 200 && st.body.settings.instant_pay_enabled === true, JSON.stringify(st.body.settings));
  var po = await req('GET', '/api/pay/order?order_id=' + instOrdId, null, tok);
  check('pay order lookup (own order)', po.status === 200 && po.body.order && po.body.order.id === instOrdId, JSON.stringify(po.body));
  var poBad = await req('GET', '/api/pay/order?order_id=ord_nope', null, tok);
  check('pay order lookup unknown -> 404', poBad.status === 404);
  var poNoAuth = await req('GET', '/api/pay/order?order_id=' + instOrdId);
  check('pay order lookup without login -> 401', poNoAuth.status === 401);
  var vfFake = await req('POST', '/api/pay/verify', { order_id: instOrdId, provider: 'nagad', trxid: 'FAKE' + runTag.slice(0, 6) }, tok);
  check('verify fake TrxID -> not_found, order stays pending', vfFake.status === 200 && vfFake.body.verified === false && vfFake.body.reason === 'not_found' && vfFake.body.message === 'ট্রানজেকশন আইডি পাওয়া যায়নি। কয়েক মিনিট পর আবার চেষ্টা করুন।', JSON.stringify(vfFake.body));
  var poStill = await req('GET', '/api/pay/order?order_id=' + instOrdId, null, tok);
  check('order still pending after fake verify', poStill.status === 200 && poStill.body.order.status === 'pending', JSON.stringify(poStill.body));
  var vfMatchTrx = 'MATCH' + runTag.slice(0, 5);
  var vfMatch = await req('POST', '/api/pay/verify', { order_id: instOrdId, provider: 'nagad', trxid: vfMatchTrx }, tok);
  check('verify matched TrxID -> order completed', vfMatch.status === 200 && vfMatch.body.verified === true && vfMatch.body.reason === 'matched' && vfMatch.body.order.status === 'completed', JSON.stringify(vfMatch.body));
  var meIp2 = await req('GET', '/api/me', null, tok);
  check('wallet unchanged by matched instant pay (still 98)', meIp2.status === 200 && meIp2.body.user.wallet === 98, JSON.stringify(meIp2.body));
  var ip2 = await req('POST', '/api/pay/instant', { product_id: pid, pack_label: '25 Diamond', fields: { 'FF UID': '123456' } }, tok);
  created.orders.push(ip2.body.order.id);
  var vfDup = await req('POST', '/api/pay/verify', { order_id: ip2.body.order.id, provider: 'nagad', trxid: vfMatchTrx }, tok);
  check('verify duplicate TrxID -> 400 duplicate', vfDup.status === 400 && vfDup.body.reason === 'duplicate', JSON.stringify(vfDup.body));
  var vfDone = await req('POST', '/api/pay/verify', { order_id: instOrdId, provider: 'nagad', trxid: 'MATCH' + runTag.slice(0, 5) + 'X' }, tok);
  check('verify on completed order -> 400', vfDone.status === 400, JSON.stringify(vfDone.body));
  var ipBad = await req('POST', '/api/pay/instant', { product_id: pid, pack_label: 'No Such Pack', fields: { 'FF UID': '123456' } }, tok);
  check('instant order bad pack -> 400', ipBad.status === 400);

  /* deposit limits (old site: min 10 / max 50000) */
  var dMin = await req('POST', '/api/deposit', { provider: 'bkash', amount: 10, trxid: 'MIN' + runTag.slice(0, 7), sender: '01817850826' }, tok);
  check('deposit ৳10 ok (new min)', dMin.status === 200 && dMin.body.deposit && dMin.body.deposit.amount === 10, JSON.stringify(dMin.body));
  created.deposits.push(dMin.body.deposit.id);
  var dTooSmall = await req('POST', '/api/deposit', { provider: 'bkash', amount: 9, trxid: 'SMALL' + runTag.slice(0, 5), sender: '01817850826' }, tok);
  check('deposit ৳9 -> 400', dTooSmall.status === 400, JSON.stringify(dTooSmall.body));
  var dTooBig = await req('POST', '/api/deposit', { provider: 'bkash', amount: 50001, trxid: 'BIG' + runTag.slice(0, 7), sender: '01817850826' }, tok);
  check('deposit ৳50001 -> 400', dTooBig.status === 400, JSON.stringify(dTooBig.body));

  /* SSLCommerz callbacks without creds: redirect to the right pages */
  var ps = await req('GET', '/api/pay/success?tran_id=' + ordId);
  check('pay success without creds -> 302 to /paymentsuccess', ps.status === 302 && String(ps.headers.location || '').indexOf('/paymentsuccess') === 0, JSON.stringify(ps.headers));
  var pf = await req('GET', '/api/pay/fail?tran_id=' + ordId);
  check('pay fail -> 302 to /paymentfailed', pf.status === 302 && String(pf.headers.location || '').indexOf('/paymentfailed') === 0, JSON.stringify(pf.headers));
  var pc = await req('GET', '/api/pay/cancel?tran_id=' + ordId);
  check('pay cancel -> 302 to /paymentfailed', pc.status === 302 && String(pc.headers.location || '').indexOf('/paymentfailed') === 0);
  var pi = await req('POST', '/api/pay/ipn', { tran_id: ordId, val_id: 'x' });
  check('pay ipn without creds -> ok:false', pi.status === 200 && pi.body && pi.body.ok === false, JSON.stringify(pi.body));

  /* search suggestions alias */
  var ss = await req('GET', '/api/search-suggestions?q=FF');
  check('search-suggestions alias works', ss.status === 200 && (ss.body.products || []).length >= 1, JSON.stringify(ss.body).slice(0, 200));

  /* coins: /api/me carries coins (0 at start) */
  var meCoins0 = await req('GET', '/api/me', null, tok);
  check('me carries coins field', meCoins0.status === 200 && meCoins0.body.user && meCoins0.body.user.coins === 0, JSON.stringify(meCoins0.body));

  /* profile (old site): /api/me carries total_topup, income_balance, support_pin */
  check('me carries profile fields (total_topup, income_balance, 5-digit support_pin)', meCoins0.status === 200 && typeof meCoins0.body.total_topup === 'number' && typeof meCoins0.body.income_balance === 'number' && typeof meCoins0.body.support_pin === 'string' && meCoins0.body.support_pin.length === 5, JSON.stringify(meCoins0.body));

  /* daily claim +50 once per day */
  var dc1 = await req('POST', '/api/daily-claim', {}, tok);
  check('daily claim +50 coins', dc1.status === 200 && dc1.body.claimed === 50 && dc1.body.coins === 50, JSON.stringify(dc1.body));
  var dc2 = await req('POST', '/api/daily-claim', {}, tok);
  check('daily claim twice -> 400', dc2.status === 400);

  /* spin: status + one spin per day, prize from settings list */
  var sp0 = await req('GET', '/api/spin/status', null, tok);
  check('spin status can_spin true', sp0.status === 200 && sp0.body.can_spin === true && (sp0.body.prizes || []).indexOf(50) !== -1, JSON.stringify(sp0.body));
  var sp1 = await req('POST', '/api/spin', {}, tok);
  check('spin wins a listed prize', sp1.status === 200 && [0, 10, 50, 100, 500].indexOf(sp1.body.prize) !== -1, JSON.stringify(sp1.body));
  var sp2 = await req('POST', '/api/spin', {}, tok);
  check('second spin same day -> 400', sp2.status === 400);
  var meCoins1 = await req('GET', '/api/me', null, tok);
  var coinsAfterSpin = meCoins1.body.user.coins;
  check('coins after claim+spin = 50+prize', coinsAfterSpin === 50 + sp1.body.prize, JSON.stringify(meCoins1.body));
  /* spin status carries wheel segments (coins + offer prizes) and history */
  var spSt = await req('GET', '/api/spin/status', null, tok);
  check('spin status has wheel segments incl offers', spSt.status === 200 && Array.isArray(spSt.body.segments) && spSt.body.segments.length >= 5 && spSt.body.segments.some(function (g) { return g.kind === 'offer'; }) && Array.isArray(spSt.body.history), JSON.stringify(spSt.body).slice(0, 300));
  check('spin status history has the spin result', spSt.status === 200 && (spSt.body.history || []).some(function (e) { return e.kind === sp1.body.kind && (e.prize === sp1.body.prize || e.price === sp1.body.offer_price); }), JSON.stringify(spSt.body.history || []).slice(0, 300));
  check('spin result has kind + segment + count', sp1.status === 200 && (sp1.body.kind === 'coins' || sp1.body.kind === 'offer') && typeof sp1.body.segment === 'number' && sp1.body.segment_count === spSt.body.segments.length, JSON.stringify(sp1.body).slice(0, 300));

  /* coin order without enough coins -> 400 (product 46 needs 5000) */
  var oc0 = await req('POST', '/api/orderscoin', { product_id: '46', pack_label: '25 Diamond 💎', fields: { 'এখানে আইডি কোড দিন ।': '123456' } }, tok);
  check('coin order without enough coins -> 400', oc0.status === 400, JSON.stringify(oc0.body));

  /* coin redeem below min -> 400 */
  var cr0 = await req('POST', '/api/coins/redeem', { coins: 100 }, tok);
  check('coin redeem below 5000 min -> 400', cr0.status === 400, JSON.stringify(cr0.body));

  /* referral: second user, set referrer = first user; self-ref rejected */
  var rg2 = await req('POST', '/api/register', { name: 'Ref User', email: EMAIL2, password: 'test1234' });
  check('second user register ok', rg2.status === 200 && rg2.body.token, JSON.stringify(rg2.body));
  var user2Id = rg2.body.user.id;
  created.users.push(user2Id);
  var tok2 = rg2.body.token;
  var rfSelf = await req('POST', '/api/updaterefrl', { ref: user2Id }, tok2);
  check('self referral -> 400', rfSelf.status === 400, JSON.stringify(rfSelf.body));
  var rf1 = await req('POST', '/api/updaterefrl', { ref: userId }, tok2);
  check('updaterefrl records referrer', rf1.status === 200 && rf1.body.referred_by === userId, JSON.stringify(rf1.body));
  var rf2 = await req('POST', '/api/updaterefrl', { ref: userId }, tok2);
  check('updaterefrl second time keeps first referrer', rf2.status === 200 && rf2.body.referred_by === userId, JSON.stringify(rf2.body));

  /* ---- pass 5: referral codes, profile, video task, redeem rate, cancel ---- */
  /* redeem rate is the original's rule: 500 coins = ৳1 (100 coins = 0.2 TK) */
  var stRate = await req('GET', '/api/settings');
  check('settings coin_redeem_rate is 500 (original rule)', stRate.status === 200 && stRate.body.settings.coin_redeem_rate === 500 && stRate.body.settings.min_redeem === 5000, JSON.stringify(stRate.body.settings));
  /* referral code: /api/me carries a cuid-style code + /rfl/ link */
  var meCode = await req('GET', '/api/me', null, tok);
  var myCode = meCode.body && meCode.body.user && meCode.body.user.referral_code;
  check('me carries referral_code + referral_link', meCode.status === 200 && typeof myCode === 'string' && /^c[a-z0-9]{24}$/.test(myCode) && meCode.body.referral_link === '/rfl/' + myCode, JSON.stringify(meCode.body));
  if (myCode) { created.codes.push(myCode); }
  var byCode = await req('GET', '/api/referral/by-code?code=' + myCode);
  check('referral by-code resolves to Test User', byCode.status === 200 && byCode.body.name === 'Test User', JSON.stringify(byCode.body));
  var byCodeBad = await req('GET', '/api/referral/by-code?code=cbadcodebadcodebadcode00');
  check('referral by-code bad code -> 404', byCodeBad.status === 404, JSON.stringify(byCodeBad.body));
  var rflPage = await req('GET', '/rfl/' + myCode);
  check('GET /rfl/<code> serves the referral page', rflPage.status === 200 && rflPage.text.indexOf('রেফারেল') !== -1, rflPage.text.slice(0, 200));
  /* third user joins via the code (not the raw user id) */
  var rg3 = await req('POST', '/api/register', { name: 'Ref Code User', email: EMAIL3, password: 'test1234' });
  check('third user register ok', rg3.status === 200 && rg3.body.token, JSON.stringify(rg3.body));
  var user3Id = rg3.body.user.id;
  created.users.push(user3Id);
  if (rg3.body.user.referral_code) { created.codes.push(rg3.body.user.referral_code); }
  var tok3 = rg3.body.token;
  var rfCodeBad = await req('POST', '/api/updaterefrl', { ref: 'cbadcodebadcodebadcode00' }, tok3);
  check('updaterefrl bad code -> 404', rfCodeBad.status === 404, JSON.stringify(rfCodeBad.body));
  var rfCode = await req('POST', '/api/updaterefrl', { ref: myCode }, tok3);
  check('updaterefrl with /rfl/ code records referrer', rfCode.status === 200 && rfCode.body.referred_by === userId, JSON.stringify(rfCode.body));
  var rfCodeLocked = await req('POST', '/api/updaterefrl', { ref: 'cbadcodebadcodebadcode00' }, tok3);
  check('updaterefrl after set keeps first referrer', rfCodeLocked.status === 200 && rfCodeLocked.body.referred_by === userId, JSON.stringify(rfCodeLocked.body));
  /* profile update: rename + Telegram username, then restore the name */
  var puBad = await req('POST', '/api/profile/update', { telegram: 'bad name!' }, tok);
  check('profile update bad telegram -> 400', puBad.status === 400, JSON.stringify(puBad.body));
  var puShort = await req('POST', '/api/profile/update', { name: 'X' }, tok);
  check('profile update short name -> 400', puShort.status === 400, JSON.stringify(puShort.body));
  var pu1 = await req('POST', '/api/profile/update', { name: 'Test User Renamed', telegram: 'testuser_tg' }, tok);
  check('profile update ok', pu1.status === 200 && pu1.body.user.name === 'Test User Renamed' && pu1.body.user.telegram === 'testuser_tg', JSON.stringify(pu1.body));
  var mePu = await req('GET', '/api/me', null, tok);
  check('me shows renamed profile + telegram', mePu.status === 200 && mePu.body.user.name === 'Test User Renamed' && mePu.body.user.telegram === 'testuser_tg', JSON.stringify(mePu.body));
  var puBack = await req('POST', '/api/profile/update', { name: 'Test User' }, tok);
  check('profile name restored', puBack.status === 200 && puBack.body.user.name === 'Test User', JSON.stringify(puBack.body));
  /* video task: submit -> second submit blocked -> admin approve credits 5000 once */
  var vtBad = await req('POST', '/api/video-task/submit', { video_url: 'not a url' }, tok2);
  check('video task bad url -> 400', vtBad.status === 400, JSON.stringify(vtBad.body));
  var vt1 = await req('POST', '/api/video-task/submit', { video_url: 'https://youtu.be/test123' }, tok2);
  check('video task submit ok (pending)', vt1.status === 200 && vt1.body.task && vt1.body.task.status === 'pending', JSON.stringify(vt1.body));
  var vtTaskId = vt1.body.task.id;
  var vt2 = await req('POST', '/api/video-task/submit', { video_url: 'https://youtu.be/test456' }, tok2);
  check('video task second while pending -> 400', vt2.status === 400, JSON.stringify(vt2.body));
  var vtMine = await req('GET', '/api/video-task/mine', null, tok2);
  check('video task mine lists it', vtMine.status === 200 && (vtMine.body.tasks || []).some(function (x) { return x.id === vtTaskId; }), JSON.stringify(vtMine.body));
  var vtAdm = await req('GET', '/api/admin/video-tasks', null, adminTok);
  check('admin video tasks lists it', vtAdm.status === 200 && (vtAdm.body.tasks || []).some(function (x) { return x.id === vtTaskId; }), JSON.stringify(vtAdm.body).slice(0, 300));
  var vtAp = await req('POST', '/api/admin/video-tasks/' + vtTaskId, { action: 'approve' }, adminTok);
  check('admin approve video task credits 5000', vtAp.status === 200 && vtAp.body.credited === 5000, JSON.stringify(vtAp.body));
  var meVt = await req('GET', '/api/me', null, tok2);
  check('user2 coins 5000 after video approve', meVt.status === 200 && meVt.body.user.coins === 5000, JSON.stringify(meVt.body));
  var vtAp2 = await req('POST', '/api/admin/video-tasks/' + vtTaskId, { action: 'approve' }, adminTok);
  check('admin approve twice -> 400 (no double credit)', vtAp2.status === 400, JSON.stringify(vtAp2.body));
  var meVt2 = await req('GET', '/api/me', null, tok2);
  check('user2 coins still 5000 after double approve', meVt2.status === 200 && meVt2.body.user.coins === 5000, JSON.stringify(meVt2.body));
  var vt3 = await req('POST', '/api/video-task/submit', { video_url: 'https://youtu.be/test789' }, tok2);
  check('video task submit again after decision ok', vt3.status === 200 && vt3.body.task.status === 'pending', JSON.stringify(vt3.body));
  var vtRj = await req('POST', '/api/admin/video-tasks/' + vt3.body.task.id, { action: 'reject', note: 'not about the site' }, adminTok);
  check('admin reject video task ok', vtRj.status === 200 && vtRj.body.task.status === 'rejected', JSON.stringify(vtRj.body));
  var meVt3 = await req('GET', '/api/me', null, tok2);
  check('user2 coins still 5000 after reject', meVt3.status === 200 && meVt3.body.user.coins === 5000, JSON.stringify(meVt3.body));
  /* redeem at the real rate: 5000 coins -> ৳10 (not ৳50) */
  var meW0 = await req('GET', '/api/me', null, tok2);
  var wBefore = meW0.body.user.wallet;
  var cr5k = await req('POST', '/api/coins/redeem', { coins: 5000 }, tok2);
  check('redeem 5000 coins -> ৳10 at rate 500', cr5k.status === 200 && cr5k.body.credited === 10 && cr5k.body.coins_used === 5000, JSON.stringify(cr5k.body));
  var meW1 = await req('GET', '/api/me', null, tok2);
  check('wallet +10 and coins 0 after redeem', meW1.status === 200 && meW1.body.user.wallet === wBefore + 10 && meW1.body.user.coins === 0, JSON.stringify(meW1.body));
  var crAgain = await req('POST', '/api/coins/redeem', { coins: 5000 }, tok2);
  check('redeem with 0 coins -> 400 insufficient', crAgain.status === 400, JSON.stringify(crAgain.body));
  var setCoins = await fetch('https://as-anamul-default-rtdb.firebaseio.com/adwatch/cfg/kbdtopup/users/' + user2Id + '.json', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ coins: 10000 }) });
  check('seed 10000 coins on user2', setCoins.status === 200, 'got ' + setCoins.status);
  var cr6k = await req('POST', '/api/coins/redeem', { coins: 6000 }, tok2);
  check('redeem 6000 coins -> ৳12 at rate 500', cr6k.status === 200 && cr6k.body.credited === 12 && cr6k.body.coins_used === 6000, JSON.stringify(cr6k.body));
  var meW2 = await req('GET', '/api/me', null, tok2);
  check('coins 4000 after partial redeem', meW2.status === 200 && meW2.body.user.coins === 4000, JSON.stringify(meW2.body));
  var crIns = await req('POST', '/api/coins/redeem', { coins: 5000 }, tok2);
  check('redeem 5000 with 4000 balance -> 400 insufficient', crIns.status === 400 && String(crIns.body.msg || '').indexOf('কয়েন কম আছে') !== -1, JSON.stringify(crIns.body));
  /* coin history: video reward + redeems, paginated */
  var ch0 = await req('GET', '/api/coin-history', null);
  check('coin history unauth -> 401', ch0.status === 401, JSON.stringify(ch0.body));
  var ch1 = await req('GET', '/api/coin-history?page=1&per=2', null, tok2);
  check('coin history page 1 (2 per page)', ch1.status === 200 && (ch1.body.logs || []).length === 2 && ch1.body.total >= 3 && ch1.body.pages >= 2, JSON.stringify(ch1.body));
  var chAll = await req('GET', '/api/coin-history?per=50', null, tok2);
  check('coin history all: video_reward + redeem entries', chAll.status === 200 && (chAll.body.logs || []).some(function (x) { return x.type === 'video_reward' && x.amount === 5000; }) && (chAll.body.logs || []).some(function (x) { return x.type === 'redeem' && x.amount === -5000; }), JSON.stringify(chAll.body).slice(0, 400));
  /* pay cancel: buyer cancels a pending instant order for real */
  var ipC = await req('POST', '/api/pay/instant', { product_id: pid, pack_label: '25 Diamond', fields: { 'FF UID': '123456' } }, tok);
  check('instant order for cancel test', ipC.status === 200 && ipC.body.order, JSON.stringify(ipC.body));
  var cancelOrdId = ipC.body.order.id;
  created.orders.push(cancelOrdId);
  var pcUnauth = await req('POST', '/api/pay/cancel', { order_id: cancelOrdId });
  check('pay cancel unauth -> 401', pcUnauth.status === 401, JSON.stringify(pcUnauth.body));
  var pcOther = await req('POST', '/api/pay/cancel', { order_id: cancelOrdId }, tok2);
  check('pay cancel other user -> 403', pcOther.status === 403, JSON.stringify(pcOther.body));
  var pc1 = await req('POST', '/api/pay/cancel', { order_id: cancelOrdId }, tok);
  check('pay cancel own pending order ok', pc1.status === 200 && pc1.body.cancelled === true, JSON.stringify(pc1.body));
  var pcGet = await req('GET', '/api/pay/order?order_id=' + cancelOrdId, null, tok);
  check('cancelled order reads cancelled', pcGet.status === 200 && pcGet.body.order.status === 'cancelled', JSON.stringify(pcGet.body));
  var pc2 = await req('POST', '/api/pay/cancel', { order_id: cancelOrdId }, tok);
  check('pay cancel twice -> 400', pc2.status === 400, JSON.stringify(pc2.body));

  /* level bonus: big order (2500) completes -> Bronze 0.1% = ৳3 bonus */
  var prL = await req('POST', '/api/admin/products',
    { name: 'TEST Level Pack', category: 'FF UID TopUp', category_id: 3,
      packs: [{ label: 'Big Pack', price: 2500 }] }, adminTok);
  check('admin create level-test product', prL.status === 200 && prL.body.product.id, JSON.stringify(prL.body));
  created.products.push(prL.body.product.id);
  var dLv = await req('POST', '/api/deposit', { provider: 'bkash', amount: 2500, trxid: 'LVL' + runTag.slice(0, 7), sender: '01817850826' }, tok);
  check('level deposit submit', dLv.status === 200 && dLv.body.deposit, JSON.stringify(dLv.body));
  created.deposits.push(dLv.body.deposit.id);
  var dLvA = await req('POST', '/api/admin/deposits/' + dLv.body.deposit.id, { action: 'approve' }, adminTok);
  check('level deposit approved', dLvA.status === 200, JSON.stringify(dLvA.body));
  var oLv = await req('POST', '/api/order', { product_id: prL.body.product.id, pack_label: 'Big Pack', fields: {} }, tok);
  check('level order ok (wallet 98+2500-2500=98)', oLv.status === 200 && oLv.body.order, JSON.stringify(oLv.body));
  created.orders.push(oLv.body.order.id);
  var oLvC = await req('POST', '/api/admin/orders/' + oLv.body.order.id, { action: 'complete' }, adminTok);
  check('level order complete', oLvC.status === 200, JSON.stringify(oLvC.body));
  var meLv = await req('GET', '/api/me', null, tok);
  check('level bonus credited: wallet 98+3=101, level Bronze', meLv.status === 200 && meLv.body.user.wallet === 101 && meLv.body.level && meLv.body.level.name === 'Bronze' && meLv.body.lifetime_spend === 2582, JSON.stringify(meLv.body)); /* 2582 = 2552 + ৳30 instant-pay order completed earlier (matched verify) */

  /* referral bonus: referred user's FIRST completed order pays referrer +500 coins */
  var dR = await req('POST', '/api/deposit', { provider: 'bkash', amount: 100, trxid: 'REF' + runTag.slice(0, 7), sender: '01817850826' }, tok2);
  created.deposits.push(dR.body.deposit.id);
  var dRA = await req('POST', '/api/admin/deposits/' + dR.body.deposit.id, { action: 'approve' }, adminTok);
  check('referral user deposit approved', dRA.status === 200, JSON.stringify(dRA.body));
  var oR = await req('POST', '/api/order', { product_id: pid, pack_label: '25 Diamond', fields: { 'FF UID': '123456' } }, tok2);
  check('referral user order ok', oR.status === 200 && oR.body.order, JSON.stringify(oR.body));
  created.orders.push(oR.body.order.id);
  var oRC = await req('POST', '/api/admin/orders/' + oR.body.order.id, { action: 'complete' }, adminTok);
  check('referral user order complete', oRC.status === 200, JSON.stringify(oRC.body));
  var meRef = await req('GET', '/api/me', null, tok);
  check('referrer got +500 coins', meRef.status === 200 && meRef.body.user.coins === coinsAfterSpin + 500, JSON.stringify(meRef.body));

  /* leaderboard tier: lifetime 2552 -> Bronze */
  var lbT = await req('GET', '/api/leaderboard?period=all');
  var lbMe = (lbT.body.users || []).filter(function (x) { return x.name === 'Test User'; })[0];
  check('leaderboard tier Bronze for Test User', lbT.status === 200 && lbMe && lbMe.tier === 'Bronze', JSON.stringify(lbT.body));

  /* shop order: wallet pay, admin list + complete; second one rejected + refunded */
  var so1 = await req('POST', '/api/shoporder', { items: [{ product_id: pid, pack_label: '25 Diamond', qty: 2 }], name: 'Test User', phone: '01300000000', address: 'Dhaka', pay_method: 'wallet' }, tok);
  check('shop order ok (wallet 101-60=41; pack repriced to 30 earlier)', so1.status === 200 && so1.body.shop_order && so1.body.shop_order.total === 60, JSON.stringify(so1.body));
  created.shopOrders.push(so1.body.shop_order.id);
  var meSo = await req('GET', '/api/me', null, tok);
  check('wallet 41 after shop order', meSo.status === 200 && meSo.body.user.wallet === 41, JSON.stringify(meSo.body));
  var soList = await req('GET', '/api/shop-orders', null, tok);
  check('my shop orders list it', soList.status === 200 && (soList.body.shop_orders || []).length >= 1, JSON.stringify(soList.body));
  var soAdm = await req('GET', '/api/admin/shop-orders', null, adminTok);
  check('admin shop orders list it', soAdm.status === 200 && (soAdm.body.shop_orders || []).length >= 1, JSON.stringify(soAdm.body));
  var soC = await req('POST', '/api/admin/shop-orders/' + so1.body.shop_order.id, { action: 'complete' }, adminTok);
  check('admin complete shop order', soC.status === 200, JSON.stringify(soC.body));
  var so2 = await req('POST', '/api/shoporder', { items: [{ product_id: pid, pack_label: '25 Diamond', qty: 1 }], name: 'Test User', phone: '01300000000', address: 'Dhaka', pay_method: 'wallet' }, tok);
  created.shopOrders.push(so2.body.shop_order.id);
  var soR = await req('POST', '/api/admin/shop-orders/' + so2.body.shop_order.id, { action: 'reject' }, adminTok);
  check('admin reject shop order refunds', soR.status === 200, JSON.stringify(soR.body));
  var meSo2 = await req('GET', '/api/me', null, tok);
  check('wallet back to 41 after shop refund', meSo2.status === 200 && meSo2.body.user.wallet === 41, JSON.stringify(meSo2.body));

  /* spin offer: seed a pending offer, direct order pays the offer price */
  var offerEntry = { id: 'spin_test_' + runTag, date: new Date().toISOString(), kind: 'offer',
    prize: 0, label: 'অফার ৳11', status: 'pending', product_id: '30',
    pack: '25 Diamond💎', price: 11,
    product_name: 'FF (UID) TOPUP (BD)',
    expires_at: new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString() };
  var seedOffer = await fetch('https://as-anamul-default-rtdb.firebaseio.com/adwatch/cfg/kbdtopup/users/' + userId + '.json', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ spin_history: [offerEntry] }) });
  check('seed pending spin offer on user', seedOffer.status === 200, 'got ' + seedOffer.status);
  var oOff = await req('POST', '/api/order', { product_id: '30', pack_label: '25 Diamond💎', fields: { 'এখানে আইডি কোড দিন ।': '123456' } }, tok);
  check('order uses spin offer price 11 (was 21)', oOff.status === 200 && oOff.body.order && oOff.body.order.price === 11 && oOff.body.order.spin_offer === true, JSON.stringify(oOff.body).slice(0, 300));
  if (oOff.body && oOff.body.order) { created.orders.push(oOff.body.order.id); }
  var meOff = await req('GET', '/api/me', null, tok);
  check('wallet 41-11=30 after offer order', meOff.status === 200 && meOff.body.user.wallet === 30, JSON.stringify(meOff.body).slice(0, 200));
  var spH = await req('GET', '/api/spin/status', null, tok);
  check('offer marked claimed in spin history', spH.status === 200 && (spH.body.history || []).some(function (e) { return e.id === offerEntry.id && e.status === 'claimed'; }), JSON.stringify(spH.body.history || []).slice(0, 300));
  /* spin offer: shop order applies offer to one unit only */
  var offerEntry2 = { id: 'spin_test2_' + runTag, date: new Date().toISOString(), kind: 'offer',
    prize: 0, label: 'অফার ৳10', status: 'pending', product_id: pid,
    pack: '25 Diamond', price: 10, product_name: 'TEST Product',
    expires_at: new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString() };
  var seedOffer2 = await fetch('https://as-anamul-default-rtdb.firebaseio.com/adwatch/cfg/kbdtopup/users/' + userId + '.json', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ spin_history: [offerEntry2] }) });
  check('seed pending spin offer 2 on user', seedOffer2.status === 200, 'got ' + seedOffer2.status);
  var soOff = await req('POST', '/api/shoporder', { items: [{ product_id: pid, pack_label: '25 Diamond', qty: 1 }], name: 'Test User', phone: '01300000000', address: 'Dhaka', pay_method: 'wallet' }, tok);
  check('shop order uses spin offer price 10 (was 30)', soOff.status === 200 && soOff.body.shop_order && soOff.body.shop_order.total === 10 && soOff.body.shop_order.spin_offer === true, JSON.stringify(soOff.body).slice(0, 300));
  if (soOff.body && soOff.body.shop_order) { created.shopOrders.push(soOff.body.shop_order.id); }
  var meOff2 = await req('GET', '/api/me', null, tok);
  check('wallet 30-10=20 after shop offer order', meOff2.status === 200 && meOff2.body.user.wallet === 20, JSON.stringify(meOff2.body).slice(0, 200));

  /* addresses: create -> list -> delete */
  var ad1 = await req('POST', '/api/addresses', { label: 'বাড়ি', name: 'Test User', phone: '01300000000', address: 'Dhaka, Bangladesh', is_default: true }, tok);
  check('address create', ad1.status === 200 && ad1.body.address && ad1.body.address.id, JSON.stringify(ad1.body));
  created.addresses.push(ad1.body.address.id);
  var adL = await req('GET', '/api/addresses', null, tok);
  check('address list shows it', adL.status === 200 && (adL.body.addresses || []).length === 1 && adL.body.addresses[0].is_default === true, JSON.stringify(adL.body));
  var adD = await req('DELETE', '/api/addresses?id=' + ad1.body.address.id, null, tok);
  check('address delete', adD.status === 200, JSON.stringify(adD.body));

  /* reviews: only own completed order; duplicate rejected; public list */
  var rv1 = await req('POST', '/api/reviews', { product_id: prL.body.product.id, order_id: oLv.body.order.id, rating: 5, text: 'ভালো সার্ভিস' }, tok);
  check('review on completed order ok', rv1.status === 200 && rv1.body.review && rv1.body.review.id, JSON.stringify(rv1.body));
  created.reviews.push(rv1.body.review.id);
  var rvDup = await req('POST', '/api/reviews', { product_id: prL.body.product.id, order_id: oLv.body.order.id, rating: 4, text: 'again' }, tok);
  check('duplicate review -> 400', rvDup.status === 400, JSON.stringify(rvDup.body));
  var rvL = await req('GET', '/api/reviews?product_id=' + prL.body.product.id);
  check('public reviews list it', rvL.status === 200 && (rvL.body.reviews || []).some(function (r) { return r.id === rv1.body.review.id; }), JSON.stringify(rvL.body));
  var rvBad = await req('POST', '/api/reviews', { product_id: pid, order_id: oR.body.order.id, rating: 5, text: 'not mine' }, tok);
  check('review on someone elses order -> 404', rvBad.status === 404, JSON.stringify(rvBad.body));

  /* admin settings: new keys editable */
  var stSet = await req('POST', '/api/admin/settings', { contact_email: 'khelobangladeshtopup@gmail.com', coin_redeem_rate: 500, referral_bonus_coins: 500, spin_prizes: [0, 10, 50, 100, 500], spin_wheel_enabled: '1', spin_offers: [{ product_id: '30', pack: '25 Diamond💎', price: 11 }, { product_id: '41', pack: 'Weekly 🎫', price: 99 }] }, adminTok);
  check('admin settings new keys save', stSet.status === 200 && stSet.body.settings.contact_email === 'khelobangladeshtopup@gmail.com' && stSet.body.settings.referral_bonus_coins === 500 && stSet.body.settings.spin_wheel_enabled === '1' && Array.isArray(stSet.body.settings.spin_offers) && stSet.body.settings.spin_offers.length === 2, JSON.stringify(stSet.body));
  var stPub = await req('GET', '/api/settings');
  check('public settings exposes contact_email + registration_open + coin rate 500', stPub.status === 200 && stPub.body.settings.contact_email === 'khelobangladeshtopup@gmail.com' && stPub.body.settings.registration_open === true && stPub.body.settings.coin_redeem_rate === 500, JSON.stringify(stPub.body));

  /* admin users list carries coins */
  var au = await req('GET', '/api/admin/users', null, adminTok);
  var auMe = (au.body.users || []).filter(function (x) { return x.id === userId; })[0];
  check('admin users list carries coins', au.status === 200 && auMe && typeof auMe.coins === 'number', JSON.stringify(au.body).slice(0, 300));

  /* seeded products 46/69/74 + category ids 9/11/13 live */
  var pl2 = await req('GET', '/api/products');
  var ids2 = (pl2.body.products || []).map(function (p) { return p.id; });
  check('seed has products 46, 69, 74', ids2.indexOf('46') !== -1 && ids2.indexOf('69') !== -1 && ids2.indexOf('74') !== -1, JSON.stringify(ids2));
  var catIds = (pl2.body.categories || []).map(function (c) { return c.id; });
  check('categories use live ids 9/11/13', catIds.indexOf(9) !== -1 && catIds.indexOf(11) !== -1 && catIds.indexOf(13) !== -1 && catIds.indexOf(100) === -1, JSON.stringify(catIds));
  var p69 = await req('GET', '/api/product?id=69');
  check('product 69: Intelligence Book 1199, Shop', p69.status === 200 && p69.body.product.packs[0].price === 1199 && p69.body.product.category === 'Shop', JSON.stringify(p69.body));
  var p74 = await req('GET', '/api/product?id=74');
  check('product 74 shell exists, no packs', p74.status === 200 && (p74.body.product.packs || []).length === 0, JSON.stringify(p74.body));
  var p46 = await req('GET', '/api/product?id=46');
  check('product 46 coin packs (5000 coins)', p46.status === 200 && p46.body.product.packs[0].price_coins === 5000, JSON.stringify(p46.body));
  var p47 = await req('GET', '/api/product?id=47');
  check('product 47 pack stock out', p47.status === 200 && p47.body.product.packs[0].in_stock === false, JSON.stringify(p47.body));
  var p67 = await req('GET', '/api/product?id=67');
  check('product 67 Meta Blue pack stock out', p67.status === 200 && p67.body.product.packs[0].in_stock === false, JSON.stringify(p67.body));

  /* ===== UcBot auto-delivery (mock supplier on the stub) =====
   * Toggle lives in live settings: remember + restore the original. */
  var stAD0 = await req('GET', '/api/admin/settings', null, adminTok);
  var origAutoDelivery = (stAD0.body && stAD0.body.settings &&
    String(stAD0.body.settings.auto_delivery_enabled) === '1') ? '1' : '0';
  check('admin settings exposes ucbot_configured + toggle',
    stAD0.status === 200 && stAD0.body.settings.ucbot_configured === true &&
    stAD0.body.settings.auto_delivery_enabled !== undefined, JSON.stringify(stAD0.body));
  await req('POST', '/api/admin/settings', { auto_delivery_enabled: '1' }, adminTok);
  var depAD = await req('POST', '/api/deposit', { provider: 'bkash', amount: 500, trxid: 'UCB' + runTag, sender: '01817850826' }, tok);
  if (depAD.body && depAD.body.deposit) {
    created.deposits.push(depAD.body.deposit.id);
    await req('POST', '/api/admin/deposits/' + depAD.body.deposit.id, { action: 'approve' }, adminTok);
  }
  var UIDF = { 'এখানে আইডি কোড দিন ।': '123456' };
  /* wallet success: delivered + completed, correct supplier call */
  var calls0 = ucbotCalls.length;
  var oAD = await req('POST', '/api/order', { product_id: '30', pack_label: '25 Diamond💎', fields: UIDF }, tok);
  check('auto-delivery wallet success -> delivered+completed',
    oAD.status === 200 && oAD.body.order && oAD.body.order.status === 'completed' &&
    oAD.body.order.delivery_status === 'delivered' &&
    oAD.body.order.decided_by === 'auto-delivery' &&
    oAD.body.order.delivery_nickname === 'Stub Player', JSON.stringify(oAD.body));
  if (oAD.body && oAD.body.order) { created.orders.push(oAD.body.order.id); }
  var callAD = ucbotCalls[calls0];
  check('supplier call shape (item 20, orderid, auth header)',
    ucbotCalls.length === calls0 + 1 && callAD && callAD.path === '/api/topup' &&
    String(callAD.body.item) === '20' && String(callAD.body.uid) === '123456' &&
    callAD.body.orderid === (oAD.body.order && oAD.body.order.id) &&
    callAD.auth === 'ucapi_testkey', JSON.stringify(callAD));
  /* duplicate guard: retry on completed delivered order -> no new call */
  var retryDone = await req('POST', '/api/admin/orders/' + oAD.body.order.id, { action: 'retry_delivery' }, adminTok);
  check('duplicate guard: retry on delivered order, no new call',
    retryDone.status === 400 && ucbotCalls.length === calls0 + 1, JSON.stringify(retryDone.body));
  /* unmapped pack (100 diamond, no single item) -> pending, no call */
  var oUM = await req('POST', '/api/order', { product_id: '30', pack_label: '100 Diamond💎', fields: UIDF }, tok);
  check('unmapped pack -> pending, no supplier call',
    oUM.status === 200 && oUM.body.order.status === 'pending' &&
    ucbotCalls.length === calls0 + 1, JSON.stringify(oUM.body));
  if (oUM.body && oUM.body.order) {
    created.orders.push(oUM.body.order.id);
    var retryUM = await req('POST', '/api/admin/orders/' + oUM.body.order.id, { action: 'retry_delivery' }, adminTok);
    check('retry unmapped -> 400 manual only', retryUM.status === 400 && ucbotCalls.length === calls0 + 1, JSON.stringify(retryUM.body));
    await req('POST', '/api/admin/orders/' + oUM.body.order.id, { action: 'reject' }, adminTok);
  }
  /* supplier failure -> pending + delivery_error; admin retry succeeds */
  ucbotFailUids['777777'] = true;
  var oFail = await req('POST', '/api/order', { product_id: '30', pack_label: '50 Diamond💎',
    fields: { 'এখানে আইডি কোড দিন ।': '777777' } }, tok);
  check('supplier failure -> pending + delivery_error',
    oFail.status === 200 && oFail.body.order.status === 'pending' &&
    oFail.body.order.delivery_status === 'failed' &&
    String(oFail.body.order.delivery_error || '').indexOf('Baki') !== -1, JSON.stringify(oFail.body));
  if (oFail.body && oFail.body.order) {
    created.orders.push(oFail.body.order.id);
    delete ucbotFailUids['777777'];
    var callsF = ucbotCalls.length;
    var retryOk = await req('POST', '/api/admin/orders/' + oFail.body.order.id, { action: 'retry_delivery' }, adminTok);
    check('admin retry after failure -> delivered+completed, same orderid',
      retryOk.status === 200 && retryOk.body.order.status === 'completed' &&
      retryOk.body.order.delivery_status === 'delivered' &&
      ucbotCalls.length === callsF + 1 &&
      ucbotCalls[callsF].body.orderid === oFail.body.order.id &&
      String(ucbotCalls[callsF].body.item) === '36', JSON.stringify(retryOk.body));
  }
  /* instant-pay matched -> auto-delivered */
  var ipAD = await req('POST', '/api/pay/instant', { product_id: '30', pack_label: '115 Diamond💎', fields: UIDF }, tok);
  if (ipAD.body && ipAD.body.order) { created.orders.push(ipAD.body.order.id); }
  var vfAD = await req('POST', '/api/pay/verify', { order_id: ipAD.body.order.id, provider: 'nagad', trxid: 'MATCHAD' + runTag.slice(0, 5) }, tok);
  check('instant-pay matched -> auto-delivered',
    vfAD.status === 200 && vfAD.body.verified === true &&
    vfAD.body.order.status === 'completed' &&
    vfAD.body.order.delivery_status === 'delivered' &&
    String(ucbotCalls[ucbotCalls.length - 1].body.item) === '80', JSON.stringify(vfAD.body));
  /* instant-pay matched but supplier fails -> pending; Verify retries */
  ucbotFailUids['888888'] = true;
  var ipF = await req('POST', '/api/pay/instant', { product_id: '30', pack_label: '25 Diamond💎',
    fields: { 'এখানে আইডি কোড দিন ।': '888888' } }, tok);
  if (ipF.body && ipF.body.order) { created.orders.push(ipF.body.order.id); }
  var trxF = 'MATCHF' + runTag.slice(0, 6);
  var vfF = await req('POST', '/api/pay/verify', { order_id: ipF.body.order.id, provider: 'nagad', trxid: trxF }, tok);
  check('instant matched + supplier fail -> verified, delivery pending',
    vfF.status === 200 && vfF.body.verified === true &&
    vfF.body.reason === 'matched_delivery_pending' &&
    vfF.body.order.status === 'pending' &&
    vfF.body.order.delivery_status === 'failed', JSON.stringify(vfF.body));
  delete ucbotFailUids['888888'];
  var vfF2 = await req('POST', '/api/pay/verify', { order_id: ipF.body.order.id, provider: 'nagad', trxid: trxF }, tok);
  check('Verify again retries delivery -> delivered+completed',
    vfF2.status === 200 && vfF2.body.verified === true &&
    vfF2.body.order.status === 'completed' &&
    vfF2.body.order.delivery_status === 'delivered', JSON.stringify(vfF2.body));
  /* toggle off -> pending, no call */
  await req('POST', '/api/admin/settings', { auto_delivery_enabled: '0' }, adminTok);
  var callsOff = ucbotCalls.length;
  var oOff = await req('POST', '/api/order', { product_id: '30', pack_label: '25 Diamond💎', fields: UIDF }, tok);
  check('toggle off -> pending, no supplier call',
    oOff.status === 200 && oOff.body.order.status === 'pending' &&
    ucbotCalls.length === callsOff, JSON.stringify(oOff.body));
  if (oOff.body && oOff.body.order) {
    created.orders.push(oOff.body.order.id);
    var mcOff = await req('POST', '/api/admin/orders/' + oOff.body.order.id, { action: 'complete' }, adminTok);
    check('manual complete still works, marked manual',
      mcOff.status === 200 && mcOff.body.order.status === 'completed' &&
      mcOff.body.order.delivery_status === 'manual', JSON.stringify(mcOff.body));
  }
  await req('POST', '/api/admin/settings', { auto_delivery_enabled: origAutoDelivery }, adminTok);

  /* verify WITHOUT the hook (no TOPUP_VERIFY_URL env): a second server
   * instance proves Verify answers verify_not_configured and the order
   * stays pending for Admin review — never a fake match. */
  var PORT2 = PORT + 10;
  var BASE2 = 'http://127.0.0.1:' + PORT2;
  var server2 = child.spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: Object.assign({}, process.env, { PORT: String(PORT2),
      TOPUP_ADMIN_USER: ADMIN_USER, TOPUP_ADMIN_PASS: ADMIN_PASS,
      TOPUP_UID_CHECK_URL: 'http://127.0.0.1:3457/uid',
      TOPUP_LEVELUP_URL: 'http://127.0.0.1:3457/levelup',
      TOPUP_UCBOT_API_KEY: '', TOPUP_UCBOT_BASE_URL: 'http://127.0.0.1:3457' }),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  server2.stdout.on('data', function (d) { process.stdout.write('[srv2] ' + d); });
  server2.stderr.on('data', function (d) { process.stdout.write('[srv2:err] ' + d); });
  function req2(method, p, body, token) {
    return new Promise(function (resolve) {
      var data = body ? JSON.stringify(body) : null;
      var o = { method: method, headers: { 'Content-Type': 'application/json' } };
      if (token) { o.headers.Authorization = 'Bearer ' + token; }
      var r = http.request(BASE2 + p, o, function (res) {
        var chunks = [];
        res.on('data', function (c) { chunks.push(c); });
        res.on('end', function () {
          var txt = Buffer.concat(chunks).toString('utf8');
          var j = null;
          try { j = JSON.parse(txt); } catch (e) {}
          resolve({ status: res.statusCode, body: j, text: txt });
        });
      });
      r.on('error', function (e) { resolve({ status: 0, body: null, text: String(e) }); });
      if (data) { r.write(data); }
      r.end();
    });
  }
  for (var h2 = 0; h2 < 30; h2++) {
    var hh = await req2('GET', '/health');
    if (hh.status === 200) { break; }
    await wait(500);
  }
  var rg2 = await req2('POST', '/api/register', { name: 'NoHook User', email: 'nohook' + runTag + '@example.com', password: 'nohook123' });
  check('no-hook server: register', rg2.status === 200 && rg2.body.token, JSON.stringify(rg2.body));
  if (rg2.body && rg2.body.user) { created.users.push(rg2.body.user.id); }
  var tok2 = rg2.body && rg2.body.token;
  var ipNH = await req2('POST', '/api/pay/instant', { product_id: pid, pack_label: '25 Diamond', fields: { 'FF UID': '123456' } }, tok2);
  check('no-hook server: instant order create', ipNH.status === 200 && ipNH.body.order && ipNH.body.order.status === 'pending', JSON.stringify(ipNH.body));
  if (ipNH.body && ipNH.body.order) {
    created.orders.push(ipNH.body.order.id);
    var vfNH = await req2('POST', '/api/pay/verify', { order_id: ipNH.body.order.id, provider: 'bkash', trxid: 'NOHOOK' + runTag.slice(0, 6) }, tok2);
    check('verify without hook -> verify_not_configured', vfNH.status === 200 && vfNH.body.verified === false && vfNH.body.reason === 'verify_not_configured' && vfNH.body.message === 'যাচাই সেবা এখনো চালু হয়নি — অ্যাডমিন দেখছেন', JSON.stringify(vfNH.body));
    var poNH = await req2('GET', '/api/pay/order?order_id=' + ipNH.body.order.id, null, tok2);
    check('order still pending without hook', poNH.status === 200 && poNH.body.order.status === 'pending', JSON.stringify(poNH.body));
  } else {
    check('verify without hook -> verify_not_configured', false, 'instant order create failed on no-hook server');
    check('order still pending without hook', false, 'instant order create failed on no-hook server');
  }
  /* no-key server: toggle ON but no API key -> wallet order stays
   * pending and the mock supplier is never called */
  var callsBeforeNK = ucbotCalls.length;
  await req('POST', '/api/admin/settings', { auto_delivery_enabled: '1' }, adminTok);
  var depNK = await req2('POST', '/api/deposit', { provider: 'bkash', amount: 100, trxid: 'NK' + runTag, sender: '01817850826' }, tok2);
  if (depNK.body && depNK.body.deposit) {
    created.deposits.push(depNK.body.deposit.id);
    var al2 = await req2('POST', '/api/admin/login', { user: ADMIN_USER, pass: ADMIN_PASS });
    await req2('POST', '/api/admin/deposits/' + depNK.body.deposit.id, { action: 'approve' }, al2.body && al2.body.token);
  }
  var oNK = await req2('POST', '/api/order', { product_id: '30', pack_label: '25 Diamond💎', fields: { 'এখানে আইডি কোড দিন ।': '123456' } }, tok2);
  check('no-key server: wallet order pending, no supplier call',
    oNK.status === 200 && oNK.body.order && oNK.body.order.status === 'pending' &&
    !oNK.body.order.delivery_status && ucbotCalls.length === callsBeforeNK,
    JSON.stringify(oNK.body) + ' calls=' + ucbotCalls.length);
  if (oNK.body && oNK.body.order) { created.orders.push(oNK.body.order.id); }
  await req('POST', '/api/admin/settings', { auto_delivery_enabled: origAutoDelivery }, adminTok);
  server2.kill();
  await wait(300);

  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  await cleanup();
  serverProc.kill();
  process.exit(failed === 0 ? 0 : 1);
}
main().catch(function (e) {
  console.error('TEST CRASH', e);
  if (serverProc) { serverProc.kill(); }
  process.exit(2);
});
