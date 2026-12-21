// Arena Rift — простой онлайн-сервер (Node.js + ws)
// Комнаты по коду, до 6 игроков (3 синих + 3 красных), рассылка снимков 15 раз/сек.
const http = require('http');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const TICK_MS = 66;          // ~15 снимков в секунду
const MAX_PER_ROOM = 6;
const rooms = new Map();     // code -> { players:Map, created }
let nextId = 1;
const sys = { maint: null, gifts: [] };   // технический перерыв и подарки от администратора
const ADMIN_KEY = process.env.ADMIN_KEY || '';


// ---------- аккаунты Rift ID: вход по коду из письма + облачное сохранение ----------
const crypto = require('crypto');
const SMTP_HOST = process.env.SMTP_HOST || '', SMTP_PORT = parseInt(process.env.SMTP_PORT || '465', 10);
const SMTP_USER = process.env.SMTP_USER || '', SMTP_PASS = process.env.SMTP_PASS || '';
const MAIL_FROM = process.env.MAIL_FROM || (SMTP_USER ? 'Arena Rift <' + SMTP_USER + '>' : '');
const CODE_TTL = 10 * 60 * 1000, CODE_COOLDOWN = 60 * 1000, SESSION_TTL = 90 * 24 * 3600 * 1000, MAX_SAVE = 250 * 1024;
const pendingCodes = new Map();      // email -> { h, exp, tries, sent }
const accRate = new Map();           // ip|kind -> { n, t }
let mailer = null;
const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
function accHdr() { return { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'content-type', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS', 'Cache-Control': 'no-store' }; }
function accOut(res, code, obj) { res.writeHead(code, accHdr()); res.end(JSON.stringify(obj)); }
function clientIp(req) { return String((req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '?'); }
function rateOk(ip, kind, max, windowMs) {
  const k = ip + '|' + kind, now = Date.now();
  let r = accRate.get(k);
  if (!r || now - r.t > windowMs) r = { n: 0, t: now };
  r.n++; accRate.set(k, r);
  if (accRate.size > 5000) for (const [kk, v] of accRate) if (now - v.t > windowMs) accRate.delete(kk);
  return r.n <= max;
}
const normEmail = e => String(e || '').trim().toLowerCase().slice(0, 120);
const validEmail = e => /^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']{2,}$/.test(e);
function maskEmail(e) { const [u, d] = e.split('@'); return (u.length <= 2 ? u[0] + '*' : u.slice(0, 2) + '***') + '@' + d; }
function newRid() {
  const ch = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (;;) {
    let s = 'RF-';
    for (let i = 0; i < 6; i++) s += ch[crypto.randomInt(0, ch.length)];
    if (![...accounts.values()].some(a => a.rid === s)) return s;
  }
}
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > limit) { reject(new Error('big')); req.destroy(); return; } chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
function mailHtml(code) {
  const digits = code.split('').map(d => '<td align="center" width="52" height="64" style="width:52px;height:64px;background:#1b1560;border:2px solid #6a5cff;border-radius:12px;font-family:Arial,Helvetica,sans-serif;font-size:34px;font-weight:900;color:#ffd23f;">' + d + '</td><td width="8"></td>').join('');
  return '<!doctype html><html><body style="margin:0;padding:0;background:#05050c;">' +
  '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#05050c;padding:24px 12px;"><tr><td align="center">' +
  '<table role="presentation" width="560" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%;background:#0c0f3a;border-radius:22px;overflow:hidden;border:1px solid #2c2f8f;">' +
  '<tr><td align="center" style="background:#2a2f8a;background-image:linear-gradient(135deg,#3b3fd0,#7b2cff 55%,#ff4f8a);padding:34px 20px 26px;">' +
  '<div style="font-family:Arial,Helvetica,sans-serif;font-size:44px;line-height:1;">🛡️⚡</div>' +
  '<div style="font-family:Arial,Helvetica,sans-serif;font-size:34px;font-weight:900;font-style:italic;letter-spacing:1px;color:#ffffff;margin-top:8px;">ARENA <span style="color:#ffd23f;">RIFT</span></div>' +
  '<div style="font-family:Arial,Helvetica,sans-serif;font-size:12px;letter-spacing:4px;color:#e4dcff;margin-top:6px;">RIFT GAMES</div></td></tr>' +
  '<tr><td align="center" style="padding:32px 28px 8px;font-family:Arial,Helvetica,sans-serif;color:#ffffff;">' +
  '<div style="font-size:22px;font-weight:800;">Твой код для входа</div>' +
  '<div style="font-size:15px;line-height:1.5;color:#b9bff0;margin-top:10px;">Введи этот код в игре, чтобы привязать почту к Rift ID и сохранить прогресс в облаке.</div></td></tr>' +
  '<tr><td align="center" style="padding:22px 20px 10px;"><table role="presentation" cellpadding="0" cellspacing="0"><tr>' + digits + '</tr></table></td></tr>' +
  '<tr><td align="center" style="padding:18px 28px 6px;font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#ffd23f;font-weight:700;">⏱ Код действует 10 минут</td></tr>' +
  '<tr><td align="center" style="padding:16px 28px 30px;font-family:Arial,Helvetica,sans-serif;font-size:13px;line-height:1.55;color:#8e95c9;">Никому не сообщай этот код — даже тем, кто представляется поддержкой игры.<br>Если ты не запрашивал вход, просто проигнорируй это письмо.</td></tr>' +
  '<tr><td align="center" style="background:#080a2a;padding:16px;font-family:Arial,Helvetica,sans-serif;font-size:12px;color:#6c73ad;">© Rift Games · Arena Rift</td></tr>' +
  '</table></td></tr></table></body></html>';
}
async function sendCodeMail(to, code) {
  if (!SMTP_HOST || !SMTP_USER || !SMTP_PASS) throw new Error('mail_off');
  if (!mailer) {
    const nm = require('nodemailer');
    mailer = nm.createTransport({ host: SMTP_HOST, port: SMTP_PORT, secure: SMTP_PORT === 465, auth: { user: SMTP_USER, pass: SMTP_PASS }, connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 15000 });
  }
  await mailer.sendMail({
    from: MAIL_FROM, to,
    subject: 'Arena Rift · твой код входа ' + code,
    text: 'Твой код для входа в Arena Rift: ' + code + '\nКод действует 10 минут. Никому его не сообщай.\nЕсли ты не запрашивал вход, проигнорируй это письмо.',
    html: mailHtml(code)
  });
}
function accByToken(token) {
  token = String(token || '');
  if (token.length < 20 || token.length > 100) return null;
  const h = sha(token), now = Date.now();
  for (const a of accounts.values()) {
    a.sess = (a.sess || []).filter(s => s.exp > now);
    if (a.sess.some(s => s.h === h)) return a;
  }
  return null;
}
async function handleAcc(req, res, url) {
  if (req.method === 'OPTIONS') { res.writeHead(204, accHdr()); return res.end(); }
  if (req.method !== 'POST') return accOut(res, 405, { ok: false, err: 'method' });
  const ip = clientIp(req);
  let body;
  try { body = JSON.parse(await readBody(req, url === '/acc/save' ? MAX_SAVE + 4096 : 4096) || '{}'); }
  catch (e) { return accOut(res, 400, { ok: false, err: 'bad_request' }); }
  try {
    if (url === '/acc/create') {
      if (!rateOk(ip, 'create', 10, 3600 * 1000)) return accOut(res, 200, { ok: false, err: 'rate' });
      const ch = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
      let k = ''; for (let i = 0; i < 12; i++) k += ch[crypto.randomInt(0, ch.length)];
      const pid = /^[a-z0-9]{8,32}$/.test(String(body.pid || '')) ? String(body.pid) : '';
      const rid = newRid();
      const a = { email: rid, rid, kh: sha(k), pid, created: Date.now(), save: '', saveAt: 0, sess: [] };
      accounts.set(rid, a);
      const token = crypto.randomBytes(32).toString('hex');
      a.sess.push({ h: sha(token), exp: Date.now() + SESSION_TTL });
      dirty = true;
      return accOut(res, 200, { ok: true, token, rid, key: k.slice(0, 4) + '-' + k.slice(4, 8) + '-' + k.slice(8), pid: pid, email: '', hasSave: false, saveAt: 0 });
    }
    if (url === '/acc/login') {
      const key = String(body.key || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
      if (!rateOk(ip, 'login', 20, 600 * 1000)) return accOut(res, 200, { ok: false, err: 'rate' });
      const kh = sha(key); let a = null;
      if (key.length === 12) for (const x of accounts.values()) if (x.kh === kh) { a = x; break; }
      if (!a) return accOut(res, 200, { ok: false, err: 'wrong' });
      const token = crypto.randomBytes(32).toString('hex');
      a.sess = (a.sess || []).filter(s => s.exp > Date.now()).slice(-9);
      a.sess.push({ h: sha(token), exp: Date.now() + SESSION_TTL });
      dirty = true;
      return accOut(res, 200, { ok: true, token, rid: a.rid, pid: a.pid || '', email: '', hasSave: !!a.save, saveAt: a.saveAt || 0 });
    }
    const a = accByToken(body.token);
    if (!a) return accOut(res, 200, { ok: false, err: 'auth' });
    if (url === '/acc/me') return accOut(res, 200, { ok: true, rid: a.rid, pid: a.pid, email: '', hasSave: !!a.save, saveAt: a.saveAt || 0 });
    if (url === '/acc/save') {
      const d = String(body.data || '');
      if (!d || d.length > MAX_SAVE) return accOut(res, 200, { ok: false, err: 'size' });
      try { JSON.parse(d); } catch (e) { return accOut(res, 200, { ok: false, err: 'bad_data' }); }
      if (!rateOk(ip, 'save', 120, 3600 * 1000)) return accOut(res, 200, { ok: false, err: 'rate' });
      a.save = d; a.saveAt = Date.now();
      if (!a.pid && /^[a-z0-9]{8,32}$/.test(String(body.pid || ''))) a.pid = String(body.pid);
      dirty = true;
      return accOut(res, 200, { ok: true, at: a.saveAt });
    }
    if (url === '/acc/load') {
      if (!a.save) return accOut(res, 200, { ok: false, err: 'nosave' });
      return accOut(res, 200, { ok: true, data: a.save, at: a.saveAt, pid: a.pid });
    }
    if (url === '/acc/logout') {
      const h = sha(String(body.token)); a.sess = (a.sess || []).filter(s => s.h !== h); dirty = true;
      return accOut(res, 200, { ok: true });
    }
    return accOut(res, 404, { ok: false, err: 'not_found' });
  } catch (e) {
    console.error('acc error:', e.message);
    return accOut(res, 500, { ok: false, err: 'server' });
  }
}


// ---------- админка: технический перерыв и подарки ----------
function adminOk(k) {
  if (!ADMIN_KEY) return false;
  const a = crypto.createHash('sha256').update(String(k || '')).digest(), b = crypto.createHash('sha256').update(ADMIN_KEY).digest();
  return crypto.timingSafeEqual(a, b);
}
function sysClean() {
  const now = Date.now();
  if (sys.maint && sys.maint.endAt <= now) { sys.maint = null; dirty = true; }
  const n = sys.gifts.length;
  sys.gifts = sys.gifts.filter(g => now - g.ts < 30 * 24 * 3600 * 1000).slice(-300);
  if (sys.gifts.length !== n) dirty = true;
}
function giftFor(pid) { return sys.gifts.filter(g => (g.to === 'all' || g.to === pid) && !(g.done || []).includes(pid)); }
async function handleSys(req, res, url) {
  if (req.method === 'OPTIONS') { res.writeHead(204, accHdr()); return res.end(); }
  if (req.method !== 'POST') return accOut(res, 405, { ok: false, err: 'method' });
  const ip = clientIp(req);
  let body;
  try { body = JSON.parse(await readBody(req, 4096) || '{}'); } catch (e) { return accOut(res, 400, { ok: false, err: 'bad_request' }); }
  sysClean();
  const now = Date.now();
  if (url === '/sys/state') {
    if (!rateOk(ip, 'sys', 120, 60 * 1000)) return accOut(res, 200, { ok: false, err: 'rate' });
    const pid = String(body.pid || '');
    const m = sys.maint;
    return accOut(res, 200, { ok: true, now, maint: m ? { startAt: m.startAt, endAt: m.endAt, msg: m.msg } : null, gifts: /^[a-z0-9]{8,32}$/.test(pid) ? giftFor(pid).length : 0 });
  }
  if (url === '/sys/claim') {
    if (!rateOk(ip, 'claim', 30, 60 * 1000)) return accOut(res, 200, { ok: false, err: 'rate' });
    const pid = String(body.pid || '');
    if (!/^[a-z0-9]{8,32}$/.test(pid)) return accOut(res, 200, { ok: false, err: 'bad' });
    const list = giftFor(pid);
    list.forEach(g => { (g.done = g.done || []).push(pid); });
    if (list.length) dirty = true;
    return accOut(res, 200, { ok: true, gifts: list.map(g => ({ id: g.id, t: g.t, d: g.d, r: g.r })) });
  }
  if (url.startsWith('/admin/')) {
    if (!ADMIN_KEY) return accOut(res, 200, { ok: false, err: 'off' });
    if (!rateOk(ip, 'admin', 40, 10 * 60 * 1000)) return accOut(res, 200, { ok: false, err: 'rate' });
    if (!adminOk(body.key)) return accOut(res, 200, { ok: false, err: 'auth' });
    const info = () => { let online = 0; try { online = wss.clients.size; } catch (e) {} return { ok: true, now: Date.now(), maint: sys.maint, accounts: accounts.size, players: players.size, online, gifts: sys.gifts.length }; };
    if (url === '/admin/info') return accOut(res, 200, info());
    if (url === '/admin/maint') {
      if (body.clear) { sys.maint = null; }
      else {
        const inMin = Math.max(0, Math.min(1440, Number(body.inMin) || 0)), durMin = Math.max(1, Math.min(1440, Number(body.durMin) || 0));
        if (!durMin) return accOut(res, 200, { ok: false, err: 'bad' });
        sys.maint = { startAt: now + inMin * 60000, endAt: now + (inMin + durMin) * 60000, msg: String(body.msg || '').slice(0, 140) };
      }
      dirty = true; return accOut(res, 200, info());
    }
    if (url === '/admin/give') {
      const src = (body.r && typeof body.r === 'object') ? body.r : {}, r = {};
      const CUR = ['coins', 'gems', 'power', 'keys', 'drops', 'bdrops'];
      for (const k of Object.keys(src)) {
        const v = Math.round(Number(src[k]) || 0);
        if (CUR.includes(k)) { if (v > 0) r[k] = Math.min(v, 1000000); }
        else if (/^h:[a-z0-9_]{1,16}$/.test(k)) { if (v > 0) r[k] = 1; }
        else if (/^t:[a-z0-9_]{1,16}$/.test(k)) { if (v > 0) r[k] = Math.min(v, 2000); }
      }
      if (!Object.keys(r).length) return accOut(res, 200, { ok: false, err: 'empty' });
      let to = String(body.to || '').trim();
      if (!to) return accOut(res, 200, { ok: false, err: 'bad' });
      if (to.toLowerCase() === 'all' || to === 'все') to = 'all';
      else if (/^rf-/i.test(to)) { const a = accounts.get(to.toUpperCase()); if (!a) return accOut(res, 200, { ok: false, err: 'notfound' }); if (!a.pid) return accOut(res, 200, { ok: false, err: 'nopid' }); to = a.pid; }
      else if (!/^[a-z0-9]{8,32}$/.test(to)) return accOut(res, 200, { ok: false, err: 'bad' });
      const g = { id: 'adm' + crypto.randomBytes(6).toString('hex'), ts: now, to, t: String(body.title || '').trim().slice(0, 60) || 'Подарок от администрации',
        d: String(body.text || '').trim().slice(0, 200) || 'Держи награду!', r, done: [] };
      sys.gifts.push(g); dirty = true;
      return accOut(res, 200, Object.assign(info(), { to }));
    }
  }
  return accOut(res, 404, { ok: false, err: 'nf' });
}

const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  if (url.startsWith('/sys/') || url.startsWith('/admin')) return handleSys(req, res, url);
  if (url.startsWith('/acc/')) return handleAcc(req, res, url);
  if (url === '/health' || url === '/stats') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' });
    let players = 0; rooms.forEach(r => players += r.players.size);
    if (url === '/stats') return res.end(JSON.stringify({ ok: true, v: 13, online: wss.clients.size, searching: poolCount(), battles: matches.size }));
    return res.end(JSON.stringify({ ok: true, v: 13, rooms: rooms.size, players, searching: poolCount(), battles: matches.size }));
  }
  if (url === '/lb/profile') {
    const hdr = { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' };
    const pid = String(new URL(req.url, 'http://x').searchParams.get('pid') || '');
    const q2 = new URL(req.url, 'http://x').searchParams;
    let pl = players.get(pid);
    if (!pl && q2.get('rank')) {
      const hero = /^[a-z0-9_]{1,16}$/.test(q2.get('hero') || '') ? q2.get('hero') : '';
      lbTop('', hero);
      const c = lbCache[hero || '*'];
      pl = c && c.arr[Math.max(1, Math.min(200, parseInt(q2.get('rank'), 10) || 0)) - 1];
    }
    res.writeHead(200, hdr);
    if (!pl) return res.end(JSON.stringify({ ok: false }));
    lbTop(pid, '');
    const club = pl.club && clubs.get(pl.club);
    return res.end(JSON.stringify({ ok: true, n: pl.name, tr: pl.trophies || 0, h: pl.hero || 'fighter', ht: pl.ht || {},
      rank: (lbCache['*'] && lbCache['*'].rank.get(pid)) || 0, club: club ? club.name : '' }));
  }
  if (url === '/lb/submit' || url === '/lb/top') {
    const hdr = { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' };
    const q = new URL(req.url, 'http://x').searchParams;
    if (url === '/lb/submit') { res.writeHead(200, hdr); return res.end(JSON.stringify({ ok: lbSubmit(q) })); }
    const hero = /^[a-z0-9_]{1,16}$/.test(q.get('hero') || '') ? q.get('hero') : '';
    res.writeHead(200, hdr);
    return res.end(JSON.stringify(lbTop(String(q.get('pid') || ''), hero)));
  }
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Arena Rift server is running');
});

const wss = new WebSocketServer({ server });

function cleanCode(c) { return String(c || 'PUBLIC').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8) || 'PUBLIC'; }
function num(v, d = 0) { v = Number(v); return Number.isFinite(v) ? v : d; }
function send(ws, obj) { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); }

// ---------- клубы ----------
const fs = require('fs');
const DB_FILE = 'data.json';
const players = new Map(), clubs = new Map(), online = new Map(), accounts = new Map();
let dirty = false, stateLoaded = false;

// Постоянное хранилище: PostgreSQL (переменная DATABASE_URL), иначе файл data.json (на бесплатных хостингах он стирается).
const DB_URL = process.env.DATABASE_URL || process.env.LAYERO_DATABASE_URL || '';
let pool = null;
if (DB_URL) {
  try {
    const { Pool } = require('pg');
    pool = new Pool({
      connectionString: DB_URL,
      ssl: /localhost|127\.0\.0\.1|sslmode=disable/.test(DB_URL) ? false : { rejectUnauthorized: false },
      max: 3, connectionTimeoutMillis: 8000
    });
    pool.on('error', e => console.error('DB pool error:', e.message));
  } catch (e) { console.error('Модуль pg не установлен — добавь "pg" в package.json'); }
} else {
  console.warn('DATABASE_URL не задан: данные хранятся в файле и пропадут при перезапуске сервера.');
}
function applyState(d) {
  (d.players || []).forEach(p => players.set(p.pid, Object.assign(players.get(p.pid) || {}, p)));
  (d.clubs || []).forEach(c => clubs.set(c.tag, c));
  (d.accounts || []).forEach(a => accounts.set(a.email, a));
  if (d.sys) { sys.maint = d.sys.maint || null; sys.gifts = d.sys.gifts || []; }
}
async function loadState() {
  if (pool) {
    try {
      await pool.query('CREATE TABLE IF NOT EXISTS arena_state (id integer PRIMARY KEY, data jsonb NOT NULL, updated timestamptz NOT NULL DEFAULT now())');
      const r = await pool.query('SELECT data FROM arena_state WHERE id = 1');
      if (r.rows.length) {
        applyState(r.rows[0].data);
        console.log('Загружено из базы: игроков ' + players.size + ', клубов ' + clubs.size);
        stateLoaded = true; return;
      }
      try { applyState(JSON.parse(fs.readFileSync(DB_FILE, 'utf8'))); } catch (e) {}
      stateLoaded = true; dirty = true; return;
    } catch (e) { console.error('Не удалось прочитать базу:', e.message); setTimeout(loadState, 5000); return; }
  }
  try { applyState(JSON.parse(fs.readFileSync(DB_FILE, 'utf8'))); } catch (e) {}
  stateLoaded = true;
}
async function saveState() {
  if (!stateLoaded || !dirty) return;
  dirty = false;
  const body = JSON.stringify({ players: [...players.values()], clubs: [...clubs.values()], accounts: [...accounts.values()], sys });
  if (pool) {
    try {
      await pool.query('INSERT INTO arena_state (id, data, updated) VALUES (1, $1::jsonb, now()) ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated = now()', [body]);
    } catch (e) { dirty = true; console.error('Не удалось сохранить в базу:', e.message); }
    return;
  }
  try { fs.writeFileSync(DB_FILE, body); } catch (e) { dirty = true; }
}
loadState();
setInterval(saveState, 10000);
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, async () => {
  dirty = true;
  try { await saveState(); } catch (e) {}
  process.exit(0);
});

const cleanCard = s => String(s || '').replace(/[^a-z0-9.\-]/gi, '').slice(0, 32);
const clean = (s, n) => String(s == null ? '' : s).replace(/[<>]/g, '').trim().slice(0, n);

// ---------- списки лидеров ----------
const clampInt = (v, lo, hi) => Math.max(lo, Math.min(hi, Math.floor(num(v))));
const lbVal = (p, hero) => hero ? ((p.ht && p.ht[hero]) || 0) : (p.trophies || 0);
let lbCache = {};
const frRate = new Map();
function lbTop(pid, hero) {
  const key = hero || '*', now = Date.now();
  let c = lbCache[key];
  if (!c || now - c.t > 3000) {
    const arr = [...players.values()].filter(p => p.name && (!hero || lbVal(p, hero) > 0));
    arr.sort((a, b) => lbVal(b, hero) - lbVal(a, hero) || (a.first || 0) - (b.first || 0));
    const rank = new Map(); arr.forEach((p, i) => rank.set(p.pid, i + 1));
    c = lbCache[key] = { t: now, arr, rank };
  }
  const top = c.arr.slice(0, 200).map((p, i) => ({ r: i + 1, n: p.name, v: lbVal(p, hero), h: p.hero || 'fighter', me: p.pid === pid ? 1 : 0 }));
  const mine = players.get(pid);
  return { ok: true, v: 13, total: c.arr.length, top, me: mine ? { r: c.rank.get(pid) || 0, v: lbVal(mine, hero) } : null };
}
function lbSubmit(q) {
  const pid = String(q.get('pid') || '');
  if (!/^[a-z0-9]{8,32}$/.test(pid)) return false;
  let pl = players.get(pid);
  if (!pl) {
    if (players.size >= 50000) return false;
    pl = { pid, name: 'Игрок', trophies: 0, club: null, last: 0, first: Date.now() };
    players.set(pid, pl);
  }
  pl.name = clean(q.get('n'), 12) || pl.name;
  pl.trophies = clampInt(q.get('tr'), 0, 10000000);
  pl.hero = clean(q.get('h'), 12) || 'fighter';
  try {
    const ht = JSON.parse(q.get('ht') || '{}'), o = {}; let n = 0;
    for (const k in ht) { if (n++ >= 40) break; if (/^[a-z0-9_]{1,16}$/.test(k)) o[k] = clampInt(ht[k], 0, 100000); }
    pl.ht = o;
  } catch (e) {}
  pl.last = Date.now(); dirty = true; lbCache = {};
  return true;
}
function genTag() {
  const ch = '0289PYLQGRJCUV';
  for (;;) {
    let t = '#';
    for (let i = 0; i < 8; i++) t += ch[Math.floor(Math.random() * ch.length)];
    if (!clubs.has(t)) return t;
  }
}
function clubView(c) {
  const ms = c.members.map(m => {
    const p = players.get(m.pid) || {};
    return { pid: m.pid, name: p.name || '?', trophies: p.trophies || 0, role: m.role, online: online.has(m.pid), last: p.last || 0 };
  }).sort((a, b) => b.trophies - a.trophies);
  return { tag: c.tag, name: c.name, desc: c.desc, type: c.type, req: c.req, count: ms.length,
    trophies: ms.reduce((n, m) => n + m.trophies, 0), members: ms, chat: c.chat.slice(-50) };
}
function sendClub(ws) {
  const p = players.get(ws.pid);
  const c = p && p.club && clubs.get(p.club);
  send(ws, { t: 'club', club: c ? clubView(c) : null, mine: true });
}
function pushClub(c) {
  const v = clubView(c);
  c.members.forEach(m => { const w = online.get(m.pid); if (w) send(w, { t: 'club', club: v, mine: true }); });
}
function removeMember(p) {
  const c = clubs.get(p.club);
  p.club = null; dirty = true;
  if (!c) return null;
  c.members = c.members.filter(m => m.pid !== p.pid);
  if (!c.members.length) { clubs.delete(c.tag); return null; }
  if (!c.members.some(m => m.role === 'president')) {
    c.members.sort((a, b) => ((players.get(b.pid) || {}).trophies || 0) - ((players.get(a.pid) || {}).trophies || 0));
    c.members[0].role = 'president';
  }
  return c;
}
function clubMsg(ws, m) {
  const p = players.get(ws.pid);
  if (!p) return;
  const err = text => send(ws, { t: 'err', text });
  const myClub = () => p.club && clubs.get(p.club);
  const myRole = c => (c.members.find(x => x.pid === p.pid) || {}).role;
  if (m.t === 'club_get') {
    if (m.tag) {
      const c = clubs.get(String(m.tag).toUpperCase());
      return c ? send(ws, { t: 'club', club: clubView(c), mine: p.club === c.tag }) : err('Клуб не найден');
    }
    return sendClub(ws);
  }
  if (m.t === 'club_search') {
    const q = clean(m.q, 20).toLowerCase();
    const list = [...clubs.values()].map(c => ({ v: clubView(c), onl: c.members.filter(x => online.has(x.pid)).length }))
      .filter(o => !q || o.v.name.toLowerCase().includes(q) || o.v.tag.toLowerCase().includes(q))
      .sort((a, b) => b.v.trophies - a.v.trophies).slice(0, 30)
      .map(o => ({ tag: o.v.tag, name: o.v.name, count: o.v.count, trophies: o.v.trophies, type: o.v.type, req: o.v.req, onl: o.onl }));
    return send(ws, { t: 'clubs', list });
  }
  if (m.t === 'club_create') {
    if (p.club) return err('Ты уже в клубе');
    const name = clean(m.name, 20);
    if (name.length < 2) return err('Название слишком короткое');
    const c = {
      tag: genTag(), name, desc: clean(m.desc, 120), type: m.type === 'closed' ? 'closed' : 'open',
      req: Math.max(0, Math.min(1000000, parseInt(m.req) || 0)),
      members: [{ pid: p.pid, role: 'president' }], chat: []
    };
    clubs.set(c.tag, c); p.club = c.tag; dirty = true;
    return sendClub(ws);
  }
  if (m.t === 'club_join') {
    if (p.club) return err('Ты уже в клубе');
    const c = clubs.get(String(m.tag || '').toUpperCase());
    if (!c) return err('Клуб не найден');
    if (c.type === 'closed') return err('Клуб закрыт для вступления');
    if (c.members.length >= 100) return err('Клуб заполнен');
    if (p.trophies < c.req) return err('Нужно трофеев: ' + c.req);
    c.members.push({ pid: p.pid, role: 'member' });
    p.club = c.tag; dirty = true;
    sendClub(ws); pushClub(c);
    return;
  }
  if (m.t === 'club_leave') {
    if (!p.club) return;
    const c = removeMember(p);
    sendClub(ws);
    if (c) pushClub(c);
    return;
  }
  if (m.t === 'club_chat') {
    const c = myClub();
    const text = clean(m.text, 200);
    if (!c || !text) return;
    const msg = { name: p.name, text, ts: Date.now() };
    c.chat.push(msg);
    if (c.chat.length > 100) c.chat.shift();
    dirty = true;
    c.members.forEach(mm => { const w = online.get(mm.pid); if (w) send(w, { t: 'chat', tag: c.tag, msg }); });
    return;
  }
  const c = myClub();
  if (!c) return;
  const role = myRole(c);
  if (m.t === 'club_set') {
    if (role !== 'president') return err('Только президент');
    c.desc = clean(m.desc, 120);
    c.type = m.type === 'closed' ? 'closed' : 'open';
    c.req = Math.max(0, Math.min(1000000, parseInt(m.req) || 0));
    dirty = true; pushClub(c);
    return;
  }
  if (m.t === 'club_role') {
    if (role !== 'president') return err('Только президент');
    const tm = c.members.find(x => x.pid === m.pid);
    if (!tm || tm.pid === p.pid || !['vice', 'veteran', 'member'].includes(m.role)) return;
    tm.role = m.role; dirty = true; pushClub(c);
    return;
  }
  if (m.t === 'club_kick') {
    const tm = c.members.find(x => x.pid === m.pid);
    if (!tm || tm.pid === p.pid || tm.role === 'president') return;
    if (role !== 'president' && !(role === 'vice' && (tm.role === 'member' || tm.role === 'veteran'))) return err('Недостаточно прав');
    const tp = players.get(tm.pid);
    if (!tp) return;
    removeMember(tp);
    const w = online.get(tm.pid);
    if (w) sendClub(w);
    pushClub(c);
  }
}


wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.player = null; ws.room = null;

  ws.on('message', (raw) => {
    if (raw.length > 2048) return;
    let m; try { m = JSON.parse(raw); } catch { return; }

    if (m.t === 'join' && !ws.player) {
      const code = cleanCode(m.room);
      let room = rooms.get(code);
      if (!room) { room = { players: new Map(), created: Date.now() }; rooms.set(code, room); }
      if (room.players.size >= MAX_PER_ROOM) return send(ws, { t: 'full' });
      const blue = [...room.players.values()].filter(p => p.team === 'blue').length;
      const id = nextId++;
      ws.fpid = /^[a-z0-9]{8,32}$/.test(String(m.pid || '')) ? String(m.pid) : '';
      ws.player = {
        pid: ws.fpid, id, card: cleanCard(m.card), name: String(m.name || 'Игрок').slice(0, 12), hero: String(m.hero || 'fighter').slice(0, 12),
        team: blue <= room.players.size - blue ? 'blue' : 'red',
        x: 0, z: 0, a: 0, hp: 100, max: 100, alive: true, shots: 0, ready: false, mode: normMode(m.mode), tr: Math.max(0, Math.min(10000000, Math.floor(num(m.tr)))), last: Date.now()
      };
      ws.room = room; room.players.set(id, ws.player); ws.code = code;
      send(ws, { t: 'welcome', id, team: ws.player.team, room: code, v: 13 });
      return;
    }
    if (ws.match && ws.player && m.t === 'rm') {             // «ещё раз»: голоса игроков
      ws.rm = !!m.v;
      const out = JSON.stringify({ t: 'rm', from: ws.player.id, v: ws.rm ? 1 : 0 });
      const cl = [...ws.match.clients].filter(c => c.readyState === 1);
      cl.forEach(c => { if (c !== ws) c.send(out); });
      if (cl.length >= 2 && cl.length === ws.match.humans && cl.every(c => c.rm)) rematch(ws.match);
      return;
    }
    if (ws.match && ws.player && BATTLE.has(m.t)) {          // бой: пересылаем участникам матча
      m.from = ws.player.id;
      const out = JSON.stringify(m);
      ws.match.clients.forEach(c => {
        if (c === ws || c.readyState !== 1) return;
        if (m.t === 'bh' && m.o !== c.player.id) return;      // попадание — только владельцу цели
        c.send(out);
      });
      return;
    }
    if (m.t === 'bend') { leaveMatch(ws, true); return; }
    if (m.t === 'hello') {
      const pid = String(m.pid || '');
      if (!/^[a-z0-9]{8,32}$/.test(pid)) return;
      ws.pid = pid;
      let pl = players.get(pid);
      if (!pl) { pl = { pid, name: 'Игрок', trophies: 0, club: null, last: 0, first: Date.now() }; players.set(pid, pl); }
      pl.name = clean(m.name, 12) || pl.name;
      pl.trophies = Math.max(0, Math.min(10000000, Math.floor(num(m.trophies, pl.trophies))));
      pl.last = Date.now(); dirty = true;
      online.set(pid, ws);
      return sendClub(ws);
    }
    if (typeof m.t === 'string' && m.t.startsWith('club_') && ws.pid) return clubMsg(ws, m);
    if (ws.pid && (m.t === 'soc_fr' || m.t === 'soc_inv')) {      // друзья и приглашения в команду (через постоянное соединение)
      const to = String(m.to || '');
      if (!/^[a-z0-9]{8,32}$/.test(to) || to === ws.pid) return;
      const key = m.t + ws.pid + to, now = Date.now();
      if ((frRate.get(key) || 0) > now - 5000) return;
      if (frRate.size > 5000) frRate.clear();
      frRate.set(key, now);
      const pl = players.get(ws.pid) || { name: 'Игрок', trophies: 0 };
      const from = { pid: ws.pid, n: pl.name, tr: pl.trophies || 0 };
      const out = JSON.stringify(m.t === 'soc_fr'
        ? { t: m.kind === 'acc' ? 'fr_acc' : 'fr_req', from }
        : { t: 'team_inv', from, code: String(m.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8) });
      let sent = false;
      const target = online.get(to);
      if (target && target.readyState === 1) { target.send(out); sent = true; }
      for (const c of wss.clients) if (c !== target && c.readyState === 1 && (c.fpid === to || c.pid === to)) { c.send(out); sent = true; }
      return send(ws, { t: 'soc_ack', to, ok: sent, kind: m.t });
    }
    if (!ws.player) return;
    const p = ws.player;

    if (m.t === 'tchat') {                                  // чат команды (комнаты)
      const text = clean(m.text, 120), now = Date.now();
      if (!text || (p.lastChat || 0) > now - 600) return;
      p.lastChat = now;
      const out = JSON.stringify({ t: 'tchat', id: p.id, n: p.name, text });
      for (const c of wss.clients) if (c.readyState === 1 && c.room === ws.room) c.send(out);
      return;
    }

    if (m.t === 'fr_req' || m.t === 'fr_acc') {            // дружба: заявка / принятие
      const to = String(m.to || '');
      if (!ws.fpid || !/^[a-z0-9]{8,32}$/.test(to) || to === ws.fpid) return;
      const key = m.t + ws.fpid + to, now = Date.now();
      if ((frRate.get(key) || 0) > now - 8000) return;
      if (frRate.size > 5000) frRate.clear();
      frRate.set(key, now);
      const out = JSON.stringify({ t: m.t, from: { pid: ws.fpid, n: p.name, tr: p.tr || 0, h: p.hero } });
      for (const c of wss.clients) if (c.readyState === 1 && (c.fpid === to || c.pid === to)) c.send(out);
      return;
    }

    if (m.t === 'state') {          // позиция и состояние бойца
      p.x = num(m.x); p.z = num(m.z); p.a = num(m.a);
      p.hp = num(m.hp, p.hp); p.max = num(m.max, p.max); p.alive = !!m.alive;
      p.hero = String(m.hero || p.hero).slice(0, 12); if (m.mode) p.mode = normMode(m.mode); if (m.tr !== undefined) p.tr = Math.max(0, Math.min(10000000, Math.floor(num(m.tr)))); p.last = Date.now();
    } else if (m.t === 'ready') {
      p.ready = !!m.v; if (typeof m.card === 'string') p.card = cleanCard(m.card); if (m.mode) p.mode = normMode(m.mode); syncQueue(ws.code, ws.room);
    } else if (m.t === 'shoot') {   // выстрел, чтобы остальные увидели снаряд
      const ev = { t: 'shoot', id: p.id, x: num(m.x), z: num(m.z), a: num(m.a), dmg: num(m.dmg) };
      for (const c of wss.clients) if (c !== ws && c.room === ws.room) send(c, ev);
    } else if (m.t === 'hit') {     // попадание: сообщаем жертве
      for (const c of wss.clients) if (c.room === ws.room && c.player && c.player.id === num(m.to)) send(c, { t: 'hit', from: p.id, dmg: Math.min(200, num(m.dmg)) });
    }
  });

  ws.on('close', () => {
    if (ws.pid && online.get(ws.pid) === ws) {
      online.delete(ws.pid);
      const pl = players.get(ws.pid);
      if (pl) { pl.last = Date.now(); dirty = true; }
    }
    leaveMatch(ws, true);
    if (ws.room && ws.player) {
      ws.room.players.delete(ws.player.id);
      if (ws.room.players.size === 0) { rooms.delete(ws.code); queue.delete(ws.code); } else syncQueue(ws.code, ws.room);
    }
  });
});

// подбор игроков
const MM_WAIT = 10000, MAX_TEAM = 3;
const queue = new Map();            // code -> room (все игроки комнаты нажали «Готов»)
const TEAM_MODES = ['bounty', 'knockout', 'crystals', 'zone', 'ball'];
const MODES = [...TEAM_MODES, 'ranked', 'showdown:solo', 'showdown:duo', 'showdown:trio', ...TEAM_MODES.map(m => 'friendly:' + m)];
const isFr = m => String(m).startsWith('friendly');
const SD_CFG = { 'showdown:solo': { teams: 10, size: 1 }, 'showdown:duo': { teams: 5, size: 2 }, 'showdown:trio': { teams: 3, size: 3 } };
const capOf = m => (SD_CFG[m] ? SD_CFG[m].teams * SD_CFG[m].size : 6);
const normMode = v => (MODES.includes(v) ? v : 'bounty');
const pools = {};
MODES.forEach(m => { pools[m] = { last: 0, t0: Date.now() }; });
function roomLead(room) {
  let best = null;
  for (const p of room.players.values()) if (!best || p.id < best.id) best = p;
  return best ? best.id : 0;
}
function roomMode(room) {
  let best = null;
  for (const p of room.players.values()) if (!best || p.id < best.id) best = p;
  return best ? normMode(best.mode) : 'bounty';
}
function allReady(room) {
  if (!room.players.size) return false;
  for (const p of room.players.values()) if (!p.ready) return false;
  return true;
}
function syncQueue(code, room) {
  if (room && allReady(room)) { if (!queue.has(code)) queue.set(code, room); }
  else queue.delete(code);
}
function poolCount(mode) { let n = 0; queue.forEach(r => { if (mode ? roomMode(r) === mode : !isFr(roomMode(r))) n += r.players.size; }); return n; }
const BOT_HEROES = ['tank', 'sniper', 'fighter', 'bruiser', 'ranger', 'mage', 'golem', 'knight', 'bomber', 'falcon', 'ninja', 'pyro'];
const BOT_NAMES = ['Бот Рекс', 'Бот Лис', 'Бот Вихрь', 'Бот Тень', 'Бот Глыба', 'Бот Искра', 'Бот Гром', 'Бот Вега', 'Бот Ёж', 'Бот Зефир', 'Бот Квазар', 'Бот Орбита'];
const BATTLE = new Set(['bs', 'bf', 'bh', 'bd', 'mx', 'mk', 'mf']);   // сообщения боя, которые сервер пересылает участникам матча
const matches = new Set();
let matchId = 0;

function leaveMatch(ws, notify) {
  const match = ws.match;
  if (!match) return;
  ws.match = null;
  match.clients.delete(ws);
  if (!match.clients.size) { matches.delete(match); return; }
  if (!notify || !ws.player) return;
  if (match.host === ws.player.id) match.host = Math.min(...[...match.clients].map(c => c.player.id));
  const msg = JSON.stringify({ t: 'bq', id: ws.player.id, slot: ws.player.slot, host: match.host });
  match.clients.forEach(c => { if (c.readyState === 1) c.send(msg); });
}

function build3v3(match, parties) {
  const T = { blue: [], red: [] };
  for (const pt of parties) {
    if (pt.length > MAX_TEAM) {
      for (const p of pt) T[T.blue.length <= T.red.length ? 'blue' : 'red'].push(p);
      continue;
    }
    let side = T.blue.length <= T.red.length ? 'blue' : 'red';
    const other = side === 'blue' ? 'red' : 'blue';
    if (T[side].length + pt.length > MAX_TEAM && T[other].length + pt.length <= MAX_TEAM) side = other;
    T[side].push(...pt);
  }
  let bi = 0;
  for (const team of ['blue', 'red']) {
    for (let i = 0; i < 3; i++) {
      const p = T[team][i], slot = (team === 'blue' ? 0 : 3) + i;
      if (p) { p.slot = slot; match.slots.push({ slot, team, id: p.id, n: p.name, h: p.hero, pd: p.pid || '', cd: p.card || '', bot: false }); }
      else match.slots.push({ slot, team, id: null, n: BOT_NAMES[bi++ % BOT_NAMES.length], h: BOT_HEROES[Math.floor(Math.random() * BOT_HEROES.length)], bot: true });
    }
  }
}
function buildShowdown(match, parties, cfg) {
  const teams = Array.from({ length: cfg.teams }, () => []);
  const fit = n => { let best = -1, bl = -1; teams.forEach((t, i) => { if (t.length + n <= cfg.size && t.length > bl) { best = i; bl = t.length; } }); return best; };
  for (const pt of parties) {
    const k = pt.length <= cfg.size ? fit(pt.length) : -1;
    if (k >= 0) { teams[k].push(...pt); continue; }
    for (const p of pt) { const t = fit(1); if (t >= 0) teams[t].push(p); }
  }
  let slot = 0, bi = 0;
  teams.forEach((t, gt) => {
    for (let m = 0; m < cfg.size; m++) {
      const p = t[m];
      if (p) { p.slot = slot; match.slots.push({ slot, gt, id: p.id, n: p.name, h: p.hero, pd: p.pid || '', cd: p.card || '', bot: false }); }
      else match.slots.push({ slot, gt, id: null, n: BOT_NAMES[bi++ % BOT_NAMES.length], h: BOT_HEROES[Math.floor(Math.random() * BOT_HEROES.length)], bot: true });
      slot++;
    }
  });
}
function sendStarts(match, only) {
  const mode = match.key, sdc = match.sdc, actual = match.mode;
  const info = s => ({ n: s.n, h: s.h, slot: s.slot, id: s.id, bot: s.bot, gt: s.gt, pd: s.pd || '', cd: s.cd || '' });
  for (const c of wss.clients) {
    if (!c.player || c.readyState !== 1) continue;
    if (only && !only.has(c)) continue;
    const mine = match.slots.find(s => s.id === c.player.id);
    if (!mine) continue;
    leaveMatch(c, false);
    c.rm = false;
    c.match = match; match.clients.add(c);
    const base = { t: 'start', mid: match.id, mode: actual, host: match.host, ranked: mode === 'ranked' ? 1 : 0, friendly: isFr(mode) ? 1 : 0 };
    if (sdc) {
      send(c, Object.assign(base, {
        sd: { v: mode.split(':')[1], teams: sdc.teams, size: sdc.size }, team: 'blue', me: { slot: mine.slot, team: 'blue', gt: mine.gt },
        allies: match.slots.filter(s => s.gt === mine.gt && s.slot !== mine.slot).map(info),
        enemies: match.slots.filter(s => s.gt !== mine.gt).map(info)
      }));
    } else {
      send(c, Object.assign(base, {
        team: mine.team, me: { slot: mine.slot, team: mine.team },
        allies: match.slots.filter(s => s.team === mine.team && s.slot !== mine.slot).map(info),
        enemies: match.slots.filter(s => s.team !== mine.team).map(info)
      }));
    }
  }
  if (match.clients.size) matches.add(match);
}
function rematch(old) {
  const only = new Set([...old.clients].filter(c => c.readyState === 1));
  const match = { id: ++matchId, mode: old.mode, key: old.key, sdc: old.sdc, clients: new Set(), slots: old.slots.map(x => Object.assign({}, x)), host: old.host, humans: old.humans };
  const hs = match.slots.filter(x => !x.bot).map(x => x.id).filter(id => [...only].some(c => c.player && c.player.id === id));
  match.host = hs.length ? Math.min(...hs) : 0;
  sendStarts(match, only);
}
function startMatch(mode, only) {
  const cap = capOf(mode);
  const take = [];
  let used = 0;
  const cand = only ? [only] : [...queue.entries()].filter(([c, r]) => roomMode(r) === mode);
  for (const e of cand) {
    const n = e[1].players.size;
    if (used + n <= cap) { take.push(e); used += n; }
  }
  if (pools[mode]) pools[mode].last = 0;
  if (!take.length) return;
  const parties = take.map(([c, r]) => [...r.players.values()]).sort((a, b) => b.length - a.length);
  const sdc = SD_CFG[mode];
  const actual = mode === 'ranked' ? TEAM_MODES[Math.floor(Math.random() * TEAM_MODES.length)] : (sdc ? 'showdown' : (isFr(mode) ? mode.split(':')[1] : mode));
  const match = { id: ++matchId, mode: actual, clients: new Set(), slots: [], host: 0 };
  if (sdc) buildShowdown(match, parties, sdc); else build3v3(match, parties);
  const humans = match.slots.filter(s => !s.bot);
  match.host = humans.length ? Math.min(...humans.map(s => s.id)) : 0;
  match.key = mode; match.sdc = sdc; match.humans = humans.length;
  sendStarts(match, null);
  if (match.clients.size) matches.add(match);
  take.forEach(([c, r]) => { r.players.forEach(p => { p.ready = false; }); queue.delete(c); });
}

// снимки состояния
setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) {
    let pruned = false;
    for (const [id, p] of room.players) if (now - p.last > 15000) { room.players.delete(id); pruned = true; }
    if (pruned) syncQueue(code, room);
  }
  const lefts = {};
  for (const [code, room] of [...queue.entries()]) { const fm = roomMode(room); if (isFr(fm)) startMatch(fm, [code, room]); }
  for (const md of MODES) {
    if (isFr(md)) continue;
    const pool = pools[md], cnt = poolCount(md);
    if (!cnt) { pool.last = 0; pool.t0 = now; }
    else {
      if (cnt > pool.last) pool.t0 = now;
      pool.last = cnt;
      if (cnt >= capOf(md) || now - pool.t0 >= MM_WAIT) startMatch(md);
    }
    lefts[md] = Math.max(0, Math.ceil((MM_WAIT - (now - pool.t0)) / 1000));
  }
  for (const [code, room] of rooms) {
    const list = [...room.players.values()].map(p => ({ id: p.id, n: p.name, h: p.hero, tm: p.team, x: p.x, z: p.z, a: p.a, hp: p.hp, mx: p.max, al: p.alive, rd: p.ready ? 1 : 0, tr: p.tr || 0, pd: p.pid || '' }));
    const msg = JSON.stringify({ t: 'snap', p: list, ts: now, lead: roomLead(room), md: roomMode(room), mm: (queue.has(code) && !isFr(roomMode(room))) ? (() => { const md = roomMode(room); return { n: poolCount(md), left: lefts[md], mode: md, cap: capOf(md) }; })() : null });
    for (const c of wss.clients) if (c.room === room && c.readyState === 1) c.send(msg);
  }
}, TICK_MS);

// проверка живых соединений
setInterval(() => {
  for (const c of wss.clients) {
    if (!c.isAlive) { c.terminate(); continue; }
    c.isAlive = false; c.ping();
  }
}, 20000);

server.listen(PORT, () => console.log('Arena Rift server on port ' + PORT));
