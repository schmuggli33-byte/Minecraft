/* VoxelCraft multiplayer server — one world, everyone joins the same server.
   Usage: node server.js (serves VoxelCraft_4.html on http://<ip>:3000)
   No npm packages needed. The world (seed, time, block edits) is saved to world.json. */
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const PORT = +process.env.PORT || 3000;
const HTML = path.join(__dirname, process.argv[2] || 'VoxelCraft_4.html');
const SAVE = path.join(__dirname, 'world.json');
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const TPS = 33.3;

let seed = (Math.random() * 1e9) | 0, time = 500, dirty = false;
const edits = new Map();
try {
  const d = JSON.parse(fs.readFileSync(SAVE, 'utf8'));
  seed = d.seed; time = d.time || 500;
  for (const e of d.edits) edits.set(e[0] + ',' + e[1] + ',' + e[2], [e[3], e[4]]);
  console.log('World loaded:', edits.size, 'block edits');
} catch (e) { console.log('New world, seed', seed); }
function save() {
  if (!dirty) return; dirty = false;
  const list = []; for (const [k, v] of edits) list.push([...k.split(',').map(Number), v[0], v[1]]);
  fs.writeFileSync(SAVE, JSON.stringify({ seed, time, edits: list }));
}

const clients = new Set(); let nextId = 1;
const joined = () => [...clients].filter(c => c.id);
const server = http.createServer((req, res) => {
  if (req.url === '/' || req.url.startsWith('/?')) {
    fs.readFile(HTML, (err, data) => {
      if (err) { res.writeHead(500); res.end('HTML not found: ' + HTML); return; }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end(data);
    });
  } else { res.writeHead(404); res.end('Not found'); }
});
function frame(obj) {
  const p = Buffer.from(JSON.stringify(obj)); let h;
  if (p.length < 126) h = Buffer.from([0x81, p.length]);
  else if (p.length < 65536) { h = Buffer.alloc(4); h[0] = 0x81; h[1] = 126; h.writeUInt16BE(p.length, 2); }
  else { h = Buffer.alloc(10); h[0] = 0x81; h[1] = 127; h.writeBigUInt64BE(BigInt(p.length), 2); }
  return Buffer.concat([h, p]);
}
const broadcast = (o, except) => { const f = frame(o); for (const c of joined()) if (c !== except && !c.sock.destroyed) c.sock.write(f); };
let lastSleepKey = '';
function checkSleep() {
  const ps = joined(); if (!ps.length) return;
  const n = ps.filter(c => c.sleep).length;
  if (n === ps.length) {
    time = 0; dirty = true;
    for (const c of ps) c.sleep = false;
    lastSleepKey = ''; broadcast({ t: 'time', time, skipped: true }); return;
  }
  const key = n + '/' + ps.length;
  if (key !== lastSleepKey) { lastSleepKey = key; broadcast({ t: 'sleepers', n, total: ps.length }); }
}
const num = v => typeof v === 'number' && isFinite(v);
function handle(c, text) {
  let m; try { m = JSON.parse(text); } catch (e) { return; }
  if (m.t === 'join' && !c.id) {
    const name = String(m.name || '').replace(/[^\w äöüÄÖÜß-]/g, '').trim().slice(0, 16);
    if (!name) return c.sock.write(frame({ t: 'error', msg: 'Ungültiger Name' }));
    if (joined().some(o => o.name.toLowerCase() === name.toLowerCase()))
      return c.sock.write(frame({ t: 'error', msg: 'Name ist schon vergeben' }));
    c.id = nextId++; c.name = name; c.sleep = false;
    const list = []; for (const [k, v] of edits) list.push([...k.split(',').map(Number), v[0], v[1]]);
    c.sock.write(frame({ t: 'welcome', id: c.id, seed, time, edits: list,
      players: joined().filter(o => o !== c).map(o => ({ id: o.id, name: o.name })) }));
    broadcast({ t: 'join', id: c.id, name }, c);
    console.log(name, 'joined (' + joined().length + ' online)');
    lastSleepKey = ''; checkSleep(); return;
  }
  if (!c.id) return;
  if (m.t === 'pos' && [m.x, m.y, m.z, m.yaw, m.pitch].every(num)) {
    c.p = { id: c.id, x: m.x, y: m.y, z: m.z, yaw: m.yaw, pitch: m.pitch, dim: m.dim === 'nether' ? 'nether' : 'overworld' };
  } else if (m.t === 'blocks' && Array.isArray(m.list)) {
    const out = [];
    for (const b of m.list.slice(0, 2000)) {
      if (!Array.isArray(b) || b.length < 5 || !b.every(Number.isInteger)) continue;
      const k = b[0] + ',' + b[1] + ',' + b[2], prev = edits.get(k);
      if (prev && prev[0] === b[3] && prev[1] === b[4]) continue;
      edits.set(k, [b[3], b[4]]); out.push(b); dirty = true;
    }
    if (out.length) broadcast({ t: 'blocks', list: out }, c);
  } else if (m.t === 'sleep') {
    c.sleep = !!m.on && (time % 24000) >= 11500; checkSleep();
  }
}
function parse(c, chunk) {
  c.buf = Buffer.concat([c.buf, chunk]);
  for (;;) {
    const b = c.buf; if (b.length < 2) return;
    const op = b[0] & 15, masked = b[1] & 128; let len = b[1] & 127, off = 2;
    if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; }
    else if (len === 127) { if (b.length < 10) return; len = Number(b.readBigUInt64BE(2)); off = 10; }
    if (len > 8e6) { c.sock.destroy(); return; }
    const need = off + (masked ? 4 : 0) + len; if (b.length < need) return;
    let payload = Buffer.from(b.slice(off + (masked ? 4 : 0), need));
    if (masked) { const k = b.slice(off, off + 4); for (let i = 0; i < payload.length; i++) payload[i] ^= k[i & 3]; }
    c.buf = b.slice(need);
    if (op === 8) { c.sock.end(); return; }
    if (op === 9) c.sock.write(Buffer.concat([Buffer.from([0x8a, payload.length]), payload]));
    else if (op === 1) handle(c, payload.toString());
  }
}
server.on('upgrade', (req, sock) => {
  const key = req.headers['sec-websocket-key'];
  if (!key) return sock.destroy();
  const acc = crypto.createHash('sha1').update(key + GUID).digest('base64');
  sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + acc + '\r\n\r\n');
  const c = { sock, buf: Buffer.alloc(0), id: 0, name: '', sleep: false, p: null };
  clients.add(c);
  sock.on('data', d => { try { parse(c, d); } catch (e) { sock.destroy(); } });
  const bye = () => {
    if (!clients.delete(c)) return;
    if (c.id) { broadcast({ t: 'leave', id: c.id, name: c.name }); console.log(c.name, 'left'); lastSleepKey = ''; checkSleep(); }
  };
  sock.on('close', bye); sock.on('error', bye);
});
setInterval(() => {
  const list = joined().map(c => c.p).filter(Boolean);
  if (list.length > 1) broadcast({ t: 'players', list });
}, 50);
setInterval(() => { time = (time + TPS / 10) % 24000; }, 100);
setInterval(() => { if (joined().length) broadcast({ t: 'time', time }); }, 1000);
setInterval(save, 30000);
process.on('SIGINT', () => { dirty = true; save(); process.exit(0); });
server.listen(PORT, '0.0.0.0', () => console.log('VoxelCraft server listening on port ' + PORT));
