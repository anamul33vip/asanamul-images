/* Admin handover verification for kbd_topup server.js (zero deps).
 * Run: TOPUP_ADMIN_USER=testadmin TOPUP_ADMIN_PASS=testpass123 PORT=3459 node tests/admin_verify.js
 * Verifies EVERY admin action one by one against the LIVE Firebase RTDB
 * subtree (test rows are cleaned up, payment/bank settings restored):
 * login (env-only) + token auth, stats, products CRUD + prices + pack
 * stock, payment numbers + bank details + levels, orders search +
 * complete/reject with refund, deposits approve/reject + search, users
 * view + detail + block/unblock + wallet adjust, notices, banners,
 * coupons, settings, logs, shop orders. Exits 0 only if all pass.
 * NOTE: no TOPUP_VERIFY_URL is set, so deposits stay pending for the
 * manual admin approve/reject decisions (exactly the live flow).
 */
'use strict';
var http = require('http');
var child = require('child_process');
var path = require('path');

var PORT = parseInt(process.env.PORT || '3459', 10);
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
function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

var serverProc = null;
var runTag = String(Date.now()).slice(-8);
var PHONE = '013' + runTag;
var EMAIL = 'adminverify' + runTag + '@example.com';
var created = { users: [], products: [], deposits: [], orders: [], notices: [], banners: [], coupons: [],
  shopOrders: [], sessions: [] };

function cleanup() {
  var RTDB = 'https://as-anamul-default-rtdb.firebaseio.com/adwatch/cfg/kbdtopup';
  var jobs = [];
  function del(p) {
    return fetch(RTDB + p + '.json', { method: 'DELETE' }).catch(function () {});
  }
  created.users.forEach(function (id) { jobs.push(del('/users/' + id)); });
  jobs.push(del('/users_by_phone/' + '880' + PHONE.slice(1)));
  jobs.push(del('/users_by_email/' + EMAIL.replace(/\./g, '_')));
  created.products.forEach(function (id) { jobs.push(del('/products/' + id)); });
  created.deposits.forEach(function (id) { jobs.push(del('/deposits/' + id)); });
  created.orders.forEach(function (id) { jobs.push(del('/orders/' + id)); });
  created.notices.forEach(function (id) { jobs.push(del('/notices/' + id)); });
  created.banners.forEach(function (id) { jobs.push(del('/banners/' + id)); });
  created.coupons.forEach(function (id) { jobs.push(del('/coupons/' + id)); });
  created.shopOrders.forEach(function (id) { jobs.push(del('/shop_orders/' + id)); });
  created.sessions.forEach(function (t) { jobs.push(del('/sessions/' + t)); });
  function delByUser(coll) {
    return fetch(RTDB + '/' + coll + '.json').then(function (r) { return r.json(); }).then(function (v) {
      if (!v) { return; }
      Object.keys(v).forEach(function (k) {
        if (v[k] && created.users.indexOf(v[k].userId) !== -1) { jobs.push(del('/' + coll + '/' + k)); }
      });
    }).catch(function () {});
  }
  return Promise.all([delByUser('transactions'), delByUser('coin_logs'), delByUser('video_tasks'), delByUser('referral_codes')]).then(function () {
    return Promise.all(jobs);
  });
}

async function main() {
  serverProc = child.spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: Object.assign({}, process.env, { PORT: String(PORT),
      TOPUP_ADMIN_USER: ADMIN_USER, TOPUP_ADMIN_PASS: ADMIN_PASS,
      TOPUP_UCBOT_API_KEY: '' }),
    stdio: 'ignore'
  });
  for (var i = 0; i < 30; i++) {
    var h = await req('GET', '/health');
    if (h.status === 200) { break; }
    await wait(500);
  }
  check('server up', (await req('GET', '/health')).status === 200);

  /* --- admin login: env-only, wrong fails, user token cannot admin --- */
  var bad = await req('POST', '/api/admin/login', { user: ADMIN_USER, pass: 'wrong-pass' });
  check('admin login wrong password -> 401', bad.status === 401, JSON.stringify(bad.body));
  var badU = await req('POST', '/api/admin/login', { user: 'old-admin', pass: ADMIN_PASS });
  check('no old admin account (old-admin user -> 401)', badU.status === 401, JSON.stringify(badU.body));
  var al = await req('POST', '/api/admin/login', { user: ADMIN_USER, pass: ADMIN_PASS });
  check('admin login with env creds -> 200 + token', al.status === 200 && al.body && al.body.token, JSON.stringify(al.body));
  var adminTok = al.body.token;
  created.sessions.push(adminTok);
  var noAuth = await req('GET', '/api/admin/stats');
  check('admin stats without token -> 401', noAuth.status === 401);

  /* test user (for user-scoped admin actions) */
  var rg = await req('POST', '/api/register', { name: 'Admin Verify User', email: EMAIL, password: 'av123456', phone: PHONE });
  check('register test user', rg.status === 200 && rg.body.token && rg.body.user && rg.body.user.id, JSON.stringify(rg.body));
  var userId = rg.body.user.id;
  created.users.push(userId);
  var tok = rg.body.token;
  created.sessions.push(tok);
  var userAsAdmin = await req('GET', '/api/admin/stats', null, tok);
  check('user token cannot call admin -> 401', userAsAdmin.status === 401, JSON.stringify(userAsAdmin.body));

  /* --- stats --- */
  var st = await req('GET', '/api/admin/stats', null, adminTok);
  check('admin stats with token', st.status === 200 && st.body.stats && typeof st.body.stats.users === 'number'
    && typeof st.body.stats.products === 'number' && typeof st.body.stats.walletTotal === 'number'
    && st.body.stats.products >= 29, JSON.stringify(st.body));

  /* --- settings: read originals, change payment numbers + bank + site name, restore --- */
  var sGet = await req('GET', '/api/admin/settings', null, adminTok);
  check('admin settings GET', sGet.status === 200 && sGet.body.settings && sGet.body.settings.bkash === '01817850826', JSON.stringify(sGet.body).slice(0, 200));
  check('admin settings: auto-delivery toggle present, ucbot not configured (no key)',
    sGet.body.settings.auto_delivery_enabled !== undefined &&
    sGet.body.settings.ucbot_configured === false, JSON.stringify(sGet.body).slice(0, 300));
  var orig = sGet.body.settings;
  var sSet = await req('POST', '/api/admin/settings', { bkash: '01999999999', nagad: '01999999998', rocket: '01999999997',
    bank_name: 'Test Bank', bank_account: '1234567890', bank_holder: 'Test Holder', site_name: 'KBD TopUp TEST',
    level1_name: 'Bronze', level1_amount: 2000, level1_bonus: 0.1 }, adminTok);
  check('admin settings save payment numbers + bank + site_name + level1',
    sSet.status === 200 && sSet.body.settings.bkash === '01999999999' && sSet.body.settings.bank_name === 'Test Bank'
    && sSet.body.settings.site_name === 'KBD TopUp TEST' && sSet.body.settings.level1_amount === 2000, JSON.stringify(sSet.body).slice(0, 300));
  var sPub = await req('GET', '/api/settings');
  check('public settings shows new bkash number', sPub.status === 200 && sPub.body.settings.bkash === '01999999999', JSON.stringify(sPub.body.settings).slice(0, 200));
  var sRestore = await req('POST', '/api/admin/settings', { bkash: orig.bkash, nagad: orig.nagad, rocket: orig.rocket,
    bank_name: orig.bank_name || '', bank_account: orig.bank_account || '', bank_holder: orig.bank_holder || '',
    site_name: orig.site_name || 'KBD TopUp' }, adminTok);
  check('admin settings restore originals', sRestore.status === 200 && sRestore.body.settings.bkash === '01817850826'
    && sRestore.body.settings.nagad === '01817850826' && sRestore.body.settings.rocket === '01817850826', JSON.stringify(sRestore.body).slice(0, 200));

  /* --- products CRUD + prices + pack stock --- */
  var pList = await req('GET', '/api/admin/products', null, adminTok);
  check('admin products list (29 seeded)', pList.status === 200 && (pList.body.products || []).length >= 29, String((pList.body.products || []).length));
  var pr = await req('POST', '/api/admin/products', { name: 'Admin Verify Product', category: 'FF UID TopUp', category_id: 3,
    fields: ['FF UID'], packs: [{ label: 'Verify Pack', price: 25, in_stock: true }, { label: 'Coin Pack', price_coins: 500, in_stock: true }] }, adminTok);
  check('admin create product + coin pack', pr.status === 200 && pr.body.product && pr.body.product.id
    && pr.body.product.packs.length === 2 && pr.body.product.packs[1].price_coins === 500, JSON.stringify(pr.body));
  var pid = pr.body.product.id;
  created.products.push(pid);
  var pe = await req('PUT', '/api/admin/products/' + pid, { packs: [{ label: 'Verify Pack', price: 30, in_stock: false }, { label: 'Coin Pack', price_coins: 500, in_stock: true }] }, adminTok);
  check('admin edit product: price 25->30 + pack stock off', pe.status === 200 && pe.body.product.packs[0].price === 30 && pe.body.product.packs[0].in_stock === false, JSON.stringify(pe.body));
  var pPub = await req('GET', '/api/product?id=' + pid);
  check('public product shows edited price + stock out', pPub.status === 200 && pPub.body.product.packs[0].price === 30 && pPub.body.product.packs[0].in_stock === false, JSON.stringify(pPub.body));
  var oStock = await req('POST', '/api/order', { product_id: pid, pack_label: 'Verify Pack', fields: { 'FF UID': '123456' } }, tok);
  check('order on stock-out pack -> 400', oStock.status === 400, JSON.stringify(oStock.body));
  var pe2 = await req('PUT', '/api/admin/products/' + pid, { packs: [{ label: 'Verify Pack', price: 25, in_stock: true }, { label: 'Coin Pack', price_coins: 500, in_stock: true }] }, adminTok);
  check('admin edit product: price back to 25 + stock on', pe2.status === 200 && pe2.body.product.packs[0].price === 25 && pe2.body.product.packs[0].in_stock === true, JSON.stringify(pe2.body));

  /* --- deposits: approve (wallet credited) + reject (no credit) + search --- */
  var d1 = await req('POST', '/api/deposit', { provider: 'bkash', amount: 100, trxid: 'AV1' + runTag, sender: '01817850826' }, tok);
  check('deposit submit -> pending', d1.status === 200 && d1.body.deposit && d1.body.deposit.status === 'pending', JSON.stringify(d1.body));
  var depId1 = d1.body.deposit.id;
  created.deposits.push(depId1);
  var dList = await req('GET', '/api/admin/deposits', null, adminTok);
  check('admin deposits list contains it', dList.status === 200 && (dList.body.deposits || []).some(function (d) { return d.id === depId1; }));
  var dSearch = await req('GET', '/api/admin/deposits?q=AV1' + runTag, null, adminTok);
  check('admin deposits search by TrxID', dSearch.status === 200 && (dSearch.body.deposits || []).length === 1, JSON.stringify(dSearch.body).slice(0, 200));
  var da = await req('POST', '/api/admin/deposits/' + depId1, { action: 'approve' }, adminTok);
  check('admin approve deposit', da.status === 200 && da.body.deposit.status === 'approved', JSON.stringify(da.body));
  var me1 = await req('GET', '/api/me', null, tok);
  check('wallet 100 after approve', me1.status === 200 && me1.body.user.wallet === 100, JSON.stringify(me1.body));
  var dAgain = await req('POST', '/api/admin/deposits/' + depId1, { action: 'approve' }, adminTok);
  check('re-decide approved deposit -> 400', dAgain.status === 400, JSON.stringify(dAgain.body));
  var d2 = await req('POST', '/api/deposit', { provider: 'nagad', amount: 50, trxid: 'AV2' + runTag, sender: '01817850826' }, tok);
  var depId2 = d2.body.deposit.id;
  created.deposits.push(depId2);
  var dRv = await req('POST', '/api/admin/deposits/' + depId2, { action: 'reverify' }, adminTok);
  check('admin reverify (no hook) -> checking, stays pending', dRv.status === 200 && dRv.body.deposit && dRv.body.deposit.status === 'pending' && dRv.body.message === 'যাচাই চলছে — একটু পর আবার চেষ্টা করুন', JSON.stringify(dRv.body));
  var dr = await req('POST', '/api/admin/deposits/' + depId2, { action: 'reject', note: 'verify test' }, adminTok);
  check('admin reject deposit', dr.status === 200 && dr.body.deposit.status === 'rejected', JSON.stringify(dr.body));
  var me2 = await req('GET', '/api/me', null, tok);
  check('wallet still 100 after reject (no credit)', me2.status === 200 && me2.body.user.wallet === 100, JSON.stringify(me2.body));

  /* --- orders: complete + reject with refund + search --- */
  var o1 = await req('POST', '/api/order', { product_id: pid, pack_label: 'Verify Pack', fields: { 'FF UID': '123456' } }, tok);
  check('order ok (wallet 100-25=75)', o1.status === 200 && o1.body.order && o1.body.order.price === 25, JSON.stringify(o1.body));
  var ordId1 = o1.body.order.id;
  created.orders.push(ordId1);
  var oSearch = await req('GET', '/api/admin/orders?q=Verify%20Pack', null, adminTok);
  check('admin orders search finds it', oSearch.status === 200 && (oSearch.body.orders || []).some(function (o) { return o.id === ordId1; }), JSON.stringify(oSearch.body).slice(0, 200));
  var oc = await req('POST', '/api/admin/orders/' + ordId1, { action: 'complete' }, adminTok);
  check('admin complete order', oc.status === 200 && oc.body.order.status === 'completed', JSON.stringify(oc.body));
  var ocAgain = await req('POST', '/api/admin/orders/' + ordId1, { action: 'complete' }, adminTok);
  check('re-complete completed order -> 400', ocAgain.status === 400, JSON.stringify(ocAgain.body));
  var o2 = await req('POST', '/api/order', { product_id: pid, pack_label: 'Verify Pack', fields: { 'FF UID': '123456' } }, tok);
  var ordId2 = o2.body.order.id;
  created.orders.push(ordId2);
  var me3 = await req('GET', '/api/me', null, tok);
  check('wallet 50 after 2nd order', me3.status === 200 && me3.body.user.wallet === 50, JSON.stringify(me3.body));
  var orj = await req('POST', '/api/admin/orders/' + ordId2, { action: 'reject' }, adminTok);
  check('admin reject order', orj.status === 200 && orj.body.order.status === 'rejected', JSON.stringify(orj.body));
  var me4 = await req('GET', '/api/me', null, tok);
  check('wallet back to 75 after order refund', me4.status === 200 && me4.body.user.wallet === 75, JSON.stringify(me4.body));

  /* --- shop orders: complete + reject with refund --- */
  var so1 = await req('POST', '/api/shoporder', { items: [{ product_id: pid, pack_label: 'Verify Pack', qty: 1 }], name: 'Admin Verify User', phone: '01300000000', address: 'Dhaka', pay_method: 'wallet' }, tok);
  check('shop order ok (wallet 75-25=50)', so1.status === 200 && so1.body.shop_order && so1.body.shop_order.total === 25, JSON.stringify(so1.body));
  var soId1 = so1.body.shop_order.id;
  created.shopOrders.push(soId1);
  var soList = await req('GET', '/api/admin/shop-orders', null, adminTok);
  check('admin shop orders list contains it', soList.status === 200 && (soList.body.shop_orders || []).some(function (o) { return o.id === soId1; }));
  var soC = await req('POST', '/api/admin/shop-orders/' + soId1, { action: 'complete' }, adminTok);
  check('admin complete shop order', soC.status === 200 && soC.body.shop_order.status === 'completed', JSON.stringify(soC.body));
  var so2 = await req('POST', '/api/shoporder', { items: [{ product_id: pid, pack_label: 'Verify Pack', qty: 1 }], name: 'Admin Verify User', phone: '01300000000', address: 'Dhaka', pay_method: 'wallet' }, tok);
  var soId2 = so2.body.shop_order.id;
  created.shopOrders.push(soId2);
  var soR = await req('POST', '/api/admin/shop-orders/' + soId2, { action: 'reject' }, adminTok);
  check('admin reject shop order refunds', soR.status === 200 && soR.body.shop_order.status === 'rejected', JSON.stringify(soR.body));
  var me5 = await req('GET', '/api/me', null, tok);
  check('wallet back to 50 after shop refund', me5.status === 200 && me5.body.user.wallet === 50, JSON.stringify(me5.body));

  /* --- product delete (soft) --- */
  var pDel = await req('DELETE', '/api/admin/products/' + pid, null, adminTok);
  check('admin delete product (soft)', pDel.status === 200, JSON.stringify(pDel.body));
  var pListPub = await req('GET', '/api/products');
  check('public product list hides deleted product', pListPub.status === 200 && !(pListPub.body.products || []).some(function (p) { return p.id === pid; }));
  var pListAdm = await req('GET', '/api/admin/products', null, adminTok);
  var pDelRow = (pListAdm.body.products || []).filter(function (p) { return p.id === pid; })[0];
  check('admin list still shows it as active=false', pDelRow && pDelRow.active === false, JSON.stringify(pDelRow));

  /* --- users: list + detail + wallet adjust + block/unblock --- */
  var uList = await req('GET', '/api/admin/users', null, adminTok);
  var uRow = (uList.body.users || []).filter(function (u) { return u.id === userId; })[0];
  check('admin users list shows test user + coins', uList.status === 200 && uRow && typeof uRow.coins === 'number', JSON.stringify(uRow));
  var uDet = await req('GET', '/api/admin/users/' + userId, null, adminTok);
  check('admin user detail (orders + deposits + tx)', uDet.status === 200 && uDet.body.user && (uDet.body.orders || []).length === 2
    && (uDet.body.deposits || []).length === 2 && Array.isArray(uDet.body.transactions), JSON.stringify(uDet.body).slice(0, 300));
  var wa = await req('POST', '/api/admin/users/' + userId, { action: 'adjust_wallet', amount: 10, note: 'verify' }, adminTok);
  check('admin wallet adjust +10 (wallet 60)', wa.status === 200 && wa.body.user.wallet === 60, JSON.stringify(wa.body));
  var wa2 = await req('POST', '/api/admin/users/' + userId, { action: 'adjust_wallet', amount: -10, note: 'verify back' }, adminTok);
  check('admin wallet adjust -10 (wallet 50)', wa2.status === 200 && wa2.body.user.wallet === 50, JSON.stringify(wa2.body));
  var wa0 = await req('POST', '/api/admin/users/' + userId, { action: 'adjust_wallet', amount: 0 }, adminTok);
  check('admin wallet adjust 0 -> 400', wa0.status === 400, JSON.stringify(wa0.body));
  var blk = await req('POST', '/api/admin/users/' + userId, { action: 'block' }, adminTok);
  check('admin block user', blk.status === 200 && blk.body.user.blocked === true, JSON.stringify(blk.body));
  var lgBlocked = await req('POST', '/api/login', { identifier: EMAIL, password: 'av123456' });
  check('blocked user login -> 403', lgBlocked.status === 403, JSON.stringify(lgBlocked.body));
  var unblk = await req('POST', '/api/admin/users/' + userId, { action: 'unblock' }, adminTok);
  check('admin unblock user', unblk.status === 200 && unblk.body.user.blocked === false, JSON.stringify(unblk.body));
  var lgOk = await req('POST', '/api/login', { identifier: EMAIL, password: 'av123456' });
  check('unblocked user login ok again', lgOk.status === 200 && lgOk.body.token, JSON.stringify(lgOk.body));
  if (lgOk.body.token) { created.sessions.push(lgOk.body.token); }

  /* --- notices --- */
  var nt = await req('POST', '/api/admin/notices', { text: 'ADMIN-VERIFY notice ' + runTag }, adminTok);
  check('admin create notice', nt.status === 200 && nt.body.notice && nt.body.notice.id, JSON.stringify(nt.body));
  var ntId = nt.body.notice.id;
  created.notices.push(ntId);
  var ntList = await req('GET', '/api/admin/notices', null, adminTok);
  check('admin notices list contains it', ntList.status === 200 && (ntList.body.notices || []).some(function (n) { return n.id === ntId; }));
  var ntPub = await req('GET', '/api/notices');
  check('public notices show it', ntPub.status === 200 && (ntPub.body.notices || []).some(function (n) { return n.id === ntId; }));
  var ntDel = await req('DELETE', '/api/admin/notices/' + ntId, null, adminTok);
  check('admin delete notice', ntDel.status === 200, JSON.stringify(ntDel.body));
  var ntList2 = await req('GET', '/api/admin/notices', null, adminTok);
  check('notice gone from list after delete', !(ntList2.body.notices || []).some(function (n) { return n.id === ntId; }));

  /* --- banners --- */
  var bn = await req('POST', '/api/admin/banners', { image: '/images/banner-1.jpg', link: '/topup/30/FF%20(UID)%20TOPUP%20(BD)', sort: 99 }, adminTok);
  check('admin create banner', bn.status === 200 && bn.body.banner && bn.body.banner.id, JSON.stringify(bn.body));
  var bnId = bn.body.banner.id;
  created.banners.push(bnId);
  var bnList = await req('GET', '/api/admin/banners', null, adminTok);
  check('admin banners list contains it', bnList.status === 200 && (bnList.body.banners || []).some(function (b) { return b.id === bnId; }));
  var bnPub = await req('GET', '/api/banners');
  check('public banners show it', bnPub.status === 200 && (bnPub.body.banners || []).some(function (b) { return b.id === bnId; }));
  var bnEdit = await req('PUT', '/api/admin/banners/' + bnId, { link: '/categories', sort: 98 }, adminTok);
  check('admin edit banner link + sort', bnEdit.status === 200 && bnEdit.body.banner.link === '/categories' && bnEdit.body.banner.sort === 98, JSON.stringify(bnEdit.body));
  var bnDel = await req('DELETE', '/api/admin/banners/' + bnId, null, adminTok);
  check('admin delete banner', bnDel.status === 200, JSON.stringify(bnDel.body));
  var bnPub2 = await req('GET', '/api/banners');
  check('banner gone from public list after delete', !(bnPub2.body.banners || []).some(function (b) { return b.id === bnId; }));

  /* --- coupons --- */
  var cp = await req('POST', '/api/admin/coupons', { code: 'ADM20', discount_pct: 20 }, adminTok);
  check('admin create coupon ADM20 20%', cp.status === 200 && cp.body.coupon && cp.body.coupon.id, JSON.stringify(cp.body));
  var cpId = cp.body.coupon.id;
  created.coupons.push(cpId);
  var cpList = await req('GET', '/api/admin/coupons', null, adminTok);
  check('admin coupons list contains it', cpList.status === 200 && (cpList.body.coupons || []).some(function (c) { return c.id === cpId; }));
  var cpv = await req('POST', '/api/coupon/validate', { code: 'adm20' });
  check('coupon validates 20% (case-insensitive)', cpv.status === 200 && cpv.body.valid === true && cpv.body.discount_pct === 20, JSON.stringify(cpv.body));
  var cpEdit = await req('PUT', '/api/admin/coupons/' + cpId, { discount_pct: 10 }, adminTok);
  check('admin edit coupon 20% -> 10%', cpEdit.status === 200 && cpEdit.body.coupon.discount_pct === 10, JSON.stringify(cpEdit.body));
  var cpOff = await req('PUT', '/api/admin/coupons/' + cpId, { active: false }, adminTok);
  check('admin deactivate coupon', cpOff.status === 200 && cpOff.body.coupon.active === false, JSON.stringify(cpOff.body));
  var cpvOff = await req('POST', '/api/coupon/validate', { code: 'ADM20' });
  check('deactivated coupon no longer validates -> 404', cpvOff.status === 404, JSON.stringify(cpvOff.body));
  var cpDel = await req('DELETE', '/api/admin/coupons/' + cpId, null, adminTok);
  check('admin delete coupon', cpDel.status === 200, JSON.stringify(cpDel.body));
  var cpList2 = await req('GET', '/api/admin/coupons', null, adminTok);
  check('coupon gone from list after delete', !(cpList2.body.coupons || []).some(function (c) { return c.id === cpId; }));

  /* --- pass 5: video tasks (5000-coin upload task) + coin rate --- */
  var sGet2 = await req('GET', '/api/admin/settings', null, adminTok);
  check('admin settings shows coin rate 500 + video reward 5000', sGet2.status === 200 && sGet2.body.settings.coin_redeem_rate === 500 && sGet2.body.settings.video_reward_coins === 5000, JSON.stringify(sGet2.body.settings));
  var vt1 = await req('POST', '/api/video-task/submit', { video_url: 'https://youtu.be/adminverify1' }, tok);
  check('user submits video task', vt1.status === 200 && vt1.body.task && vt1.body.task.status === 'pending', JSON.stringify(vt1.body));
  var vtId = vt1.body.task.id;
  var vtNoAuth = await req('GET', '/api/admin/video-tasks');
  check('admin video tasks without token -> 401', vtNoAuth.status === 401);
  var vtList = await req('GET', '/api/admin/video-tasks', null, adminTok);
  check('admin video tasks lists it', vtList.status === 200 && (vtList.body.tasks || []).some(function (x) { return x.id === vtId; }), JSON.stringify(vtList.body).slice(0, 300));
  var vtBadAction = await req('POST', '/api/admin/video-tasks/' + vtId, { action: 'maybe' }, adminTok);
  check('admin video task bad action -> 400', vtBadAction.status === 400, JSON.stringify(vtBadAction.body));
  var vtAp = await req('POST', '/api/admin/video-tasks/' + vtId, { action: 'approve' }, adminTok);
  check('admin approve video task credits 5000', vtAp.status === 200 && vtAp.body.credited === 5000, JSON.stringify(vtAp.body));
  var meVt = await req('GET', '/api/me', null, tok);
  check('user coins 5000 after admin approve', meVt.status === 200 && meVt.body.user.coins === 5000, JSON.stringify(meVt.body));
  var vtAp2 = await req('POST', '/api/admin/video-tasks/' + vtId, { action: 'approve' }, adminTok);
  check('admin approve video task twice -> 400', vtAp2.status === 400, JSON.stringify(vtAp2.body));

  /* --- logs --- */
  var lg = await req('GET', '/api/admin/logs', null, adminTok);
  var hasApprove = (lg.body.logs || []).some(function (l) { return l.action === 'deposit_approve'; });
  var hasProduct = (lg.body.logs || []).some(function (l) { return l.action === 'product_create'; });
  check('admin logs list (has deposit_approve + product_create)', lg.status === 200 && Array.isArray(lg.body.logs)
    && lg.body.logs.length >= 1 && hasApprove && hasProduct, 'logs=' + (lg.body.logs || []).length);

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
