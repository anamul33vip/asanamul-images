# KBD TopUp — deploy notes

Same website, connected to a new server. Source lives under kbd-topup/ in this repo.

## Render (new Web Service)
- Root Directory: kbd-topup
- Build Command: true (no-op; Render rejects an empty build command)
- Start Command: node server.js
- Region: Singapore, Plan: Free, Auto-Deploy: ON
- Env: TOPUP_ADMIN_USER, TOPUP_ADMIN_PASS (master admin — he sets the password; never print it)
- Later, when available: TOPUP_VERIFY_URL, TOPUP_UID_CHECK_URL, TOPUP_LEVELUP_URL, TOPUP_SSLCOMMERZ_STORE_ID, TOPUP_SSLCOMMERZ_STORE_PASSWD
- Keep-alive: cron pinging <service-url>/health every 10 min
- Custom domain kbdtopup.com attaches when the Spaceship account is recovered (registrar Spaceship, Inc.; expires 2027-06-23)

## Pending: images (binary — upload via GitHub web UI)
Upload the 34 files from local public/images/ to kbd-topup/public/images/ in this repo.

## Admin handover
- Panel: <service-url>/admin.html (also /admin, /admin/, /admin/login)
- Login seeded only from TOPUP_ADMIN_USER / TOPUP_ADMIN_PASS env vars. No old admin accounts carry over.
