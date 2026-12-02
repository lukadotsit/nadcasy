// Navyše — evidencia nadčasov, Cloudflare Worker + D1
// Heslo si nastavíš pri prvom otvorení appky (uloží sa ako hash v D1). Tabuľky sa vytvoria samé.
// Voliteľne: premenná SETUP_CODE — prvé nastavenie hesla pôjde len s týmto kódom.

import { PUSH_SCHEMA, handlePushApi, runSchedule } from "./push.js";

const COOKIE = "nadcasy_s";
const SESSION_DAYS = 90;
const PBKDF2_ITER = 100000; // maximum, ktoré Workers dovolia
const MAX_FAILS = 10, LOCK_MIN = 15;

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS entries (
    date TEXT PRIMARY KEY, start TEXT, end TEXT,
    break_min INTEGER NOT NULL DEFAULT 0, norm_min INTEGER NOT NULL DEFAULT 480,
    comp_min INTEGER NOT NULL DEFAULT 0, note TEXT,
    updated_at TEXT NOT NULL DEFAULT (datetime('now')))`,
  `CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    scope TEXT NOT NULL CHECK (scope IN ('day','week')), -- denná / týždenná úloha
    period TEXT NOT NULL,                                -- deň (YYYY-MM-DD) alebo pondelok týždňa
    title TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')))`,
];
let schemaReady = false;
async function ensureSchema(env) {
  if (schemaReady) return;
  await env.DB.batch([...SCHEMA, ...PUSH_SCHEMA].map((s) => env.DB.prepare(s)));
  schemaReady = true;
}
const getSetting = async (env, k) =>
  (await env.DB.prepare("SELECT value FROM settings WHERE key = ?").bind(k).first("value")) ?? null;
const setSetting = (env, k, v) =>
  env.DB.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(k, String(v)).run();

const HTML_HEADERS = { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" };

export default {
  // každú hodinu: ranné zhrnutie a popoludňajšia pripomienka úloh
  async scheduled(event, env, ctx) {
    await ensureSchema(env);
    if (!(await getSetting(env, "pw_hash"))) return;
    ctx.waitUntil(runSchedule(env));
  },

  async fetch(req, env) {
    const url = new URL(req.url);
    const path = url.pathname;
    await ensureSchema(env);
    const pwHash = await getSetting(env, "pw_hash");

    if (!pwHash) {
      if (path === "/api/setup" && req.method === "POST") return setup(req, env);
      if (path.startsWith("/api/")) return json({ error: "setup required" }, 401);
      return new Response(SETUP_HTML(!!env.SETUP_CODE), { headers: HTML_HEADERS });
    }

    if (path === "/api/login" && req.method === "POST") return login(req, env, pwHash);
    if (path === "/api/logout" && req.method === "POST") {
      return json({ ok: true }, 200, { "Set-Cookie": `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict` });
    }

    const authed = await isAuthed(req, env);
    if (path.startsWith("/api/")) {
      if (!authed) return json({ error: "unauthorized" }, 401);
      return api(req, env, path);
    }
    return new Response(authed ? APP_HTML(env) : LOGIN_HTML, { headers: HTML_HEADERS });
  },
};

// ---------- API ----------

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

async function api(req, env, path) {
  if (path.startsWith("/api/push/")) {
    const r = await handlePushApi(env, req, path, json);
    if (r) return r;
  }
  if (path === "/api/entries" && req.method === "GET") {
    const { results } = await env.DB.prepare(
      "SELECT date, start, end, break_min, norm_min, comp_min, note FROM entries ORDER BY date"
    ).all();
    return json(results);
  }

  const m = path.match(/^\/api\/entries\/(\d{4}-\d{2}-\d{2})$/);
  if (m) {
    const date = m[1];
    if (req.method === "DELETE") {
      await env.DB.prepare("DELETE FROM entries WHERE date = ?").bind(date).run();
      return json({ ok: true });
    }
    if (req.method === "PUT") {
      let b;
      try { b = await req.json(); } catch { return json({ error: "Neplatné dáta" }, 400); }
      const start = b.start || null;
      const end = b.end || null;
      if ((start && !TIME_RE.test(start)) || (end && !TIME_RE.test(end))) return json({ error: "Neplatný čas" }, 400);
      if (!!start !== !!end) return json({ error: "Zadaj príchod aj odchod" }, 400);
      const int = (v, max) => {
        const n = Math.round(Number(v) || 0);
        return Math.min(Math.max(n, 0), max);
      };
      const row = [
        date, start, end,
        int(b.break_min, 1440), int(b.norm_min, 1440), int(b.comp_min, 1440),
        (b.note || "").toString().slice(0, 500) || null,
      ];
      await env.DB.prepare(
        `INSERT INTO entries (date, start, end, break_min, norm_min, comp_min, note, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))
         ON CONFLICT(date) DO UPDATE SET start=excluded.start, end=excluded.end, break_min=excluded.break_min,
           norm_min=excluded.norm_min, comp_min=excluded.comp_min, note=excluded.note, updated_at=excluded.updated_at`
      ).bind(...row).run();
      return json({ ok: true });
    }
  }
  if (path === "/api/tasks" && req.method === "GET") {
    const { results } = await env.DB.prepare("SELECT id, scope, period, title, done FROM tasks ORDER BY period, id").all();
    return json(results);
  }
  if (path === "/api/tasks" && req.method === "POST") {
    let b;
    try { b = await req.json(); } catch { return json({ error: "Neplatné dáta" }, 400); }
    const title = String(b.title || "").trim().slice(0, 300);
    if (!title || !["day", "week"].includes(b.scope) || !DATE_RE.test(b.period || "")) return json({ error: "Neplatná úloha" }, 400);
    const r = await env.DB.prepare("INSERT INTO tasks (scope, period, title) VALUES (?, ?, ?) RETURNING id")
      .bind(b.scope, b.period, title).first();
    return json({ id: r.id, scope: b.scope, period: b.period, title, done: 0 });
  }
  const t = path.match(/^\/api\/tasks\/(\d+)$/);
  if (t) {
    const id = Number(t[1]);
    if (req.method === "DELETE") {
      await env.DB.prepare("DELETE FROM tasks WHERE id = ?").bind(id).run();
      return json({ ok: true });
    }
    if (req.method === "PATCH") {
      let b;
      try { b = await req.json(); } catch { return json({ error: "Neplatné dáta" }, 400); }
      if (b.period !== undefined && !DATE_RE.test(b.period)) return json({ error: "Neplatný dátum" }, 400);
      await env.DB.prepare("UPDATE tasks SET done = COALESCE(?, done), period = COALESCE(?, period) WHERE id = ?")
        .bind(b.done === undefined ? null : (b.done ? 1 : 0), b.period ?? null, id).run();
      return json({ ok: true });
    }
  }
  return json({ error: "not found" }, 404);
}

// ---------- Auth ----------

const enc = new TextEncoder();
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const unhex = (s) => new Uint8Array(s.match(/../g).map((h) => parseInt(h, 16)));

async function pbkdf2(password, salt) {
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  return hex(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: PBKDF2_ITER }, key, 256));
}

async function setup(req, env) {
  let b = {};
  try { b = await req.json(); } catch {}
  if (env.SETUP_CODE && b.code !== env.SETUP_CODE) return json({ error: "Nesprávny kód na nastavenie." }, 403);
  const pw = String(b.password || "");
  if (pw.length < 8) return json({ error: "Heslo musí mať aspoň 8 znakov." }, 400);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const stored = `${hex(salt)}:${await pbkdf2(pw, salt)}`;
  // nastaví heslo len ak ešte nie je nastavené (ochrana pred súbežným nastavením)
  const r = await env.DB.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('pw_hash', ?)").bind(stored).run();
  if (!r.meta.changes) return json({ error: "Heslo už je nastavené." }, 409);
  await setSetting(env, "session_key", hex(crypto.getRandomValues(new Uint8Array(32))));
  return issueSession(env);
}

async function login(req, env, pwHash) {
  const lockedUntil = Number(await getSetting(env, "locked_until")) || 0;
  if (lockedUntil > Date.now()) {
    return json({ error: `Príliš veľa pokusov, skús znova o ${Math.ceil((lockedUntil - Date.now()) / 60000)} min.` }, 429);
  }
  let pw = "";
  try { pw = String((await req.json()).password || ""); } catch {}
  const [saltHex, hash] = pwHash.split(":");
  if (!(await safeEqual(await pbkdf2(pw, unhex(saltHex)), hash))) {
    const fails = (Number(await getSetting(env, "fails")) || 0) + 1;
    if (fails >= MAX_FAILS) {
      await setSetting(env, "locked_until", Date.now() + LOCK_MIN * 60000);
      await setSetting(env, "fails", 0);
    } else await setSetting(env, "fails", fails);
    return json({ error: "Nesprávne heslo" }, 401);
  }
  await setSetting(env, "fails", 0);
  return issueSession(env);
}

async function issueSession(env) {
  const exp = Date.now() + SESSION_DAYS * 864e5;
  const token = `${exp}.${await sign(String(exp), env)}`;
  return json({ ok: true }, 200, {
    "Set-Cookie": `${COOKIE}=${token}; Path=/; Max-Age=${SESSION_DAYS * 86400}; HttpOnly; Secure; SameSite=Strict`,
  });
}

async function isAuthed(req, env) {
  const c = req.headers.get("Cookie") || "";
  const m = c.match(new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`));
  if (!m) return false;
  const [exp, sig] = m[1].split(".");
  if (!exp || !sig || Number(exp) < Date.now()) return false;
  return safeEqual(sig, await sign(exp, env));
}

async function sign(data, env) {
  const secret = await getSetting(env, "session_key");
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, enc.encode(data)));
}

async function safeEqual(a, b) {
  const [ha, hb] = await Promise.all([crypto.subtle.digest("SHA-256", enc.encode(a)), crypto.subtle.digest("SHA-256", enc.encode(b))]);
  const x = new Uint8Array(ha), y = new Uint8Array(hb);
  let d = 0;
  for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i];
  return d === 0;
}

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers },
  });
}

// ---------- HTML ----------

const BASE_CSS = `
:root{--navy:#14213d;--navy2:#1d2d50;--navy3:#2a3d66;--orange:#fca311;--bg:#f4f5f8;--card:#fff;--text:#14213d;--muted:#6b7590;--line:#e6e9f0;--accent:#14213d;--pos:#d9860b;--neg:#c2410c;--weekend:#f7f8fa;--today:#fff6e6}
@media (prefers-color-scheme:dark){:root{--bg:#0d1628;--card:#16233f;--text:#eef1f7;--muted:#8d9bb8;--line:#22304f;--accent:#fca311;--pos:#fca311;--neg:#ff8a6b;--weekend:#121e37;--today:#1d2c4d}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:15px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
button,input,textarea{font:inherit;color:inherit}
button{cursor:pointer;border:1px solid var(--line);background:var(--card);border-radius:8px;padding:8px 14px}
button.primary{background:var(--orange);border-color:var(--orange);color:var(--navy);font-weight:600}
body.auth{background:var(--navy)}body.auth .card{border-color:var(--navy3);box-shadow:0 20px 50px -20px #000a}
button.danger{color:var(--neg)}
input,textarea{width:100%;padding:8px 10px;border:1px solid var(--line);border-radius:8px;background:var(--bg)}
.brand{display:flex;align-items:center;gap:10px;margin-bottom:14px}.brand h1{margin:0!important;font-size:20px;line-height:1.2}.logo{width:36px;height:36px;border-radius:9px;flex:none}.tag{font-size:12px;color:var(--muted)}
label{display:block;font-size:13px;color:var(--muted);margin-bottom:4px}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px}
`;

const LOGIN_HTML = `<!doctype html><html lang="sk"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Navyše</title>
<link rel="icon" href="/icon.svg" type="image/svg+xml"><link rel="apple-touch-icon" href="/apple-touch-icon.png">
<link rel="manifest" href="/manifest.webmanifest"><meta name="theme-color" content="#14213d">
<meta name="apple-mobile-web-app-title" content="Navyše"><meta name="apple-mobile-web-app-capable" content="yes">
<style>${BASE_CSS}
.box{max-width:340px;margin:18vh auto 0;padding:28px}
h1{font-size:20px;margin:0 0 16px}.err{color:var(--neg);font-size:14px;min-height:20px;margin-top:8px}
</style></head><body class="auth">
<form class="card box" id="f"><div class="brand"><img src="/icon.svg" alt="" class="logo"><h1>Navyše</h1></div>
<label for="pw">Heslo</label><input id="pw" type="password" autocomplete="current-password" autofocus>
<div class="err" id="err"></div><button class="primary" style="width:100%">Prihlásiť</button></form>
<script>
f.onsubmit=async e=>{e.preventDefault();err.textContent="";
const r=await fetch("/api/login",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({password:pw.value})});
if(r.ok)location.reload();else err.textContent=(await r.json().catch(()=>({}))).error||"Nesprávne heslo";};
</script></body></html>`;

const SETUP_HTML = (needCode) => `<!doctype html><html lang="sk"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Navyše</title>
<link rel="icon" href="/icon.svg" type="image/svg+xml"><link rel="apple-touch-icon" href="/apple-touch-icon.png">
<link rel="manifest" href="/manifest.webmanifest"><meta name="theme-color" content="#14213d">
<meta name="apple-mobile-web-app-title" content="Navyše"><meta name="apple-mobile-web-app-capable" content="yes">
<style>${BASE_CSS}
.box{max-width:360px;margin:14vh auto 0;padding:28px}
h1{font-size:20px;margin:0 0 6px}p{color:var(--muted);font-size:14px;margin:0 0 16px}
.f{margin-bottom:12px}.err{color:var(--neg);font-size:14px;min-height:20px;margin-bottom:8px}
</style></head><body class="auth">
<form class="card box" id="f"><div class="brand"><img src="/icon.svg" alt="" class="logo"><h1>Navyše</h1></div><p>Prvé spustenie — nastav si heslo do appky (aspoň 8 znakov).</p>
${needCode ? '<div class="f"><label for="code">Kód na nastavenie</label><input id="code" autocomplete="off"></div>' : ""}
<div class="f"><label for="pw">Heslo</label><input id="pw" type="password" autocomplete="new-password" autofocus></div>
<div class="f"><label for="pw2">Heslo znova</label><input id="pw2" type="password" autocomplete="new-password"></div>
<div class="err" id="err"></div><button class="primary" style="width:100%">Nastaviť heslo</button></form>
<script>
f.onsubmit=async e=>{e.preventDefault();err.textContent="";
if(pw.value!==pw2.value)return err.textContent="Heslá sa nezhodujú";
const code=document.getElementById("code");
const r=await fetch("/api/setup",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({password:pw.value,code:code?code.value:undefined})});
if(r.ok)location.reload();else err.textContent=(await r.json().catch(()=>({}))).error||"Chyba";};
</script></body></html>`;

const APP_HTML = (env) => `<!doctype html><html lang="sk"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Navyše</title>
<link rel="icon" href="/icon.svg" type="image/svg+xml"><link rel="apple-touch-icon" href="/apple-touch-icon.png">
<link rel="manifest" href="/manifest.webmanifest"><meta name="theme-color" content="#14213d">
<meta name="apple-mobile-web-app-title" content="Navyše"><meta name="apple-mobile-web-app-capable" content="yes">
<style>${BASE_CSS}
.wrap{max-width:860px;margin:0 auto;padding:20px 16px 60px}
header{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:16px}header .brand{margin:0}
h1{font-size:20px;margin:0}
.stats{display:grid;grid-template-columns:repeat(4,1fr);gap:10px;margin-bottom:16px}
.stat{padding:12px 14px}.stat .k{font-size:12px;color:var(--muted)}.stat .v{font-size:22px;font-weight:600;font-variant-numeric:tabular-nums}
.nav{display:flex;align-items:center;justify-content:space-between;padding:10px 12px;border-bottom:1px solid var(--line)}
.nav b{font-size:16px;text-transform:capitalize}
table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}
th,td{padding:8px 10px;text-align:left;border-bottom:1px solid var(--line);white-space:nowrap}
th{font-size:12px;color:var(--muted);font-weight:500}
td.num,th.num{text-align:right}
tr.day{cursor:pointer}tr.day:hover td{background:var(--today)}
tr.we td{background:var(--weekend);color:var(--muted)}
tr.today td:first-child{box-shadow:inset 3px 0 0 var(--accent)}
td.note{white-space:normal;color:var(--muted);font-size:13px;max-width:220px}
.pos{color:var(--pos)}.neg{color:var(--neg)}
dialog{border:1px solid var(--line);border-radius:12px;background:var(--card);color:var(--text);padding:20px;width:min(420px,calc(100vw - 32px))}
dialog::backdrop{background:#0006}
dialog h2{font-size:17px;margin:0 0 14px;text-transform:capitalize}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-bottom:12px}
.calc{font-size:14px;color:var(--muted);margin:4px 0 14px}
.actions{display:flex;gap:8px;justify-content:space-between}
.hide-sm{}
header button{white-space:nowrap}header #bell{position:relative}header #bell .dot{position:absolute;top:6px;right:7px;width:8px;height:8px;border-radius:50%;background:var(--orange);box-shadow:0 0 0 2px var(--navy)}
#pdlg h2{text-transform:none}button:disabled{opacity:.45;cursor:default}
#pdlg p{margin:0 0 12px;font-size:14px;color:var(--muted)}#pdlg .state{color:var(--text);font-weight:600}#pdlg .hint{background:var(--today);color:var(--text);border-radius:8px;padding:10px 12px;font-size:14px}
#pdlg select{width:100%;padding:8px 10px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--text);font:inherit}
#pdlg .chk{display:flex;align-items:center;gap:8px;font-size:14px;color:var(--text);margin:0 0 14px}#pdlg .chk input{width:18px;height:18px;margin:0;accent-color:var(--orange)}
#pdlg .actions{flex-wrap:wrap}header .sm{display:none}header button.icon{display:grid;place-items:center;padding:0;width:40px}header button.icon.spin svg{animation:spin .7s linear infinite}@keyframes spin{to{transform:rotate(360deg)}}
.band{background:var(--navy);box-shadow:0 0 0 100vmax var(--navy);clip-path:inset(-100vmax -100vmax 0 -100vmax);padding-bottom:44px;margin-bottom:-28px}
.wrap{padding-top:20px}
header h1{color:#fff}header .tag{color:#9fb0d0}header .logo{box-shadow:0 0 0 1.5px #3a4d78}
header button{background:transparent;color:#fff;border-color:#33456b}header button:hover{border-color:#5a6f9c}
.band .stats{margin-bottom:0}
.stat{background:var(--navy2);border-color:var(--navy3);color:#fff}.stat .k{color:#9fb0d0}.stat .v{color:#fff}.stat .v.pos{color:var(--orange)}.stat .v.neg{color:#ff9b7a}
.stats .stat:first-child{background:var(--orange);border-color:var(--orange)}.stats .stat:first-child .k{color:#5a3a00}.stats .stat:first-child .v,.stats .stat:first-child .v.pos,.stats .stat:first-child .v.neg{color:var(--navy)}
.band+.card{position:relative;box-shadow:0 10px 30px -18px #14213d55}
tr.today td:first-child{box-shadow:inset 3px 0 0 var(--orange)}
tr.week td{background:var(--today);border-top:2px solid var(--orange);border-bottom:0;padding:9px 10px;font-size:13px}
tr.wgap td{height:22px;padding:0;background:var(--bg);border-bottom:1px solid var(--line)}
tr.week td>div{display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap}
tr.week .wl{font-weight:600}tr.week small{font-weight:400;color:var(--muted);margin-left:4px}
tr.week .ws{display:flex;gap:14px;color:var(--muted)}tr.week .ws b{color:var(--text);font-weight:600}tr.week .ws b.pos{color:var(--pos)}tr.week .ws b.neg{color:var(--neg)}
#tasks{margin-bottom:16px;padding:0}
#tasks .th{display:flex;align-items:center;justify-content:space-between;padding:10px 12px;border-bottom:1px solid var(--line)}
#tasks .th b{font-size:16px}#tasks .th button{padding:6px 12px}
.tcols{display:grid;grid-template-columns:1fr 1fr}
.tcol{padding:12px 14px 14px}.tcol+.tcol{border-left:1px solid var(--line)}
.tcol h3{font-size:12px;text-transform:uppercase;letter-spacing:.06em;color:var(--muted);margin:0 0 8px;font-weight:600;display:flex;justify-content:space-between}
.tcol h3 span{text-transform:none;letter-spacing:0;font-weight:400}
.tl{list-style:none;margin:0 0 8px;padding:0}
.tl li{display:flex;align-items:center;gap:9px;padding:6px 0;border-bottom:1px dashed var(--line)}
.tl li:last-child{border-bottom:0}
.tl input[type=checkbox]{width:18px;height:18px;margin:0;flex:none;accent-color:var(--orange);cursor:pointer}
.tl .tt{flex:1;word-break:break-word}.tl li.done .tt{text-decoration:line-through;color:var(--muted)}
.tl .from{display:block;font-size:12px;color:var(--neg);margin-top:1px}
.overdue{margin:12px 14px 0;border:1.5px solid var(--neg);border-radius:10px;padding:10px 12px 4px;background:color-mix(in srgb,var(--neg) 7%,var(--card))}
.overdue h3{margin:0 0 4px;font-size:13px;font-weight:700;color:var(--neg);text-transform:uppercase;letter-spacing:.05em}
.overdue h3 span{display:inline-grid;place-items:center;min-width:22px;height:20px;padding:0 6px;border-radius:10px;background:var(--neg);color:#fff;font-size:12px;letter-spacing:0;margin-left:4px}
.overdue .tl li{border-bottom-color:color-mix(in srgb,var(--neg) 25%,transparent)}
.tl .move{flex:none;font-size:12px;padding:4px 9px;border-radius:7px;white-space:nowrap}
.tl .del{border:0;background:none;color:var(--muted);padding:0;width:32px;height:28px;margin:-4px -6px -4px 0;font-size:20px;line-height:1;opacity:.5;flex:none;touch-action:manipulation}.tl li:hover .del{opacity:1}
.tl .empty{color:var(--muted);font-size:13px;border:0}
.tadd{display:flex;gap:8px}.tadd input{padding:7px 10px;font-size:14px;flex:1;min-width:0}.tadd button{flex:none;width:40px;padding:0;font-size:22px;line-height:1}
@media (max-width:640px){header .tag{display:none}.tcols{grid-template-columns:1fr}.tcol+.tcol{border-left:0;border-top:1px solid var(--line)}.tl .del{opacity:1;width:40px;height:36px}.tadd input{font-size:16px;padding:9px 12px}.tadd button{width:46px}.tl input[type=checkbox]{width:22px;height:22px}header button{padding:7px 10px;font-size:14px}header button.icon{width:36px;padding:0}header .actions{gap:6px!important}.stats{grid-template-columns:1fr 1fr}.hide-sm{display:none}th,td{padding:8px 6px}}
</style></head><body><div class="wrap">
<div class="band"><header><div class="brand"><img src="/icon.svg" alt="" class="logo"><div><h1>Navyše</h1><div class="tag">evidencia nadčasov</div></div></div><div class="actions" style="display:flex;gap:8px"><button id="bell" class="icon" aria-label="Upozornenia" title="Upozornenia"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/></svg><i class="dot" hidden></i></button><button id="refresh" class="icon" aria-label="Obnoviť" title="Obnoviť"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/></svg></button><button id="logout" aria-label="Odhlásiť" title="Odhlásiť"><span class="lg">Odhlásiť</span><svg class="sm" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 4h3a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3"/><path d="M10 17l5-5-5-5"/><path d="M15 12H4"/></svg></button></div></header>
<div class="stats">
 <div class="card stat"><div class="k">Zostatok celkom</div><div class="v" id="sBal">–</div></div>
 <div class="card stat"><div class="k">Nadčasy v mesiaci</div><div class="v" id="sOt">–</div></div>
 <div class="card stat"><div class="k">Čerpanie v mesiaci</div><div class="v" id="sComp">–</div></div>
 <div class="card stat"><div class="k">Odpracované v mesiaci</div><div class="v" id="sWork">–</div></div>
</div></div>
<div class="card" id="tasks">
 <div class="th"><button id="tPrev" aria-label="Predchádzajúci deň">‹</button><b id="tDay"></b><button id="tNext" aria-label="Ďalší deň">›</button></div>
 <div class="overdue" id="overdue" hidden><h3>⚠ Nesplnené úlohy <span id="odCount"></span></h3><ul class="tl" id="tlOver"></ul></div>
 <div class="tcols">
  <div class="tcol"><h3>Úlohy na deň</h3><ul class="tl" id="tlDay"></ul><form class="tadd" data-scope="day"><input placeholder="Pridať úlohu na deň…" maxlength="300" enterkeyhint="done" autocomplete="off"><button class="primary" type="submit" aria-label="Pridať úlohu">+</button></form></div>
  <div class="tcol"><h3>Úlohy na týždeň <span id="tWeek"></span></h3><ul class="tl" id="tlWeek"></ul><form class="tadd" data-scope="week"><input placeholder="Pridať úlohu na týždeň…" maxlength="300" enterkeyhint="done" autocomplete="off"><button class="primary" type="submit" aria-label="Pridať úlohu">+</button></form></div>
 </div>
</div>
<div class="card">
 <div class="nav"><button id="prev">‹</button><b id="month"></b><button id="next">›</button></div>
 <table><thead><tr><th>Deň</th><th>Príchod</th><th>Odchod</th><th class="num hide-sm">Prest.</th><th class="num hide-sm">Odprac.</th><th class="num">Nadčas</th><th class="num">Čerp.</th><th class="hide-sm">Poznámka</th></tr></thead>
 <tbody id="rows"></tbody></table>
</div></div>

<dialog id="dlg"><form id="form" method="dialog">
 <h2 id="dTitle"></h2>
 <div class="grid">
  <div><label>Príchod</label><input type="time" id="fStart"></div>
  <div><label>Odchod</label><input type="time" id="fEnd"></div>
  <div><label>Prestávka (min)</label><input type="number" min="0" step="5" id="fBreak"></div>
  <div><label>Norma dňa (h)</label><input type="number" min="0" step="0.25" id="fNorm"></div>
  <div style="grid-column:1/-1"><label>Čerpanie nadčasov / náhradné voľno (h)</label><input type="number" min="0" step="0.25" id="fComp"></div>
  <div style="grid-column:1/-1"><label>Poznámka</label><textarea id="fNote" rows="2"></textarea></div>
 </div>
 <div class="calc" id="fCalc"></div>
 <div class="actions"><button type="button" class="danger" id="fDel">Zmazať</button>
  <div style="display:flex;gap:8px"><button type="button" id="fCancel">Zrušiť</button><button class="primary" id="fSave">Uložiť</button></div></div>
</form></dialog>

<dialog id="pdlg"><form method="dialog" id="pform">
 <h2>Upozornenia na úlohy</h2>
 <p id="pState" class="state"></p>
 <p id="pHint" class="hint" hidden></p>
 <div id="pPrefs">
  <div class="grid">
   <div><label for="pHour">Ranné zhrnutie</label><select id="pHour"></select></div>
   <div><label for="pPm">Nedokončené úlohy</label><select id="pPm"></select></div>
  </div>
  <label class="chk"><input type="checkbox" id="pWork" checked> Len v pracovné dni (po – pi)</label>
 </div>
 <p>Ráno príde, čo máš dnes, nesplnené úlohy a úlohy na týždeň. Popoludní pripomenutie dnešných úloh, ktoré ešte nie sú odškrtnuté. Nastavenie platí pre toto zariadenie.</p>
 <div class="actions">
  <div style="display:flex;gap:8px"><button type="button" id="pOff" class="danger">Vypnúť</button><button type="button" id="pTest">Skúšobné</button></div>
  <div style="display:flex;gap:8px"><button type="button" id="pClose">Zavrieť</button><button type="button" class="primary" id="pOn">Zapnúť</button></div>
 </div>
</form></dialog>

<script>
const DEFAULT_NORM=${Number(env.DEFAULT_NORM_MIN) || 480};
const DEFAULT_BREAK=${Number(env.DEFAULT_BREAK_MIN) || 0};
const DEFAULT_START=${JSON.stringify(/^\d\d:\d\d$/.test(env.DEFAULT_START || "") ? env.DEFAULT_START : "")};
const DEFAULT_END=${JSON.stringify(/^\d\d:\d\d$/.test(env.DEFAULT_END || "") ? env.DEFAULT_END : "")};
let entries={}, cur=new Date(); cur.setDate(1);
const $=id=>document.getElementById(id);
const pad=n=>String(n).padStart(2,"0");
const iso=d=>d.getFullYear()+"-"+pad(d.getMonth()+1)+"-"+pad(d.getDate());
const toMin=t=>{const[h,m]=t.split(":").map(Number);return h*60+m};
const fmt=(m,sign)=>{if(m==null)return"";const s=m<0?"−":(sign&&m>0?"+":"");m=Math.abs(m);return s+Math.floor(m/60)+":"+pad(m%60)};
const cls=m=>m>0?"pos":m<0?"neg":"";

// Slovenské sviatky (dni pracovného pokoja)
function easter(y){const a=y%19,b=Math.floor(y/100),c=y%100,d=Math.floor(b/4),e=b%4,f=Math.floor((b+8)/25),g=Math.floor((b-f+1)/3),h=(19*a+b-d-g+15)%30,i=Math.floor(c/4),k=c%4,l=(32+2*e+2*i-h-k)%7,m=Math.floor((a+11*h+22*l)/451),mo=Math.floor((h+l-7*m+114)/31),da=((h+l-7*m+114)%31)+1;return new Date(y,mo-1,da)}
const hcache={};
function holidays(y){if(hcache[y])return hcache[y];
 // Pozn.: 1.9. (od 2025) a 15.9. + 17.11. (od 2026) nie sú dňami pracovného pokoja — norma dňa sa dá vždy prepísať ručne.
 const s=new Set(["01-01","01-06","05-01","05-08","07-05","08-29","11-01","12-24","12-25","12-26"].map(x=>y+"-"+x));
 if(y<2025)s.add(y+"-09-01");
 if(y<2026){s.add(y+"-09-15");s.add(y+"-11-17")}
 const e=easter(y);for(const off of[-2,1]){const d=new Date(e);d.setDate(d.getDate()+off);s.add(iso(d))}
 return hcache[y]=s}
const isOff=d=>d.getDay()===0||d.getDay()===6||holidays(d.getFullYear()).has(iso(d));
const defNorm=d=>isOff(d)?0:DEFAULT_NORM;

function calc(e){
 if(!e)return{worked:null,ot:0,comp:0};
 let worked=null,ot=0;
 if(e.start&&e.end){let w=toMin(e.end)-toMin(e.start);if(w<0)w+=1440;worked=Math.max(0,w-(e.break_min||0));ot=worked-(e.norm_min||0)}
 return{worked,ot,comp:e.comp_min||0}}

async function load(){const r=await fetch("/api/entries");if(r.status===401)return location.reload();
 entries={};for(const e of await r.json())entries[e.date]=e;render()}

function render(){
 const y=cur.getFullYear(),m=cur.getMonth(),today=iso(new Date());
 $("month").textContent=cur.toLocaleDateString("sk-SK",{month:"long",year:"numeric"});
 let bal=0;for(const e of Object.values(entries)){const c=calc(e);bal+=c.ot-c.comp}
 let ot=0,comp=0,work=0,html="";
 const days=new Date(y,m+1,0).getDate();
 for(let i=1;i<=days;i++){
  const d=new Date(y,m,i),k=iso(d),e=entries[k],c=calc(e);
  ot+=c.ot;comp+=c.comp;work+=c.worked||0;
  const wd=d.toLocaleDateString("sk-SK",{weekday:"short"});
  html+='<tr class="day'+(isOff(d)?" we":"")+(k===today?" today":"")+'" data-d="'+k+'">'+
   "<td>"+i+". "+wd+"</td><td>"+(e?.start||"")+"</td><td>"+(e?.end||"")+"</td>"+
   '<td class="num hide-sm">'+(e?.start?e.break_min:"")+"</td>"+
   '<td class="num hide-sm">'+fmt(c.worked)+"</td>"+
   '<td class="num '+cls(c.ot)+'">'+(e?.start?fmt(c.ot,true):"")+"</td>"+
   '<td class="num">'+(c.comp?fmt(c.comp):"")+"</td>"+
   '<td class="note hide-sm"></td></tr>';
  if(d.getDay()===0||i===days){html+=weekRow(d);if(i<days)html+='<tr class="wgap"><td colspan="8"></td></tr>'}
 }
 $("rows").innerHTML=html;
 // poznámky cez textContent (bez HTML injekcie)
 for(const tr of $("rows").children){const e=entries[tr.dataset.d];if(e?.note)tr.querySelector(".note").textContent=e.note}
 $("sBal").textContent=fmt(bal,true);$("sBal").className="v "+cls(bal);
 $("sOt").textContent=fmt(ot,true);$("sOt").className="v "+cls(ot);
 $("sComp").textContent=fmt(comp);$("sWork").textContent=fmt(work);
}

// týždenný súčet (pondelok–nedeľa, aj cez hranicu mesiaca)
function isoWeek(d){const t=new Date(d.getFullYear(),d.getMonth(),d.getDate()+3-((d.getDay()+6)%7));const y=new Date(t.getFullYear(),0,4);return 1+Math.round(((t-y)/864e5-3+((y.getDay()+6)%7))/7)}
function weekRow(d){
 const mon=new Date(d);mon.setDate(d.getDate()-((d.getDay()+6)%7));
 let w=0,o=0,c=0,any=false;
 for(let j=0;j<7;j++){const x=new Date(mon);x.setDate(mon.getDate()+j);const e=entries[iso(x)];if(!e)continue;any=true;const r=calc(e);w+=r.worked||0;o+=r.ot;c+=r.comp}
 const sun=new Date(mon);sun.setDate(mon.getDate()+6);
 const dm=x=>x.getDate()+". "+(x.getMonth()+1)+".";
 return '<tr class="week"><td colspan="8"><div><span class="wl">Súčet týždňa '+isoWeek(mon)+' <small>'+dm(mon)+' – '+dm(sun)+'</small></span>'+
  (any?'<span class="ws"><span>Odprac. <b>'+fmt(w)+'</b></span><span>Nadčas <b class="'+cls(o)+'">'+fmt(o,true)+'</b></span>'+(c?'<span>Čerp. <b>'+fmt(c)+'</b></span>':'')+'</span>':'<span class="ws">bez záznamov</span>')+
  '</div></td></tr>';
}

let editing=null;
function open(k){
 editing=k;const d=new Date(k+"T00:00"),e=entries[k];
 $("dTitle").textContent=d.toLocaleDateString("sk-SK",{weekday:"long",day:"numeric",month:"long",year:"numeric"});
 // nový pracovný deň: predvyplní bežnú pracovnú dobu (nadčas 0:00), stačí upraviť odchod
 const pre=!e&&!isOff(d);
 $("fStart").value=e?(e.start||""):(pre?DEFAULT_START:"");$("fEnd").value=e?(e.end||""):(pre?DEFAULT_END:"");
 $("fBreak").value=e?e.break_min:(isOff(d)?0:DEFAULT_BREAK);
 $("fNorm").value=((e?e.norm_min:defNorm(d))/60);
 $("fComp").value=e?.comp_min?e.comp_min/60:"";
 $("fNote").value=e?.note||"";$("fDel").style.visibility=e?"visible":"hidden";
 updCalc();$("dlg").showModal();if(!e)$(pre&&DEFAULT_END?"fEnd":"fStart").focus();
}
function formData(){return{start:$("fStart").value,end:$("fEnd").value,break_min:+$("fBreak").value||0,
 norm_min:Math.round((+$("fNorm").value||0)*60),comp_min:Math.round((+$("fComp").value||0)*60),note:$("fNote").value.trim()}}
function updCalc(){const f=formData(),c=calc(f);
 $("fCalc").innerHTML=c.worked==null?"Zadaj príchod a odchod.":'Odpracované <b>'+fmt(c.worked)+'</b> · nadčas <b class="'+cls(c.ot)+'">'+fmt(c.ot,true)+"</b>"}
["fStart","fEnd","fBreak","fNorm"].forEach(id=>$(id).addEventListener("input",updCalc));

$("rows").onclick=e=>{const tr=e.target.closest("tr.day");if(tr)open(tr.dataset.d)};
$("form").onsubmit=async e=>{e.preventDefault();const f=formData();
 if(!!f.start!==!!f.end)return alert("Zadaj príchod aj odchod (alebo ani jedno).");
 const r=await fetch("/api/entries/"+editing,{method:"PUT",headers:{"Content-Type":"application/json"},body:JSON.stringify(f)});
 if(!r.ok)return alert((await r.json().catch(()=>({}))).error||"Chyba pri ukladaní");
 entries[editing]={date:editing,...f};$("dlg").close();render()};
$("fDel").onclick=async()=>{if(!confirm("Zmazať záznam?"))return;
 await fetch("/api/entries/"+editing,{method:"DELETE"});delete entries[editing];$("dlg").close();render()};
$("fCancel").onclick=()=>$("dlg").close();
$("prev").onclick=()=>{cur.setMonth(cur.getMonth()-1);render()};
$("next").onclick=()=>{cur.setMonth(cur.getMonth()+1);render()};
$("refresh").onclick=()=>{$("refresh").classList.add("spin");location.reload()};
$("logout").onclick=async()=>{await fetch("/api/logout",{method:"POST"});location.reload()};
// ---------- Úlohy ----------
let tasks=[], tDate=new Date(); tDate.setHours(0,0,0,0);
const monday=d=>{const m=new Date(d);m.setDate(d.getDate()-((d.getDay()+6)%7));return m};
async function loadTasks(){const r=await fetch("/api/tasks");if(r.ok){tasks=await r.json();renderTasks()}}
function renderTasks(){
 const today=new Date();today.setHours(0,0,0,0);
 const dKey=iso(tDate), wKey=iso(monday(tDate)), isToday=dKey===iso(today), isThisWeek=wKey===iso(monday(today));
 const lbl=tDate.toLocaleDateString("sk-SK",{weekday:"long",day:"numeric",month:"numeric"});
 $("tDay").textContent=(isToday?"Dnes, ":"")+lbl;
 const sun=new Date(monday(tDate));sun.setDate(sun.getDate()+6);
 $("tWeek").textContent="týždeň "+isoWeek(tDate)+" · "+monday(tDate).getDate()+". "+(monday(tDate).getMonth()+1)+". – "+sun.getDate()+". "+(sun.getMonth()+1)+".";
 const pick=(scope,key)=>tasks.filter(t=>t.scope===scope&&t.period===key)
   .sort((a,b)=>a.done-b.done||a.id-b.id);
 fillList($("tlDay"),pick("day",dKey));
 fillList($("tlWeek"),pick("week",wKey));
 // nesplnené: neodškrtnuté úlohy z minulých dní a minulých týždňov (vždy voči dnešku)
 const todayKey=iso(today), weekKey=iso(monday(today));
 const over=tasks.filter(t=>!t.done&&(t.scope==="day"?t.period<todayKey:t.period<weekKey))
   .sort((a,b)=>a.period.localeCompare(b.period)||a.id-b.id);
 $("overdue").hidden=!over.length;$("odCount").textContent=over.length;
 fillList($("tlOver"),over,{overdue:true,todayKey,weekKey,today});
 document.title=(over.length?"("+over.length+") ":"")+"Navyše";
 try{over.length?navigator.setAppBadge?.(over.length):navigator.clearAppBadge?.()}catch{}
}
function fillList(ul,list,o={}){
 ul.replaceChildren();
 if(!list.length){const li=document.createElement("li");li.className="empty";li.textContent="Žiadne úlohy";ul.append(li);return}
 for(const t of list){
  const li=document.createElement("li");if(t.done)li.className="done";
  const cb=document.createElement("input");cb.type="checkbox";cb.checked=!!t.done;
  cb.onchange=async()=>{const body={done:cb.checked};
   const prev={done:t.done,period:t.period};Object.assign(t,body,{done:cb.checked?1:0});renderTasks();
   if(!(await send("/api/tasks/"+t.id,"PATCH",body))){Object.assign(t,prev);renderTasks()}};
  const sp=document.createElement("span");sp.className="tt";sp.textContent=t.title;
  let move=null;
  if(o.overdue){const f=document.createElement("span");f.className="from";const d=new Date(t.period+"T00:00");
   if(t.scope==="day"){const n=Math.round((o.today-d)/864e5);
    f.textContent=d.toLocaleDateString("sk-SK",{weekday:"long",day:"numeric",month:"numeric"})+" · "+(n===1?"1 deň":n+(n<5?" dni":" dní"))+" po termíne"}
   else f.textContent="úloha na týždeň "+isoWeek(d);
   sp.append(f);
   move=document.createElement("button");move.type="button";move.className="move";
   move.textContent=t.scope==="day"?"Na dnes":"Na týždeň";move.title=t.scope==="day"?"Presunúť na dnes":"Presunúť na tento týždeň";
   move.onclick=async()=>{const prev=t.period;t.period=t.scope==="day"?o.todayKey:o.weekKey;renderTasks();
    if(!(await send("/api/tasks/"+t.id,"PATCH",{period:t.period}))){t.period=prev;renderTasks()}}}
  const del=document.createElement("button");del.className="del";del.type="button";del.textContent="×";del.title="Zmazať";
  del.onclick=async()=>{const before=tasks;tasks=tasks.filter(x=>x!==t);renderTasks();
   if(!(await send("/api/tasks/"+t.id,"DELETE"))){tasks=before;renderTasks()}};
  li.append(cb,sp);if(move)li.append(move);li.append(del);ul.append(li);
 }
}
async function send(url,method,body){
 try{const r=await fetch(url,{method,headers:{"Content-Type":"application/json"},body:body?JSON.stringify(body):undefined});
  if(r.status===401){location.reload();return null}
  if(!r.ok)throw new Error((await r.json().catch(()=>({}))).error||("HTTP "+r.status));return r}
 catch(err){alert("Nepodarilo sa uložiť: "+err.message);return null}}
document.querySelectorAll(".tadd").forEach(f=>f.addEventListener("submit",async e=>{e.preventDefault();
 const inp=f.querySelector("input"),btn=f.querySelector("button"),title=inp.value.trim();if(!title){inp.focus();return}
 const scope=f.dataset.scope,period=scope==="day"?iso(tDate):iso(monday(tDate));
 btn.disabled=true;const r=await send("/api/tasks","POST",{scope,period,title});btn.disabled=false;
 if(r){inp.value="";tasks.push(await r.json());renderTasks()}}));
$("tPrev").onclick=()=>{tDate.setDate(tDate.getDate()-1);renderTasks()};
$("tNext").onclick=()=>{tDate.setDate(tDate.getDate()+1);renderTasks()};

// ---------- Push upozornenia ----------
const pushOK="serviceWorker" in navigator&&"PushManager" in window&&"Notification" in window;
const isIOS=/iPad|iPhone|iPod/.test(navigator.userAgent)||(navigator.platform==="MacIntel"&&navigator.maxTouchPoints>1);
const standalone=matchMedia("(display-mode: standalone)").matches||navigator.standalone===true;
let swReg=null, pSub=null;
for(let h=4;h<=12;h++)$("pHour").add(new Option(pad(h)+":00",h));
$("pPm").add(new Option("Vypnuté",0));for(let h=12;h<=22;h++)$("pPm").add(new Option(pad(h)+":00",h));
$("pHour").value=7;$("pPm").value=15;
if(pushOK)navigator.serviceWorker.register("/sw.js").then(async r=>{swReg=r;pSub=await r.pushManager.getSubscription();$("bell").querySelector(".dot").hidden=!pSub}).catch(()=>{});
const post=(u,b)=>fetch(u,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(b)});
function pUI(msg){
 const on=!!pSub, denied=pushOK&&Notification.permission==="denied";
 let hint="";
 if(!pushOK&&isIOS&&!standalone)hint="Na iPhone fungujú upozornenia len v appke pridanej na plochu: v Safari ťukni na Zdieľať → Pridať na plochu, otvor Navyše z plochy a zapni ich tam.";
 else if(!pushOK)hint="Tento prehliadač upozornenia nepodporuje.";
 else if(denied)hint="Upozornenia sú pre Navyše zablokované. Povoľ ich v nastaveniach telefónu (Nastavenia → Upozornenia → Navyše) alebo prehliadača.";
 $("pHint").hidden=!hint;$("pHint").textContent=hint;
 $("pState").textContent=msg||(on?"✓ Upozornenia sú na tomto zariadení zapnuté.":"Upozornenia sú vypnuté.");
 $("pPrefs").hidden=!pushOK;
 $("pOn").textContent=on?"Uložiť":"Zapnúť";$("pOn").disabled=denied;$("pOn").hidden=!pushOK;
 $("pOff").hidden=!on;$("pTest").hidden=!on;
 $("bell").querySelector(".dot").hidden=!on;
}
$("bell").onclick=async()=>{pUI();$("pdlg").showModal();
 if(pSub){const r=await post("/api/push/get",{endpoint:pSub.endpoint});const v=r.ok?await r.json():null;
  if(v){$("pHour").value=v.hour;$("pPm").value=v.pm_hour;$("pWork").checked=!!v.workdays}}};
$("pClose").onclick=()=>$("pdlg").close();
async function saveSub(){
 const r=await post("/api/push/subscribe",{subscription:pSub.toJSON(),tz:Intl.DateTimeFormat().resolvedOptions().timeZone,
  hour:+$("pHour").value,pm_hour:+$("pPm").value,workdays:$("pWork").checked});
 if(!r.ok)throw new Error((await r.json().catch(()=>({}))).error||"HTTP "+r.status);
}
$("pOn").onclick=async()=>{
 try{
  if(!pSub){
   const perm=await Notification.requestPermission(); // musí byť hneď po ťuknutí (iPhone)
   if(perm!=="granted"){pUI("Upozornenia neboli povolené.");return}
   pUI("Zapínam…");
   const reg=swReg||await navigator.serviceWorker.register("/sw.js");await navigator.serviceWorker.ready;
   const {key}=await (await fetch("/api/push/key")).json();
   const bytes=Uint8Array.from(atob(key.replace(/-/g,"+").replace(/_/g,"/")+"=".repeat((4-key.length%4)%4)),c=>c.charCodeAt(0));
   pSub=await reg.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:bytes});
  }
  await saveSub();pUI("✓ Uložené. Upozornenia sú na tomto zariadení zapnuté.");
 }catch(e){pUI("Nepodarilo sa zapnúť: "+e.message)}
};
$("pOff").onclick=async()=>{
 try{const ep=pSub.endpoint;await pSub.unsubscribe().catch(()=>{});pSub=null;await post("/api/push/unsubscribe",{endpoint:ep});pUI()}
 catch(e){pUI("Nepodarilo sa vypnúť: "+e.message)}
};
$("pTest").onclick=async()=>{
 pUI("Posielam skúšobné upozornenie…");
 const r=await post("/api/push/test",{endpoint:pSub.endpoint});
 pUI(r.ok?"✓ Odoslané – o pár sekúnd by malo prísť.":"Nepodarilo sa: "+((await r.json().catch(()=>({}))).error||r.status));
};

load();loadTasks();
</script></body></html>`;
