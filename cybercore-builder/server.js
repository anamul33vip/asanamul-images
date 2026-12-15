// CYBERCORE APK builder — compiles a single-Activity Java app into a signed APK.
// POST /build {appName, javaCode} with header x-builder-secret.
// GET /download/<id>.apk serves the built file (kept in memory dir, ephemeral).
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { execFileSync } = require("child_process");

const PORT = process.env.PORT || 3000;
const SECRET = process.env.BUILDER_SECRET || "";
const BT = process.env.BUILD_TOOLS || "/opt/android-sdk/build-tools/34.0.0";
const AJ = process.env.ANDROID_JAR || "/opt/android-sdk/platforms/android-33/android.jar";
const JAVAC = process.env.JAVAC || "javac";
const KEYTOOL = process.env.KEYTOOL || "keytool";
const OUT = path.join(__dirname, "out");
fs.mkdirSync(OUT, { recursive: true });

// Builder signing key (generated once per container; generated apps are new installs).
const KS = path.join(__dirname, "builder.keystore");
if (!fs.existsSync(KS)) {
  execFileSync(KEYTOOL, ["-genkeypair", "-keystore", KS, "-alias", "builder",
    "-keyalg", "RSA", "-keysize", "2048", "-validity", "10000",
    "-storepass", "builder123", "-keypass", "builder123",
    "-dname", "CN=CYBERCORE AI, O=AS ANAMUL, C=BD"], { stdio: "ignore" });
}

function build(appName, javaCode) {
  const id = crypto.randomBytes(6).toString("hex");
  const pkg = "com.cybercore.generated.a" + id.slice(0, 8);
  javaCode = javaCode.replace(/package\s+com\.cybercore\.generated\s*;/,
    "package " + pkg + ";");
  const dir = path.join(OUT, id);
  const srcDir = path.join(dir, "src/" + pkg.replace(/\./g, "/"));
  fs.mkdirSync(srcDir, { recursive: true });
  fs.mkdirSync(path.join(dir, "classes"), { recursive: true });
  fs.mkdirSync(path.join(dir, "dex"), { recursive: true });
  const safeName = String(appName || "My App").replace(/[<>&"]/g, "").slice(0, 40) || "My App";
  fs.writeFileSync(path.join(srcDir, "MainActivity.java"), javaCode);
  fs.writeFileSync(path.join(dir, "AndroidManifest.xml"),
    '<manifest xmlns:android="http://schemas.android.com/apk/res/android" ' +
    'package="' + pkg + '" android:versionCode="1" android:versionName="1.0">' +
    '<uses-sdk android:minSdkVersion="21" android:targetSdkVersion="33"/>' +
    '<uses-permission android:name="android.permission.INTERNET"/>' +
    '<application android:allowBackup="true" android:label="' + safeName + '" ' +
    'android:theme="@android:style/Theme.Material.Light.NoActionBar" ' +
    'android:usesCleartextTraffic="true">' +
    '<activity android:name=".MainActivity" android:exported="true">' +
    '<intent-filter><action android:name="android.intent.action.MAIN"/>' +
    '<category android:name="android.intent.category.LAUNCHER"/></intent-filter>' +
    '</activity></application></manifest>');
  const run = (cmd, args) =>
    execFileSync(cmd, args, { cwd: dir, timeout: 120000, stdio: "pipe" });
  run(path.join(BT, "aapt2"), ["link", "-o", "unsigned.apk", "-I", AJ,
    "--manifest", "AndroidManifest.xml"]);
  run(JAVAC, ["-encoding", "UTF-8", "-source", "8", "-target", "8", "-cp", AJ,
    "-d", "classes", "src/" + pkg.replace(/\./g, "/") + "/MainActivity.java"]);
  const classFiles = [];
  (function walk(d) {
    for (const f of fs.readdirSync(d)) {
      const p = path.join(d, f);
      if (fs.statSync(p).isDirectory()) walk(p);
      else if (f.endsWith(".class")) classFiles.push(path.relative(dir, p));
    }
  })(path.join(dir, "classes"));
  run(path.join(BT, "d8"), ["--lib", AJ, "--min-api", "21", "--output", "dex"]
    .concat(classFiles));
  run("zip", ["-q", "unsigned.apk", "-j", "dex/classes.dex"]);
  run(path.join(BT, "zipalign"), ["-f", "4", "unsigned.apk", "aligned.apk"]);
  const apkName = safeName.replace(/[^A-Za-z0-9_-]+/g, "_") + "_" + id + ".apk";
  run(path.join(BT, "apksigner"), ["sign", "--ks", KS, "--ks-key-alias", "builder",
    "--ks-pass", "pass:builder123", "--key-pass", "pass:builder123",
    "--out", path.join(OUT, apkName), "aligned.apk"]);
  try { fs.rmdirSync(dir, { recursive: true }); } catch (e) {}
  return apkName;
}


function runCode(type, code) {
  const blocked = /(rm\s+-rf\s+\/(\s|$)|mkfs|shutdown|reboot|:\(\)\s*\{|dd\s+if=)/;
  if (blocked.test(code)) return "এই কমান্ডটা নিরাপত্তার জন্য বন্ধ রাখা হয়েছে।";
  const dir = path.join(OUT, "runbox");
  fs.mkdirSync(dir, { recursive: true });
  const { execFileSync } = require("child_process");
  try {
    const out = type === "python"
      ? execFileSync("python3", ["-c", code],
          { cwd: dir, timeout: 15000, maxBuffer: 262144, encoding: "utf8" })
      : execFileSync("sh", ["-c", code],
          { cwd: dir, timeout: 15000, maxBuffer: 262144, encoding: "utf8" });
    return (out || "(কোনো আউটপুট নেই)").slice(0, 8000);
  } catch (e) {
    const out = String(e.stdout || "") + String(e.stderr || "");
    if (e.code === "ETIMEDOUT" || e.signal === "SIGTERM")
      return (out + "\n[সময় শেষ: ১৫ সেকেন্ড]").slice(0, 8000);
    return (out || String(e.message || e)).slice(0, 8000);
  }
}

const server = http.createServer((req, res) => {
  const send = (code, obj) => {
    res.writeHead(code, { "Content-Type": "application/json" });
    res.end(JSON.stringify(obj));
  };
  if (req.url === "/" || req.url === "/health")
    return send(200, { ok: true, service: "CYBERCORE APK Builder" });
  if (req.method === "POST" && req.url === "/build") {
    if (SECRET && req.headers["x-builder-secret"] !== SECRET)
      return send(401, { error: "unauthorized" });
    let body = "";
    req.on("data", c => { body += c; if (body.length > 512000) req.destroy(); });
    req.on("end", () => {
      try {
        const { appName, javaCode } = JSON.parse(body);
        if (!javaCode || javaCode.length > 200000)
          return send(400, { error: "javaCode missing or too large" });
        if (!/package\s+com\.cybercore\.generated\s*;/.test(javaCode))
          return send(400, { error: "package must be com.cybercore.generated" });
        const apk = build(appName, javaCode);
        send(200, { ok: true, file: apk, downloadPath: "/download/" + apk });
      } catch (e) {
        const msg = String((e.stderr || e.message || e)).slice(0, 1500);
        send(500, { error: "build failed", detail: msg });
      }
    });
    return;
  }

  if (req.method === "POST" && req.url === "/run") {
    if (SECRET && req.headers["x-builder-secret"] !== SECRET)
      return send(401, { error: "unauthorized" });
    let body = "";
    req.on("data", c => { body += c; if (body.length > 65536) req.destroy(); });
    req.on("end", () => {
      try {
        const { type, code } = JSON.parse(body);
        if (!code || code.length > 20000)
          return send(400, { error: "code missing or too large" });
        send(200, { ok: true, output: runCode(type === "shell" ? "shell" : "python", code) });
      } catch (e) { send(500, { error: "run failed" }); }
    });
    return;
  }
  if (req.method === "GET" && req.url.startsWith("/download/")) {
    const name = path.basename(decodeURIComponent(req.url.slice(10)));
    const file = path.join(OUT, name);
    if (!name.endsWith(".apk") || !fs.existsSync(file))
      return send(404, { error: "not found" });
    res.writeHead(200, {
      "Content-Type": "application/vnd.android.package-archive",
      "Content-Disposition": 'attachment; filename="' + name + '"'
    });
    return fs.createReadStream(file).pipe(res);
  }
  send(404, { error: "not found" });
});
server.listen(PORT, () => console.log("CYBERCORE builder listening on " + PORT));
