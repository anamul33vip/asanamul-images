# KBD TopUp — new server attached (website identical)

The user lost ALL access to the old kbdtopup.com server (hosting, admin,
source). The live site is untouched and stays live. This project is NOT
a new website: **the website is copied as-is (1:1, nothing redesigned,
nothing new) and placed onto a NEW server that he owns and controls.
The only new thing is the server/backend.**

**Old users, orders and wallet balances lived in the lost server's
database and CANNOT be recovered — the site on the new server starts
empty.** The kbdtopup.com domain still points at the old site (DNS
access lost), so this build lives on its own Render URL for now.

## Stack (the new server)
- Node.js, zero dependencies (`server.js` serves the copied site from
  `./public` + JSON API under `/api/`).
- Storage: Firebase RTDB (as-anamul project), subtree
  `adwatch/cfg/kbdtopup` — PATCH-only writes, never whole-tree PUT.
  RTDB write access verified 2026-12-10 (probe PATCH/GET/DELETE).
- Seed: `seed/catalog.json` (crawled from the live site's public pages)
  is loaded once on first boot when `/products` is empty; never
  overwrites. 29 products / 8 categories / 3 banners (products 46
  FREE DIAMOND TOPUP (coins-only), 69 Kids Intelligence Book
  (physical, 1 pack ৳1,199) and 74 Unipin Voucher (shell, no packs —
  the live product-group API returns 500, packs unknown) were added
  2026-12-10; categories use the LIVE ids 9/11/13 for
  Subscriptions/YouTube/Telegram). Product 69's image was downloaded
  from the live admin host (`public/images/69.jpg`).
- Levels / tiers (exact live thresholds): Bronze ৳2,000/0.1%,
  Silver ৳5,000/0.2%, Gold ৳10,000/0.3%, Platinum ৳20,000/0.4%,
  Premium ৳50,000/0.5% — same thresholds for the leaderboard Tier
  column and the /account/level page. Level bonus (interpretation,
  documented in server.js): on Admin completing an order, the buyer
  gets wallet bonus = price x level bonus % (level from lifetime
  spend including that order). Referral bonus: a referred user's
  FIRST completed order pays the referrer `referral_bonus_coins`
  (default 500 — the live `coin_amount` value).
- Coins: `coins` on the user record (default 0). Daily claim
  (`POST /api/daily-claim`, +50/day, settings `dailyclame`),
  spin wheel (`GET /api/spin/status`, `POST /api/spin`, one free
  spin/day, prizes from settings `spin_prizes` default
  [0,10,50,100,500]), coin order (`POST /api/orderscoin`, product
  46 only), coin redeem (`POST /api/coins/redeem`, min 5,000 coins,
  rate `coin_redeem_rate` coins per ৳1, default 100).
- PWA: `public/manifest.webmanifest` (same as live: name KBD TopUp,
  start_url /account, scope /account, display standalone) +
  `public/sw.js`. Icons are the live site's own logo file, downloaded
  and hosted locally (`public/images/icon-192.jpg`, `icon-512.jpg`).

## Money flow (the original live system, as-is)
User registers (email or phone + password, scrypt hash) → Add Money:
sends money to the bKash/Nagad/Rocket number, submits TrxID + sender
number → the system checks it AUTOMATICALLY ("মিলে গেলে সাথে সাথে
ওয়ালেটে" — if it matches, the wallet is credited instantly) → order
deducts the wallet, stays pending until Admin marks it complete; a
rejected order refunds the wallet. NO Nexus, NO SMS matching, NO manual
approval as the normal path.
- TrxID rule from the live site: **at least 6 characters**
  (`AddMoney.trxIdMin`: "কমপক্ষে ৬ অক্ষরের হতে হবে"). Deposit
  ৳50–৳25000. Duplicate TrxID (same provider) is rejected. The Add
  Money page polls `GET /api/deposit/status?trxid=` every 5 s for up to
  2 min (live: `GET /api/addmoney/status?trxid=`).
- Auto-verify is a hook: `TOPUP_VERIFY_URL` env var points at the
  gateway verify endpoint (POST {provider, amount, trxid, sender} →
  {matched:true/false}). Until its endpoint is known, an
  unmatched/unverifiable deposit stays pending for Admin review
  (fallback only) and is NEVER credited on an unverified TrxID.
- **Instant Pay = SSLCommerz** (live option id `sslcom`,
  hosted-checkout redirect; `POST /api/orders` returned
  `ras.payment_url`). The literal string "sslcommerz" never appears in
  public material — identification rests on the `sslcom` id + the
  redirect pattern. **The store ID + password died with the old
  server.** `POST /api/pay/instant` is built and env-gated
  (`TOPUP_SSLCOMMERZ_STORE_ID` / `TOPUP_SSLCOMMERZ_STORE_PASSWD` /
  `TOPUP_SSLCOMMERZ_SANDBOX`); without them it answers 503 and the
  storefront shows Wallet Pay only. To switch Instant Pay on he must
  provide his SSLCommerz merchant store ID + password (secure entry,
  never in chat) — then a real checkout test is still owed. Nepal
  gateway (eSewa/Khalti/Fonepay, NPR) exists on live but is not built —
  his users pay in BDT. **Binance USDT** is a live Add Money method too
  (Binance order ID, min 6 chars) — same flow; the Binance address comes
  from Admin settings.
- FF UID → player name: `POST /api/uid-check {uid}` proxies the live
  site's own public endpoint `GET /api/checkuid?uid={uid}` by default
  (verified live 2026-12-10: HTTP 200, `{"message":"..."}` is the
  nickname). **Dependency warning:** the lookup answers from the OLD
  site while it stays live; if it ever goes down, a replacement UID
  service is needed. Never a fake name. Level-Up products use
  `POST /api/levelup-check` (live: `POST /api/checkbdlevelup`); a probe
  of that endpoint timed out once — its live behaviour is unconfirmed.
- **Levels (exact, from the live settings blob):** Bronze ৳2,000 / 0.1%,
  Silver ৳5,000 / 0.2%, Gold ৳10,000 / 0.3%, Platinum ৳20,000 / 0.4%,
  Premium ৳50,000 / 0.5% — these thresholds are also the leaderboard
  tier thresholds. Coins: daily claim 50, video 5,000, min redeem 5,000.
  Spin wheel enabled on live; referral active (`?ref=` +
  `POST /api/updaterefrl`). Withdraw UI hidden on live
  (`hide_withdrow: "1"`) — not built. Reseller signups closed
  (`accept_reseller: "0"`).
- **Registration:** live has it CLOSED (`active_registration: "0"`).
  The new store opens it — deliberate deviation, otherwise a store
  starting empty could never get users.

## His details (seeded defaults — all changeable from Admin, no code)
- Payments: bKash / Nagad / Rocket — all 01817850826 (+ bank fields)
- WhatsApp: https://wa.me/8801817850826
- Telegram: https://t.me/crackffpanel (standing rule — THE Telegram link)
- Support hours: 8:00AM - 12:00PM

## Admin controls everything (Master Admin pattern, KBD Admin v4)
- Payment numbers + bank details, site name, notice text, support
  hours/links — Admin → Settings (no code change).
- Products + packs CRUD (name, category, price, image, in_stock,
  active) — Admin → Products.
- All users (wallet, block/unblock), all orders (search + status),
  all deposits/transactions — Admin → Users / Orders / Deposits.
- Notices, banners, activity logs — Admin → Notices / Banners / Logs.

## Run locally
```
TOPUP_ADMIN_USER=<user> TOPUP_ADMIN_PASS=<pass> PORT=3000 node server.js
```
Admin login is seeded ONLY from env vars — no default password in code.
Optional env: TOPUP_VERIFY_URL, TOPUP_UID_CHECK_URL.

## Test
```
TOPUP_ADMIN_USER=testadmin TOPUP_ADMIN_PASS=testpass123 PORT=3456 node tests/test_api.js
```
116 checks, full money flow (incl. verify-hook stub + UID stub +
coupons + search + recent-orders + instant-pay 503 + level-up stub +
coins/daily-claim/spin/referral/level-bonus + shop orders + addresses
+ reviews + pay callbacks + seeded products 46/69/74), against the
live RTDB subtree; test rows are deleted at the end.
Last run: 2026-12-10 — 116/116 PASS. Page + journey check
(`tests/e2e_pages.js`): 109/109 PASS — every page (pretty + .html
routes) returns 200, full journey register → UID check → Add Money
(auto-verify stub) → coupon order → admin complete → shop order
(COD, product 69) → review → notice/banner/coupon admin ops, plus
`/sitemap.xml` + `/robots.txt` serve correctly and the dead routes
(`/join`, `/rfl`, `/purchases`, bare `/topup/<id>`, `/account/withdraw`
+ `/account/withdraw/list`) correctly 404.
Admin handover verification (`tests/admin_verify.js`, run
`TOPUP_ADMIN_USER=testadmin TOPUP_ADMIN_PASS=testpass123 PORT=3459 node tests/admin_verify.js`):
70/70 PASS — every admin action verified one by one (login, stats,
products CRUD + prices + pack stock, payment numbers + bank details,
orders search + complete/reject with refund, deposits approve/reject,
users view + detail + block/unblock + wallet adjust, notices, banners,
coupons, settings, logs, shop orders); test rows deleted and payment/
bank settings restored afterwards.

## Domain takeover (the end state he confirmed 2026-12-10)
kbdtopup.com must end up served by HIS new server, old server gone,
search presence preserved. The build is prepared for that: every live
URL path is kept (`/`, `/category/<id>`, `/topup/<id>/<slug>`,
`/categories`, `/support`, `/search`, `/cart`, `/wishlist`,
`/address`, `/account/level`, `/refer`, `/account/shop-orders`,
`/paymentsuccess`, `/paymentfailed`, `/shop-order-success`,
`/leaderboard`, `/leaderboard/monthly`, `/login`, `/register`,
`/about`, `/terms`, `/privacy`, `/refund`,
`/page/delete-account-policy`, `/account`, `/orders`,
`/account/addmoney` — see server.js pretty routes) and
`public/sitemap.xml` + `public/robots.txt` are verbatim copies of the
live site's (byte-identical, `cmp`-verified 2026-12-10), so Google
keeps the same pages. Route coverage verified 2026-12-10 against
`audit/ROUTES.md` (66 routes): **64 served** — all 45 sitemap URLs
(incl. all `/category/<id>` and all `/topup/<id>/<slug>`) + 19 of the
21 off-sitemap routes (`/leaderboard`, `/leaderboard/monthly`,
`/login`, `/register`, `/search`, `/cart`, `/wishlist`, `/address`,
`/account`, `/orders`, `/account/addmoney`, `/account/shop-orders`,
`/account/level`, `/refer`, `/addstock`, `/ordersbot`,
`/paymentfailed`, `/paymentsuccess`, `/shop-order-success`) + the
admin chain (`/admin`, `/admin/`, `/admin/login` → same-host panel).
The 2 unserved routes are the withdraw pages (`/account/withdraw`,
`/account/withdraw/list`) — intentionally 404, withdraw UI is hidden
on live (`hide_withdrow: "1"`). Confirmed non-routes (`/join`, `/rfl`,
`/purchases`, bare `/product`, bare `/topup/<id>` with no slug) all
correctly 404, exactly like live. On Render, the custom
domain is attached to the service when DNS access exists (Render
supports custom domains on the Free plan).
**Domain facts (verified 2026-12-10 via RDAP):** kbdtopup.com is
registered at **Spaceship, Inc.**, registered 2026-06-23, **expires
2027-06-23** — still valid ~6.5 months, NOT expired, nobody else can
take it. Status `clientTransferProhibited` (locked). Recoverable ONLY
through the Spaceship account it was bought with: password reset to
the purchase email, or Spaceship support with proof of purchase.
There is no other way to move the domain — no backdoor. Do NOT
attempt any domain recovery from here — it needs his email/account;
he is being asked for the purchase email now.
**Blocker: DNS/registrar access.** Do NOT attempt any DNS change from
here. If DNS access turns out to be lost too, the plain fallback is:
the identical site runs on its own new Render link under his control,
and kbdtopup.com keeps pointing at the old server until the domain is
recovered.

## Admin handover (his panel, his control)
- Admin panel URL: `<service-url>/admin.html` (master admin only).
- Master-admin login is seeded ONLY from env vars `TOPUP_ADMIN_USER` /
  `TOPUP_ADMIN_PASS` — the password is his from the start (he provides
  it when the service is created). **Never print any password** in a
  report, a file, or chat. No old admin accounts carry over — the old
  server's admin logins died with it.
- Full control, verified action-by-action before handover
  (`tests/admin_verify.js`, 70/70 PASS 2026-12-10): products +
  packs CRUD (name, category, price, image, stock/status), payment
  numbers + bank details, orders (search + complete/reject, reject
  refunds), deposits (approve/reject), users (view, block/unblock,
  wallet adjust), notices, banners, coupons, settings (site name,
  notice text, support hours/links, contact email, coin/spin/referral
  rates), activity logs. Every action above was run against the live
  backend and passed; any action that had failed would have been a
  FAIL, not a silent skip — none failed.

## Deploy (Render, Free, Singapore)
- Repo: anamul33vip/asanamul-images, branch main, subpath `kbd-topup/`
  (push via github connector push-files; images are binary — upload via
  GitHub web UI, they cannot go through push-files).
- New Render Web Service: Root Directory `kbd-topup`, Build Command
  empty, Start Command `node server.js`, Region Singapore, Plan Free,
  Auto-Deploy ON.
- Env vars: `TOPUP_ADMIN_USER`, `TOPUP_ADMIN_PASS` (master admin —
  he sets/owns the password; never print it). Later, when identified:
  `TOPUP_VERIFY_URL`, `TOPUP_UID_CHECK_URL`, `TOPUP_LEVELUP_URL`,
  `TOPUP_SSLCOMMERZ_STORE_ID`, `TOPUP_SSLCOMMERZ_STORE_PASSWD`,
  `TOPUP_SSLCOMMERZ_SANDBOX`.
- Keep-alive: Render Free sleeps — add a cron pinging
  `<service-url>/health` every 10 min (same pattern as KBD backend).

## API (see server.js for the full contract)
Public: GET /api/settings, /api/products, /api/product?id=,
/api/notices, /api/banners, /api/leaderboard?period=monthly|weekly|all,
GET /api/search?q=, GET /api/search-suggestions?q= (alias),
GET /api/recent-orders,
POST /api/register, /api/login, /api/logout, GET /api/me,
POST /api/deposit (returns {deposit, verify:{state}}),
GET /api/deposit/status?trxid=, GET /api/deposits,
POST /api/order, GET /api/orders, /api/transactions,
POST /api/uid-check, POST /api/levelup-check,
POST /api/coupon/validate, POST /api/pay/instant,
GET /api/pay/success?tran_id=, /api/pay/fail, /api/pay/cancel,
/api/pay/ipn (SSLCommerz callbacks; absolute URLs from request host),
POST /api/change-password,
POST /api/daily-claim, GET /api/spin/status, POST /api/spin,
POST /api/updaterefrl, POST /api/orderscoin, POST /api/coins/redeem,
POST /api/shoporder, GET /api/shop-orders,
GET/POST/DELETE /api/addresses, GET/POST /api/reviews.
Admin (Bearer token from POST /api/admin/login): GET /api/admin/stats,
/api/admin/products (GET/POST/PUT/DELETE), /api/admin/orders?q=&status=,
/api/admin/deposits?q=&status= (POST decide approve/reject),
/api/admin/shop-orders (GET + POST :id complete/reject, reject refunds wallet),
/api/admin/users (+/:id block/unblock/adjust_wallet),
/api/admin/settings, /api/admin/notices, /api/admin/banners,
/api/admin/coupons (GET/POST/PUT/DELETE), /api/admin/logs.
Auth: `Authorization: Bearer <token>`, sessions last 30 days.

## Frontend routes (pretty URLs, all served by server.js)
`/`, `/categories`, `/category/<id>`, `/topup/<id>/<slug>`,
`/support`, `/about`, `/terms`, `/privacy`, `/refund`,
`/page/delete-account-policy`, `/login`, `/register`, `/search`,
`/cart`, `/wishlist`, `/address`, `/account`, `/orders`,
`/account/addmoney`, `/account/level`, `/account/shop-orders`,
`/refer`, `/addstock` (reseller signups closed — honest page),
`/ordersbot` (Telegram-bot orders — links to t.me/crackffpanel),
`/paymentsuccess`, `/paymentfailed`, `/shop-order-success`,
`/leaderboard`, `/leaderboard/monthly`, `/notice`, `/admin`.
Withdraw routes are NOT built (live hides them: `hide_withdrow: "1"`).
Google sign-in shows an honest "শীঘ্রই আসছে" toast — it needs his
Google OAuth client. Registration is OPEN on the new store (deliberate
deviation from live `active_registration: "0"`).

## Frontend
`public/`: the live site copied 1:1 (same layout, colours, Bengali
text, categories, products) + login/register/account/add-money/orders/
notice/legal pages + admin panel, all wired to the new API.
ES5-only JavaScript (old-phone baseline), Bengali-first, mobile-first.
No copied branding: no "Developed by Team Mahal", no old leaderboard
user names — the leaderboard starts empty.

## Full-site audit (2026-12-10)
`audit/INVENTORY.md` (71 sections), `audit/ROUTES.md` (66 distinct real
routes), `audit/GAPS.md` (unobservable items). Sitemap routes the crawl
missed: `/categories`, `/support`, `/category/9,11,13`,
`/topup/69` (Kids Intelligence Book — physical, 1 pack ৳1,199),
`/topup/74` (Unipin Voucher — packs unknown, loads via
`/api/product-group/74`). Off-sitemap: `/login`, `/register`, `/search`,
`/cart`, `/wishlist`, `/address`, `/account/level`, `/refer`,
`/account/shop-orders`, `/paymentsuccess`, `/paymentfailed`,
`/shop-order-success`, `/addstock`, `/ordersbot`. Product 46 is
coins-only (9 packs, 5,000–50,000 coins) via `POST /api/orderscoin`.
Contact email on live: khelobangladeshtopup@gmail.com. Tutorial video:
https://youtu.be/JeG9JSmOmDs. Bottom nav: Home / Categories /
Wishlist / Cart / Account. Product pages: 4-step template (packs →
account info → Wallet Pay / Instant Pay + coupon → rules); guests see
"কিনতে হলে লগইন করুন".
