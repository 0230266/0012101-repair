'use strict';
/**
 * 车间扫码报修 —— 零依赖 Node.js + SQLite。
 * 工人扫设备上的二维码 → 手机打开报修页 → 提交；维修工在电脑看板接单、填方案、扣备件。
 * 只给内网用，不要暴露到公网。
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const ROOT = __dirname;
const PUBLIC = path.join(ROOT, 'public');
const DB_FILE = process.env.REPAIR_DB || path.join(ROOT, 'data', 'repair.db');
const PHOTO_DIR = path.join(path.dirname(DB_FILE), 'photos');
const PORT = Number(process.env.PORT || 8900);
const HOST = process.env.HOST || '0.0.0.0';
const MAX_BODY = 12 * 1024 * 1024;
const VERSION = '0.2.0';

fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });
fs.mkdirSync(PHOTO_DIR, { recursive: true });

const db = new DatabaseSync(DB_FILE);
db.exec(`
PRAGMA journal_mode = WAL;

CREATE TABLE IF NOT EXISTS devices (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  code     TEXT NOT NULL UNIQUE,
  name     TEXT NOT NULL,
  line     TEXT NOT NULL DEFAULT '',
  place    TEXT NOT NULL DEFAULT '',
  created  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tickets (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  no           TEXT NOT NULL UNIQUE,
  device_id    INTEGER NOT NULL REFERENCES devices(id),
  reporter     TEXT NOT NULL DEFAULT '',
  phone        TEXT NOT NULL DEFAULT '',
  level        TEXT NOT NULL DEFAULT 'normal',   -- normal / urgent / stop
  fault        TEXT NOT NULL,
  photo        TEXT NOT NULL DEFAULT '',
  status       TEXT NOT NULL DEFAULT 'open',     -- open / repairing / fixed / closed
  created      TEXT NOT NULL,
  accepted_at  TEXT,
  fixer        TEXT NOT NULL DEFAULT '',
  fixed_at     TEXT,
  solution     TEXT NOT NULL DEFAULT '',
  downtime_min INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_tickets_status ON tickets(status, created);
CREATE INDEX IF NOT EXISTS idx_tickets_device ON tickets(device_id);

CREATE TABLE IF NOT EXISTS parts (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  code    TEXT NOT NULL UNIQUE,
  name    TEXT NOT NULL,
  spec    TEXT NOT NULL DEFAULT '',
  stock   INTEGER NOT NULL DEFAULT 0,
  safety  INTEGER NOT NULL DEFAULT 0,
  price   INTEGER NOT NULL DEFAULT 0,   -- 分
  created TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS part_uses (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  ticket_id INTEGER NOT NULL,
  part_code TEXT NOT NULL,
  qty       INTEGER NOT NULL,
  created   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_uses_ticket ON part_uses(ticket_id);

CREATE TABLE IF NOT EXISTS check_items (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  name    TEXT NOT NULL UNIQUE,
  sort    INTEGER NOT NULL DEFAULT 0,
  active  INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS check_runs (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  device_id  INTEGER NOT NULL REFERENCES devices(id),
  shift      TEXT NOT NULL,
  checker    TEXT NOT NULL DEFAULT '',
  at         TEXT NOT NULL,
  day        TEXT NOT NULL,
  ok_count   INTEGER NOT NULL DEFAULT 0,
  ng_count   INTEGER NOT NULL DEFAULT 0,
  note       TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_runs_day ON check_runs(day, shift);
CREATE INDEX IF NOT EXISTS idx_runs_dev ON check_runs(device_id, day);

CREATE TABLE IF NOT EXISTS check_lines (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id    INTEGER NOT NULL,
  item_id   INTEGER NOT NULL,
  item_name TEXT NOT NULL,
  ok        INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_lines_run ON check_lines(run_id);
`);

const nowISO = () => new Date().toISOString();
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
};

function sendJSON(res, code, data) {
  const body = JSON.stringify(data);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(new Error('内容太大，照片请压小一点')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { reject(new Error('请求不是合法 JSON')); }
    });
    req.on('error', reject);
  });
}

function lanIP() {
  const ifs = os.networkInterfaces();
  for (const list of Object.values(ifs)) {
    for (const i of list || []) {
      if (i.family === 'IPv4' && !i.internal && !/^169\.254\./.test(i.address)) return i.address;
    }
  }
  return '127.0.0.1';
}

function savePhoto(dataUrl) {
  if (!dataUrl || typeof dataUrl !== 'string') return '';
  const m = dataUrl.match(/^data:image\/(png|jpeg|jpg|webp);base64,(.+)$/);
  if (!m) return '';
  const buf = Buffer.from(m[2], 'base64');
  if (!buf.length || buf.length > 8 * 1024 * 1024) return '';
  const ext = m[1] === 'png' ? '.png' : m[1] === 'webp' ? '.webp' : '.jpg';
  const name = crypto.randomUUID() + ext;
  fs.writeFileSync(path.join(PHOTO_DIR, name), buf);
  return name;
}

function nextNo() {
  const d = new Date();
  const ymd = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  const prefix = 'WX' + ymd;
  const last = db.prepare("SELECT no FROM tickets WHERE no LIKE ? ORDER BY no DESC LIMIT 1").get(prefix + '%');
  const seq = last ? Number(last.no.slice(prefix.length)) + 1 : 1;
  return prefix + String(seq).padStart(3, '0');
}

/* ---------------- 初始化示例数据 ---------------- */

function seed() {
  const c = db.prepare('SELECT COUNT(*) AS c FROM devices').get().c;
  if (!c) {
    const ins = db.prepare('INSERT INTO devices (code, name, line, place, created) VALUES (?, ?, ?, ?, ?)');
    [
      ['CNC-001', '立式加工中心', '一车间 · 1 号线', 'A 区 3 号位'],
      ['ZS-002', '注塑机 160T', '二车间 · 2 号线', 'B 区 5 号位'],
      ['KB-003', '螺杆空压机', '动力房', '空压站 1 号'],
      ['TM-004', '六轴机械手', '二车间 · 2 号线', 'B 区 6 号位'],
    ].forEach((r) => ins.run(r[0], r[1], r[2], r[3], nowISO()));
  }
  const p = db.prepare('SELECT COUNT(*) AS c FROM parts').get().c;
  if (!p) {
    const ins = db.prepare('INSERT INTO parts (code, name, spec, stock, safety, price, created) VALUES (?, ?, ?, ?, ?, ?, ?)');
    [
      ['P-6205', '深沟球轴承', '6205-2RS', 12, 4, 1800],
      ['P-PROX', '接近开关', 'M12 NPN', 8, 3, 4200],
      ['P-SEAL', '油封', 'TC 35×52×7', 20, 6, 650],
      ['P-BELT', '三角皮带', 'B-1250', 6, 2, 2600],
    ].forEach((r) => ins.run(r[0], r[1], r[2], r[3], r[4], r[5], nowISO()));
  }
  const ci = db.prepare('SELECT COUNT(*) AS c FROM check_items').get().c;
  if (!ci) {
    const ins = db.prepare('INSERT INTO check_items (name, sort) VALUES (?, ?)');
    ['油位 / 油压', '异响 / 振动', '温度', '气路 / 液压泄漏', '安全防护罩', '清洁与紧固']
      .forEach((n, i) => ins.run(n, i));
  }
}
seed();

/* ---------------- 业务 ---------------- */

function listDevices() {
  return db.prepare(`
    SELECT d.*,
      (SELECT COUNT(*) FROM tickets t WHERE t.device_id = d.id AND t.status IN ('open','repairing')) AS active,
      (SELECT COUNT(*) FROM tickets t WHERE t.device_id = d.id AND t.created >= ?) AS month_cnt,
      (SELECT MAX(t.created) FROM tickets t WHERE t.device_id = d.id) AS last_at
    FROM devices d ORDER BY d.code
  `).all(monthStart());
}

function monthStart() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-01`;
}

function listTickets({ status, deviceId } = {}) {
  const where = [];
  const args = [];
  if (status) { where.push('t.status = ?'); args.push(status); }
  if (deviceId) { where.push('t.device_id = ?'); args.push(Number(deviceId)); }
  const sql = `
    SELECT t.*, d.code AS device_code, d.name AS device_name, d.line, d.place
    FROM tickets t JOIN devices d ON d.id = t.device_id
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY CASE t.status WHEN 'open' THEN 0 WHEN 'repairing' THEN 1 WHEN 'fixed' THEN 2 ELSE 3 END,
             t.created DESC
    LIMIT 200`;
  const rows = db.prepare(sql).all(...args);
  return rows.map((r) => ({ ...r, photoUrl: r.photo ? '/photo/' + r.photo : '' }));
}

function stats(days = 7) {
  const from = new Date(Date.now() - days * 86400000).toISOString();
  const today = new Date().toISOString().slice(0, 10);
  const todayCnt = db.prepare('SELECT COUNT(*) AS c FROM tickets WHERE created >= ?').get(today + 'T00:00:00').c;
  const byStatus = {};
  for (const r of db.prepare('SELECT status, COUNT(*) AS c FROM tickets GROUP BY status').all()) byStatus[r.status] = r.c;
  const avg = db.prepare("SELECT AVG(downtime_min) AS m, COUNT(*) AS c FROM tickets WHERE status IN ('fixed','closed') AND fixed_at >= ?").get(from);
  const top = db.prepare(`
    SELECT d.code, d.name, COUNT(*) AS c FROM tickets t JOIN devices d ON d.id = t.device_id
    WHERE t.created >= ? GROUP BY d.id ORDER BY c DESC LIMIT 5`).all(from);
  const partsTop = db.prepare(`
    SELECT pu.part_code, p.name, SUM(pu.qty) AS q FROM part_uses pu
    LEFT JOIN parts p ON p.code = pu.part_code WHERE pu.created >= ? GROUP BY pu.part_code ORDER BY q DESC LIMIT 5`).all(from);
  const level = db.prepare(`
    SELECT level, COUNT(*) AS c FROM tickets WHERE created >= ? GROUP BY level`).all(from);
  return {
    days, today: todayCnt, byStatus,
    avgDowntime: Math.round(avg.m || 0), fixedCount: avg.c || 0,
    top, partsTop, level,
  };
}

/* ---------------- 设备点检 ---------------- */

const SHIFTS = ['夜班', '早班', '中班'];   // 00-08 / 08-16 / 16-24

function localDay(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function shiftOf(d = new Date()) {
  const h = d.getHours();
  if (h >= 8 && h < 16) return '早班';
  if (h >= 16) return '中班';
  return '夜班';
}

function shiftIndex(s) {
  return Math.max(0, SHIFTS.indexOf(s));
}

function listCheckItems() {
  return db.prepare('SELECT * FROM check_items WHERE active = 1 ORDER BY sort, id').all();
}

function createCheck(body) {
  const code = String(body.deviceCode || body.code || '').trim();
  const dev = db.prepare('SELECT * FROM devices WHERE code = ?').get(code);
  if (!dev) throw new Error('设备编号不存在：' + (code || '空'));

  const items = listCheckItems();
  if (!items.length) throw new Error('还没有点检项，先去后台加');

  const ngSet = new Set((Array.isArray(body.ng) ? body.ng : []).map(String));
  const at = nowISO();
  const shift = SHIFTS.includes(body.shift) ? body.shift : shiftOf();

  db.exec('BEGIN');
  let runId = 0;
  try {
    const info = db.prepare(`INSERT INTO check_runs (device_id, shift, checker, at, day, ok_count, ng_count, note)
                             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(dev.id, shift, String(body.checker || '').slice(0, 30), at, localDay(),
        items.length - ngSet.size, ngSet.size, String(body.note || '').slice(0, 200));
    runId = Number(info.lastInsertRowid);

    const insLine = db.prepare('INSERT INTO check_lines (run_id, item_id, item_name, ok) VALUES (?, ?, ?, ?)');
    for (const it of items) insLine.run(runId, it.id, it.name, ngSet.has(it.name) ? 0 : 1);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }

  return {
    id: runId, device: dev.code, deviceName: dev.name, shift,
    okCount: items.length - ngSet.size, ngCount: ngSet.size,
    ng: [...ngSet],
  };
}

function checkBoard(day) {
  const d = day || localDay();
  const devs = db.prepare('SELECT id, code, name, line, place FROM devices ORDER BY code').all();
  const runs = db.prepare('SELECT * FROM check_runs WHERE day = ? ORDER BY at').all(d);
  const cur = shiftOf();
  const passed = SHIFTS.filter((s) => shiftIndex(s) <= shiftIndex(cur));

  const rows = devs.map((dv) => {
    const cells = {};
    for (const s of SHIFTS) {
      const hit = runs.filter((r) => r.device_id === dv.id && r.shift === s).pop();
      const due = passed.includes(s);
      cells[s] = hit
        ? { done: true, at: hit.at, checker: hit.checker, ok: hit.ok_count, ng: hit.ng_count, note: hit.note }
        : { done: false, due };
    }
    return { ...dv, cells };
  });

  let should = 0, done = 0;
  for (const r of rows) for (const s of passed) {
    should += 1;
    if (r.cells[s].done) done += 1;
  }

  const abnormal = runs.filter((r) => r.ng_count > 0)
    .map((r) => {
      const dv = devs.find((x) => x.id === r.device_id);
      const lines = db.prepare('SELECT item_name FROM check_lines WHERE run_id = ? AND ok = 0').all(r.id);
      return {
        device: dv ? dv.code : '?', deviceName: dv ? dv.name : '', shift: r.shift,
        at: r.at, checker: r.checker, note: r.note,
        items: lines.map((l) => l.item_name),
      };
    });

  return {
    day: d, shift: cur, shifts: SHIFTS, passed,
    items: listCheckItems(),
    rows,
    kpi: { should, done, miss: Math.max(0, should - done), abnormal: abnormal.length },
    abnormal,
  };
}

function addCheckItem(name) {
  const n = String(name || '').trim();
  if (!n) throw new Error('点检项名称不能为空');
  if (n.length > 40) throw new Error('名称太长了，40 个字以内');
  const dup = db.prepare('SELECT id FROM check_items WHERE name = ?').get(n);
  if (dup) throw new Error('这一项已经有了');
  db.prepare('INSERT INTO check_items (name, sort) VALUES (?, ?)')
    .run(n, (db.prepare('SELECT MAX(sort) AS m FROM check_items').get().m || 0) + 1);
  return { ok: true };
}

function deviceChecks(code, limit = 20) {
  const dev = db.prepare('SELECT * FROM devices WHERE code = ?').get(String(code || ''));
  if (!dev) throw new Error('设备编号不存在');
  const runs = db.prepare('SELECT * FROM check_runs WHERE device_id = ? ORDER BY at DESC LIMIT ?').all(dev.id, Number(limit));
  return runs.map((r) => {
    const lines = db.prepare('SELECT item_name, ok FROM check_lines WHERE run_id = ?').all(r.id);
    return { ...r, ng: lines.filter((l) => !l.ok).map((l) => l.item_name) };
  });
}

function acceptTicket(id, fixer) {
  const t = db.prepare('SELECT * FROM tickets WHERE id = ?').get(Number(id));
  if (!t) throw new Error('工单不存在');
  if (t.status !== 'open') throw new Error('这张单已经接过了');
  db.prepare("UPDATE tickets SET status='repairing', fixer=?, accepted_at=? WHERE id=?").run(String(fixer || ''), nowISO(), t.id);
  return db.prepare('SELECT * FROM tickets WHERE id = ?').get(t.id);
}

function fixTicket(id, { solution, downtimeMin, parts }) {
  const t = db.prepare('SELECT * FROM tickets WHERE id = ?').get(Number(id));
  if (!t) throw new Error('工单不存在');
  if (t.status !== 'repairing' && t.status !== 'open') throw new Error('这张单还没接，接单后才能填维修记录');

  const list = Array.isArray(parts) ? parts.filter((p) => p && p.code && Number(p.qty) > 0) : [];
  // 先查库存，别扣一半留一半
  for (const p of list) {
    const row = db.prepare('SELECT * FROM parts WHERE code = ?').get(String(p.code));
    if (!row) throw new Error('备件不存在：' + p.code);
    if (row.stock < Number(p.qty)) throw new Error(`${row.name} 库存只有 ${row.stock}，不够 ${p.qty}`);
  }

  db.exec('BEGIN');
  try {
    const ins = db.prepare('INSERT INTO part_uses (ticket_id, part_code, qty, created) VALUES (?, ?, ?, ?)');
    const cut = db.prepare('UPDATE parts SET stock = stock - ? WHERE code = ?');
    for (const p of list) {
      ins.run(t.id, String(p.code), Number(p.qty), nowISO());
      cut.run(Number(p.qty), String(p.code));
    }
    db.prepare(`UPDATE tickets SET status='fixed', fixed_at=?, solution=?, downtime_min=? WHERE id=?`)
      .run(nowISO(), String(solution || ''), Number(downtimeMin || 0), t.id);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return db.prepare('SELECT * FROM tickets WHERE id = ?').get(t.id);
}

function closeTicket(id) {
  const t = db.prepare('SELECT * FROM tickets WHERE id = ?').get(Number(id));
  if (!t) throw new Error('工单不存在');
  db.prepare("UPDATE tickets SET status='closed' WHERE id=?").run(t.id);
  return db.prepare('SELECT * FROM tickets WHERE id = ?').get(t.id);
}

function createTicket(body) {
  const code = String(body.deviceCode || body.code || '').trim();
  const dev = db.prepare('SELECT * FROM devices WHERE code = ?').get(code);
  if (!dev) throw new Error('设备编号不存在：' + (code || '空'));
  const fault = String(body.fault || '').trim();
  if (!fault) throw new Error('故障描述不能为空');
  if (fault.length > 500) throw new Error('故障描述太长了，简单说一句就行');
  const level = ['normal', 'urgent', 'stop'].includes(body.level) ? body.level : 'normal';
  const photo = savePhoto(body.photo);
  const no = nextNo();
  db.prepare(`INSERT INTO tickets (no, device_id, reporter, phone, level, fault, photo, status, created)
              VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?)`)
    .run(no, dev.id, String(body.reporter || '').slice(0, 30), String(body.phone || '').slice(0, 20), level, fault, photo, nowISO());
  return db.prepare('SELECT * FROM tickets WHERE no = ?').get(no);
}

/* ---------------- 路由 ---------------- */

async function handleApi(req, res, url) {
  const p = url.pathname;
  const m = req.method;
  const q = (k, d = null) => (url.searchParams.has(k) ? url.searchParams.get(k) : d);

  if (p === '/api/net' && m === 'GET') {
    return sendJSON(res, 200, { ip: lanIP(), port: PORT, base: `http://${lanIP()}:${PORT}` });
  }
  if (p === '/api/devices' && m === 'GET') {
    return sendJSON(res, 200, { devices: listDevices() });
  }
  if (p === '/api/devices' && m === 'POST') {
    const b = await readBody(req);
    const code = String(b.code || '').trim();
    const name = String(b.name || '').trim();
    if (!code || !name) throw new Error('设备编号和名称都要填');
    db.prepare('INSERT INTO devices (code, name, line, place, created) VALUES (?, ?, ?, ?, ?)')
      .run(code, name, String(b.line || ''), String(b.place || ''), nowISO());
    return sendJSON(res, 200, { ok: true });
  }
  if (p === '/api/tickets' && m === 'GET') {
    return sendJSON(res, 200, { tickets: listTickets({ status: q('status'), deviceId: q('deviceId') }) });
  }
  if (p === '/api/tickets' && m === 'POST') {
    const b = await readBody(req);
    const t = createTicket(b);
    return sendJSON(res, 200, { ok: true, ticket: t, title: '报修成功' });
  }
  const mAccept = p.match(/^\/api\/tickets\/(\d+)\/accept$/);
  if (mAccept && m === 'POST') {
    const b = await readBody(req);
    return sendJSON(res, 200, { ok: true, ticket: acceptTicket(mAccept[1], b.fixer) });
  }
  const mFix = p.match(/^\/api\/tickets\/(\d+)\/fix$/);
  if (mFix && m === 'POST') {
    const b = await readBody(req);
    return sendJSON(res, 200, { ok: true, ticket: fixTicket(mFix[1], b) });
  }
  const mClose = p.match(/^\/api\/tickets\/(\d+)\/close$/);
  if (mClose && m === 'POST') {
    return sendJSON(res, 200, { ok: true, ticket: closeTicket(mClose[1]) });
  }
  if (p === '/api/checkboard' && m === 'GET') {
    return sendJSON(res, 200, checkBoard(q('day')));
  }
  if (p === '/api/checkitems' && m === 'GET') {
    return sendJSON(res, 200, { items: listCheckItems() });
  }
  if (p === '/api/checkitems' && m === 'POST') {
    const b = await readBody(req);
    return sendJSON(res, 200, addCheckItem(b.name));
  }
  if (p === '/api/checks' && m === 'GET') {
    return sendJSON(res, 200, { checks: deviceChecks(q('device'), q('limit', 20)) });
  }
  if (p === '/api/checks' && m === 'POST') {
    const b = await readBody(req);
    const r = createCheck(b);
    return sendJSON(res, 200, { ok: true, run: r, title: '点检已记录' });
  }
  if (p === '/api/stats' && m === 'GET') {
    return sendJSON(res, 200, stats(Number(q('days', 7))));
  }
  if (p === '/api/parts' && m === 'GET') {
    return sendJSON(res, 200, { parts: db.prepare('SELECT * FROM parts ORDER BY code').all() });
  }
  if (p === '/api/parts' && m === 'POST') {
    const b = await readBody(req);
    if (!String(b.code || '').trim() || !String(b.name || '').trim()) throw new Error('编号和名称都要填');
    db.prepare('INSERT INTO parts (code, name, spec, stock, safety, price, created) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(String(b.code).trim(), String(b.name).trim(), String(b.spec || ''), Number(b.stock || 0), Number(b.safety || 0), Number(b.price || 0) * 100, nowISO());
    return sendJSON(res, 200, { ok: true });
  }
  return sendJSON(res, 404, { error: '没有这个接口' });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname === '/healthz') {
      return sendJSON(res, 200, { status: 'ok', version: VERSION, uptime: Math.round(process.uptime()) });
    }
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);

    if (url.pathname.startsWith('/photo/')) {
      const name = url.pathname.replace('/photo/', '');
      if (name.includes('/') || name.includes('..')) return sendJSON(res, 400, { error: 'bad name' });
      const full = path.join(PHOTO_DIR, name);
      if (!fs.existsSync(full)) return sendJSON(res, 404, { error: '照片不在了' });
      res.writeHead(200, { 'content-type': MIME[path.extname(name)] || 'application/octet-stream', 'cache-control': 'max-age=86400' });
      return res.end(fs.readFileSync(full));
    }

    let rel = url.pathname === '/' ? 'board.html'
      : url.pathname === '/r' ? 'report.html'
      : url.pathname === '/c' ? 'check.html'
      : url.pathname.replace(/^\/+/, '');
    const full = path.join(PUBLIC, rel);
    if (!full.startsWith(PUBLIC)) return notFound(res);
    if (!fs.existsSync(full) || fs.statSync(full).isDirectory()) return notFound(res);
    res.writeHead(200, { 'content-type': MIME[path.extname(full).toLowerCase()] || 'application/octet-stream', 'cache-control': 'no-store' });
    return res.end(fs.readFileSync(full));
  } catch (e) {
    sendJSON(res, 400, { error: e.message || '出错了' });
  }
});

function notFound(res) {
  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
  res.end('404');
}

server.listen(PORT, HOST, () => {
  console.log(`车间扫码报修 v${VERSION}`);
  console.log(`看板  http://${lanIP()}:${PORT}/`);
  console.log(`报修  http://${lanIP()}:${PORT}/r?d=CNC-001`);
  console.log(`点检  http://${lanIP()}:${PORT}/c?d=CNC-001`);
  console.log(`库    ${DB_FILE}`);
});
