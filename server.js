// Arena Rift — простой онлайн-сервер (Node.js + ws)
// Комнаты по коду, до 6 игроков (3 синих + 3 красных), рассылка снимков 15 раз/сек.
const http = require('http');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const TICK_MS = 66;          // ~15 снимков в секунду
const MAX_PER_ROOM = 6;
const rooms = new Map();     // code -> { players:Map, created }
let nextId = 1;

const server = http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    let players = 0; rooms.forEach(r => players += r.players.size);
    return res.end(JSON.stringify({ ok: true, rooms: rooms.size, players }));
  }
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Arena Rift server is running');
});

const wss = new WebSocketServer({ server });

function cleanCode(c) { return String(c || 'PUBLIC').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8) || 'PUBLIC'; }
function num(v, d = 0) { v = Number(v); return Number.isFinite(v) ? v : d; }
function send(ws, obj) { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); }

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
      ws.player = {
        id, name: String(m.name || 'Игрок').slice(0, 12), hero: String(m.hero || 'fighter').slice(0, 12),
        team: blue <= room.players.size - blue ? 'blue' : 'red',
        x: 0, z: 0, a: 0, hp: 100, max: 100, alive: true, shots: 0, last: Date.now()
      };
      ws.room = room; room.players.set(id, ws.player); ws.code = code;
      send(ws, { t: 'welcome', id, team: ws.player.team, room: code });
      return;
    }
    if (!ws.player) return;
    const p = ws.player;

    if (m.t === 'state') {          // позиция и состояние бойца
      p.x = num(m.x); p.z = num(m.z); p.a = num(m.a);
      p.hp = num(m.hp, p.hp); p.max = num(m.max, p.max); p.alive = !!m.alive;
      p.hero = String(m.hero || p.hero).slice(0, 12); p.last = Date.now();
    } else if (m.t === 'shoot') {   // выстрел, чтобы остальные увидели снаряд
      const ev = { t: 'shoot', id: p.id, x: num(m.x), z: num(m.z), a: num(m.a), dmg: num(m.dmg) };
      for (const c of wss.clients) if (c !== ws && c.room === ws.room) send(c, ev);
    } else if (m.t === 'hit') {     // попадание: сообщаем жертве
      for (const c of wss.clients) if (c.room === ws.room && c.player && c.player.id === num(m.to)) send(c, { t: 'hit', from: p.id, dmg: Math.min(200, num(m.dmg)) });
    }
  });

  ws.on('close', () => {
    if (ws.room && ws.player) {
      ws.room.players.delete(ws.player.id);
      if (ws.room.players.size === 0) rooms.delete(ws.code);
    }
  });
});

// снимки состояния
setInterval(() => {
  for (const [code, room] of rooms) {
    const now = Date.now();
    for (const [id, p] of room.players) if (now - p.last > 15000) room.players.delete(id);
    const list = [...room.players.values()].map(p => ({ id: p.id, n: p.name, h: p.hero, tm: p.team, x: p.x, z: p.z, a: p.a, hp: p.hp, mx: p.max, al: p.alive }));
    const msg = JSON.stringify({ t: 'snap', p: list, ts: now });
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
