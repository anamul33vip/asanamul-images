/* KBD TopUp — fresh rebuild (2026-12-10). Node.js, zero dependencies.
 *
 * The user lost ALL access to the old kbdtopup.com server (hosting,
 * admin, source). The live site is untouched; this is a brand-new
 * store with the same public content, rebuilt from the live site's
 * public pages. Old users/orders/wallet balances lived in the lost
 * server's database and CANNOT be recovered — this store starts empty.
 *
 * Storage: Firebase Realtime Database REST (as-anamul project), subtree
 * adwatch/cfg/kbdtopup. PATCH-only writes to that subtree (never a
 * whole-tree PUT). No secret is stored in code or in RTDB.
 * Env vars: PORT, TOPUP_ADMIN_USER, TOPUP_ADMIN_PASS.
 * Run: node server.js (Render: start command "node server.js").
 * Serves the static store from ./public plus JSON API under /api/.
 *
 * Money flow (manual, like KBD Esports): user submits a deposit with a
 * bKash/Nagad/Rocket TrxID -> deposit stays PENDING until the master
 * approves it in Admin (he verifies every TrxID himself) -> wallet is
 * credited on approval. Orders deduct the wallet at order time and stay
 * PENDING until Admin marks them complete. No operator API exists for
 * personal send-money numbers — never claim one.
 * TrxID formats (same as KBD): bKash 10 alnum, Nagad 8 alnum,
 * Rocket 10 digits. Deposit min 10 / max 50000 (old site's Add Money
 * limits, video evidence 2026-12-10).
 */
'use strict';

var http = require('http');
var https = require('https');
var crypto = require('crypto');
var fs = require('fs');
var path = require('path');

var PORT = parseInt(process.env.PORT || '3000', 10);
var RTDB = 'https://as-anamul-default-rtdb.firebaseio.com';
var BASE = '/adwatch/cfg/kbdtopup';
var ADMIN_USER = process.env.TOPUP_ADMIN_USER || '';
var ADMIN_PASS = process.env.TOPUP_ADMIN_PASS || '';
/* Google Sign-In (live 2026-12-10): OAuth client "KBD TopUp" (Web) in
 * project as-anamul, JS origin https://kbd-topup.onrender.com. The
 * client ID is public by design (it is embedded in login/register).
 * Consent screen is in TESTING status — only test users can sign in
 * until it is published to Production. */
var GOOGLE_CLIENT_ID = '1012718180576-k3vulhucbapv28co7um9243a9alupmsm.apps.googleusercontent.com';

/* ---------- small helpers (same conventions as kbd_esports server.js) --- */
function nowMs() { return Date.now(); }
function iso() { return new Date().toISOString(); }
function uid(prefix) {
  return prefix + '_' + nowMs().toString(36) + '_' + crypto.randomBytes(6).toString('hex');
}
function randToken() { return crypto.randomBytes(32).toString('hex'); }
function safeKey(s) {
  return String(s == null ? '' : s).replace(/[.$#\[\]\/]/g, '_').slice(0, 200);
}
function isObj(v) { return v && typeof v === 'object' && !Array.isArray(v); }
function num(v, d) { var n = parseFloat(v); return isNaN(n) ? (d || 0) : n; }
function int(v, d) { var n = parseInt(v, 10); return isNaN(n) ? (d || 0) : n; }
function clone(o) { return JSON.parse(JSON.stringify(o)); }
function escHtml(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function normPhone(p) {
  var s = String(p || '').replace(/[^0-9]/g, '');
  if (s.length === 11 && s.charAt(0) === '0') { s = '880' + s.slice(1); }
  return s;
}
/* TrxID rule from the live site (AddMoney.trxIdMin): "কমপক্ষে ৬
 * অক্ষরের হতে হবে" — at least 6 chars. (KBD's stricter 10/8/10 rule
 * does NOT apply here.) */
function validTrxId(provider, trx) {
  var t = String(trx || '').trim();
  if (provider === 'bkash' || provider === 'nagad' || provider === 'binance') { return /^[A-Za-z0-9]{6,}$/.test(t); }
  if (provider === 'rocket') { return /^[0-9]{6,}$/.test(t); }
  return false;
}
/* SSLCommerz Instant Pay (live "ইনস্ট্যান্ট পে", option id sslcom):
 * hosted-checkout redirect. Credentials live server-side on the old
 * server and are LOST — the store ID + password must come from his
 * SSLCommerz merchant account before Instant Pay can switch on.
 * Env: TOPUP_SSLCOMMERZ_STORE_ID, TOPUP_SSLCOMMERZ_STORE_PASSWD,
 * TOPUP_SSLCOMMERZ_SANDBOX ('1' = sandbox). Until both are set, the
 * initiate endpoint answers 503 not_configured and the storefront
 * shows Wallet Pay only. */
var SSL_ID = process.env.TOPUP_SSLCOMMERZ_STORE_ID || '';
var SSL_PW = process.env.TOPUP_SSLCOMMERZ_STORE_PASSWD || '';
var SSL_SANDBOX = process.env.TOPUP_SSLCOMMERZ_SANDBOX === '1';
function sslcommerzEnabled() { return !!(SSL_ID && SSL_PW); }

/* ---------- HTTP plumbing ---------- */
function sendJson(res, code, obj) {
  var s;
  try { s = JSON.stringify(obj); } catch (e) { s = '{"success":false,"error":"encode_error"}'; }
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(s);
}
function ok(res, obj) {
  obj.success = true;
  if (obj.ok === undefined) { obj.ok = true; }
  if (obj.msg === undefined) { obj.msg = obj.message || ''; }
  sendJson(res, 200, obj);
}
function errJson(res, code, msg, extra) {
  var body = { success: false, ok: false, error: msg, msg: msg, message: msg };
  if (extra) { for (var k in extra) { body[k] = extra[k]; } }
  sendJson(res, code, body);
}
function readBody(req) {
  return new Promise(function (resolve) {
    var chunks = [];
    req.on('data', function (c) { chunks.push(c); });
    req.on('end', function () {
      var raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) { resolve({}); return; }
      try { resolve(JSON.parse(raw)); } catch (e) { resolve({ _bad: true }); }
    });
  });
}
function bearer(req) {
  var h = req.headers.authorization || '';
  if (h.slice(0, 7).toLowerCase() === 'bearer ') { return h.slice(7).trim(); }
  return '';
}

/* ---------- RTDB (plain REST, no auth token — same as KBD backend) ------- */
function rtdb(p, method, body) {
  var u = RTDB + BASE + p + '.json';
  var opts = { method: method || 'GET', headers: { 'Content-Type': 'application/json' } };
  if (body !== undefined) { opts.body = JSON.stringify(body); }
  return fetch(u, opts).then(function (r) {
    if (!r.ok) { throw new Error('RTDB ' + method + ' ' + p + ' -> HTTP ' + r.status); }
    return r.json();
  });
}
function dbGet(p) { return rtdb(p, 'GET').then(function (v) { return v === null ? null : v; }); }
function dbPatch(p, obj) { return rtdb(p, 'PATCH', obj); }
function dbPut(p, obj) { return rtdb(p, 'PUT', obj); }
function dbDelete(p) { return rtdb(p, 'DELETE'); }
function dbList(p) {
  return dbGet(p).then(function (v) {
    if (!v) { return []; }
    var out = [];
    Object.keys(v).forEach(function (k) {
      var item = v[k];
      if (isObj(item)) { item._key = k; if (!item.id) { item.id = k; } out.push(item); }
    });
    return out;
  });
}
function audit(action, actor, detail) {
  var id = uid('log');
  dbPut('/logs/' + id, { id: id, action: action, actor: actor || 'system',
    detail: String(detail || '').slice(0, 500), created_at: iso() }).catch(function () {});
}

/* ---------- passwords: scrypt + per-user salt ("saltHex:hashHex") -------- */
function hashPassword(pw) {
  var salt = crypto.randomBytes(16);
  var hash = crypto.scryptSync(String(pw), salt, 64);
  return salt.toString('hex') + ':' + hash.toString('hex');
}
function checkPassword(pw, stored) {
  try {
    var parts = String(stored).split(':');
    if (parts.length !== 2) { return false; }
    var hash = crypto.scryptSync(String(pw), Buffer.from(parts[0], 'hex'), 64);
    return crypto.timingSafeEqual(hash, Buffer.from(parts[1], 'hex'));
  } catch (e) { return false; }
}

/* ---------- users / sessions ---------- */
function publicUser(u) {
  return { id: u.id, name: u.name, phone: u.phone || '', email: u.email || '',
    wallet: u.wallet || 0, coins: int(u.coins, 0), blocked: !!u.blocked, created_at: u.created_at || '',
    telegram: u.telegram || '', referral_code: u.referral_code || '' };
}
/* Levels / tiers (EXACT live settings blob thresholds + bonus %):
 * Bronze ৳2,000/0.1%, Silver ৳5,000/0.2%, Gold ৳10,000/0.3%,
 * Platinum ৳20,000/0.4%, Premium ৳50,000/0.5%. Below ৳2,000 = no
 * level/tier. The same thresholds drive the leaderboard Tier column. */
function levelsFromSettings(s) {
  var out = [];
  var i;
  for (i = 1; i <= 5; i++) {
    out.push({ name: String(s['level' + i + '_name'] || ''),
      amount: num(s['level' + i + '_amount'], 0), bonus: num(s['level' + i + '_bonus'], 0) });
  }
  return out;
}
function levelForSpend(spend, s) {
  var levels = levelsFromSettings(s);
  var cur = null;
  var i;
  for (i = 0; i < levels.length; i++) {
    if (spend >= levels[i].amount && levels[i].amount > 0) { cur = levels[i]; }
  }
  return cur;
}
function tierForSpend(spend, s) {
  var lv = levelForSpend(spend, s);
  return lv ? lv.name : '';
}
function lifetimeSpend(userId) {
  return dbList('/orders').then(function (list) {
    var total = 0;
    var completed = 0;
    list.forEach(function (o) {
      if (o.userId === userId && o.status === 'completed') {
        total += int(o.price, 0);
        completed += 1;
      }
    });
    return { total: total, completedOrders: completed };
  });
}
/* Total approved top-up (old profile: "Total Top-up"). */
function totalTopup(userId) {
  return dbList('/deposits').then(function (list) {
    var total = 0;
    list.forEach(function (d) {
      if (d.userId === userId && d.status === 'approved') { total += int(d.amount, 0); }
    });
    return total;
  });
}
/* Support PIN (old profile: "সাপোর্ট পিন" + 5-digit code). Deterministic
 * from the user id so it is stable per user; the old PIN values lived on
 * the lost server and are unrecoverable. */
function supportPinFor(userId) {
  var s = String(userId || '');
  var h = 0;
  var i;
  for (i = 0; i < s.length; i++) { h = (h * 31 + s.charCodeAt(i)) >>> 0; }
  return String(10000 + (h % 90000));
}
/* Coins live on the user record (coins, default 0) — separate from the
 * wallet. Coin movements are logged to /coin_logs, never to /transactions. */
function addCoins(userId, delta, type, ref) {
  return dbGet('/users/' + safeKey(userId)).then(function (u) {
    if (!u) { throw new Error('user_not_found'); }
    var before = int(u.coins, 0);
    var after = before + delta;
    if (after < 0) { throw new Error('insufficient_coins'); }
    u.coins = after;
    return saveUser(u).then(function () {
      var log = { id: uid('cl'), userId: userId, type: type, amount: delta,
        balance_after: after, ref: String(ref || ''), created_at: iso() };
      return dbPut('/coin_logs/' + log.id, log).then(function () { return { user: u, log: log }; });
    });
  });
}
function todayStr() { return new Date().toISOString().slice(0, 10); }
/* Level bonus + referral bonus on order completion. INTERPRETATION
 * (documented, live settings give thresholds + % but no credit rule):
 * on Admin completing an order, the buyer gets wallet bonus =
 * price x level bonus % (level from lifetime spend INCLUDING this
 * order). When a referred user's FIRST order completes, the referrer
 * gets referral_bonus_coins (default 500, live coin_amount value). */
function creditCompletionRewards(order) {
  return Promise.all([dbGet('/users/' + safeKey(order.userId)), getSettings(), lifetimeSpend(order.userId)])
    .then(function (r) {
      var u = r[0], s = r[1], life = r[2];
      var jobs = [];
      var lv = levelForSpend(life.total, s);
      if (lv && lv.bonus > 0) {
        var bonus = Math.round(int(order.price, 0) * lv.bonus / 100);
        if (bonus > 0) {
          jobs.push(applyWallet(order.userId, bonus, 'level_bonus', order.id)
            .then(function () { audit('level_bonus', order.userId, lv.name + ' +' + bonus + ' on ' + order.id); }));
        }
      }
      if (life.completedOrders === 1 && u && u.referred_by) {
        var refBonus = int(s.referral_bonus_coins, 500);
        jobs.push(dbGet('/users/' + safeKey(u.referred_by)).then(function (ref) {
          if (!ref || String(ref.id) === String(order.userId)) { return null; }
          return addCoins(ref.id, refBonus, 'referral', order.id)
            .then(function () { audit('referral_bonus', ref.id, '+' + refBonus + ' coins for ' + order.id); });
        }));
      }
      return Promise.all(jobs);
    }).catch(function (e) { console.error('[rewards]', e.message); });
}
function findUserByPhone(phone) {
  return dbGet('/users_by_phone/' + safeKey(normPhone(phone)));
}
function findUserByEmail(email) {
  return dbGet('/users_by_email/' + safeKey(String(email || '').toLowerCase().trim()));
}
function validEmail(e) { return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(e || '').trim()); }
function saveUser(u) { return dbPut('/users/' + u.id, u); }
/* Referral codes: the original's links are /rfl/<code> where the code
 * is a 25-char cuid-style string (e.g. cmxhbq4se0re35p2y88mcdj00).
 * Every user gets one at register (or on first /api/me after deploy);
 * /referral_codes/<code> maps it back to the user. */
function makeReferralCode() {
  var chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  var out = 'c';
  var i;
  for (i = 0; i < 24; i++) { out += chars.charAt(Math.floor(Math.random() * chars.length)); }
  return out;
}
function ensureReferralCode(u) {
  if (!u || u.referral_code) { return Promise.resolve(u); }
  u.referral_code = makeReferralCode();
  return saveUser(u).then(function () {
    return dbPut('/referral_codes/' + safeKey(u.referral_code), { userId: u.id, created_at: iso() });
  }).then(function () { return u; });
}
function resolveReferrer(ref) {
  return dbGet('/referral_codes/' + safeKey(ref)).then(function (idx) {
    if (idx && idx.userId) { return dbGet('/users/' + safeKey(idx.userId)); }
    /* Backwards compatibility: older links carried the raw user id. */
    return dbGet('/users/' + safeKey(ref));
  });
}
function issueSession(userId, role) {
  var token = randToken();
  var sess = { token: token, userId: userId, role: role || 'user',
    created_at: iso(), expires_at: new Date(nowMs() + 30 * 24 * 3600 * 1000).toISOString() };
  return dbPut('/sessions/' + token, sess).then(function () { return sess; });
}
function authSession(req) {
  var token = bearer(req);
  if (!token) { return Promise.resolve(null); }
  return dbGet('/sessions/' + safeKey(token)).then(function (s) {
    if (!s) { return null; }
    if (s.expires_at && new Date(s.expires_at).getTime() < nowMs()) { return null; }
    return s;
  }).catch(function () { return null; });
}
function authUser(req) {
  return authSession(req).then(function (s) {
    if (!s || s.role !== 'user') { return null; }
    return dbGet('/users/' + safeKey(s.userId)).then(function (u) {
      if (!u) { return null; }
      u._session = s;
      return u;
    });
  });
}
function authAdmin(req) {
  return authSession(req).then(function (s) {
    if (!s || s.role !== 'admin') { return null; }
    return s;
  });
}

/* ---------- wallet: single writer, tx row per change -------------------- */
function applyWallet(userId, delta, type, ref) {
  return dbGet('/users/' + safeKey(userId)).then(function (u) {
    if (!u) { throw new Error('user_not_found'); }
    var before = int(u.wallet, 0);
    var after = before + delta;
    if (after < 0) { throw new Error('insufficient_wallet'); }
    u.wallet = after;
    return saveUser(u).then(function () {
      var tx = { id: uid('tx'), userId: userId, type: type, amount: delta,
        balance_after: after, ref: String(ref || ''), created_at: iso() };
      return dbPut('/transactions/' + tx.id, tx).then(function () { return { user: u, tx: tx }; });
    });
  });
}

/* Deposit auto-verify hook.
 * Gateway = Guarantee Pay (chosen by the user 2026-12-11; companion app
 * on his phone captures payment SMS). Key in env TOPUP_GUARANTEEPAY_KEY
 * (Render env var; NEVER in code). Verify = POST /api/mark-sms-used
 * {trx_id, sender_key} with header MHS-GUARANTEEPAY-API-KEY.
 * Docs: https://payment.yamin.bd/docs/api/sms-sync.html
 * Verified live 2026-12-11: fake TrxID -> HTTP 404 SMS_NOT_FOUND.
 * - {status:true} -> matched. An already-used SMS returns success
 *   again, so re-verifying the same TrxID stays matched (idempotent).
 * - 404 SMS_NOT_FOUND -> mismatch (TrxID not in captured SMS).
 * - Any other error / timeout -> checking (stays pending for Admin
 *   review; never credits, never claims mismatch on provider error).
 * LIMIT: mark-sms-used returns no amount, so the server CANNOT check
 * the paid amount matches the order/deposit amount. It proves money
 * with this TrxID arrived at his number, not how much. Admin should
 * spot-check big orders against Guarantee Pay SMS data.
 * Fallback: a generic TOPUP_VERIFY_URL hook ({matched:true/false}) is
 * still honoured when the key is unset. Nothing configured ->
 * {state:'checking'}: pending for Admin review, NEVER credited on an
 * unverified TrxID. Never credits on a guess.
 * Cloudflare blocks the default Node fetch UA (error 1010), so the
 * request carries a browser User-Agent. */
var GP_KEY = process.env.TOPUP_GUARANTEEPAY_KEY || '';
var GP_MARK_URL = 'https://payment.yamin.bd/api/mark-sms-used';
var GP_SENDER_KEY = { bkash: 'bkash', nagad: 'nagad', rocket: 'rocket' };
var GP_UA = 'Mozilla/5.0 (Linux; Android 11; Pixel 5) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36';
function verifyDeposit(dep) {
  if (GP_KEY) {
    var senderKey = GP_SENDER_KEY[String(dep.provider || '').toLowerCase()] || String(dep.provider || '').toLowerCase();
    return fetchTimeout(GP_MARK_URL, { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'MHS-GUARANTEEPAY-API-KEY': GP_KEY, 'User-Agent': GP_UA },
      body: JSON.stringify({ trx_id: String(dep.trxid || '').toUpperCase(), sender_key: senderKey }) })
      .then(function (r) { return r.json().then(function (j) { return { status: r.status, body: j }; }); })
      .then(function (out) {
        if (out.status === 200 && out.body && out.body.status === true) { return { state: 'matched' }; }
        if (out.status === 404 && out.body && out.body.error && out.body.error.code === 'SMS_NOT_FOUND') { return { state: 'mismatch', note: 'sms_not_found' }; }
        return { state: 'checking' };
      }).catch(function () { return { state: 'checking' }; });
  }
  if (!VERIFY_URL) { return Promise.resolve({ state: 'checking' }); }
  return fetch(VERIFY_URL, { method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider: dep.provider, amount: dep.amount,
      trxid: dep.trxid, sender: dep.sender }) }).then(function (r) { return r.json(); })
    .then(function (j) {
      if (j && j.matched === true) { return { state: 'matched' }; }
      return { state: 'mismatch', note: (j && j.reason) || '' };
    }).catch(function () { return { state: 'checking' }; });
}
/* FF UID -> real in-game nickname. Source: the live site's own public
 * endpoint GET /api/checkuid?uid={uid} (verified live 2026-12-10:
 * HTTP 200, {"message":"..."} is the nickname; failure falls back to
 * "UID INVALID"). The new server proxies that same public source by
 * default (TOPUP_UID_CHECK_URL overrides it; use {uid} in the URL).
 * DEPENDENCY WARNING: the lookup answers from the OLD site while it
 * stays live. If the old site ever goes down, the lookup needs a
 * replacement UID service. NEVER returns a made-up name. */
/* Outbound fetch with a hard timeout (8 s). The UID / Level-Up proxies
 * call the OLD site, which can stall a request forever; without a timeout
 * the API handler never answers and the page spinner hangs. On timeout the
 * fetch is aborted and the promise rejects, so callers always answer
 * within ~8 s with a clean lookup_failed. */
var LOOKUP_TIMEOUT_MS = 8000;
function fetchTimeout(url, opts, ms) {
  var controller = null;
  try { if (typeof AbortController !== 'undefined') { controller = new AbortController(); } } catch (e) {}
  var timer = setTimeout(function () { if (controller) { try { controller.abort(); } catch (e2) {} } }, ms || LOOKUP_TIMEOUT_MS);
  var o = {};
  if (opts) { Object.keys(opts).forEach(function (k) { o[k] = opts[k]; }); }
  if (controller) { o.signal = controller.signal; }
  return fetch(url, o).then(function (r) { clearTimeout(timer); return r; },
    function (e) { clearTimeout(timer); throw e; });
}


/* ---------- UcBot auto diamond delivery (config-gated, default OFF) ---
 * Supplier chosen by the user 2026-12-11 (ucbot.net; MYSAIT was
 * rejected — its TLS certificate is broken). Docs:
 * https://www.ucbot.net/ucbot-api (read 2026-12-11).
 * Contract: base https://ucapi.ucbot.net, auth header
 * `Authorization: <api_key>` (key format ucapi_..., issued by their
 * admin on Telegram, tied to the buyer's Telegram account).
 * POST /api/topup {uid, item, qty?, orderid?} — BD UID top-up;
 * POST /api/indo {uid, item, qty?, orderid?} — Indonesia server.
 * qty default 1, max 5 (weeklylite max 10). orderid is OUR order id
 * (custom reference; no idempotency guarantee is documented, so our
 * own delivered-flag + in-flight lock guard against double calls).
 * Avg delivery ~3s; bot max timeout 120s. Errors return
 * {status:"error", message} (invalid key, baki/due limit exceeded =
 * insufficient wallet+due, stock_out, AutoTopup subscription
 * inactive/expired, bot offline, rate limit 20/min topup+indo).
 * Billing: prepaid wallet first, then due up to due_limit.
 * BD items: UC 20=25d 36=50d 80=115d 160=240d 405=610d 810=1240d
 * 1625=2530d; subscription 161=Weekly 800=Monthly weeklylite;
 * shell weeklylite/lite, lvl6-lvl30, all_lvl. Indo items: 5/50/70/
 * 140/355/720/7290 diamond, weekly, monthly, lvl6-lvl30, bp.
 * SAFETY: no env key OR Admin toggle off -> attemptAutoDelivery is a
 * no-op and the manual flow is unchanged. A supplier failure NEVER
 * completes the order and NEVER refunds: the order stays pending
 * with delivery_error for Admin (manual complete + retry still
 * work). Key lives ONLY in env TOPUP_UCBOT_API_KEY (Render env var;
 * never code/RTDB/chat). */
var UCBOT_KEY = process.env.TOPUP_UCBOT_API_KEY || '';
var UCBOT_BASE = String(process.env.TOPUP_UCBOT_BASE_URL || 'https://ucapi.ucbot.net').replace(/\/+$/, '');
var ucbotInFlight = {};
/* THE package mapping (one place). Only packs that map CLEANLY to a
 * UcBot item auto-deliver; everything else returns null and stays
 * manual exactly as before. Notably NOT mapped: BD 100/355/480/505/
 * 725/850/1090/1595/1850/2090/3140/4250/5060/10120/20240 diamond
 * (no single UcBot item; combo orders are not attempted),
 * Weekly+Monthly combo packs, Special Weekly/Monthly, FF ID LIKE,
 * social/subscription/book/coin packs. */
function ucbotPackageFor(order) {
  var pid = String(order.productId || '');
  var label = String(order.packLabel || '');
  var m;
  if (pid === '30') { /* FF (UID) TOPUP (BD) -> POST /api/topup */
    var bd = { '25 Diamond💎': '20', '50 Diamond💎': '36',
      '115 Diamond💎': '80', '240 Diamond💎': '160',
      '610 Diamond💎': '405', '1240 Diamond💎': '810',
      '2530 Diamond💎': '1625', 'Weekly 🎫': '161', 'Monthly ⚡': '800' };
    if (bd[label]) { return { endpoint: '/api/topup', item: bd[label], qty: 1 }; }
    return null;
  }
  if (pid === '41') { /* Weekly & Monthly Top Up -> 161 / 800 xN */
    if (label === 'Weekly 🎫') { return { endpoint: '/api/topup', item: '161', qty: 1 }; }
    if (label === 'Monthly ⚡') { return { endpoint: '/api/topup', item: '800', qty: 1 }; }
    m = label.match(/^Weekly ([2-5])X 🎫$/);
    if (m) { return { endpoint: '/api/topup', item: '161', qty: int(m[1], 1) }; }
    m = label.match(/^Monthly ([2-5])X⚡$/);
    if (m) { return { endpoint: '/api/topup', item: '800', qty: int(m[1], 1) }; }
    return null; /* combo packs stay manual */
  }
  if (pid === '42') { /* Level Up Pack -> shell lvl6..lvl30 */
    var lv = { '6 Level - (120 Daimond)⚡': 'lvl6',
      '10 Level - (200 Daimond)⚡': 'lvl10', '15 Level - (200 Daimond)⚡': 'lvl15',
      '20 Level - (200 Daimond)⚡': 'lvl20', '25 Level - (200 Daimond)⚡': 'lvl25',
      '30 Level - (350 Daimond)⚡': 'lvl30' };
    if (lv[label]) { return { endpoint: '/api/topup', item: lv[label], qty: 1 }; }
    return null;
  }
  if (pid === '43') { /* Weekly Lite (UID) -> weeklylite xN (max 10) */
    if (label === 'Weekly Lite 🎫') { return { endpoint: '/api/topup', item: 'weeklylite', qty: 1 }; }
    m = label.match(/^Weekly Lite (\d+)X 🎫$/);
    if (m && int(m[1], 1) <= 10) { return { endpoint: '/api/topup', item: 'weeklylite', qty: int(m[1], 1) }; }
    return null;
  }
  if (pid === '45') { /* FF (UID) TOPUP (INDO) -> POST /api/indo */
    var indo = { '5 Diamond💎ɪɴᴅᴏ🇮🇩': '5', '50 Diamond💎ɪɴᴅᴏ🇮🇩': '50',
      '70 Diamond💎ɪɴᴅᴏ🇮🇩': '70', '140 Diamond💎ɪɴᴅᴏ🇮🇩': '140',
      '355 Diamond💎ɪɴᴅᴏ🇮🇩': '355', '720 Diamond💎ɪɴᴅᴏ🇮🇩': '720',
      'Weekly 🎫 ɪɴᴅᴏ🇮🇩': 'weekly', 'Monthly ⚡ ɪɴᴅᴏ🇮🇩': 'monthly',
      '💎 Level Up Packages 6 indo id': 'lvl6',
      '💎 Level Up Packages 10 indo id': 'lvl10',
      '💎 Level Up Packages 15 indo': 'lvl15',
      '💎 Level Up Packages 20 indo': 'lvl20',
      '💎 Level Up Packages 25 indo id': 'lvl25',
      '💎 Level Up Packages 30 indo id': 'lvl30' };
    if (indo[label]) { return { endpoint: '/api/indo', item: indo[label], qty: 1 }; }
    return null;
  }
  return null;
}
function orderPlayerId(order) {
  var fields = isObj(order.fields) ? order.fields : {};
  var keys = Object.keys(fields);
  var i;
  for (i = 0; i < keys.length; i++) {
    var v = String(fields[keys[i]] || '').trim();
    if (/^\d{5,}$/.test(v)) { return v; }
  }
  return '';
}
/* Attempt one auto-delivery for a PENDING paid order. Never rejects.
 * Returns {state, order} with state one of:
 *  'off'       no key / toggle off — caller keeps the old flow
 *  'unmapped'  pack has no clean UcBot item — manual, old flow
 *  'delivered' supplier success; order marked completed here
 *              (caller credits completion rewards exactly once)
 *  'failed'    supplier error; order stays pending + delivery_error
 *  'already'   already delivered/completed — duplicate guard, no call */
function attemptAutoDelivery(orderId) {
  if (!UCBOT_KEY) { return Promise.resolve({ state: 'off', reason: 'no_key' }); }
  if (ucbotInFlight[orderId]) { return ucbotInFlight[orderId]; }
  var p = getSettings().then(function (s) {
    if (String(s.auto_delivery_enabled) !== '1') { return { state: 'off', reason: 'toggle_off' }; }
    return dbGet('/orders/' + safeKey(orderId)).then(function (o) {
      if (!o) { return { state: 'failed', reason: 'order_not_found' }; }
      if (o.delivery_status === 'delivered' && o.status === 'completed') {
        return { state: 'already', order: o };
      }
      if (o.status !== 'pending') { return { state: 'already', order: o }; }
      if (o.delivery_status === 'delivered') {
        /* delivered earlier but completion write was lost: finish it,
         * never call the supplier again */
        o.status = 'completed'; o.decided_at = o.decided_at || iso();
        o.decided_by = 'auto-delivery';
        return dbPut('/orders/' + o.id, o).then(function () {
          return { state: 'delivered', order: o };
        });
      }
      var map = ucbotPackageFor(o);
      if (!map) { return { state: 'unmapped', order: o }; }
      var playerid = orderPlayerId(o);
      o.delivery_provider = 'ucbot';
      o.delivery_endpoint = map.endpoint;
      o.delivery_item = map.item;
      o.delivery_qty = map.qty;
      o.delivery_attempts = int(o.delivery_attempts, 0) + 1;
      o.delivery_last_at = iso();
      if (!playerid) {
        o.delivery_status = 'failed';
        o.delivery_error = 'অর্ডারে সঠিক FF UID পাওয়া যায়নি';
        return dbPut('/orders/' + o.id, o).then(function () {
          audit('auto_delivery_failed', 'ucbot', o.id + ' no_uid');
          return { state: 'failed', order: o };
        });
      }
      return fetchTimeout(UCBOT_BASE + map.endpoint, { method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json',
          'Authorization': UCBOT_KEY, 'User-Agent': GP_UA },
        body: JSON.stringify({ uid: playerid, item: map.item,
          qty: map.qty, orderid: o.id }) }, 60000)
        .then(function (r) {
          return r.text().then(function (t) {
            var j = null;
            try { j = JSON.parse(t); } catch (e) {}
            return { status: r.status, body: j };
          });
        })
        .then(function (out) {
          var j = out.body || {};
          var st = String(j.status || '').toLowerCase();
          var success = out.status === 200 && j.success !== false
            && st !== 'error' && st !== 'failed' && st !== 'processing'
            && st !== 'pending' && st !== 'queued';
          if (success) {
            o.delivery_status = 'delivered';
            o.delivery_error = '';
            o.supplier_ref = String(j.orderid || j.order_id || o.id);
            o.delivery_nickname = String(j.nickname || j.username
              || j.player_name || j.name || '');
            o.diamonds_sent = int(j.diamonds_sent || j.diamonds
              || j.total_diamonds, 0);
            o.status = 'completed'; o.decided_at = iso();
            o.decided_by = 'auto-delivery';
            return dbPut('/orders/' + o.id, o).then(function () {
              audit('auto_delivery_success', 'ucbot',
                o.id + ' ' + map.endpoint + ' item ' + map.item
                + 'x' + map.qty + ' uid ' + playerid);
              return { state: 'delivered', order: o };
            });
          }
          var errText = j.message
            || (j.error && (j.error.message || j.error))
            || (st ? ('status: ' + st) : ('HTTP ' + out.status));
          o.delivery_status = 'failed';
          o.delivery_error = String(errText).slice(0, 300);
          return dbPut('/orders/' + o.id, o).then(function () {
            audit('auto_delivery_failed', 'ucbot',
              o.id + ' ' + map.endpoint + ' item ' + map.item
              + ' ' + o.delivery_error);
            return { state: 'failed', order: o };
          });
        })
        .catch(function (e) {
          o.delivery_status = 'failed';
          o.delivery_error = ('supplier_unreachable: '
            + (e && e.message ? e.message : 'timeout')
            + ' (retry-এর আগে UcBot history চেক করুন)').slice(0, 300);
          return dbPut('/orders/' + o.id, o).then(function () {
            audit('auto_delivery_failed', 'ucbot', o.id + ' ' + o.delivery_error);
            return { state: 'failed', order: o };
          }).catch(function () { return { state: 'failed', order: o }; });
        });
    });
  }).catch(function (e) {
    return { state: 'failed', reason: 'internal: ' + (e && e.message ? e.message : 'error') };
  });
  ucbotInFlight[orderId] = p;
  p.then(function () { delete ucbotInFlight[orderId]; },
         function () { delete ucbotInFlight[orderId]; });
  return p;
}

var UID_CHECK_URL = process.env.TOPUP_UID_CHECK_URL || 'https://kbdtopup.com/api/checkuid?uid={uid}';
function lookupPlayerName(uid) {
  var url = UID_CHECK_URL.indexOf('{uid}') !== -1
    ? UID_CHECK_URL.split('{uid}').join(encodeURIComponent(uid))
    : UID_CHECK_URL + (UID_CHECK_URL.indexOf('?') !== -1 ? '&' : '?') + 'uid=' + encodeURIComponent(uid);
  return fetchTimeout(url, { method: 'GET' }).then(function (r) { return r.json(); })
    .then(function (j) {
      var name = j && (j.message || j.name);
      if (name && String(name).trim() && String(name).trim() !== 'UID INVALID') {
        return { ok: true, name: String(name).trim() };
      }
      return { ok: false, error: 'not_found' };
    }).catch(function () { return { ok: false, error: 'lookup_failed' }; });
}
/* Level-Up check (live: POST /api/checkbdlevelup {productId, playerid}).
 * Same proxy pattern; default is the live site's public endpoint.
 * NOTE: a probe of this endpoint timed out once (2026-12-10) — its
 * live behaviour is UNCONFIRMED; verification with a real Level-Up
 * order is still owed. */
var LEVELUP_URL = process.env.TOPUP_LEVELUP_URL || 'https://kbdtopup.com/api/checkbdlevelup';
function lookupLevelUp(productId, playerId) {
  return fetchTimeout(LEVELUP_URL, { method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ productId: productId, playerid: playerId }) })
    .then(function (r) { return r.json(); })
    .then(function (j) { return { ok: true, data: j }; })
    .catch(function () { return { ok: false, error: 'lookup_failed' }; });
}
var DEFAULT_SETTINGS = {
  site_name: 'KBD TopUp',
  bkash: '01817850826', nagad: '01817850826', rocket: '01817850826',
  binance_address: '',
  bank_name: '', bank_account: '', bank_holder: '',
  whatsapp: 'https://wa.me/8801817850826', telegram: 'https://t.me/crackffpanel',
  support_hours: '8:00AM - 12:00PM',
  notice: 'KBD Top Up ২৪ ঘন্টাই চালু থাকে....!!! যেকোনো সমস্যায় আমাদের টেলিগ্রাম এ মেসেজ দিন.. ১৮ বছর এর নিচে আমাদের সাইট থেকে Topup করা নিষেধ, কেও বাবা মার কাছ থেকে টাকা চুরি করে Topup করলে আমরা দ্বায়ী নই।',
  /* Payment model (final, user-confirmed 2026-12-10): the ORIGINAL live
   * site's system — direct bKash/Nagad/Rocket gateway in API mode
   * (live settings blob: payment_gateway_mode "api") + TrxID submit
   * with AUTOMATIC check ("মিলে গেলে সাথে সাথে ওয়ালেটে" — if it
   * matches, the wallet is credited instantly). NO Nexus, NO manual
   * approval as the normal path. Gateway = Guarantee Pay (his choice
   * 2026-12-11): its companion app on his phone captures payment SMS
   * and verifyDeposit() checks the TrxID via /api/mark-sms-used.
   * Until TOPUP_GUARANTEEPAY_KEY is set, verifyDeposit() leaves
   * deposits pending for Admin review (fallback only) and NEVER
   * credits on an unverified TrxID. */
  payment_gateway_mode: 'api',
  /* UcBot auto-delivery toggle (Admin Settings). Default OFF; even
   * when '1', delivery only runs if env TOPUP_UCBOT_API_KEY is set. */
  auto_delivery_enabled: '0',
  contact_email: 'khelobangladeshtopup@gmail.com',
  registration_open: true,
  pwa_popup_enabled: '1',
  messenger: 'https://t.me/khelobangladesh_live',
  telegram_channel: 'https://t.me/khelobangladesh_live',
  /* Coins (live settings blob keys kept where they exist):
   * dailyclame 50 = daily-claim coins, video_reward_coins 5000 =
   * the 5000-coin video-upload task reward (see /api/video-task/*),
   * min_redeem 5000 coins, coin_amount 500 = referral bonus coins.
   * coin_redeem_rate 500 = 500 coins per ৳1 (the original's rule:
   * "500 কয়েন = ১ TK", 100 coins = 0.2 TK — verified from the
   * original site's referral page, 2026-12-11). */
  dailyclame: 50,
  min_redeem: 5000,
  referral_bonus_coins: 500,
  video_reward_coins: 5000,
  coin_redeem_rate: 500, /* coins per ৳1 when redeeming coins */
  spin_prizes: [0, 10, 50, 100, 500],
  spin_wheel_enabled: '1',
  /* Spin offer prizes (old site: a spin can win a special offer price
   * for one package — "আপনি জিতেছেন!" / "স্পিন অফার প্রয়োগ হয়েছে").
   * Each offer: {product_id, pack (exact pack label), price (৳)}.
   * A won offer stays pending 7 days, then expires. Admin-editable. */
  spin_offers: [
    { product_id: '30', pack: '25 Diamond💎', price: 11 },
    { product_id: '41', pack: 'Weekly 🎫', price: 99 }
  ],
  level1_name: 'Bronze', level1_amount: 2000, level1_bonus: 0.1,
  level2_name: 'Silver', level2_amount: 5000, level2_bonus: 0.2,
  level3_name: 'Gold', level3_amount: 10000, level3_bonus: 0.3,
  level4_name: 'Platinum', level4_amount: 20000, level4_bonus: 0.4,
  level5_name: 'Premium', level5_amount: 50000, level5_bonus: 0.5
};
var VERIFY_URL = process.env.TOPUP_VERIFY_URL || ''; /* gateway verify endpoint (set when identified) */
function getSettings() {
  return dbGet('/settings').then(function (s) {
    if (!s) { return clone(DEFAULT_SETTINGS); }
    var out = clone(DEFAULT_SETTINGS);
    Object.keys(s).forEach(function (k) { out[k] = s[k]; });
    return out;
  });
}
function seedIfNeeded() {
  return dbGet('/products').then(function (p) {
    if (p && Object.keys(p).length > 0) { return 'already-seeded'; }
    var seedPath = path.join(__dirname, 'seed', 'catalog.json');
    var seed;
    try { seed = JSON.parse(fs.readFileSync(seedPath, 'utf8')); }
    catch (e) { return 'no-seed-file'; }
    var patch = {};
    if (seed.categories) {
      seed.categories.forEach(function (c) { patch['/categories/' + c.id] = c; });
    }
    if (seed.products) {
      seed.products.forEach(function (pr) { patch['/products/' + pr.id] = pr; });
    }
    patch['/settings'] = seed.settings || DEFAULT_SETTINGS;
    if (seed.notices) {
      seed.notices.forEach(function (n) { patch['/notices/' + n.id] = n; });
    }
    if (seed.banners) {
      seed.banners.forEach(function (b) { patch['/banners/' + b.id] = b; });
    }
    var jobs = Object.keys(patch).map(function (k) { return dbPut(k, patch[k]); });
    return Promise.all(jobs).then(function () { return 'seeded'; });
  }).catch(function (e) { console.error('[seed]', e.message); return 'seed-error'; });
}

/* ---------- public API ---------- */
function apiSettings(req, res) {
  return getSettings().then(function (s) {
    ok(res, { settings: { site_name: s.site_name || 'KBD TopUp',
      bkash: s.bkash, nagad: s.nagad, rocket: s.rocket,
      binance_address: s.binance_address || '',
      bank_name: s.bank_name || '', bank_account: s.bank_account || '',
      bank_holder: s.bank_holder || '',
      whatsapp: s.whatsapp, telegram: s.telegram, support_hours: s.support_hours,
      notice: s.notice, payment_gateway_mode: s.payment_gateway_mode || 'api',
      contact_email: s.contact_email || 'khelobangladeshtopup@gmail.com',
      registration_open: s.registration_open !== false,
      pwa_popup_enabled: String(s.pwa_popup_enabled === undefined ? '1' : s.pwa_popup_enabled),
      messenger: s.messenger || '', telegram_channel: s.telegram_channel || '',
      /* Coin rules the storefront renders (refer/account pages read
       * these live — never hard-code the rate in the client). */
      coin_redeem_rate: int(s.coin_redeem_rate, 500),
      min_redeem: int(s.min_redeem, 5000),
      dailyclame: int(s.dailyclame, 50),
      referral_bonus_coins: int(s.referral_bonus_coins, 500),
      video_reward_coins: int(s.video_reward_coins, 5000),
      /* TrxID Instant Pay (video flow) is always on — it is NOT gated
       * on the SSLCommerz env. The SSLCommerz hosted checkout below is
       * kept for later use; the storefront Instant Pay is the TrxID
       * gateway page (/pay.html). */
      instant_pay_enabled: true } });
  });
}
function apiBanners(req, res) {
  return dbList('/banners').then(function (list) {
    var act = list.filter(function (b) { return b.active !== false; });
    act.sort(function (a, b) { return int(a.sort, 0) - int(b.sort, 0); });
    ok(res, { banners: act });
  });
}
function apiUidCheck(req, res, body) {
  var uid = String(body.uid || body.player_id || '').trim();
  if (!uid) { errJson(res, 400, 'UID দিন'); return Promise.resolve(); }
  return lookupPlayerName(uid).then(function (r) {
    if (r.ok) { ok(res, { name: r.name }); }
    else if (r.error === 'lookup_failed') { errJson(res, 502, 'UID চেক করা যাচ্ছে না — একটু পর আবার চেষ্টা করুন'); }
    else { errJson(res, 404, 'এই UID-তে কোনো প্লেয়ার পাওয়া যায়নি'); }
  });
}
function apiLevelUpCheck(req, res, body) {
  var productId = String(body.product_id || body.productId || '');
  var playerId = String(body.player_id || body.playerid || '').trim();
  if (!productId || !playerId) { errJson(res, 400, 'প্রোডাক্ট ও প্লেয়ার ID দিন'); return Promise.resolve(); }
  return lookupLevelUp(productId, playerId).then(function (r) {
    if (r.ok) { ok(res, { data: r.data }); }
    else { errJson(res, 502, 'লেভেল চেক করা যাচ্ছে না — একটু পর আবার চেষ্টা করুন'); }
  });
}
/* Live parity: GET /api/addmoney/status?trxid= — the Add Money page
 * polls this every 5 s for up to 2 min after submit. Ours is the same
 * shape (auth required; the live one takes only the TrxID). */
function apiDepositStatus(req, res, q) {
  return authUser(req).then(function (u) {
    if (!u) { errJson(res, 401, 'লগইন করুন'); return; }
    var trxid = String(q.trxid || '').trim().toUpperCase();
    if (!trxid) { errJson(res, 400, 'TrxID দিন'); return; }
    return dbList('/deposits').then(function (list) {
      var found = null;
      list.forEach(function (d) {
        if (d.userId === u.id && String(d.trxid).toUpperCase() === trxid) { found = d; }
      });
      if (!found) { errJson(res, 404, 'ট্রান্জ্যাকশন আইডি পাওয়া যায়নি। কিছুক্ষণ পর আবার চেষ্টা করুন।'); return; }
      ok(res, { deposit: found,
        status: found.status === 'approved' ? 'credited' : found.status });
    });
  });
}
function apiSearch(req, res, q) {
  var needle = String(q.q || '').trim().toLowerCase();
  if (!needle) { ok(res, { products: [] }); return Promise.resolve(); }
  return dbList('/products').then(function (list) {
    var out = list.filter(function (p) {
      if (p.active === false) { return false; }
      return (String(p.name) + ' ' + String(p.category)).toLowerCase().indexOf(needle) !== -1;
    }).slice(0, 10);
    ok(res, { products: out });
  });
}
/* Live homepage "সর্বশেষ অর্ডার" feed — real completed orders from THIS
 * store only (starts empty; never invented). Names shown as on the
 * live site (its setting latest_order_name_hide = "0"). */
function apiRecentOrders(req, res) {
  return dbList('/orders').then(function (list) {
    /* Latest orders, pending + completed, newest first — the live
     * ticker shows both statuses. Real data only, starts empty. */
    var shown = list.filter(function (o) { return o.status === 'completed' || o.status === 'pending'; });
    shown.sort(function (a, b) { return String(b.created_at).localeCompare(String(a.created_at)); });
    return Promise.all(shown.slice(0, 10).map(function (o) { return dbGet('/users/' + safeKey(o.userId)); }))
      .then(function (users) {
        var out = shown.slice(0, 10).map(function (o, i) {
          return { userName: users[i] ? users[i].name : '', productName: o.productName,
            packLabel: o.packLabel, price: o.price, status: o.status, created_at: o.created_at };
        });
        ok(res, { orders: out });
      });
  });
}
function apiCouponValidate(req, res, body) {
  var code = String(body.code || '').trim().toUpperCase();
  if (!code) { errJson(res, 400, 'কুপন কোড দিন'); return Promise.resolve(); }
  return dbList('/coupons').then(function (list) {
    var found = null;
    list.forEach(function (c) { if (String(c.code).toUpperCase() === code) { found = c; } });
    if (!found || found.active === false) { errJson(res, 404, 'কুপন কোডটি সঠিক নয়'); return; }
    ok(res, { valid: true, discount_pct: int(found.discount_pct, 0), code: found.code });
  });
}
function adminCoupons(req, res, body, method, id) {
  return needAdmin(req, res).then(function (s) {
    if (!s) { return; }
    if (method === 'GET' && !id) {
      return dbList('/coupons').then(function (list) {
        list.sort(function (a, b) { return String(b.created_at || '').localeCompare(String(a.created_at || '')); });
        ok(res, { coupons: list });
      });
    }
    if (method === 'POST' && !id) {
      var code = String(body.code || '').trim().toUpperCase().slice(0, 30);
      var pct = int(body.discount_pct, 0);
      if (!code || pct <= 0 || pct >= 100) { errJson(res, 400, 'কোড ও ছাড়ের % (১–৯৯) দিন'); return; }
      var c = { id: uid('cp'), code: code, discount_pct: pct, active: true, created_at: iso() };
      return dbPut('/coupons/' + c.id, c).then(function () {
        audit('coupon_create', 'master', code + ' ' + pct + '%');
        ok(res, { coupon: c });
      });
    }
    if (!id) { errJson(res, 400, 'coupon id চাই'); return; }
    return dbGet('/coupons/' + safeKey(id)).then(function (c) {
      if (!c) { errJson(res, 404, 'কুপন পাওয়া যায়নি'); return null; }
      if (method === 'PUT') {
        if (body.discount_pct !== undefined) { c.discount_pct = int(body.discount_pct, 0); }
        if (body.active !== undefined) { c.active = !!body.active; }
        return dbPut('/coupons/' + c.id, c).then(function () { ok(res, { coupon: c }); });
      }
      if (method === 'DELETE') {
        return dbDelete('/coupons/' + c.id).then(function () {
          audit('coupon_delete', 'master', c.code);
          ok(res, { message: 'কুপন মুছে গেছে' });
        });
      }
      errJson(res, 405, 'method not allowed');
    });
  });
}
/* SSLCommerz Instant Pay initiate (live payment option 2, id sslcom).
 * KEPT INTACT FOR LATER USE — the live /api/pay/instant route now serves
 * the video-identical TrxID gateway flow (apiInstantPayTrx below).
 * Env-gated: without store credentials it answers 503 not_configured.
 * NOTE: untestable without his SSLCommerz store ID + password — the
 * live path needs those credentials + a real checkout test. */
function apiInstantPay(req, res, body) {
  return authUser(req).then(function (u) {
    if (!u) { errJson(res, 401, 'লগইন করুন'); return; }
    if (!sslcommerzEnabled()) { errJson(res, 503, 'ইনস্ট্যান্ট পে এখনো চালু হয়নি'); return; }
    var productId = String(body.product_id || '');
    var packLabel = String(body.pack_label || '');
    var fields = isObj(body.fields) ? body.fields : {};
    if (!productId || !packLabel) { errJson(res, 400, 'প্রোডাক্ট ও প্যাক বেছে নিন'); return; }
    return dbGet('/products/' + safeKey(productId)).then(function (p) {
      if (!p || p.active === false) { errJson(res, 404, 'প্রোডাক্ট পাওয়া যায়নি'); return null; }
      var pack = null;
      (p.packs || []).forEach(function (pk) { if (String(pk.label) === packLabel) { pack = pk; } });
      if (!pack || pack.in_stock === false) { errJson(res, 400, 'এই প্যাকটি নেই বা স্টক আউট'); return null; }
      var order = { id: uid('ord'), userId: u.id, productId: p.id,
        productName: p.name, packLabel: packLabel, price: int(pack.price, 0),
        fields: fields, status: 'pending', pay_method: 'sslcommerz', created_at: iso() };
      return dbPut('/orders/' + order.id, order).then(function () {
        var base = SSL_SANDBOX
          ? 'https://sandbox.sslcommerz.com/gwprocess/v4/api.php'
          : 'https://securepay.sslcommerz.com/gwprocess/v4/api.php';
        var baseUrl = siteBaseUrl(req);
        var params = new URLSearchParams({
          store_id: SSL_ID, store_passwd: SSL_PW,
          total_amount: String(order.price), currency: 'BDT',
          tran_id: order.id, success_url: baseUrl + '/api/pay/success',
          fail_url: baseUrl + '/api/pay/fail', cancel_url: baseUrl + '/api/pay/cancel',
          ipn_url: baseUrl + '/api/pay/ipn', product_name: p.name,
          product_category: p.category || 'TopUp', product_profile: 'general',
          cus_name: u.name || 'Customer', cus_email: u.email || 'customer@example.com',
          cus_phone: u.phone || '01817850826'
        });
        return fetch(base, { method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: params.toString() }).then(function (r) { return r.json(); })
          .then(function (j) {
            if (j && j.GatewayPageURL) {
              order.payment_url = j.GatewayPageURL;
              return dbPut('/orders/' + order.id, order).then(function () {
                ok(res, { order: order, payment_url: j.GatewayPageURL });
              });
            }
            errJson(res, 502, 'পেমেন্ট গেটওয়ে চালু করা যায়নি — একটু পর আবার চেষ্টা করুন');
          }).catch(function () { errJson(res, 502, 'পেমেন্ট গেটওয়ে চালু করা যায়নি — একটু পর আবার চেষ্টা করুন'); });
      });
    });
  }).catch(function (e) { errJson(res, 500, 'সার্ভার সমস্যা: ' + e.message); });
}
/* TrxID Instant Pay (video-identical flow, 2026-12-10): the OLD site's
 * Instant Pay redirected to its own gateway page (y.kbdtopup.com) where
 * the customer paid bKash/Nagad/Rocket to the shown number, entered the
 * TrxID and tapped Verify. This endpoint creates the pending order and
 * returns the pay page URL; NO wallet money moves here. The order is
 * completed only by apiPayVerify after a matched verification — never
 * on a guess. The SSLCommerz function above is kept intact for later
 * use; this route serves the TrxID flow. */
function apiInstantPayTrx(req, res, body) {
  return authUser(req).then(function (u) {
    if (!u) { errJson(res, 401, 'লগইন করুন'); return; }
    if (u.blocked) { errJson(res, 403, 'এই অ্যাকাউন্টটি বন্ধ করা হয়েছে — সাপোর্টে যোগাযোগ করুন'); return; }
    var productId = String(body.product_id || '');
    var packLabel = String(body.pack_label || '');
    var fields = isObj(body.fields) ? body.fields : {};
    if (!productId || !packLabel) { errJson(res, 400, 'প্রোডাক্ট ও প্যাক বেছে নিন'); return; }
    return dbGet('/products/' + safeKey(productId)).then(function (p) {
      if (!p || p.active === false) { errJson(res, 404, 'প্রোডাক্ট পাওয়া যায়নি'); return null; }
      var pack = null;
      (p.packs || []).forEach(function (pk) { if (String(pk.label) === packLabel) { pack = pk; } });
      if (!pack || pack.in_stock === false) { errJson(res, 400, 'এই প্যাকটি নেই বা স্টক আউট'); return null; }
      var price = int(pack.price, 0);
      if (price <= 0) { errJson(res, 400, 'প্যাকের দাম ঠিক নেই'); return null; }
      var missing = [];
      (p.fields || []).forEach(function (f) {
        if (!String(fields[f] || '').trim()) { missing.push(f); }
      });
      if (missing.length) { errJson(res, 400, 'এই তথ্যগুলো দিন: ' + missing.join(', ')); return null; }
      /* coupon (same as wallet orders) + spin offer (same as wallet
       * orders: a pending spin win pays the offer price, coupon ignored). */
      var couponCode = String(body.coupon_code || '').trim().toUpperCase();
      var applyCoupon = function () {
        if (!couponCode) { return Promise.resolve({ price: price, coupon: null }); }
        return dbList('/coupons').then(function (list) {
          var found = null;
          list.forEach(function (c) { if (String(c.code).toUpperCase() === couponCode) { found = c; } });
          if (!found || found.active === false) { throw new Error('bad_coupon'); }
          var discounted = Math.max(1, Math.round(price * (100 - int(found.discount_pct, 0)) / 100));
          return { price: discounted, coupon: found.code };
        });
      };
      var offerEntry = pendingSpinOffer(u, productId, packLabel);
      var offerPrice = offerEntry ? int(offerEntry.price, 0) : 0;
      var finalPrice = function () {
        if (offerPrice > 0) { return Promise.resolve({ price: offerPrice, coupon: null, offer: true }); }
        return applyCoupon().then(function (cp) { return { price: cp.price, coupon: cp.coupon, offer: false }; });
      };
      return finalPrice().then(function (cp) {
        var order = { id: uid('ord'), userId: u.id, productId: p.id,
          productName: p.name, packLabel: packLabel, price: cp.price,
          coupon: cp.coupon, spin_offer: !!cp.offer, offer_price: cp.offer ? cp.price : 0,
          fields: fields, status: 'pending', pay_method: 'instant-trx', created_at: iso() };
        return dbPut('/orders/' + order.id, order).then(function () {
          audit('instant_order_create', u.id, p.name + ' / ' + packLabel + ' ৳' + cp.price);
          var done = function () {
            var payUrl = '/pay.html?order=' + encodeURIComponent(order.id);
            ok(res, { order: order, pay_url: payUrl,
              payment_url: siteBaseUrl(req) + payUrl,
              message: 'অর্ডার হয়েছে — পেমেন্ট পেজে যান' });
          };
          if (!cp.offer) { done(); return; }
          return dbGet('/users/' + safeKey(u.id)).then(function (fu) {
            if (fu && Array.isArray(fu.spin_history)) {
              fu.spin_history.forEach(function (e) { if (e.id === offerEntry.id) { e.status = 'claimed'; } });
              return saveUser(fu);
            }
            return null;
          }).then(function () {
            audit('spin_offer_claimed', u.id, productId + ' / ' + packLabel + ' ৳' + cp.price);
            done();
          });
        });
      }).catch(function (e) {
        if (e.message === 'bad_coupon') { errJson(res, 400, 'কুপন কোডটি সঠিক নয়'); }
        else { throw e; }
      });
    });
  }).catch(function (e) { errJson(res, 500, 'সার্ভার সমস্যা: ' + e.message); });
}
/* Pay page order lookup: the buyer (only) may read their own pending /
 * completed Instant Pay order to render /pay.html. */
function apiPayOrder(req, res, q) {
  return authUser(req).then(function (u) {
    if (!u) { errJson(res, 401, 'লগইন করুন'); return; }
    var id = String(q.order_id || q.order || '').trim();
    if (!id) { errJson(res, 400, 'অর্ডার আইডি দিন'); return; }
    return dbGet('/orders/' + safeKey(id)).then(function (o) {
      if (!o || String(o.userId) !== String(u.id)) { errJson(res, 404, 'অর্ডার পাওয়া যায়নি'); return; }
      ok(res, { order: o });
    });
  });
}
/* TrxID Verify for an Instant Pay order (the Verify button on /pay.html).
 * The ONLY verify backend is verifyDeposit() -> Guarantee Pay
 * mark-sms-used when TOPUP_GUARANTEEPAY_KEY is set, else the generic
 * TOPUP_VERIFY_URL hook.
 * - Hook UNSET -> {verified:false, reason:'verify_not_configured'} and
 *   the order stays pending for Admin review. Never fakes a match.
 * - Hook says matched -> order completed (decided_by 'auto-verify').
 * - Hook says mismatch / not found -> the exact old-site message and
 *   the order stays pending.
 * - A TrxID already used (pending/approved deposit or pending/completed
 *   Instant Pay order, same provider) is rejected — never double-credit.
 * The order's money was paid EXTERNALLY (bKash/Nagad/Rocket), never
 * from the wallet, so completing it credits NO wallet money. */
function apiPayVerify(req, res, body) {
  return authUser(req).then(function (u) {
    if (!u) { errJson(res, 401, 'লগইন করুন'); return; }
    if (u.blocked) { errJson(res, 403, 'এই অ্যাকাউন্টটি বন্ধ করা হয়েছে — সাপোর্টে যোগাযোগ করুন'); return; }
    var orderId = String(body.order_id || body.order || '').trim();
    var provider = String(body.provider || '').toLowerCase();
    var trxid = String(body.trxid || '').trim().toUpperCase();
    if (!orderId) { errJson(res, 400, 'অর্ডার আইডি দিন'); return; }
    if (['bkash', 'nagad', 'rocket'].indexOf(provider) === -1) { errJson(res, 400, 'বিকাশ / নগদ / রকেট বেছে নিন'); return; }
    if (!validTrxId(provider, trxid)) { errJson(res, 400, 'ট্রান্জ্যাকশন আইডি কমপক্ষে ৬ অক্ষরের হতে হবে'); return; }
    return dbGet('/orders/' + safeKey(orderId)).then(function (o) {
      if (!o || String(o.userId) !== String(u.id)) { errJson(res, 404, 'অর্ডার পাওয়া যায়নি'); return null; }
      if (o.pay_method !== 'instant-trx') { errJson(res, 400, 'এই অর্ডারটি ইনস্ট্যান্ট পে নয়'); return null; }
      if (o.status !== 'pending') { errJson(res, 400, 'এই অর্ডার ইতিমধ্যে ' + o.status); return null; }
      /* duplicate TrxID guard: same provider + TrxID already used for a
       * pending/approved deposit or a pending/completed Instant Pay order */
      return Promise.all([dbList('/deposits'), dbList('/orders')]).then(function (r) {
        var dup = false;
        r[0].forEach(function (d) {
          if (d.provider === provider && String(d.trxid).toUpperCase() === trxid
            && (d.status === 'pending' || d.status === 'approved')) { dup = true; }
        });
        r[1].forEach(function (x) {
          if (String(x.id) !== String(o.id) && x.pay_method === 'instant-trx'
            && String(x.pay_provider || '') === provider && String(x.pay_trxid || '').toUpperCase() === trxid
            && (x.status === 'pending' || x.status === 'completed')) { dup = true; }
        });
        if (dup) { errJson(res, 400, 'এই TrxID দিয়ে ইতিমধ্যে একটি পেমেন্ট আছে', { reason: 'duplicate' }); return null; }
        o.pay_provider = provider;
        o.pay_trxid = trxid;
        o.verify_attempts = int(o.verify_attempts, 0) + 1;
        o.verify_last = iso();
        if (!VERIFY_URL && !GP_KEY) {
          o.verify_status = 'not_configured';
          return dbPut('/orders/' + o.id, o).then(function () {
            audit('instant_verify_not_configured', u.id, o.id + ' ' + provider + ' ' + trxid);
            ok(res, { order: o, verified: false, reason: 'verify_not_configured',
              message: 'যাচাই সেবা এখনো চালু হয়নি — অ্যাডমিন দেখছেন' });
          });
        }
        return verifyDeposit({ provider: provider, amount: int(o.price, 0),
          trxid: trxid, sender: u.phone || '' }).then(function (v) {
          if (v.state === 'matched') {
            o.verify_status = 'matched';
            return dbPut('/orders/' + o.id, o).then(function () {
              audit('instant_pay_verified', u.id, o.id + ' ' + provider + ' ৳' + o.price + ' ' + trxid);
              /* Payment confirmed -> auto-delivery attempt (no-op when
               * off / no key / unmapped pack: old flow completes the
               * order exactly as before). Supplier failure keeps the
               * order PENDING for Admin; tapping Verify again retries
               * delivery with the same order id. */
              return attemptAutoDelivery(o.id).then(function (d) {
                var ord = d.order || o;
                if (d.state === 'failed') {
                  ok(res, { order: ord, verified: true,
                    reason: 'matched_delivery_pending',
                    message: 'পেমেন্ট যাচাই হয়েছে — ডেলিভারি এখনো হয়নি, অ্যাডমিন দেখছেন' });
                  return;
                }
                if (ord.status !== 'completed') {
                  ord.status = 'completed'; ord.decided_at = iso();
                  ord.decided_by = 'auto-verify';
                }
                return dbPut('/orders/' + ord.id, ord).then(function () {
                  return creditCompletionRewards(ord).then(function () {
                    ok(res, { order: ord, verified: true, reason: 'matched',
                      message: d.state === 'delivered'
                        ? 'সফল হয়েছে! ডায়মন্ড পাঠানো হয়েছে'
                        : 'সফল হয়েছে! পেমেন্ট যাচাই হয়েছে — অর্ডার সম্পন্ন হয়েছে' });
                  });
                });
              });
            });
          }
          if (v.state === 'mismatch') { o.verify_status = 'mismatch'; }
          return dbPut('/orders/' + o.id, o).then(function () {
            if (v.state === 'mismatch') {
              ok(res, { order: o, verified: false, reason: 'not_found',
                message: 'ট্রানজেকশন আইডি পাওয়া যায়নি। কয়েক মিনিট পর আবার চেষ্টা করুন।' });
            } else {
              ok(res, { order: o, verified: false, reason: 'checking',
                message: 'যাচাই চলছে — একটু পর আবার চেষ্টা করুন' });
            }
          });
        });
      });
    });
  }).catch(function (e) { errJson(res, 500, 'সার্ভার সমস্যা: ' + e.message); });
}
function apiProducts(req, res) {
  return Promise.all([dbList('/products'), dbList('/categories')]).then(function (r) {
    var products = r[0].filter(function (p) { return p.active !== false; });
    products.sort(function (a, b) { return int(a.sort, 0) - int(b.sort, 0); });
    var cats = r[1].sort(function (a, b) { return int(a.sort, 0) - int(b.sort, 0); });
    ok(res, { products: products, categories: cats });
  });
}
function apiProduct(req, res, q) {
  var id = String(q.id || '');
  if (!id) { errJson(res, 400, 'product id চাই'); return Promise.resolve(); }
  return dbGet('/products/' + safeKey(id)).then(function (p) {
    if (!p || p.active === false) { errJson(res, 404, 'প্রোডাক্ট পাওয়া যায়নি'); return; }
    ok(res, { product: p });
  });
}
function apiNotices(req, res) {
  return dbList('/notices').then(function (list) {
    var act = list.filter(function (n) { return n.active !== false; });
    act.sort(function (a, b) { return String(b.created_at || '').localeCompare(String(a.created_at || '')); });
    ok(res, { notices: act });
  });
}
function apiLeaderboard(req, res, q) {
  /* Ranked by completed-order spend. Starts EMPTY — old leaderboard
   * user names lived on the lost server and are never copied. */
  var period = String(q.period || 'monthly');
  return dbList('/orders').then(function (orders) {
    var now = new Date();
    var from = null;
    if (period === 'monthly') {
      from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString().slice(0, 10);
    } else if (period === 'weekly') {
      var d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 6));
      from = d.toISOString().slice(0, 10);
    }
    var totals = {};
    var lifeTotals = {};
    orders.forEach(function (o) {
      if (o.status !== 'completed') { return; }
      lifeTotals[o.userId] = (lifeTotals[o.userId] || 0) + int(o.price, 0);
      if (from && String(o.created_at || '').slice(0, 10) < from) { return; }
      totals[o.userId] = (totals[o.userId] || 0) + int(o.price, 0);
    });
    var ids = Object.keys(totals);
    if (ids.length === 0) { ok(res, { users: [] }); return; }
    return Promise.all([Promise.all(ids.map(function (id) { return dbGet('/users/' + safeKey(id)); })), getSettings()])
      .then(function (r) {
        var users = r[0], s = r[1];
        var out = [];
        users.forEach(function (u, i) {
          if (!u) { return; }
          out.push({ name: u.name, total: totals[ids[i]], orders: 0,
            tier: tierForSpend(lifeTotals[ids[i]] || 0, s) });
        });
        out.sort(function (a, b) { return b.total - a.total; });
        ok(res, { users: out.slice(0, 20) });
      });
  });
}
function apiRegister(req, res, body) {
  var name = String(body.name || '').trim().slice(0, 60);
  /* Live site logs in with EMAIL + password (+ Google). The rebuild
   * accepts EMAIL or PHONE as the identifier; Google sign-in is live
   * via POST /api/auth/google (GIS ID token, verified server-side). */
  var email = String(body.email || '').toLowerCase().trim();
  var phone = '';
  if (body.phone) { phone = normPhone(body.phone); }
  else if (body.email && String(body.email).indexOf('@') === -1) { phone = normPhone(body.email); }
  if (email && !validEmail(email)) { email = ''; }
  var pw = String(body.password || '');
  if (name.length < 2) { errJson(res, 400, 'নাম দিন'); return Promise.resolve(); }
  if (!email && !phone) { errJson(res, 400, 'ইমেইল অথবা মোবাইল নম্বর দিন'); return Promise.resolve(); }
  if (phone && (phone.length !== 13 || phone.slice(0, 3) !== '880')) { errJson(res, 400, 'সঠিক মোবাইল নম্বর দিন (01XXXXXXXXX)'); return Promise.resolve(); }
  if (pw.length < 4) { errJson(res, 400, 'পাসওয়ার্ড কমপক্ষে ৪ অক্ষরের হতে হবে'); return Promise.resolve(); }
  return Promise.all([
    email ? findUserByEmail(email) : Promise.resolve(null),
    phone ? findUserByPhone(phone) : Promise.resolve(null)
  ]).then(function (found) {
    if (found[0] || found[1]) { errJson(res, 400, 'এই ইমেইল/নম্বরে ইতিমধ্যে অ্যাকাউন্ট আছে — লগইন করুন'); return null; }
    var u = { id: uid('u'), name: name, phone: phone, email: email,
      password_hash: hashPassword(pw), wallet: 0, coins: 0, created_at: iso(),
      referral_code: makeReferralCode() };
    return saveUser(u).then(function () {
      var jobs = [];
      if (phone) { jobs.push(dbPut('/users_by_phone/' + safeKey(phone), u.id)); }
      if (email) { jobs.push(dbPut('/users_by_email/' + safeKey(email), u.id)); }
      jobs.push(dbPut('/referral_codes/' + safeKey(u.referral_code), { userId: u.id, created_at: iso() }));
      return Promise.all(jobs);
    }).then(function () {
      return issueSession(u.id, 'user');
    }).then(function (sess) {
      audit('user_register', u.id, name);
      ok(res, { token: sess.token, user: publicUser(u) });
    });
  }).catch(function (e) { errJson(res, 500, 'সার্ভার সমস্যা: ' + e.message); });
}
function apiLogin(req, res, body) {
  var ident = String(body.identifier || body.email || body.phone || '').trim();
  var pw = String(body.password || '');
  var lookup;
  if (ident.indexOf('@') !== -1) { lookup = findUserByEmail(ident); }
  else { lookup = findUserByPhone(ident); }
  return lookup.then(function (uidVal) {
    if (!uidVal) { errJson(res, 401, 'ইমেইল/নম্বর বা পাসওয়ার্ড ভুল'); return null; }
    var id = (typeof uidVal === 'string') ? uidVal : uidVal.id;
    return dbGet('/users/' + safeKey(id)).then(function (u) {
      /* Google-only accounts have an empty password_hash and can NEVER
       * log in with a password — Google sign-in only. */
      if (!u || !u.password_hash) { errJson(res, 401, 'এই অ্যাকাউন্টটি Google দিয়ে খোলা হয়েছে — Google দিয়ে লগইন করুন'); return null; }
      if (!checkPassword(pw, u.password_hash)) { errJson(res, 401, 'ইমেইল/নম্বর বা পাসওয়ার্ড ভুল'); return null; }
      if (u.blocked) { errJson(res, 403, 'এই অ্যাকাউন্টটি বন্ধ করা হয়েছে — সাপোর্টে যোগাযোগ করুন'); return null; }
      return issueSession(u.id, 'user').then(function (sess) {
        ok(res, { token: sess.token, user: publicUser(u) });
      });
    });
  }).catch(function (e) { errJson(res, 500, 'সার্ভার সমস্যা: ' + e.message); });
}
/* ---------- Google Sign-In (Google Identity Services) -------------------
 * Frontend sends the GIS ID token (credential). The token is verified
 * server-side against Google's tokeninfo endpoint (Node https, 8 s
 * timeout): aud must equal our client ID, iss must be Google's, exp
 * must be in the future, email must be present + verified. No token is
 * ever trusted from the client alone. Find-or-create by google_sub
 * first, then by email; new users get a unique username from the email
 * prefix. Google-only accounts keep an empty password_hash and can
 * never log in with a password (see apiLogin guard). */
function verifyGoogleToken(credential) {
  return new Promise(function (resolve) {
    var url = 'https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(credential);
    var done = false;
    function finish(err, data) {
      if (done) { return; }
      done = true;
      if (err) { resolve({ ok: false, error: err }); return; }
      resolve({ ok: true, data: data });
    }
    var req2;
    try {
      req2 = https.get(url, function (res) {
        var chunks = [];
        res.on('data', function (c) { chunks.push(c); });
        res.on('end', function () {
          var txt = Buffer.concat(chunks).toString('utf8');
          var j = null;
          try { j = JSON.parse(txt); } catch (e) {}
          if (res.statusCode !== 200 || !j) { finish('bad_token'); return; }
          finish(null, j);
        });
      });
    } catch (e) { finish('network_error'); return; }
    req2.on('error', function () { finish('network_error'); });
    req2.setTimeout(8000, function () { try { req2.destroy(); } catch (e2) {} finish('timeout'); });
  });
}
function pickGoogleUsername(base, n) {
  var cand = n === 0 ? base : base + n;
  return dbGet('/users_by_name/' + safeKey(cand)).then(function (v) {
    if (!v) { return cand; }
    return pickGoogleUsername(base, n + 1);
  });
}
function apiGoogleAuth(req, res, body, method) {
  if (method !== 'POST') { errJson(res, 401, 'Google টোকেন দিন'); return Promise.resolve(); }
  var credential = String((body && body.credential) || '').trim();
  if (!credential) { errJson(res, 400, 'Google টোকেন পাওয়া যায়নি'); return Promise.resolve(); }
  return verifyGoogleToken(credential).then(function (v) {
    if (!v.ok) { errJson(res, 401, 'Google যাচাই করা যায়নি — আবার চেষ্টা করুন'); return null; }
    var t = v.data;
    if (t.aud !== GOOGLE_CLIENT_ID) { errJson(res, 401, 'Google যাচাই করা যায়নি — আবার চেষ্টা করুন'); return null; }
    if (t.iss !== 'https://accounts.google.com' && t.iss !== 'accounts.google.com') { errJson(res, 401, 'Google যাচাই করা যায়নি — আবার চেষ্টা করুন'); return null; }
    var expMs = parseInt(t.exp, 10) * 1000;
    if (!expMs || expMs <= nowMs()) { errJson(res, 401, 'Google সেশন শেষ হয়ে গেছে — আবার চেষ্টা করুন'); return null; }
    var email = String(t.email || '').toLowerCase().trim();
    if (!email || !validEmail(email)) { errJson(res, 401, 'Google অ্যাকাউন্টে ইমেইল পাওয়া যায়নি'); return null; }
    if (String(t.email_verified) !== 'true' && t.email_verified !== true) { errJson(res, 401, 'Google ইমেইল যাচাই করা হয়নি'); return null; }
    var sub = String(t.sub || '');
    if (!sub) { errJson(res, 401, 'Google যাচাই করা যায়নি — আবার চেষ্টা করুন'); return null; }
    var gName = String(t.name || '').trim().slice(0, 60) || email.split('@')[0];
    var gPic = String(t.picture || '').slice(0, 500);
    return dbGet('/users_by_google_sub/' + safeKey(sub)).then(function (subUid) {
      if (subUid) {
        var id0 = (typeof subUid === 'string') ? subUid : subUid.id;
        return dbGet('/users/' + safeKey(id0));
      }
      return findUserByEmail(email).then(function (emUid) {
        if (!emUid) { return null; }
        var id1 = (typeof emUid === 'string') ? emUid : emUid.id;
        return dbGet('/users/' + safeKey(id1));
      });
    }).then(function (u) {
      if (u) {
        if (u.blocked) { errJson(res, 403, 'এই অ্যাকাউন্টটি বন্ধ করা হয়েছে — সাপোর্টে যোগাযোগ করুন'); return null; }
        if (u.google_sub && u.google_sub !== sub) { errJson(res, 401, 'এই ইমেইল অন্য Google অ্যাকাউন্টের সঙ্গে যুক্ত আছে'); return null; }
        var changed = false;
        if (!u.google_sub) { u.google_sub = sub; changed = true; }
        if (gPic && !u.picture) { u.picture = gPic; changed = true; }
        if (!u.email_verified) { u.email_verified = true; changed = true; }
        var jobs = [dbPut('/users_by_google_sub/' + safeKey(sub), u.id)];
        if (changed) { jobs.push(saveUser(u)); }
        return Promise.all(jobs).then(function () {
          return issueSession(u.id, 'user').then(function (sess) {
            audit('user_google_login', u.id, u.name);
            ok(res, { token: sess.token, user: publicUser(u) });
          });
        });
      }
      var base = email.split('@')[0].replace(/[^a-z0-9._-]/g, '').slice(0, 30) || 'user';
      return pickGoogleUsername(base, 0).then(function (username) {
        var nu = { id: uid('u'), username: username, name: gName, phone: '', email: email,
          password_hash: '', google_sub: sub, email_verified: true, picture: gPic,
          wallet: 0, coins: 0, created_at: iso() };
        return saveUser(nu).then(function () {
          return Promise.all([
            dbPut('/users_by_email/' + safeKey(email), nu.id),
            dbPut('/users_by_google_sub/' + safeKey(sub), nu.id),
            dbPut('/users_by_name/' + safeKey(username), nu.id)
          ]);
        }).then(function () {
          return issueSession(nu.id, 'user');
        }).then(function (sess) {
          audit('user_register_google', nu.id, gName);
          ok(res, { token: sess.token, user: publicUser(nu) });
        });
      });
    });
  }).catch(function (e) { errJson(res, 500, 'সার্ভার সমস্যা: ' + e.message); });
}
function apiLogout(req, res) {
  var token = bearer(req);
  if (token) { dbDelete('/sessions/' + safeKey(token)).catch(function () {}); }
  ok(res, { message: 'লগআউট হয়েছে' });
  return Promise.resolve();
}
function apiMe(req, res) {
  return authUser(req).then(function (u) {
    if (!u) { errJson(res, 401, 'লগইন করুন'); return; }
    return ensureReferralCode(u);
  }).then(function (u) {
    if (!u) { return; }
    return Promise.all([
      dbList('/deposits').then(function (d) { return d.filter(function (x) { return x.userId === u.id; }).length; }),
      dbList('/orders').then(function (o) { return o.filter(function (x) { return x.userId === u.id; }).length; }),
      lifetimeSpend(u.id),
      getSettings(),
      totalTopup(u.id)
    ]).then(function (c) {
      var lv = levelForSpend(c[2].total, c[3]);
      ok(res, { user: publicUser(u), deposits: c[0], orders: c[1],
        lifetime_spend: c[2].total, completed_orders: c[2].completedOrders,
        total_topup: c[4], income_balance: 0, support_pin: supportPinFor(u.id),
        referral_link: '/rfl/' + (u.referral_code || ''),
        level: lv ? { name: lv.name, amount: lv.amount, bonus: lv.bonus } : null,
        levels: levelsFromSettings(c[3]) });
    });
  });
}
/* Approve a TrxID-matched deposit and credit the wallet exactly once.
 * Shared by the submit handler, POST /api/deposits/reverify and the
 * Admin reverify action — one path, so a match can never credit twice
 * through two callers. Safety, in order:
 * 1. re-read the deposit: only a still-pending row proceeds (a second
 *    concurrent reverify, or an Admin decision in between, stops here).
 * 2. duplicate-TrxID guard (same rule as submit): another APPROVED
 *    deposit, or a COMPLETED Instant Pay order, with the same provider
 *    + TrxID means this money is already spent -> no credit.
 * 3. mark the row approved (dbPut) BEFORE touching the wallet.
 * 4. second guard, after the row is marked: a deposit transaction for
 *    this deposit means a concurrent caller already credited -> skip.
 * Returns {credited:true} | {credited:false, reason}. */
function creditMatchedDeposit(dep, userId) {
  return dbGet('/deposits/' + safeKey(dep.id)).then(function (fresh) {
    if (!fresh || fresh.status !== 'pending') { return { credited: false, reason: 'not_pending' }; }
    return Promise.all([dbList('/deposits'), dbList('/orders')]).then(function (r) {
      var trx = String(dep.trxid || '').toUpperCase();
      var dup = r[0].some(function (d) {
        return String(d.id) !== String(dep.id) && d.provider === dep.provider
          && String(d.trxid || '').toUpperCase() === trx && d.status === 'approved';
      }) || r[1].some(function (x) {
        return x.pay_method === 'instant-trx' && String(x.pay_provider || '') === dep.provider
          && String(x.pay_trxid || '').toUpperCase() === trx && x.status === 'completed';
      });
      if (dup) { return { credited: false, reason: 'duplicate' }; }
      dep.status = 'approved'; dep.decided_at = iso(); dep.decided_by = 'auto-verify';
      return dbPut('/deposits/' + dep.id, dep).then(function () {
        return dbList('/transactions').then(function (txs) {
          var already = txs.some(function (t) { return t.type === 'deposit' && String(t.ref || '') === String(dep.id); });
          if (already) { return { credited: false, reason: 'already_credited' }; }
          return applyWallet(userId, int(dep.amount, 0), 'deposit', dep.id).then(function () {
            return { credited: true };
          });
        });
      });
    });
  });
}
function apiDeposit(req, res, body) {
  return authUser(req).then(function (u) {
    if (!u) { errJson(res, 401, 'লগইন করুন'); return; }
    if (u.blocked) { errJson(res, 403, 'এই অ্যাকাউন্টটি বন্ধ করা হয়েছে — সাপোর্টে যোগাযোগ করুন'); return; }
    var provider = String(body.provider || '').toLowerCase();
    var amount = int(body.amount, 0);
    var trxid = String(body.trxid || '').trim();
    var sender = normPhone(body.sender);
    if (['bkash', 'nagad', 'rocket', 'binance'].indexOf(provider) === -1) { errJson(res, 400, 'bKash / Nagad / Rocket / Binance বেছে নিন'); return; }
    if (amount < 10 || amount > 50000) { errJson(res, 400, 'অ্যামাউন্ট ৳১০ থেকে ৳৫০০০০-এর মধ্যে হতে হবে'); return; }
    if (!validTrxId(provider, trxid)) { errJson(res, 400, 'ট্রান্জ্যাকশন আইডি কমপক্ষে ৬ অক্ষরের হতে হবে'); return; }
    if (sender && (sender.length !== 13 || sender.slice(0, 3) !== '880')) { errJson(res, 400, 'সঠিক সেন্ডার নম্বর দিন'); return; }
    /* duplicate TrxID guard: same provider + TrxID already pending/approved */
    return dbList('/deposits').then(function (list) {
      var dup = list.some(function (d) {
        return d.provider === provider && String(d.trxid).toUpperCase() === trxid.toUpperCase()
          && (d.status === 'pending' || d.status === 'approved');
      });
      if (dup) { errJson(res, 400, 'এই TrxID দিয়ে ইতিমধ্যে একটি ডিপোজিট আছে'); return; }
      var dep = { id: uid('dep'), userId: u.id, provider: provider, amount: amount,
        trxid: trxid.toUpperCase(), sender: sender || u.phone, status: 'pending',
        created_at: iso() };
      return dbPut('/deposits/' + dep.id, dep).then(function () {
        audit('deposit_submit', u.id, provider + ' ৳' + amount + ' ' + dep.trxid);
        /* Automatic check (live-site flow: "মিলে গেলে সাথে সাথে
         * ওয়ালেটে"). Matched -> credit instantly. Anything else ->
         * stays pending for Admin review (fallback only). */
        return verifyDeposit(dep).then(function (v) {
          if (v.state === 'matched') {
            return creditMatchedDeposit(dep, u.id).then(function (r) {
              if (r.reason === 'duplicate') { errJson(res, 400, 'এই TrxID দিয়ে ইতিমধ্যে একটি পেমেন্ট আছে'); return; }
              if (r.reason === 'not_pending') { errJson(res, 400, 'এই ডিপোজিটটি আর পেন্ডিং নেই'); return; }
              audit('deposit_auto_verified', u.id, provider + ' ৳' + amount + ' ' + dep.trxid);
              ok(res, { deposit: dep, verify: { state: 'matched' },
                message: 'সফল হয়েছে! ওয়ালেটে ৳' + amount + ' যোগ হয়েছে' });
            });
          }
          if (v.state === 'mismatch') { dep.verify_note = 'mismatch'; }
          return dbPut('/deposits/' + dep.id, dep).then(function () {
            ok(res, { deposit: dep, verify: { state: 'checking' },
              message: 'যাচাই চলছে — মিলে গেলে সাথে সাথে ওয়ালেটে যাবে' });
          });
        });
      });
    });
  }).catch(function (e) { errJson(res, 500, 'সার্ভার সমস্যা: ' + e.message); });
}
function apiMyDeposits(req, res) {
  return authUser(req).then(function (u) {
    if (!u) { errJson(res, 401, 'লগইন করুন'); return; }
    return dbList('/deposits').then(function (list) {
      var mine = list.filter(function (d) { return d.userId === u.id; });
      mine.sort(function (a, b) { return String(b.created_at).localeCompare(String(a.created_at)); });
      ok(res, { deposits: mine });
    });
  });
}
/* Re-verify a pending deposit (user tapped 'আবার যাচাই করুন' on
 * addmoney.html). The submit check runs once: if the payment SMS
 * reaches Guarantee Pay even a minute late, the deposit stays pending
 * forever until someone checks again. Runs the same verifyDeposit()
 * + creditMatchedDeposit() path as submit, so a match credits the
 * wallet exactly once and can never double-credit. */
function apiDepositReverify(req, res, body) {
  return authUser(req).then(function (u) {
    if (!u) { errJson(res, 401, 'লগইন করুন'); return; }
    if (u.blocked) { errJson(res, 403, 'এই অ্যাকাউন্টটি বন্ধ করা হয়েছে — সাপোর্টে যোগাযোগ করুন'); return; }
    var id = String(body.deposit_id || body.id || '').trim();
    if (!id) { errJson(res, 400, 'ডিপোজিট আইডি দিন'); return; }
    return dbGet('/deposits/' + safeKey(id)).then(function (dep) {
      if (!dep || String(dep.userId) !== String(u.id)) { errJson(res, 404, 'ডিপোজিট পাওয়া যায়নি'); return null; }
      if (dep.status !== 'pending') { errJson(res, 400, 'এই ডিপোজিটটি আর পেন্ডিং নেই'); return null; }
      return verifyDeposit(dep).then(function (v) {
        if (v.state === 'matched') {
          return creditMatchedDeposit(dep, u.id).then(function (r) {
            if (r.reason === 'duplicate') { errJson(res, 400, 'এই TrxID দিয়ে ইতিমধ্যে একটি পেমেন্ট আছে'); return; }
            if (r.reason === 'not_pending') { errJson(res, 400, 'এই ডিপোজিটটি আর পেন্ডিং নেই'); return; }
            audit('deposit_reverified', u.id, dep.provider + ' ৳' + dep.amount + ' ' + dep.trxid);
            ok(res, { deposit: dep, verify: { state: 'matched' },
              message: 'সফল হয়েছে! ওয়ালেটে ৳' + int(dep.amount, 0) + ' যোগ হয়েছে' });
          });
        }
        if (v.state === 'mismatch') {
          dep.verify_note = 'mismatch';
          return dbPut('/deposits/' + dep.id, dep).then(function () {
            ok(res, { deposit: dep, verify: { state: 'mismatch' },
              message: 'আপনার ট্রানজেকশন আইডি ভুল হয়েছে, আবার চেষ্টা করুন' });
          });
        }
        ok(res, { deposit: dep, verify: { state: 'checking' },
          message: 'যাচাই চলছে — একটু পর আবার চেষ্টা করুন' });
      });
    });
  }).catch(function (e) { errJson(res, 500, 'সার্ভার সমস্যা: ' + e.message); });
}
function apiOrder(req, res, body) {
  return authUser(req).then(function (u) {
    if (!u) { errJson(res, 401, 'লগইন করুন'); return; }
    if (u.blocked) { errJson(res, 403, 'এই অ্যাকাউন্টটি বন্ধ করা হয়েছে — সাপোর্টে যোগাযোগ করুন'); return; }
    var productId = String(body.product_id || '');
    var packLabel = String(body.pack_label || '');
    var fields = isObj(body.fields) ? body.fields : {};
    if (!productId || !packLabel) { errJson(res, 400, 'প্রোডাক্ট ও প্যাক বেছে নিন'); return; }
    return dbGet('/products/' + safeKey(productId)).then(function (p) {
      if (!p || p.active === false) { errJson(res, 404, 'প্রোডাক্ট পাওয়া যায়নি'); return null; }
      var pack = null;
      (p.packs || []).forEach(function (pk) { if (String(pk.label) === packLabel) { pack = pk; } });
      if (!pack) { errJson(res, 400, 'এই প্যাকটি নেই'); return null; }
      if (pack.in_stock === false) { errJson(res, 400, 'এই প্যাকটি স্টক আউট'); return null; }
      var price = int(pack.price, 0);
      if (price <= 0) { errJson(res, 400, 'প্যাকের দাম ঠিক নেই'); return null; }
      /* required buyer fields (e.g. FF UID / username / link) */
      var missing = [];
      (p.fields || []).forEach(function (f) {
        if (!String(fields[f] || '').trim()) { missing.push(f); }
      });
      if (missing.length) { errJson(res, 400, 'এই তথ্যগুলো দিন: ' + missing.join(', ')); return null; }
      /* coupon (live: POST /api/coupon/validate) — optional code, % off */
      var couponCode = String(body.coupon_code || '').trim().toUpperCase();
      var applyCoupon = function () {
        if (!couponCode) { return Promise.resolve({ price: price, coupon: null }); }
        return dbList('/coupons').then(function (list) {
          var found = null;
          list.forEach(function (c) { if (String(c.code).toUpperCase() === couponCode) { found = c; } });
          if (!found || found.active === false) { throw new Error('bad_coupon'); }
          var discounted = Math.max(1, Math.round(price * (100 - int(found.discount_pct, 0)) / 100));
          return { price: discounted, coupon: found.code };
        });
      };
      /* spin offer (old site: "স্পিন অফার প্রয়োগ হয়েছে") — a pending
       * spin win for this exact product+pack pays the offer price.
       * When an offer applies, a coupon is ignored (offer is the deal). */
      var offerEntry = pendingSpinOffer(u, productId, packLabel);
      var offerPrice = offerEntry ? int(offerEntry.price, 0) : 0;
      var finalPrice = function () {
        if (offerPrice > 0) { return Promise.resolve({ price: offerPrice, coupon: null, offer: true }); }
        return applyCoupon().then(function (cp) { return { price: cp.price, coupon: cp.coupon, offer: false }; });
      };
      return finalPrice().then(function (cp) {
        price = cp.price;
        if (int(u.wallet, 0) < price) { errJson(res, 400, 'ওয়ালেটে টাকা কম — প্রথমে অ্যাড মানি করুন', { need: price - int(u.wallet, 0) }); return null; }
        return applyWallet(u.id, -price, 'order', productId + ':' + packLabel).then(function () {
          var order = { id: uid('ord'), userId: u.id, productId: p.id,
            productName: p.name, packLabel: packLabel, price: price,
            coupon: cp.coupon, spin_offer: !!cp.offer, offer_price: cp.offer ? price : 0,
            fields: fields, status: 'pending', created_at: iso() };
          return dbPut('/orders/' + order.id, order).then(function () {
            audit('order_create', u.id, p.name + ' / ' + packLabel + ' ৳' + price);
            /* Mark the spin offer claimed. Fresh user read — applyWallet
             * re-saved the user, so never save the stale copy. */
            var claim = !cp.offer ? Promise.resolve()
              : dbGet('/users/' + safeKey(u.id)).then(function (fu) {
                  if (fu && Array.isArray(fu.spin_history)) {
                    fu.spin_history.forEach(function (e) { if (e.id === offerEntry.id) { e.status = 'claimed'; } });
                    return saveUser(fu);
                  }
                  return null;
                }).then(function () {
                  audit('spin_offer_claimed', u.id, productId + ' / ' + packLabel + ' ৳' + price);
                });
            /* Wallet already debited -> auto-delivery attempt (no-op
             * when off / no key / unmapped: order stays pending for
             * Admin exactly as before). */
            return claim.then(function () {
              return attemptAutoDelivery(order.id);
            }).then(function (d) {
              var ord = d.order || order;
              if (d.state === 'delivered') {
                return creditCompletionRewards(ord).then(function () {
                  ok(res, { order: ord, message: 'অর্ডার হয়েছে — ডায়মন্ড অটো পাঠানো হয়েছে' });
                });
              }
              ok(res, { order: ord, message: cp.offer
                ? 'অর্ডার হয়েছে — স্পিন অফার প্রয়োগ হয়েছে, অ্যাডমিন ডেলিভারি করবেন'
                : 'অর্ডার হয়েছে — অ্যাডমিন ডেলিভারি করবেন' });
            });
          });
        });
      }).catch(function (e) {
        if (e.message === 'bad_coupon') { errJson(res, 400, 'কুপন কোডটি সঠিক নয়'); }
        else { throw e; }
      });
    });
  }).catch(function (e) {
    if (e.message === 'insufficient_wallet') { errJson(res, 400, 'ওয়ালেটে টাকা কম — প্রথমে অ্যাড মানি করুন'); }
    else { errJson(res, 500, 'সার্ভার সমস্যা: ' + e.message); }
  });
}
function apiMyOrders(req, res) {
  return authUser(req).then(function (u) {
    if (!u) { errJson(res, 401, 'লগইন করুন'); return; }
    return dbList('/orders').then(function (list) {
      var mine = list.filter(function (o) { return o.userId === u.id; });
      mine.sort(function (a, b) { return String(b.created_at).localeCompare(String(a.created_at)); });
      ok(res, { orders: mine });
    });
  });
}
function apiMyTransactions(req, res) {
  return authUser(req).then(function (u) {
    if (!u) { errJson(res, 401, 'লগইন করুন'); return; }
    return dbList('/transactions').then(function (list) {
      var mine = list.filter(function (t) { return t.userId === u.id; });
      mine.sort(function (a, b) { return String(b.created_at).localeCompare(String(a.created_at)); });
      ok(res, { transactions: mine.slice(0, 100) });
    });
  });
}
function apiChangePassword(req, res, body) {
  return authUser(req).then(function (u) {
    if (!u) { errJson(res, 401, 'লগইন করুন'); return; }
    var oldPw = String(body.old_password || '');
    var newPw = String(body.new_password || '');
    if (!checkPassword(oldPw, u.password_hash)) { errJson(res, 400, 'আগের পাসওয়ার্ড ভুল'); return; }
    if (newPw.length < 4) { errJson(res, 400, 'নতুন পাসওয়ার্ড কমপক্ষে ৪ অক্ষরের হতে হবে'); return; }
    u.password_hash = hashPassword(newPw);
    return saveUser(u).then(function () { ok(res, { message: 'পাসওয়ার্ড বদলে গেছে' }); });
  });
}

/* ---------- coins / spin / referral / shop / addresses / reviews ------ */
function apiDailyClaim(req, res) {
  return authUser(req).then(function (u) {
    if (!u) { errJson(res, 401, 'লগইন করুন'); return; }
    return getSettings().then(function (s) {
      var amount = int(s.dailyclame, 50);
      var today = todayStr();
      if (u.last_daily_claim === today) { errJson(res, 400, 'আজকের ডেইলি কয়েন ইতিমধ্যে নেওয়া হয়েছে'); return; }
      u.last_daily_claim = today;
      return saveUser(u).then(function () {
        return addCoins(u.id, amount, 'daily_claim', today);
      }).then(function (r) {
        audit('daily_claim', u.id, '+' + amount + ' coins');
        ok(res, { coins: r.user.coins, claimed: amount, message: '+' + amount + ' কয়েন পেয়েছেন!' });
      });
    });
  }).catch(function (e) {
    if (e.message === 'insufficient_coins') { errJson(res, 400, 'কয়েন কম আছে'); }
    else { errJson(res, 500, 'সার্ভার সমস্যা: ' + e.message); }
  });
}
/* ---------- spin wheel (old site: real wheel + history + offer prizes) -- */
var SPIN_OFFER_DAYS = 7;
var SPIN_HISTORY_MAX = 30;
function validSpinOffers(s) {
  var list = Array.isArray(s.spin_offers) ? s.spin_offers : [];
  var out = [];
  var i;
  for (i = 0; i < list.length && out.length < 10; i++) {
    var o = list[i] || {};
    var pid = String(o.product_id || o.productId || '').replace(/^\s+|\s+$/g, '');
    var pk = String(o.pack || o.pack_label || '').replace(/^\s+|\s+$/g, '');
    var pr = int(o.price, 0);
    if (pid && pk && pr > 0) { out.push({ product_id: pid, pack: pk, price: pr }); }
  }
  return out;
}
/* Wheel segments: coin prizes first (admin spin_prizes), then one
 * segment per configured offer prize. Order is the wheel order. */
function spinSegments(s) {
  var prizes = Array.isArray(s.spin_prizes) ? s.spin_prizes : [0, 10, 50, 100, 500];
  var segs = [];
  var i;
  for (i = 0; i < prizes.length; i++) {
    var pz = int(prizes[i], 0);
    segs.push({ kind: 'coins', prize: pz, label: pz > 0 ? pz + ' কয়েন' : 'জিতেননি' });
  }
  var offers = validSpinOffers(s);
  for (i = 0; i < offers.length; i++) {
    segs.push({ kind: 'offer', product_id: offers[i].product_id, pack: offers[i].pack,
      price: offers[i].price, label: 'অফার ৳' + offers[i].price });
  }
  return segs;
}
function spinHistoryCap(h) {
  if (!Array.isArray(h)) { return []; }
  return h.slice(0, SPIN_HISTORY_MAX);
}
/* Lazy-expiry: pending offers older than 7 days become 'মেয়াদোত্তীর্ণ'.
 * Returns true when something changed (caller saves the user). */
function refreshSpinHistory(u) {
  var h = Array.isArray(u.spin_history) ? u.spin_history : [];
  var now = Date.now();
  var changed = false;
  var i;
  for (i = 0; i < h.length; i++) {
    var e = h[i];
    if (e && e.kind === 'offer' && e.status === 'pending' && e.expires_at) {
      if (new Date(e.expires_at).getTime() < now) { e.status = 'expired'; changed = true; }
    }
  }
  return changed;
}
/* First still-valid pending offer for one product+pack, if any. */
function pendingSpinOffer(u, productId, packLabel) {
  refreshSpinHistory(u);
  var h = Array.isArray(u.spin_history) ? u.spin_history : [];
  var i;
  for (i = 0; i < h.length; i++) {
    var e = h[i];
    if (e && e.kind === 'offer' && e.status === 'pending'
      && String(e.product_id) === String(productId) && String(e.pack) === String(packLabel)) {
      if (e.expires_at && new Date(e.expires_at).getTime() < Date.now()) { continue; }
      return e;
    }
  }
  return null;
}
function spinOfferPublic(e) {
  return { id: e.id, product_id: e.product_id, product_name: e.product_name || '',
    pack: e.pack, price: int(e.price, 0), created_at: e.created_at || '', expires_at: e.expires_at || '' };
}
/* Admin spin offers: accepts an array, a JSON string, or lines of
 * product_id|pack|price. Invalid entries are dropped, max 10. */
function parseSpinOffers(v) {
  var arr = [];
  if (Array.isArray(v)) { arr = v; }
  else if (typeof v === 'string') {
    var s = v.replace(/^\s+|\s+$/g, '');
    if (!s) { return []; }
    try { arr = JSON.parse(s); } catch (e) { arr = []; }
    if (!Array.isArray(arr)) {
      arr = [];
      s.split('\n').forEach(function (line) {
        var parts = line.split('|');
        if (parts.length >= 3) { arr.push({ product_id: parts[0], pack: parts[1], price: parts[2] }); }
      });
    }
  }
  var out = [];
  var i;
  for (i = 0; i < arr.length && out.length < 10; i++) {
    var o = arr[i] || {};
    var pid = String(o.product_id || o.productId || '').replace(/^\s+|\s+$/g, '');
    var pk = String(o.pack || o.pack_label || '').replace(/^\s+|\s+$/g, '');
    var pr = int(o.price, 0);
    if (pid && pk && pr > 0) { out.push({ product_id: pid, pack: pk, price: pr }); }
  }
  return out;
}
function apiSpinStatus(req, res) {
  return authUser(req).then(function (u) {
    if (!u) { errJson(res, 401, 'লগইন করুন'); return; }
    return getSettings().then(function (s) {
      var changed = refreshSpinHistory(u);
      var done = changed ? saveUser(u) : Promise.resolve();
      return done.then(function () {
        var h = spinHistoryCap(u.spin_history);
        var pending = [];
        var i;
        for (i = 0; i < h.length; i++) {
          if (h[i].kind === 'offer' && h[i].status === 'pending') { pending.push(spinOfferPublic(h[i])); }
        }
        ok(res, { can_spin: u.last_spin !== todayStr(), last_spin: u.last_spin || '',
          prizes: Array.isArray(s.spin_prizes) ? s.spin_prizes : [0, 10, 50, 100, 500],
          segments: spinSegments(s), wheel_enabled: String(s.spin_wheel_enabled) !== '0',
          coins: int(u.coins, 0), history: h, pending_offers: pending });
      });
    });
  });
}
function apiSpin(req, res) {
  return authUser(req).then(function (u) {
    if (!u) { errJson(res, 401, 'লগইন করুন'); return; }
    if (u.last_spin === todayStr()) { errJson(res, 400, 'আজকের ফ্রি স্পিন ইতিমধ্যে ব্যবহার হয়েছে — আগামীকাল আবার আসুন'); return; }
    return getSettings().then(function (s) {
      if (String(s.spin_wheel_enabled) === '0') { errJson(res, 400, 'স্পিন এখন বন্ধ আছে'); return; }
      var segs = spinSegments(s);
      if (!segs.length) { errJson(res, 400, 'স্পিন পুরস্কার সেট করা নেই'); return; }
      var idx = Math.floor(Math.random() * segs.length);
      var seg = segs[idx];
      refreshSpinHistory(u);
      u.last_spin = todayStr();
      var entry = { id: uid('spin'), date: iso(), kind: seg.kind, prize: 0,
        label: seg.label, status: 'claimed', product_id: '', pack: '', price: 0,
        product_name: '', expires_at: '' };
      var h = spinHistoryCap(u.spin_history);
      h.unshift(entry);
      u.spin_history = h;
      if (seg.kind === 'offer') {
        return dbGet('/products/' + safeKey(seg.product_id)).then(function (p) {
          entry.product_id = seg.product_id;
          entry.pack = seg.pack;
          entry.price = seg.price;
          entry.product_name = p ? p.name : '';
          entry.status = 'pending';
          entry.expires_at = new Date(Date.now() + SPIN_OFFER_DAYS * 24 * 3600 * 1000).toISOString();
          return saveUser(u).then(function () {
            audit('spin', u.id, 'offer ' + entry.product_name + ' / ' + seg.pack + ' ৳' + seg.price);
            ok(res, { prize: 0, kind: 'offer', segment: idx, segment_count: segs.length,
              coins: int(u.coins, 0), offer: spinOfferPublic(entry),
              message: 'অভিনন্দন! আপনি জিতেছেন! ' + (entry.product_name ? entry.product_name + ' — ' : '') + seg.pack + ' প্যাকেজে বিশেষ অফার মূল্য ৳' + seg.price + ' পেয়েছেন। ৭ দিনের মধ্যে ব্যবহার করুন।' });
          });
        });
      }
      var prize = int(seg.prize, 0);
      entry.prize = prize;
      return saveUser(u).then(function () {
        if (prize <= 0) {
          audit('spin', u.id, '0 coins');
          ok(res, { prize: 0, kind: 'coins', segment: idx, segment_count: segs.length,
            coins: int(u.coins, 0), offer: null,
            message: 'এবার কয়েন পাননি — আগামীকাল আবার চেষ্টা করুন!' });
          return;
        }
        return addCoins(u.id, prize, 'spin', todayStr()).then(function (r) {
          audit('spin', u.id, '+' + prize + ' coins');
          ok(res, { prize: prize, kind: 'coins', segment: idx, segment_count: segs.length,
            coins: r.user.coins, offer: null,
            message: 'অভিনন্দন! +' + prize + ' কয়েন পেয়েছেন!' });
        });
      });
    });
  }).catch(function (e) { errJson(res, 500, 'সার্ভার সমস্যা: ' + e.message); });
}
function apiUpdateRefrl(req, res, body) {
  return authUser(req).then(function (u) {
    if (!u) { errJson(res, 401, 'লগইন করুন'); return; }
    var ref = String(body.ref || body.referrer || '').trim();
    if (!ref) { errJson(res, 400, 'রেফারেল কোড দিন'); return; }
    if (u.referred_by) { ok(res, { message: 'রেফারার ইতিমধ্যে সেট করা আছে', referred_by: u.referred_by }); return; }
    if (String(ref) === String(u.id)) { errJson(res, 400, 'নিজেকে রেফার করা যাবে না'); return; }
    return resolveReferrer(ref).then(function (referrer) {
      if (!referrer) { errJson(res, 404, 'রেফারেল কোডটি সঠিক নয়'); return; }
      if (String(referrer.id) === String(u.id)) { errJson(res, 400, 'নিজেকে রেফার করা যাবে না'); return; }
      u.referred_by = referrer.id;
      return saveUser(u).then(function () {
        audit('referral_set', u.id, 'referred by ' + referrer.id);
        ok(res, { message: 'রেফারেল সেভ হয়েছে', referred_by: referrer.id });
      });
    });
  }).catch(function (e) { errJson(res, 500, 'সার্ভার সমস্যা: ' + e.message); });
}
function apiOrdersCoin(req, res, body) {
  return authUser(req).then(function (u) {
    if (!u) { errJson(res, 401, 'লগইন করুন'); return; }
    if (u.blocked) { errJson(res, 403, 'এই অ্যাকাউন্টটি বন্ধ করা হয়েছে — সাপোর্টে যোগাযোগ করুন'); return; }
    var productId = String(body.product_id || '');
    var packLabel = String(body.pack_label || '');
    var fields = isObj(body.fields) ? body.fields : {};
    if (!productId || !packLabel) { errJson(res, 400, 'প্রোডাক্ট ও প্যাক বেছে নিন'); return; }
    return dbGet('/products/' + safeKey(productId)).then(function (p) {
      if (!p || p.active === false) { errJson(res, 404, 'প্রোডাক্ট পাওয়া যায়নি'); return null; }
      var pack = null;
      (p.packs || []).forEach(function (pk) { if (String(pk.label) === packLabel) { pack = pk; } });
      if (!pack) { errJson(res, 400, 'এই প্যাকটি নেই'); return null; }
      if (pack.in_stock === false) { errJson(res, 400, 'এই প্যাকটি স্টক আউট'); return null; }
      var coinsPrice = int(pack.price_coins, 0);
      if (coinsPrice <= 0) { errJson(res, 400, 'এই প্যাকটি কয়েন দিয়ে কেনা যায় না — ওয়ালেট পে ব্যবহার করুন'); return null; }
      var missing = [];
      (p.fields || []).forEach(function (f) {
        if (!String(fields[f] || '').trim()) { missing.push(f); }
      });
      if (missing.length) { errJson(res, 400, 'এই তথ্যগুলো দিন: ' + missing.join(', ')); return null; }
      if (int(u.coins, 0) < coinsPrice) { errJson(res, 400, 'কয়েন কম আছে — ডেইলি ক্লেইম / স্পিন থেকে কয়েন জমান', { need: coinsPrice - int(u.coins, 0) }); return null; }
      return addCoins(u.id, -coinsPrice, 'coin_order', productId + ':' + packLabel).then(function () {
        var order = { id: uid('ord'), userId: u.id, productId: p.id,
          productName: p.name, packLabel: packLabel, price: 0, price_coins: coinsPrice,
          fields: fields, status: 'pending', pay_method: 'coins', created_at: iso() };
        return dbPut('/orders/' + order.id, order).then(function () {
          audit('coin_order_create', u.id, p.name + ' / ' + packLabel + ' ' + coinsPrice + ' coins');
          return attemptAutoDelivery(order.id).then(function (d) {
            var ord = d.order || order;
            if (d.state === 'delivered') {
              return creditCompletionRewards(ord).then(function () {
                ok(res, { order: ord, message: 'কয়েন অর্ডার হয়েছে — ডায়মন্ড অটো পাঠানো হয়েছে' });
              });
            }
            ok(res, { order: ord, message: 'কয়েন অর্ডার হয়েছে — অ্যাডমিন ডেলিভারি করবেন' });
          });
        });
      });
    });
  }).catch(function (e) {
    if (e.message === 'insufficient_coins') { errJson(res, 400, 'কয়েন কম আছে'); }
    else { errJson(res, 500, 'সার্ভার সমস্যা: ' + e.message); }
  });
}
function apiCoinsRedeem(req, res, body) {
  return authUser(req).then(function (u) {
    if (!u) { errJson(res, 401, 'লগইন করুন'); return; }
    return getSettings().then(function (s) {
      var min = int(s.min_redeem, 5000);
      var rate = int(s.coin_redeem_rate, 500); /* coins per ৳1 */
      var coins = int(body.coins, 0);
      if (coins < min) { errJson(res, 400, 'কমপক্ষে ' + min + ' কয়েন রিডিম করতে হবে'); return; }
      if (rate <= 0) { errJson(res, 400, 'রিডিম রেট ঠিক করা নেই — অ্যাডমিনের সাথে যোগাযোগ করুন'); return; }
      var tk = Math.floor(coins / rate);
      if (tk < 1) { errJson(res, 400, 'এই কয়েনে ৳১-ও হবে না'); return; }
      var used = tk * rate;
      return addCoins(u.id, -used, 'redeem', 'wallet ' + tk).then(function () {
        return applyWallet(u.id, tk, 'coin_redeem', 'coins ' + used);
      }).then(function (r) {
        audit('coins_redeem', u.id, used + ' coins -> ৳' + tk);
        ok(res, { coins_used: used, credited: tk, wallet: r.user.wallet,
          message: used + ' কয়েন থেকে ৳' + tk + ' ওয়ালেটে যোগ হয়েছে' });
      });
    });
  }).catch(function (e) {
    if (e.message === 'insufficient_coins') { errJson(res, 400, 'কয়েন কম আছে'); }
    else { errJson(res, 500, 'সার্ভার সমস্যা: ' + e.message); }
  });
}
/* ---------- referral code lookup, coin history, profile, video task -- */
/* GET /api/referral/by-code?code= — public: who owns this /rfl/ code. */
function apiReferralByCode(req, res, q) {
  var code = String(q.code || '').trim();
  if (!code) { errJson(res, 400, 'কোড দিন'); return Promise.resolve(); }
  return resolveReferrer(code).then(function (u) {
    if (!u) { errJson(res, 404, 'রেফারেল কোডটি সঠিক নয়'); return; }
    ok(res, { name: u.name || '', code: code });
  }).catch(function (e) { errJson(res, 500, 'সার্ভার সমস্যা: ' + e.message); });
}
/* GET /api/coin-history?page=&per= — the user's own coin earnings
 * (daily claim, spin, referral bonus, video reward, redeem). The
 * original's refer page shows this as "সাম্প্রতিক রেফারেল আয়". */
function apiCoinHistory(req, res, q) {
  return authUser(req).then(function (u) {
    if (!u) { errJson(res, 401, 'লগইন করুন'); return; }
    var page = Math.max(1, int(q.page, 1));
    var per = Math.min(50, Math.max(1, int(q.per, 10)));
    return dbList('/coin_logs').then(function (list) {
      var mine = list.filter(function (x) { return x.userId === u.id; });
      mine.sort(function (a, b) { return String(b.created_at || '').localeCompare(String(a.created_at || '')); });
      var total = mine.length;
      var pages = Math.max(1, Math.ceil(total / per));
      if (page > pages) { page = pages; }
      ok(res, { logs: mine.slice((page - 1) * per, page * per), total: total, page: page, pages: pages });
    });
  }).catch(function (e) { errJson(res, 500, 'সার্ভার সমস্যা: ' + e.message); });
}
/* POST /api/profile/update — rename yourself + save your Telegram
 * username (the original's "Telegram Account" card). There is no
 * Telegram bot, so the username is stored for support to reach you by
 * — it is shown as "সংরক্ষিত", never as bot-verified. */
function apiProfileUpdate(req, res, body) {
  return authUser(req).then(function (u) {
    if (!u) { errJson(res, 401, 'লগইন করুন'); return; }
    var changed = false;
    if (body.name !== undefined) {
      var name = String(body.name || '').trim().slice(0, 60);
      if (name.length < 2) { errJson(res, 400, 'নাম কমপক্ষে ২ অক্ষরের হতে হবে'); return; }
      u.name = name; changed = true;
    }
    if (body.telegram !== undefined) {
      var tg = String(body.telegram || '').trim().replace(/^@+/, '').slice(0, 32);
      if (tg && !/^[A-Za-z0-9_]{3,32}$/.test(tg)) { errJson(res, 400, 'সঠিক Telegram ইউজারনেম দিন (ইংরেজি অক্ষর, সংখ্যা বা _)'); return; }
      u.telegram = tg; changed = true;
    }
    if (!changed) { errJson(res, 400, 'বদলানোর কিছু নেই'); return; }
    return saveUser(u).then(function () {
      audit('profile_update', u.id, 'name/telegram');
      ok(res, { user: publicUser(u), message: 'প্রোফাইল সংরক্ষণ হয়েছে' });
    });
  }).catch(function (e) { errJson(res, 500, 'সার্ভার সমস্যা: ' + e.message); });
}
/* ---------- 5000-coin video task (the original's refer-page task) ------ */
/* A user uploads a video about the site (link), Admin reviews it, and on
 * approve the user gets video_reward_coins (default 5000). One pending
 * task per user at a time; approve credits exactly once (the row is
 * marked decided BEFORE the credit, so a retry can never double-pay). */
function apiVideoTaskSubmit(req, res, body) {
  return authUser(req).then(function (u) {
    if (!u) { errJson(res, 401, 'লগইন করুন'); return; }
    var url = String(body.video_url || body.url || '').trim().slice(0, 500);
    if (!/^https?:\/\/.+\..+/.test(url)) { errJson(res, 400, 'সঠিক ভিডিও লিংক দিন (https://...)'); return; }
    return dbList('/video_tasks').then(function (list) {
      var pend = list.some(function (t) { return t.userId === u.id && t.status === 'pending'; });
      if (pend) { errJson(res, 400, 'আপনার আগের ভিডিওটি এখনো রিভিউতে আছে — সেটির সিদ্ধান্তের পর আবার জমা দিন'); return null; }
      var t = { id: uid('vt'), userId: u.id, userName: u.name || '', video_url: url,
        status: 'pending', created_at: iso() };
      return dbPut('/video_tasks/' + t.id, t).then(function () {
        audit('video_task_submit', u.id, t.id);
        ok(res, { task: t, message: 'ভিডিও জমা হয়েছে — অ্যাডমিন রিভিউ করবেন' });
      });
    });
  }).catch(function (e) { errJson(res, 500, 'সার্ভার সমস্যা: ' + e.message); });
}
function apiVideoTaskMine(req, res) {
  return authUser(req).then(function (u) {
    if (!u) { errJson(res, 401, 'লগইন করুন'); return; }
    return dbList('/video_tasks').then(function (list) {
      var mine = list.filter(function (t) { return t.userId === u.id; });
      mine.sort(function (a, b) { return String(b.created_at || '').localeCompare(String(a.created_at || '')); });
      ok(res, { tasks: mine.slice(0, 20) });
    });
  }).catch(function (e) { errJson(res, 500, 'সার্ভার সমস্যা: ' + e.message); });
}
function adminVideoTasks(req, res, body, method, id) {
  return needAdmin(req, res).then(function (s) {
    if (!s) { return; }
    if (method === 'GET' && !id) {
      return dbList('/video_tasks').then(function (list) {
        list.sort(function (a, b) { return String(b.created_at || '').localeCompare(String(a.created_at || '')); });
        ok(res, { tasks: list });
      });
    }
    if (method === 'POST' && id) {
      var action = String(body.action || '');
      if (action !== 'approve' && action !== 'reject') { errJson(res, 400, 'approve অথবা reject দিন'); return; }
      return dbGet('/video_tasks/' + safeKey(id)).then(function (t) {
        if (!t) { errJson(res, 404, 'টাস্ক পাওয়া যায়নি'); return null; }
        if (t.status !== 'pending') { errJson(res, 400, 'এই টাস্কের সিদ্ধান্ত ইতিমধ্যে হয়েছে'); return null; }
        t.status = action === 'approve' ? 'approved' : 'rejected';
        t.decided_at = iso();
        if (body.note) { t.note = String(body.note).slice(0, 200); }
        return dbPut('/video_tasks/' + t.id, t).then(function () {
          if (action !== 'approve') { audit('video_task_reject', t.userId, t.id); return { task: t }; }
          return getSettings().then(function (st) {
            var reward = int(st.video_reward_coins, 5000);
            return addCoins(t.userId, reward, 'video_reward', t.id).then(function () {
              audit('video_task_approve', t.userId, '+' + reward + ' coins for ' + t.id);
              return { task: t, credited: reward };
            });
          });
        }).then(function (r) { ok(res, r); });
      });
    }
    errJson(res, 405, 'method not allowed');
  }).catch(function (e) { errJson(res, 500, 'সার্ভার সমস্যা: ' + e.message); });
}
function apiShopOrder(req, res, body) {
  return authUser(req).then(function (u) {
    if (!u) { errJson(res, 401, 'লগইন করুন'); return; }
    if (u.blocked) { errJson(res, 403, 'এই অ্যাকাউন্টটি বন্ধ করা হয়েছে — সাপোর্টে যোগাযোগ করুন'); return; }
    var items = Array.isArray(body.items) ? body.items : [];
    var name = String(body.name || '').trim().slice(0, 80);
    var phone = normPhone(body.phone);
    var address = String(body.address || '').trim().slice(0, 500);
    var payMethod = String(body.pay_method || 'wallet');
    if (!items.length) { errJson(res, 400, 'কার্ট খালি'); return Promise.resolve(); }
    if (!name || !phone || !address) { errJson(res, 400, 'নাম, ফোন ও ঠিকানা দিন'); return Promise.resolve(); }
    if (['wallet', 'cod'].indexOf(payMethod) === -1) { errJson(res, 400, 'পেমেন্ট পদ্ধতি বেছে নিন (ওয়ালেট / ক্যাশ অন ডেলিভারি)'); return Promise.resolve(); }
    var claimedOfferIds = [];
    return Promise.all(items.map(function (it) {
      return dbGet('/products/' + safeKey(String(it.product_id || '')));
    })).then(function (prods) {
      var total = 0;
      var normItems = [];
      var i;
      for (i = 0; i < items.length; i++) {
        var p = prods[i];
        var it = items[i];
        if (!p || p.active === false) { errJson(res, 404, 'একটি প্রোডাক্ট পাওয়া যায়নি'); return null; }
        var pack = null;
        (p.packs || []).forEach(function (pk) { if (String(pk.label) === String(it.pack_label)) { pack = pk; } });
        if (!pack) { errJson(res, 400, 'একটি প্যাক পাওয়া যায়নি'); return null; }
        if (pack.in_stock === false) { errJson(res, 400, 'একটি প্যাক স্টক আউট'); return null; }
        var qty = int(it.qty, 1);
        if (qty < 1) { qty = 1; }
        /* spin offer: one unit of a matching item pays the offer price */
        var offerEntry = pendingSpinOffer(u, p.id, pack.label);
        var offerUsed = null;
        if (offerEntry && claimedOfferIds.indexOf(offerEntry.id) === -1) {
          offerUsed = offerEntry.id;
          claimedOfferIds.push(offerEntry.id);
        }
        var unitPrice = offerUsed ? int(offerEntry.price, 0) : int(pack.price, 0);
        total += unitPrice + int(pack.price, 0) * (qty - 1);
        normItems.push({ product_id: p.id, product_name: p.name, pack_label: pack.label,
          price: int(pack.price, 0), offer_price: offerUsed ? unitPrice : 0,
          spin_offer: !!offerUsed, qty: qty });
      }
      /* Live settings: delivery_charge 0, cod_delivery_advance 0. */
      var charge = function () { return Promise.resolve(null); };
      if (payMethod === 'wallet') {
        if (int(u.wallet, 0) < total) { errJson(res, 400, 'ওয়ালেটে টাকা কম — প্রথমে অ্যাড মানি করুন', { need: total - int(u.wallet, 0) }); return null; }
        charge = function () { return applyWallet(u.id, -total, 'shop_order', 'shop'); };
      }
      return charge().then(function () {
        var so = { id: uid('shop'), userId: u.id, items: normItems, name: name,
          phone: phone, address: address, total: total, delivery_charge: 0,
          pay_method: payMethod, status: 'pending', spin_offer: claimedOfferIds.length > 0, created_at: iso() };
        return dbPut('/shop_orders/' + so.id, so).then(function () {
          audit('shop_order_create', u.id, 'shop ৳' + total + ' (' + payMethod + ')');
          if (!claimedOfferIds.length) { ok(res, { shop_order: so, message: 'শপ অর্ডার হয়েছে — অ্যাডমিন ডেলিভারি করবেন' }); return; }
          return dbGet('/users/' + safeKey(u.id)).then(function (fu) {
            if (fu && Array.isArray(fu.spin_history)) {
              fu.spin_history.forEach(function (e) { if (claimedOfferIds.indexOf(e.id) !== -1) { e.status = 'claimed'; } });
              return saveUser(fu);
            }
            return null;
          }).then(function () {
            audit('spin_offer_claimed', u.id, 'shop ৳' + total);
            ok(res, { shop_order: so, message: 'শপ অর্ডার হয়েছে — স্পিন অফার প্রয়োগ হয়েছে, অ্যাডমিন ডেলিভারি করবেন' });
          });
        });
      });
    });
  }).catch(function (e) {
    if (e.message === 'insufficient_wallet') { errJson(res, 400, 'ওয়ালেটে টাকা কম — প্রথমে অ্যাড মানি করুন'); }
    else { errJson(res, 500, 'সার্ভার সমস্যা: ' + e.message); }
  });
}
function apiMyShopOrders(req, res) {
  return authUser(req).then(function (u) {
    if (!u) { errJson(res, 401, 'লগইন করুন'); return; }
    return dbList('/shop_orders').then(function (list) {
      var mine = list.filter(function (o) { return o.userId === u.id; });
      mine.sort(function (a, b) { return String(b.created_at).localeCompare(String(a.created_at)); });
      ok(res, { shop_orders: mine });
    });
  });
}
function apiAddresses(req, res, body, method, q) {
  return authUser(req).then(function (u) {
    if (!u) { errJson(res, 401, 'লগইন করুন'); return; }
    if (method === 'GET') {
      return dbList('/addresses').then(function (list) {
        var mine = list.filter(function (a) { return a.userId === u.id; });
        mine.sort(function (a, b) { return (b.is_default ? 1 : 0) - (a.is_default ? 1 : 0) || String(b.created_at || '').localeCompare(String(a.created_at || '')); });
        ok(res, { addresses: mine });
      });
    }
    if (method === 'POST') {
      var id = String(body.id || '');
      var label = String(body.label || 'বাড়ি').slice(0, 40);
      var name = String(body.name || '').trim().slice(0, 80);
      var phone = normPhone(body.phone);
      var address = String(body.address || '').trim().slice(0, 500);
      var isDefault = !!body.is_default;
      if (!name || !phone || !address) { errJson(res, 400, 'নাম, ফোন ও ঠিকানা দিন'); return; }
      return dbList('/addresses').then(function (list) {
        var mine = list.filter(function (a) { return a.userId === u.id; });
        var jobs = [];
        if (isDefault) {
          mine.forEach(function (a) {
            if (a.is_default && String(a.id) !== id) { a.is_default = false; jobs.push(dbPut('/addresses/' + a.id, a)); }
          });
        }
        var rec;
        if (id) {
          rec = null;
          mine.forEach(function (a) { if (String(a.id) === id) { rec = a; } });
          if (!rec) { errJson(res, 404, 'ঠিকানা পাওয়া যায়নি'); return null; }
          rec.label = label; rec.name = name; rec.phone = phone; rec.address = address; rec.is_default = isDefault;
        } else {
          rec = { id: uid('addr'), userId: u.id, label: label, name: name,
            phone: phone, address: address, is_default: isDefault || mine.length === 0, created_at: iso() };
        }
        jobs.push(dbPut('/addresses/' + rec.id, rec));
        return Promise.all(jobs).then(function () { ok(res, { address: rec }); });
      });
    }
    if (method === 'DELETE') {
      var delId = String(q.id || body.id || '');
      if (!delId) { errJson(res, 400, 'ঠিকানার id দিন'); return; }
      return dbGet('/addresses/' + safeKey(delId)).then(function (a) {
        if (!a || a.userId !== u.id) { errJson(res, 404, 'ঠিকানা পাওয়া যায়নি'); return; }
        return dbDelete('/addresses/' + a.id).then(function () { ok(res, { message: 'ঠিকানা মুছে গেছে' }); });
      });
    }
    errJson(res, 405, 'method not allowed');
  }).catch(function (e) { errJson(res, 500, 'সার্ভার সমস্যা: ' + e.message); });
}
function apiReviews(req, res, body, method, q) {
  if (method === 'GET') {
    var pid = String(q.product_id || '');
    return dbList('/reviews').then(function (list) {
      var out = pid ? list.filter(function (r) { return String(r.product_id) === pid; }) : list;
      out.sort(function (a, b) { return String(b.created_at || '').localeCompare(String(a.created_at || '')); });
      ok(res, { reviews: out.slice(0, 50) });
    });
  }
  return authUser(req).then(function (u) {
    if (!u) { errJson(res, 401, 'লগইন করুন'); return; }
    var productId = String(body.product_id || '');
    var orderId = String(body.order_id || '');
    var rating = int(body.rating, 0);
    var text = String(body.text || '').trim().slice(0, 1000);
    if (!productId || !orderId) { errJson(res, 400, 'প্রোডাক্ট ও অর্ডার দিন'); return; }
    if (rating < 1 || rating > 5) { errJson(res, 400, 'রেটিং ১–৫ এর মধ্যে দিন'); return; }
    if (!text) { errJson(res, 400, 'রিভিউ লিখুন'); return; }
    return dbGet('/orders/' + safeKey(orderId)).then(function (o) {
      if (!o) { return dbGet('/shop_orders/' + safeKey(orderId)); }
      return o;
    }).then(function (o) {
      if (!o || o.userId !== u.id) { errJson(res, 404, 'অর্ডার পাওয়া যায়নি'); return null; }
      if (o.status !== 'completed') { errJson(res, 400, 'শুধু সম্পন্ন অর্ডারের রিভিউ দেওয়া যায়'); return null; }
      if (o.productId && String(o.productId) !== productId) { errJson(res, 400, 'এই অর্ডারটি এই প্রোডাক্টের নয়'); return null; }
      if (o.items && !o.items.some(function (it) { return String(it.product_id) === productId; })) { errJson(res, 400, 'এই অর্ডারটি এই প্রোডাক্টের নয়'); return null; }
      return dbList('/reviews').then(function (list) {
        var dup = list.some(function (r) { return String(r.order_id) === orderId; });
        if (dup) { errJson(res, 400, 'এই অর্ডারের রিভিউ ইতিমধ্যে দেওয়া হয়েছে'); return; }
        var rev = { id: uid('rev'), userId: u.id, userName: u.name, product_id: productId,
          order_id: orderId, rating: rating, text: text, created_at: iso() };
        return dbPut('/reviews/' + rev.id, rev).then(function () {
          audit('review_create', u.id, productId + ' ' + rating + '★');
          ok(res, { review: rev, message: 'রিভিউ দেওয়া হয়েছে — ধন্যবাদ!' });
        });
      });
    });
  }).catch(function (e) { errJson(res, 500, 'সার্ভার সমস্যা: ' + e.message); });
}
function apiSearchSuggestions(req, res, q) { return apiSearch(req, res, q); }
/* ---------- SSLCommerz callbacks (absolute URLs, live parity) ---------- */
function siteBaseUrl(req) {
  var proto = req.headers['x-forwarded-proto'] || 'http';
  var host = req.headers.host || '127.0.0.1';
  return proto + '://' + host;
}
function redirectTo(res, url) {
  res.writeHead(302, { Location: url });
  res.end();
}
function validateSslcommerz(valId) {
  var base = SSL_SANDBOX
    ? 'https://sandbox.sslcommerz.com/validator/api/validationserverAPI.php'
    : 'https://securepay.sslcommerz.com/validator/api/validationserverAPI.php';
  var url = base + '?val_id=' + encodeURIComponent(valId)
    + '&store_id=' + encodeURIComponent(SSL_ID)
    + '&store_passwd=' + encodeURIComponent(SSL_PW) + '&v=1&format=json';
  return fetch(url).then(function (r) { return r.json(); })
    .then(function (j) { return j && j.status === 'VALID'; })
    .catch(function () { return false; });
}
function completeSslOrder(orderId) {
  return dbGet('/orders/' + safeKey(orderId)).then(function (o) {
    if (!o || o.status !== 'pending') { return o; }
    o.status = 'completed'; o.decided_at = iso(); o.decided_by = 'sslcommerz';
    return dbPut('/orders/' + o.id, o).then(function () {
      return creditCompletionRewards(o).then(function () { return o; });
    });
  });
}
function apiPaySuccess(req, res, q) {
  var tranId = String(q.tran_id || q.tranId || '');
  if (!tranId) { redirectTo(res, '/paymentfailed'); return Promise.resolve(); }
  if (!sslcommerzEnabled()) { redirectTo(res, '/paymentsuccess?order=' + encodeURIComponent(tranId)); return Promise.resolve(); }
  var valId = String(q.val_id || '');
  if (!valId) { redirectTo(res, '/paymentfailed'); return Promise.resolve(); }
  return validateSslcommerz(valId).then(function (valid) {
    if (!valid) { redirectTo(res, '/paymentfailed'); return; }
    return completeSslOrder(tranId).then(function () {
      redirectTo(res, '/paymentsuccess?order=' + encodeURIComponent(tranId));
    });
  });
}
function apiPayFail(req, res, q) {
  redirectTo(res, '/paymentfailed');
  return Promise.resolve();
}
function apiPayCancel(req, res, q) {
  redirectTo(res, '/paymentfailed');
  return Promise.resolve();
}
/* POST /api/pay/cancel — the buyer taps ✕ on the gateway page: the
 * pending Instant Pay order is really cancelled (not just a redirect),
 * then the client shows paymentfailed.html?cancelled=1 — the original's
 * "পেমেন্ট বাতিল — আপনি এই পেমেন্টটি বাতিল করেছেন।" page. */
function apiPayCancelUser(req, res, body) {
  return authUser(req).then(function (u) {
    if (!u) { errJson(res, 401, 'লগইন করুন'); return; }
    var orderId = String(body.order_id || body.orderId || '');
    if (!orderId) { errJson(res, 400, 'অর্ডার দিন'); return; }
    return dbGet('/orders/' + safeKey(orderId)).then(function (o) {
      if (!o) { errJson(res, 404, 'অর্ডার পাওয়া যায়নি'); return; }
      if (o.userId !== u.id) { errJson(res, 403, 'এই অর্ডারটি আপনার নয়'); return; }
      if (o.status !== 'pending') { errJson(res, 400, 'এই অর্ডারটি আর বাতিল করা যাবে না'); return; }
      o.status = 'cancelled';
      o.decided_by = 'user-cancel';
      return dbPut('/orders/' + o.id, o).then(function () {
        audit('pay_cancel', u.id, o.id);
        ok(res, { cancelled: true, order_id: o.id });
      });
    });
  }).catch(function (e) { errJson(res, 500, 'সার্ভার সমস্যা: ' + e.message); });
}
function apiPayIpn(req, res, body) {
  var tranId = String(body.tran_id || body.tranId || '');
  var valId = String(body.val_id || '');
  if (!sslcommerzEnabled() || !tranId || !valId) {
    sendJson(res, 200, { ok: false, error: 'not_configured' });
    return Promise.resolve();
  }
  return validateSslcommerz(valId).then(function (valid) {
    if (!valid) { sendJson(res, 200, { ok: false, error: 'invalid' }); return; }
    return completeSslOrder(tranId).then(function () {
      sendJson(res, 200, { ok: true });
    });
  });
}

/* ---------- admin API ---------- */
var adminFails = {}; /* ip -> {count, until} : brute-force brake on admin login */
function adminLogin(req, res, body) {
  var ip = req.socket.remoteAddress || 'x';
  var f = adminFails[ip] || { count: 0, until: 0 };
  if (nowMs() < f.until) { errJson(res, 429, 'অনেকবার ভুল হয়েছে — ১ মিনিট পর আবার চেষ্টা করুন'); return Promise.resolve(); }
  var user = String(body.user || body.username || '').trim();
  var pass = String(body.pass || body.password || '');
  if (!ADMIN_USER || !ADMIN_PASS) {
    errJson(res, 500, 'অ্যাডমিন লগইন সেট করা হয়নি — সার্ভারে TOPUP_ADMIN_USER / TOPUP_ADMIN_PASS দিন');
    return Promise.resolve();
  }
  if (user !== ADMIN_USER || pass !== ADMIN_PASS) {
    f.count += 1;
    if (f.count >= 5) { f.until = nowMs() + 60000; f.count = 0; }
    adminFails[ip] = f;
    errJson(res, 401, 'ইউজার বা পাসওয়ার্ড ভুল');
    return Promise.resolve();
  }
  adminFails[ip] = { count: 0, until: 0 };
  return issueSession('master', 'admin').then(function (sess) {
    audit('admin_login', 'master', 'admin login ok');
    ok(res, { token: sess.token });
  });
}
function needAdmin(req, res) {
  return authAdmin(req).then(function (s) {
    if (!s) { errJson(res, 401, 'অ্যাডমিন লগইন করুন'); return null; }
    return s;
  });
}
function adminStats(req, res) {
  return needAdmin(req, res).then(function (s) {
    if (!s) { return; }
    return Promise.all([dbList('/users'), dbList('/deposits'), dbList('/orders'), dbList('/products')])
      .then(function (r) {
        var users = r[0], deps = r[1], ords = r[2], prods = r[3];
        var pendingDep = deps.filter(function (d) { return d.status === 'pending'; });
        var pendingOrd = ords.filter(function (o) { return o.status === 'pending'; });
        var walletTotal = 0;
        users.forEach(function (u) { walletTotal += int(u.wallet, 0); });
        var approvedDep = 0;
        deps.forEach(function (d) { if (d.status === 'approved') { approvedDep += int(d.amount, 0); } });
        ok(res, { stats: { users: users.length, products: prods.filter(function (p) { return p.active !== false; }).length,
          pendingDeposits: pendingDep.length, pendingOrders: pendingOrd.length,
          walletTotal: walletTotal, approvedDeposits: approvedDep } });
      });
  });
}
function adminListColl(req, res, coll, filterFn, q) {
  return needAdmin(req, res).then(function (s) {
    if (!s) { return; }
    return Promise.all([dbList('/' + coll), dbList('/users')]).then(function (r) {
      var list = r[0];
      var usersById = {};
      r[1].forEach(function (u) { usersById[u.id] = u; });
      if (filterFn) { list = list.filter(filterFn); }
      /* search (?q=): order id / product / TrxID / user name / phone */
      if (q) {
        var needle = String(q).toLowerCase();
        list = list.filter(function (it) {
          var u = usersById[it.userId] || {};
          var hay = [it.id, it.productName, it.packLabel, it.trxid, it.provider,
            it.status, u.name, u.phone, u.email].join(' ').toLowerCase();
          return hay.indexOf(needle) !== -1;
        });
      }
      list.sort(function (a, b) { return String(b.created_at || '').localeCompare(String(a.created_at || '')); });
      list.forEach(function (it) {
        var u = usersById[it.userId];
        if (u) { it.userName = u.name; it.userPhone = u.phone || u.email || ''; }
      });
      var out = {};
      out[coll] = list;
      ok(res, out);
    });
  });
}
function adminProducts(req, res, body, method, id) {
  return needAdmin(req, res).then(function (s) {
    if (!s) { return; }
    if (method === 'GET' && !id) {
      return dbList('/products').then(function (list) {
        list.sort(function (a, b) { return int(a.sort, 0) - int(b.sort, 0); });
        ok(res, { products: list });
      });
    }
    if (method === 'POST' && !id) {
      var p = { id: uid('p'), name: String(body.name || '').trim().slice(0, 80),
        category: String(body.category || '').trim().slice(0, 60),
        category_id: int(body.category_id, 0),
        description: String(body.description || '').slice(0, 2000),
        fields: Array.isArray(body.fields) ? body.fields.map(function (f) { return String(f).slice(0, 40); }) : [],
        image: String(body.image || '').slice(0, 300),
        packs: [], active: true, sort: int(body.sort, 0), created_at: iso() };
      if (!p.name) { errJson(res, 400, 'প্রোডাক্টের নাম দিন'); return; }
      (Array.isArray(body.packs) ? body.packs : []).forEach(function (pk) {
        var label = String(pk.label || '').trim().slice(0, 80);
        var price = int(pk.price, 0);
        var priceCoins = int(pk.price_coins, 0);
        if (!label) { return; }
        if (priceCoins > 0) { p.packs.push({ label: label, price_coins: priceCoins, in_stock: pk.in_stock !== false }); }
        else if (price > 0) { p.packs.push({ label: label, price: price, in_stock: pk.in_stock !== false }); }
      });
      return dbPut('/products/' + p.id, p).then(function () {
        audit('product_create', 'master', p.name);
        ok(res, { product: p });
      });
    }
    if (!id) { errJson(res, 400, 'প্রোডাক্ট id চাই'); return; }
    return dbGet('/products/' + safeKey(id)).then(function (p) {
      if (!p) { errJson(res, 404, 'প্রোডাক্ট পাওয়া যায়নি'); return null; }
      if (method === 'PUT') {
        if (body.name !== undefined) { p.name = String(body.name).trim().slice(0, 80); }
        if (body.category !== undefined) { p.category = String(body.category).trim().slice(0, 60); }
        if (body.category_id !== undefined) { p.category_id = int(body.category_id, 0); }
        if (body.description !== undefined) { p.description = String(body.description).slice(0, 2000); }
        if (body.fields !== undefined) { p.fields = Array.isArray(body.fields) ? body.fields.map(function (f) { return String(f).slice(0, 40); }) : []; }
        if (body.image !== undefined) { p.image = String(body.image).slice(0, 300); }
        if (body.active !== undefined) { p.active = !!body.active; }
        if (body.sort !== undefined) { p.sort = int(body.sort, 0); }
        if (body.packs !== undefined && Array.isArray(body.packs)) {
          p.packs = [];
          body.packs.forEach(function (pk) {
            var label = String(pk.label || '').trim().slice(0, 80);
            var price = int(pk.price, 0);
            var priceCoins = int(pk.price_coins, 0);
            if (!label) { return; }
            if (priceCoins > 0) { p.packs.push({ label: label, price_coins: priceCoins, in_stock: pk.in_stock !== false }); }
            else if (price > 0) { p.packs.push({ label: label, price: price, in_stock: pk.in_stock !== false }); }
          });
        }
        return dbPut('/products/' + p.id, p).then(function () {
          audit('product_update', 'master', p.name);
          ok(res, { product: p });
        });
      }
      if (method === 'DELETE') {
        p.active = false;
        return dbPut('/products/' + p.id, p).then(function () {
          audit('product_delete', 'master', p.name + ' (soft)');
          ok(res, { message: 'প্রোডাক্ট লুকানো হয়েছে' });
        });
      }
      errJson(res, 405, 'method not allowed');
    });
  });
}
function adminDecideDeposit(req, res, id, body) {
  return needAdmin(req, res).then(function (s) {
    if (!s) { return; }
    var action = String(body.action || '');
    return dbGet('/deposits/' + safeKey(id)).then(function (d) {
      if (!d) { errJson(res, 404, 'ডিপোজিট পাওয়া যায়নি'); return null; }
      if (d.status !== 'pending') { errJson(res, 400, 'এই ডিপোজিট ইতিমধ্যে ' + d.status); return null; }
      if (action === 'approve') {
        d.status = 'approved'; d.decided_at = iso(); d.decided_by = 'master';
        if (body.note) { d.note = String(body.note).slice(0, 300); }
        return dbPut('/deposits/' + d.id, d).then(function () {
          return applyWallet(d.userId, int(d.amount, 0), 'deposit', d.id);
        }).then(function () {
          audit('deposit_approve', 'master', d.provider + ' ৳' + d.amount + ' ' + d.trxid);
          ok(res, { deposit: d, message: 'অ্যাপ্রুভ হয়েছে — ওয়ালেটে ৳' + d.amount + ' যোগ হয়েছে' });
        });
      }
      if (action === 'reject') {
        d.status = 'rejected'; d.decided_at = iso(); d.decided_by = 'master';
        if (body.note) { d.note = String(body.note).slice(0, 300); }
        return dbPut('/deposits/' + d.id, d).then(function () {
          audit('deposit_reject', 'master', d.provider + ' ৳' + d.amount + ' ' + d.trxid);
          ok(res, { deposit: d, message: 'ডিপোজিট বাতিল হয়েছে' });
        });
      }
      if (action === 'reverify') {
        return verifyDeposit(d).then(function (v) {
          if (v.state === 'matched') {
            return creditMatchedDeposit(d, d.userId).then(function (r) {
              if (r.reason === 'duplicate') { errJson(res, 400, 'এই TrxID দিয়ে ইতিমধ্যে একটি পেমেন্ট আছে'); return; }
              if (r.reason === 'not_pending') { errJson(res, 400, 'এই ডিপোজিটটি আর পেন্ডিং নেই'); return; }
              audit('deposit_reverified', 'master', d.provider + ' ৳' + d.amount + ' ' + d.trxid);
              ok(res, { deposit: d, message: 'সফল হয়েছে! ওয়ালেটে ৳' + int(d.amount, 0) + ' যোগ হয়েছে' });
            });
          }
          if (v.state === 'mismatch') {
            d.verify_note = 'mismatch';
            return dbPut('/deposits/' + d.id, d).then(function () {
              ok(res, { deposit: d, message: 'আপনার ট্রানজেকশন আইডি ভুল হয়েছে, আবার চেষ্টা করুন' });
            });
          }
          ok(res, { deposit: d, message: 'যাচাই চলছে — একটু পর আবার চেষ্টা করুন' });
        });
      }
      errJson(res, 400, 'action: approve / reject / reverify দিন');
    });
  }).catch(function (e) { errJson(res, 500, 'সার্ভার সমস্যা: ' + e.message); });
}
function adminShopOrders(req, res, id, body, method) {
  return needAdmin(req, res).then(function (s) {
    if (!s) { return; }
    if (method === 'GET' && !id) {
      return Promise.all([dbList('/shop_orders'), dbList('/users')]).then(function (r) {
        var list = r[0];
        var usersById = {};
        r[1].forEach(function (u) { usersById[u.id] = u; });
        list.sort(function (a, b) { return String(b.created_at || '').localeCompare(String(a.created_at || '')); });
        list.forEach(function (it) {
          var u = usersById[it.userId];
          if (u) { it.userName = u.name; it.userPhone = u.phone || u.email || ''; }
        });
        ok(res, { shop_orders: list });
      });
    }
    if (!id || method !== 'POST') { errJson(res, 400, 'shop order id + action দিন'); return; }
    var action = String(body.action || '');
    return dbGet('/shop_orders/' + safeKey(id)).then(function (o) {
      if (!o) { errJson(res, 404, 'শপ অর্ডার পাওয়া যায়নি'); return null; }
      if (o.status !== 'pending') { errJson(res, 400, 'এই অর্ডার ইতিমধ্যে ' + o.status); return null; }
      if (action === 'complete') {
        o.status = 'completed'; o.decided_at = iso(); o.decided_by = 'master';
        return dbPut('/shop_orders/' + o.id, o).then(function () {
          audit('shop_order_complete', 'master', o.id + ' ৳' + o.total);
          ok(res, { shop_order: o, message: 'শপ অর্ডার ডেলিভার হয়েছে' });
        });
      }
      if (action === 'reject') {
        o.status = 'rejected'; o.decided_at = iso(); o.decided_by = 'master';
        return dbPut('/shop_orders/' + o.id, o).then(function () {
          if (o.pay_method === 'wallet') {
            return applyWallet(o.userId, int(o.total, 0), 'refund', o.id).then(function () {
              audit('shop_order_reject_refund', 'master', o.id + ' ৳' + o.total + ' ফেরত');
              ok(res, { shop_order: o, message: 'শপ অর্ডার বাতিল — ৳' + o.total + ' ওয়ালেটে ফেরত গেছে' });
            });
          }
          audit('shop_order_reject', 'master', o.id);
          ok(res, { shop_order: o, message: 'শপ অর্ডার বাতিল হয়েছে' });
        });
      }
      errJson(res, 400, 'action: complete / reject দিন');
    });
  }).catch(function (e) {
    if (e.message === 'insufficient_wallet') { errJson(res, 400, 'ওয়ালেটে এত টাকা নেই'); }
    else { errJson(res, 500, 'সার্ভার সমস্যা: ' + e.message); }
  });
}
function adminDecideOrder(req, res, id, body) {
  return needAdmin(req, res).then(function (s) {
    if (!s) { return; }
    var action = String(body.action || '');
    return dbGet('/orders/' + safeKey(id)).then(function (o) {
      if (!o) { errJson(res, 404, 'অর্ডার পাওয়া যায়নি'); return null; }
      if (action === 'retry_delivery') {
        if (o.status !== 'pending') { errJson(res, 400, 'এই অর্ডার ইতিমধ্যে ' + o.status); return null; }
        return attemptAutoDelivery(o.id).then(function (d) {
          var ord = d.order || o;
          if (d.state === 'delivered') {
            return creditCompletionRewards(ord).then(function () {
              ok(res, { order: ord, message: 'অটো ডেলিভারি হয়েছে — ডায়মন্ড পাঠানো হয়েছে' });
            });
          }
          if (d.state === 'off') {
            errJson(res, 400, 'অটো ডেলিভারি বন্ধ আছে — Settings থেকে চালু করুন ও API key সেট আছে কিনা দেখুন');
            return;
          }
          if (d.state === 'unmapped') {
            errJson(res, 400, 'এই প্যাক অটো ডেলিভারি হয় না — ম্যানুয়াল ডেলিভারি করুন');
            return;
          }
          if (d.state === 'already') {
            errJson(res, 400, 'এই অর্ডার ইতিমধ্যে ডেলিভার হয়েছে');
            return;
          }
          ok(res, { order: ord, message: 'অটো ডেলিভারি ব্যর্থ: ' + (ord.delivery_error || 'unknown') });
        });
      }
      if (action === 'complete') {
        if (o.status !== 'pending') { errJson(res, 400, 'এই অর্ডার ইতিমধ্যে ' + o.status); return null; }
        o.status = 'completed'; o.decided_at = iso(); o.decided_by = 'master';
        if (o.delivery_status !== 'delivered') { o.delivery_status = 'manual'; }
        if (body.note) { o.note = String(body.note).slice(0, 300); }
        return dbPut('/orders/' + o.id, o).then(function () {
          audit('order_complete', 'master', o.productName + ' / ' + o.packLabel);
          return creditCompletionRewards(o).then(function () {
            ok(res, { order: o, message: 'অর্ডার ডেলিভার হয়েছে' });
          });
        });
      }
      if (action === 'reject') {
        if (o.status !== 'pending') { errJson(res, 400, 'এই অর্ডার ইতিমধ্যে ' + o.status); return null; }
        o.status = 'rejected'; o.decided_at = iso(); o.decided_by = 'master';
        if (body.note) { o.note = String(body.note).slice(0, 300); }
        return dbPut('/orders/' + o.id, o).then(function () {
          /* refund the wallet — the buyer paid at order time (wallet
           * orders only). Instant Pay TrxID orders were paid EXTERNALLY,
           * never from the wallet, so rejecting one must NOT mint
           * wallet money — it just stays rejected. */
          if (o.pay_method === 'instant-trx') {
            audit('order_reject', 'master', o.productName + ' (instant pay, no wallet refund)');
            ok(res, { order: o, message: 'অর্ডার বাতিল হয়েছে' });
            return;
          }
          return applyWallet(o.userId, int(o.price, 0), 'refund', o.id);
        }).then(function (r) {
          if (o.pay_method === 'instant-trx') { return; }
          audit('order_reject_refund', 'master', o.productName + ' ৳' + o.price + ' ফেরত');
          ok(res, { order: o, message: 'অর্ডার বাতিল — ৳' + o.price + ' ওয়ালেটে ফেরত গেছে' });
        });
      }
      errJson(res, 400, 'action: complete / reject দিন');
    });
  }).catch(function (e) { errJson(res, 500, 'সার্ভার সমস্যা: ' + e.message); });
}
function adminUsers(req, res, id, body, method) {
  return needAdmin(req, res).then(function (s) {
    if (!s) { return; }
    if (method === 'GET' && !id) {
      return dbList('/users').then(function (list) {
        list.sort(function (a, b) { return String(b.created_at || '').localeCompare(String(a.created_at || '')); });
        ok(res, { users: list.map(function (u) { return publicUser(u); }) });
      });
    }
    if (!id) { errJson(res, 400, 'user id চাই'); return; }
    return dbGet('/users/' + safeKey(id)).then(function (u) {
      if (!u) { errJson(res, 404, 'ইউজার পাওয়া যায়নি'); return null; }
      if (method === 'GET') {
        return Promise.all([
          dbList('/orders').then(function (l) { return l.filter(function (o) { return o.userId === u.id; }); }),
          dbList('/deposits').then(function (l) { return l.filter(function (d) { return d.userId === u.id; }); }),
          dbList('/transactions').then(function (l) { return l.filter(function (t) { return t.userId === u.id; }).slice(0, 50); })
        ]).then(function (r) {
          ok(res, { user: publicUser(u), orders: r[0], deposits: r[1], transactions: r[2] });
        });
      }
      if (method === 'POST') {
        var action = String(body.action || '');
        if (action === 'adjust_wallet') {
          var delta = int(body.amount, 0);
          if (!delta) { errJson(res, 400, 'টাকার পরিমাণ দিন (প্লাস/মাইনাস)'); return; }
          return applyWallet(u.id, delta, 'adjust', String(body.note || 'admin adjust').slice(0, 200))
            .then(function (r) {
              audit('wallet_adjust', 'master', u.name + ' ' + (delta > 0 ? '+' : '') + delta);
              ok(res, { user: publicUser(r.user), message: 'ওয়ালেট এখন ৳' + r.user.wallet });
            });
        }
        if (action === 'block' || action === 'unblock') {
          u.blocked = (action === 'block');
          return saveUser(u).then(function () {
            audit('user_' + action, 'master', u.name + ' (' + (u.phone || u.email || u.id) + ')');
            ok(res, { user: publicUser(u), message: (action === 'block' ? 'ইউজার বন্ধ করা হয়েছে' : 'ইউজার খুলে দেওয়া হয়েছে') });
          });
        }
        errJson(res, 400, 'action: adjust_wallet / block / unblock দিন');
        return;
      }
      errJson(res, 405, 'method not allowed');
    });
  }).catch(function (e) {
    if (e.message === 'insufficient_wallet') { errJson(res, 400, 'ওয়ালেটে এত টাকা নেই'); }
    else { errJson(res, 500, 'সার্ভার সমস্যা: ' + e.message); }
  });
}
function adminSettings(req, res, body, method) {
  return needAdmin(req, res).then(function (s) {
    if (!s) { return; }
    if (method === 'GET') {
      return getSettings().then(function (st) {
        st.ucbot_configured = !!UCBOT_KEY; /* computed, never saved */
        ok(res, { settings: st });
      });
    }
    var patch = {};
    ['site_name', 'bkash', 'nagad', 'rocket', 'binance_address',
     'bank_name', 'bank_account', 'bank_holder', 'whatsapp', 'telegram',
     'support_hours', 'notice', 'payment_gateway_mode', 'contact_email',
     'messenger', 'telegram_channel', 'pwa_popup_enabled'].forEach(function (k) {
      if (body[k] !== undefined) { patch[k] = String(body[k]).slice(0, 500); }
    });
    ['dailyclame', 'min_redeem', 'referral_bonus_coins', 'coin_redeem_rate', 'video_reward_coins'].forEach(function (k) {
      if (body[k] !== undefined) { patch[k] = int(body[k], 0); }
    });
    if (body.registration_open !== undefined) { patch.registration_open = !!body.registration_open; }
    if (body.spin_prizes !== undefined) {
      var arr = Array.isArray(body.spin_prizes) ? body.spin_prizes
        : String(body.spin_prizes).split(',');
      patch.spin_prizes = arr.map(function (v) { return int(v, 0); }).filter(function (v) { return v >= 0; });
      if (!patch.spin_prizes.length) { patch.spin_prizes = [0, 10, 50, 100, 500]; }
    }
    if (body.spin_wheel_enabled !== undefined) { patch.spin_wheel_enabled = String(body.spin_wheel_enabled) === '0' ? '0' : '1'; }
    if (body.auto_delivery_enabled !== undefined) { patch.auto_delivery_enabled = String(body.auto_delivery_enabled) === '1' ? '1' : '0'; }
    if (body.spin_offers !== undefined) { patch.spin_offers = parseSpinOffers(body.spin_offers); }
    var li;
    for (li = 1; li <= 5; li++) {
      if (body['level' + li + '_name'] !== undefined) { patch['level' + li + '_name'] = String(body['level' + li + '_name']).slice(0, 40); }
      if (body['level' + li + '_amount'] !== undefined) { patch['level' + li + '_amount'] = int(body['level' + li + '_amount'], 0); }
      if (body['level' + li + '_bonus'] !== undefined) { patch['level' + li + '_bonus'] = num(body['level' + li + '_bonus'], 0); }
    }
    if (!Object.keys(patch).length) { errJson(res, 400, 'বদলানোর কিছু নেই'); return; }
    return dbPatch('/settings', patch).then(function () {
      audit('settings_update', 'master', Object.keys(patch).join(','));
      return getSettings().then(function (st) {
        st.ucbot_configured = !!UCBOT_KEY;
        ok(res, { settings: st, message: 'সেটিংস সেভ হয়েছে' });
      });
    });
  });
}
function adminNotices(req, res, body, method, id) {
  return needAdmin(req, res).then(function (s) {
    if (!s) { return; }
    if (method === 'GET') {
      return dbList('/notices').then(function (list) {
        list.sort(function (a, b) { return String(b.created_at || '').localeCompare(String(a.created_at || '')); });
        ok(res, { notices: list });
      });
    }
    if (method === 'POST') {
      var text = String(body.text || '').trim().slice(0, 1000);
      if (!text) { errJson(res, 400, 'নোটিশের লেখা দিন'); return; }
      var n = { id: uid('nt'), text: text, active: true, created_at: iso() };
      return dbPut('/notices/' + n.id, n).then(function () {
        audit('notice_create', 'master', text.slice(0, 80));
        ok(res, { notice: n });
      });
    }
    if (method === 'DELETE' && id) {
      return dbDelete('/notices/' + safeKey(id)).then(function () {
        audit('notice_delete', 'master', id);
        ok(res, { message: 'নোটিশ মুছে গেছে' });
      });
    }
    errJson(res, 405, 'method not allowed');
  });
}
function adminBanners(req, res, body, method, id) {
  return needAdmin(req, res).then(function (s) {
    if (!s) { return; }
    if (method === 'GET' && !id) {
      return dbList('/banners').then(function (list) {
        list.sort(function (a, b) { return int(a.sort, 0) - int(b.sort, 0); });
        ok(res, { banners: list });
      });
    }
    if (method === 'POST' && !id) {
      var b = { id: uid('bn'), image: String(body.image || '').slice(0, 300),
        link: String(body.link || '').slice(0, 300),
        sort: int(body.sort, 0), active: true, created_at: iso() };
      if (!b.image) { errJson(res, 400, 'ব্যানারের ছবি দিন'); return; }
      return dbPut('/banners/' + b.id, b).then(function () {
        audit('banner_create', 'master', b.image);
        ok(res, { banner: b });
      });
    }
    if (!id) { errJson(res, 400, 'banner id চাই'); return; }
    return dbGet('/banners/' + safeKey(id)).then(function (b) {
      if (!b) { errJson(res, 404, 'ব্যানার পাওয়া যায়নি'); return null; }
      if (method === 'PUT') {
        if (body.image !== undefined) { b.image = String(body.image).slice(0, 300); }
        if (body.link !== undefined) { b.link = String(body.link).slice(0, 300); }
        if (body.sort !== undefined) { b.sort = int(body.sort, 0); }
        if (body.active !== undefined) { b.active = !!body.active; }
        return dbPut('/banners/' + b.id, b).then(function () {
          audit('banner_update', 'master', b.image);
          ok(res, { banner: b });
        });
      }
      if (method === 'DELETE') {
        return dbDelete('/banners/' + b.id).then(function () {
          audit('banner_delete', 'master', b.image);
          ok(res, { message: 'ব্যানার মুছে গেছে' });
        });
      }
      errJson(res, 405, 'method not allowed');
    });
  });
}
function adminLogs(req, res) {
  return needAdmin(req, res).then(function (s) {
    if (!s) { return; }
    return dbList('/logs').then(function (list) {
      list.sort(function (a, b) { return String(b.created_at || '').localeCompare(String(a.created_at || '')); });
      ok(res, { logs: list.slice(0, 200) });
    });
  });
}

/* ---------- routing ---------- */
var MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
  '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8', '.xml': 'application/xml; charset=utf-8',
  '.webmanifest': 'application/manifest+json' };
/* Pretty routes (live URLs) -> static files. The pages read the id
 * from the URL path as well as ?id= / ?p= (see app.js pathSegment). */
var PRETTY_ROUTES = {
  '/categories': '/categories.html',
  '/support': '/support.html',
  '/about': '/page.html', '/terms': '/page.html', '/privacy': '/page.html',
  '/refund': '/page.html', '/page/delete-account-policy': '/page.html',
  '/login': '/login.html', '/register': '/register.html',
  '/search': '/search.html', '/cart': '/cart.html', '/wishlist': '/wishlist.html',
  '/address': '/address.html', '/account': '/account.html', '/orders': '/orders.html',
  '/account/addmoney': '/addmoney.html', '/account/level': '/level.html',
  '/account/shop-orders': '/shop-orders.html',
  '/refer': '/refer.html', '/addstock': '/addstock.html', '/ordersbot': '/ordersbot.html',
  '/paymentsuccess': '/paymentsuccess.html', '/paymentfailed': '/paymentfailed.html',
  '/pay': '/pay.html',
  '/shop-order-success': '/shop-order-success.html',
  '/leaderboard': '/leaderboard.html', '/leaderboard/monthly': '/leaderboard.html',
  '/notice': '/notice.html'
};
function serveStatic(req, res, pathname) {
  var p = pathname;
  if (p === '/') { p = '/index.html'; }
  /* Same-host admin: /admin, /admin/ and the old /admin/login chain all
   * open the admin panel (live admin was a separate subdomain, now gone). */
  if (p === '/admin' || p === '/admin/' || p === '/admin/login') { p = '/admin.html'; }
  if (PRETTY_ROUTES[p]) { p = PRETTY_ROUTES[p]; }
  else if (/^\/category\/[^\/]+$/.test(p)) { p = '/category.html'; }
  else if (/^\/topup\/[^\/]+\/.+$/.test(p)) { p = '/product.html'; }
  else if (/^\/rfl\/[A-Za-z0-9]+$/.test(p)) { p = '/rfl.html'; }
  var file = path.join(__dirname, 'public', decodeURIComponent(p));
  var root = path.join(__dirname, 'public');
  if (file.slice(0, root.length) !== root) { errJson(res, 403, 'forbidden'); return; }
  var ext = path.extname(file).toLowerCase();
  fs.readFile(file, function (err, data) {
    if (err) {
      /* Nested .html fallback: /account/addmoney.html -> /addmoney.html
       * (old bookmarks / deep links; site nav itself is root-relative). */
      if (ext === '.html' && p.indexOf('/', 1) !== -1) {
        var flat = path.join(root, path.basename(p));
        fs.readFile(flat, function (err2, data2) {
          if (err2) { send404(); return; }
          res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'public, max-age=300' });
          res.end(data2);
        });
        return;
      }
      send404();
      return;
    }
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': 'public, max-age=300' });
    res.end(data);
  });
  function send404() {
    if (pathname.indexOf('/api/') === 0) { errJson(res, 404, 'api not found'); }
    else { res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' }); res.end('<h1>পেজটি পাওয়া যায়নি</h1><p><a href="/">হোমে ফিরুন</a></p>'); }
  }
}

var server = http.createServer(function (req, res) {
  var parsed;
  try { parsed = new URL(req.url, 'http://127.0.0.1'); }
  catch (e) { errJson(res, 400, 'bad url'); return; }
  var query = {};
  parsed.searchParams.forEach(function (v, k) { query[k] = v; });
  var pathname = parsed.pathname || '/';
  var method = req.method;

  /* health (Render + keep-alive cron) */
  if (method === 'GET' && pathname === '/health') {
    sendJson(res, 200, { ok: true, service: 'kbd-topup', time: iso() });
    return;
  }

  if (pathname.indexOf('/api/') === 0) {
    readBody(req).then(function (body) {
      if (body && body._bad) { errJson(res, 400, 'JSON ঠিক নেই'); return; }
      var done = function (p) { if (p && typeof p.catch === 'function') { p.catch(function (e) { console.error('[api]', pathname, e.message); try { errJson(res, 500, 'সার্ভার সমস্যা'); } catch (e2) {} }); } };
      /* public */
      if (method === 'GET' && pathname === '/api/settings') { return done(apiSettings(req, res)); }
      if (method === 'GET' && pathname === '/api/products') { return done(apiProducts(req, res)); }
      if (method === 'GET' && pathname === '/api/product') { return done(apiProduct(req, res, query)); }
      if (method === 'GET' && pathname === '/api/notices') { return done(apiNotices(req, res)); }
      if (method === 'GET' && pathname === '/api/banners') { return done(apiBanners(req, res)); }
      if (method === 'POST' && pathname === '/api/uid-check') { return done(apiUidCheck(req, res, body)); }
      if (method === 'POST' && pathname === '/api/levelup-check') { return done(apiLevelUpCheck(req, res, body)); }
      if (method === 'GET' && pathname === '/api/search') { return done(apiSearch(req, res, query)); }
      if (method === 'GET' && pathname === '/api/search-suggestions') { return done(apiSearchSuggestions(req, res, query)); }
      if (method === 'GET' && pathname === '/api/recent-orders') { return done(apiRecentOrders(req, res)); }
      if (method === 'POST' && pathname === '/api/coupon/validate') { return done(apiCouponValidate(req, res, body)); }
      if (method === 'POST' && pathname === '/api/pay/instant') { return done(apiInstantPayTrx(req, res, body)); }
      if (method === 'POST' && pathname === '/api/pay/verify') { return done(apiPayVerify(req, res, body)); }
      if (method === 'GET' && pathname === '/api/pay/order') { return done(apiPayOrder(req, res, query)); }
      if (method === 'GET' && pathname === '/api/pay/success') { return done(apiPaySuccess(req, res, query)); }
      if (method === 'GET' && pathname === '/api/pay/fail') { return done(apiPayFail(req, res, query)); }
      if (method === 'GET' && pathname === '/api/pay/cancel') { return done(apiPayCancel(req, res, query)); }
      if (method === 'POST' && pathname === '/api/pay/cancel') { return done(apiPayCancelUser(req, res, body)); }
      if (pathname === '/api/pay/ipn') { return done(apiPayIpn(req, res, body)); }
      if (method === 'POST' && pathname === '/api/daily-claim') { return done(apiDailyClaim(req, res)); }
      if (method === 'GET' && pathname === '/api/spin/status') { return done(apiSpinStatus(req, res)); }
      if (method === 'POST' && pathname === '/api/spin') { return done(apiSpin(req, res)); }
      if (method === 'POST' && pathname === '/api/updaterefrl') { return done(apiUpdateRefrl(req, res, body)); }
      if (method === 'GET' && pathname === '/api/referral/by-code') { return done(apiReferralByCode(req, res, query)); }
      if (method === 'GET' && pathname === '/api/coin-history') { return done(apiCoinHistory(req, res, query)); }
      if (method === 'POST' && pathname === '/api/profile/update') { return done(apiProfileUpdate(req, res, body)); }
      if (method === 'POST' && pathname === '/api/video-task/submit') { return done(apiVideoTaskSubmit(req, res, body)); }
      if (method === 'GET' && pathname === '/api/video-task/mine') { return done(apiVideoTaskMine(req, res)); }
      if (method === 'POST' && pathname === '/api/orderscoin') { return done(apiOrdersCoin(req, res, body)); }
      if (method === 'POST' && pathname === '/api/coins/redeem') { return done(apiCoinsRedeem(req, res, body)); }
      if (method === 'POST' && pathname === '/api/shoporder') { return done(apiShopOrder(req, res, body)); }
      if (method === 'GET' && pathname === '/api/shop-orders') { return done(apiMyShopOrders(req, res)); }
      if (pathname === '/api/addresses') { return done(apiAddresses(req, res, body, method, query)); }
      if (pathname === '/api/reviews') { return done(apiReviews(req, res, body, method, query)); }
      if (method === 'GET' && pathname === '/api/leaderboard') { return done(apiLeaderboard(req, res, query)); }
      if (method === 'POST' && pathname === '/api/register') { return done(apiRegister(req, res, body)); }
      if (method === 'POST' && pathname === '/api/login') { return done(apiLogin(req, res, body)); }
      if (pathname === '/api/auth/google') { return done(apiGoogleAuth(req, res, body, method)); }
      if (method === 'POST' && pathname === '/api/logout') { return done(apiLogout(req, res)); }
      if (method === 'GET' && pathname === '/api/me') { return done(apiMe(req, res)); }
      if (method === 'POST' && pathname === '/api/deposit') { return done(apiDeposit(req, res, body)); }
      if (method === 'GET' && pathname === '/api/deposit/status') { return done(apiDepositStatus(req, res, query)); }
      if (method === 'GET' && pathname === '/api/deposits') { return done(apiMyDeposits(req, res)); }
      if (method === 'POST' && pathname === '/api/deposits/reverify') { return done(apiDepositReverify(req, res, body)); }
      if (method === 'POST' && pathname === '/api/order') { return done(apiOrder(req, res, body)); }
      if (method === 'GET' && pathname === '/api/orders') { return done(apiMyOrders(req, res)); }
      if (method === 'GET' && pathname === '/api/transactions') { return done(apiMyTransactions(req, res)); }
      if (method === 'POST' && pathname === '/api/change-password') { return done(apiChangePassword(req, res, body)); }
      /* admin */
      if (method === 'POST' && pathname === '/api/admin/login') { return done(adminLogin(req, res, body)); }
      if (method === 'GET' && pathname === '/api/admin/stats') { return done(adminStats(req, res)); }
      if (pathname === '/api/admin/products') { return done(adminProducts(req, res, body, method, null)); }
      var m = pathname.match(/^\/api\/admin\/products\/([^\/]+)$/);
      if (m) { return done(adminProducts(req, res, body, method, decodeURIComponent(m[1]))); }
      if (method === 'GET' && pathname === '/api/admin/orders') {
        return done(adminListColl(req, res, 'orders', query.status ? function (o) { return o.status === query.status; } : null, query.q));
      }
      m = pathname.match(/^\/api\/admin\/orders\/([^\/]+)$/);
      if (m && method === 'POST') { return done(adminDecideOrder(req, res, decodeURIComponent(m[1]), body)); }
      if (method === 'GET' && pathname === '/api/admin/deposits') {
        return done(adminListColl(req, res, 'deposits', query.status ? function (d) { return d.status === query.status; } : null, query.q));
      }
      m = pathname.match(/^\/api\/admin\/deposits\/([^\/]+)$/);
      if (m && method === 'POST') { return done(adminDecideDeposit(req, res, decodeURIComponent(m[1]), body)); }
      if (pathname === '/api/admin/users') { return done(adminUsers(req, res, null, body, method)); }
      m = pathname.match(/^\/api\/admin\/users\/([^\/]+)$/);
      if (m) { return done(adminUsers(req, res, decodeURIComponent(m[1]), body, method)); }
      if (pathname === '/api/admin/settings') { return done(adminSettings(req, res, body, method)); }
      if (pathname === '/api/admin/banners') { return done(adminBanners(req, res, body, method, null)); }
      m = pathname.match(/^\/api\/admin\/banners\/([^\/]+)$/);
      if (m) { return done(adminBanners(req, res, body, method, decodeURIComponent(m[1]))); }
      if (pathname === '/api/admin/coupons') { return done(adminCoupons(req, res, body, method, null)); }
      m = pathname.match(/^\/api\/admin\/coupons\/([^\/]+)$/);
      if (m) { return done(adminCoupons(req, res, body, method, decodeURIComponent(m[1]))); }
      if (pathname === '/api/admin/notices') { return done(adminNotices(req, res, body, method, null)); }
      m = pathname.match(/^\/api\/admin\/notices\/([^\/]+)$/);
      if (m) { return done(adminNotices(req, res, body, method, decodeURIComponent(m[1]))); }
      if (method === 'GET' && pathname === '/api/admin/logs') { return done(adminLogs(req, res)); }
      if (pathname === '/api/admin/shop-orders') { return done(adminShopOrders(req, res, null, body, method)); }
      m = pathname.match(/^\/api\/admin\/shop-orders\/([^\/]+)$/);
      if (m) { return done(adminShopOrders(req, res, decodeURIComponent(m[1]), body, method)); }
      if (pathname === '/api/admin/video-tasks') { return done(adminVideoTasks(req, res, body, method, null)); }
      m = pathname.match(/^\/api\/admin\/video-tasks\/([^\/]+)$/);
      if (m) { return done(adminVideoTasks(req, res, body, method, decodeURIComponent(m[1]))); }
      errJson(res, 404, 'api not found');
    }).catch(function (e) { console.error('[api]', pathname, e.message); try { errJson(res, 500, 'সার্ভার সমস্যা'); } catch (e2) {} });
    return;
  }

  serveStatic(req, res, pathname);
});

server.listen(PORT, function () {
  console.log('[kbd-topup] listening on port ' + PORT);
  console.log('[kbd-topup] admin ' + (ADMIN_USER ? 'configured' : 'NOT SET (set TOPUP_ADMIN_USER / TOPUP_ADMIN_PASS)'));
  seedIfNeeded().then(function (r) { console.log('[kbd-topup] seed:', r); })
    .catch(function (e) { console.error('[boot] seed error:', e.message); });
});
