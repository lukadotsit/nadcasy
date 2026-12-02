// Web Push zo servera: upozornenia na úlohy aj keď appka nie je otvorená (iPhone z plochy, Android, počítač).
// Šifrovanie podľa RFC 8291 (aes128gcm) a podpis VAPID podľa RFC 8292 – len cez WebCrypto, bez knižníc.
// (Kryptografia prevzatá z HorseVetStats.)

const enc = new TextEncoder();

export const PUSH_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS app_keys (name TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS push_subs (
    endpoint TEXT PRIMARY KEY, p256dh TEXT NOT NULL, auth TEXT NOT NULL,
    tz TEXT NOT NULL DEFAULT 'Europe/Bratislava',
    hour INTEGER NOT NULL DEFAULT 7,           -- ranné zhrnutie
    pm_hour INTEGER NOT NULL DEFAULT 15,       -- popoludňajšia pripomienka nedokončených (0 = vypnutá)
    workdays INTEGER NOT NULL DEFAULT 1,       -- 1 = len pondelok až piatok
    last_morning TEXT, last_pm TEXT, sub TEXT, created_at INTEGER NOT NULL)`,
];
/* ---------- base64url ---------- */

export function b64u(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = '';
  for (let i = 0; i < arr.length; i += 0x8000) s += String.fromCharCode.apply(null, arr.subarray(i, i + 0x8000));
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function unb64u(str) {
  const s = atob(str.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (str.length % 4)) % 4));
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
};

/* ---------- VAPID kľúče (vytvoria sa samé pri prvom použití a uložia v D1) ---------- */

let vapidCache = null;

export async function vapidKeys(env) {
  if (vapidCache) return vapidCache;
  let row = await env.DB.prepare("SELECT value FROM app_keys WHERE name = 'vapid'").first();
  if (!row) {
    const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const jwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
    const pub = b64u(await crypto.subtle.exportKey('raw', kp.publicKey));
    // INSERT OR IGNORE – pri súbežnom vytvorení vyhrá jeden kľúč
    await env.DB.prepare("INSERT OR IGNORE INTO app_keys (name, value) VALUES ('vapid', ?)").bind(JSON.stringify({ jwk, pub })).run();
    row = await env.DB.prepare("SELECT value FROM app_keys WHERE name = 'vapid'").first();
  }
  const { jwk, pub } = JSON.parse(row.value);
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  vapidCache = { key, pub };
  return vapidCache;
}

async function vapidAuth(env, endpoint, subject) {
  const { key, pub } = await vapidKeys(env);
  const aud = new URL(endpoint).origin;
  const header = b64u(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = b64u(enc.encode(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: subject })));
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(`${header}.${claims}`));
  return `vapid t=${header}.${claims}.${b64u(sig)}, k=${pub}`;
}

/* ---------- Šifrovanie obsahu (RFC 8291) ---------- */

async function hmac(key, data) {
  const k = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, data));
}

async function encryptPayload(p256dh, authSecret, payload) {
  const uaPublic = unb64u(p256dh);
  const auth = unb64u(authSecret);
  const local = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey('raw', local.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, local.privateKey, 256));

  const prkKey = await hmac(auth, shared);
  const ikm = await hmac(prkKey, concat(enc.encode('WebPush: info\0'), uaPublic, asPublic, new Uint8Array([1])));
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const prk = await hmac(salt, ikm);
  const cek = (await hmac(prk, concat(enc.encode('Content-Encoding: aes128gcm\0'), new Uint8Array([1])))).slice(0, 16);
  const nonce = (await hmac(prk, concat(enc.encode('Content-Encoding: nonce\0'), new Uint8Array([1])))).slice(0, 12);

  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const plain = concat(enc.encode(payload), new Uint8Array([2])); // 0x02 = posledný záznam
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, plain));

  const rs = new Uint8Array([0, 0, 16, 0]); // 4096
  return concat(salt, rs, new Uint8Array([asPublic.length]), asPublic, cipher);
}

/** Pošle jedno upozornenie. Vráti stav odpovede (404/410 = odber už neplatí). */
export async function sendPush(env, sub, message) {
  const body = await encryptPayload(sub.p256dh, sub.auth, JSON.stringify(message));
  const res = await fetch(sub.endpoint, {
    method: 'POST',
    headers: {
      Authorization: await vapidAuth(env, sub.endpoint, sub.sub || 'https://nadcasy.workers.dev'),
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      TTL: '43200',
      Urgency: 'normal',
      Topic: (message.tag || 'ulohy').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) || 'ulohy',
    },
    body,
  });
  if (res.status === 404 || res.status === 410) {
    await env.DB.prepare('DELETE FROM push_subs WHERE endpoint = ?').bind(sub.endpoint).run();
  } else if (!res.ok) {
    console.error('Push zlyhal', res.status, (await res.text()).slice(0, 300));
  }
  return res.status;
}

/* ---------- Čo poslať ---------- */

function localNow(tz) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' })
      .formatToParts(new Date())
      .map((p) => [p.type, p.value])
  );
  const date = `${parts.year}-${parts.month}-${parts.day}`;
  return { date, hour: +parts.hour, dow: new Date(date + 'T12:00:00Z').getUTCDay() };
}

const addDays = (iso, n) => {
  const d = new Date(iso + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const mondayOf = (iso) => addDays(iso, -((new Date(iso + 'T12:00:00Z').getUTCDay() + 6) % 7));
const ulohy = (n) => (n === 1 ? '1 úloha' : n >= 2 && n <= 4 ? `${n} úlohy` : `${n} úloh`);
const list = (arr, max = 4) => arr.slice(0, max).map((t) => t.title).join(', ') + (arr.length > max ? ` a ďalšie (${arr.length - max})` : '');

async function openTasks(env) {
  const { results } = await env.DB.prepare('SELECT scope, period, title FROM tasks WHERE done = 0 ORDER BY period, id').all();
  return results;
}

/** kind: 'morning' | 'pm'. null = nie je čo poslať. */
export function buildMessage(tasks, today, kind, force = false) {
  const week = mondayOf(today);
  const todays = tasks.filter((t) => t.scope === 'day' && t.period === today);
  const overdue = tasks.filter((t) => (t.scope === 'day' ? t.period < today : t.period < week));
  const weekly = tasks.filter((t) => t.scope === 'week' && t.period === week);
  const msg = (title, lines) => ({ title, body: lines.filter(Boolean).join('\n'), tag: `ulohy-${kind}`, url: '/' });

  if (kind === 'pm') {
    if (!todays.length) return null;
    return msg(`Ešte nemáš hotové: ${ulohy(todays.length)}`, [
      list(todays, 6),
      overdue.length && `Nesplnené z minulosti: ${overdue.length}`,
    ]);
  }
  if (!todays.length && !overdue.length && !weekly.length) {
    return force ? msg('Navyše', ['Upozornenia fungujú. Momentálne nemáš žiadne otvorené úlohy.']) : null;
  }
  const title = todays.length ? `Dnes máš ${ulohy(todays.length)}` : overdue.length ? `Nesplnené úlohy: ${overdue.length}` : `Tento týždeň: ${ulohy(weekly.length)}`;
  return msg(title, [
    todays.length && `Dnes: ${list(todays)}`,
    overdue.length && `⚠ Nesplnené: ${list(overdue, 3)}`,
    weekly.length && `Týždeň: ${list(weekly, 3)}`,
  ]);
}

/** Cron každú hodinu: ráno zhrnutie, popoludní nedokončené dnešné úlohy. */
export async function runSchedule(env) {
  const { results: subs } = await env.DB.prepare('SELECT * FROM push_subs').all();
  if (!subs.length) return;
  const tasks = await openTasks(env);
  for (const s of subs) {
    let now;
    try { now = localNow(s.tz); } catch { now = localNow('Europe/Bratislava'); }
    if (s.workdays && (now.dow === 0 || now.dow === 6)) continue;
    let kind = null;
    if (now.hour === s.hour && s.last_morning !== now.date) kind = 'morning';
    else if (s.pm_hour && now.hour === s.pm_hour && s.last_pm !== now.date) kind = 'pm';
    if (!kind) continue;
    await env.DB.prepare(`UPDATE push_subs SET ${kind === 'morning' ? 'last_morning' : 'last_pm'} = ? WHERE endpoint = ?`)
      .bind(now.date, s.endpoint).run();
    const msg = buildMessage(tasks, now.date, kind);
    if (msg) {
      try { await sendPush(env, s, msg); } catch (e) { console.error('Push sa nepodarilo odoslať', e); }
    }
  }
}

/* ---------- API (volá sa až po prihlásení) ---------- */

const clampHour = (v, def, min, max) => {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
};

export async function handlePushApi(env, req, path, json) {
  const body = async () => { try { return await req.json(); } catch { return {}; } };

  if (path === '/api/push/key' && req.method === 'GET') return json({ key: (await vapidKeys(env)).pub });

  if (path === '/api/push/get' && req.method === 'POST') {
    const b = await body();
    const s = await env.DB.prepare('SELECT hour, pm_hour, workdays FROM push_subs WHERE endpoint = ?').bind(b.endpoint || '').first();
    return json(s || null);
  }

  if (path === '/api/push/subscribe' && req.method === 'POST') {
    const b = await body();
    const sub = b.subscription;
    if (!sub?.endpoint || !sub.keys?.p256dh || !sub.keys?.auth) return json({ error: 'Neplatný odber.' }, 400);
    if (!/^https:\/\//.test(sub.endpoint) || sub.endpoint.length > 1000) return json({ error: 'Neplatný odber.' }, 400);
    const tz = typeof b.tz === 'string' && b.tz.length < 60 ? b.tz : 'Europe/Bratislava';
    try { new Intl.DateTimeFormat('en', { timeZone: tz }); } catch { return json({ error: 'Neplatné časové pásmo.' }, 400); }
    const hour = clampHour(b.hour, 7, 4, 12);
    const pm = b.pm_hour === 0 || b.pm_hour === '0' ? 0 : clampHour(b.pm_hour, 15, 12, 22);
    await env.DB.prepare(
      `INSERT INTO push_subs (endpoint, p256dh, auth, tz, hour, pm_hour, workdays, sub, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth, tz = excluded.tz,
         hour = excluded.hour, pm_hour = excluded.pm_hour, workdays = excluded.workdays, sub = excluded.sub`
    ).bind(sub.endpoint, sub.keys.p256dh, sub.keys.auth, tz, hour, pm, b.workdays === false ? 0 : 1,
      `https://${new URL(req.url).host}`, Date.now()).run();
    return json({ ok: true });
  }

  if (path === '/api/push/unsubscribe' && req.method === 'POST') {
    const b = await body();
    if (b.endpoint) await env.DB.prepare('DELETE FROM push_subs WHERE endpoint = ?').bind(b.endpoint).run();
    return json({ ok: true });
  }

  if (path === '/api/push/test' && req.method === 'POST') {
    const b = await body();
    const s = await env.DB.prepare('SELECT * FROM push_subs WHERE endpoint = ?').bind(b.endpoint || '').first();
    if (!s) return json({ error: 'Toto zariadenie nemá zapnuté upozornenia.' }, 404);
    let status;
    try {
      status = await sendPush(env, s, buildMessage(await openTasks(env), localNow(s.tz).date, 'morning', true));
    } catch {
      return json({ error: 'Služba upozornení nie je dostupná. Skús to o chvíľu.' }, 502);
    }
    if (status >= 400) return json({ error: `Upozornenie sa nepodarilo doručiť (${status}).` }, 502);
    return json({ ok: true });
  }
  return null;
}
