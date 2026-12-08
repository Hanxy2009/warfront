#!/usr/bin/env node
// rw-online server.js —— 战争风云 v4.8.x online 房间服务器
// 架构：服务器权威仿真（game-core.js 无浏览器 headless 运行）+ 快照下行 + 指令上行
// v4.8.9-online：10Hz 快帧（仅变化单位增量，供客户端插值/轨迹预测）+ 1.5s 基准存档快照
//                 + 对局自动录制/回放库 + 云存档 + CORS（本文件唯一外部依赖：随包分发的纯 JS ws）
//
// 协议（JSON 文本帧）：
//   C→S {t:'hello',name} {t:'create',name,mode,ais,fog} {t:'join',room,role,name}
//        {t:'snapReq'} {t:'cmd',cmd,args} {t:'chat',text} {t:'leave'} {t:'ping',id}
//   S→C {t:'welcome',...} {t:'joined',room,you,snapMs,ffMs}
//        {t:'snap',seq,full,time,mode,data}      基准存档快照（full 含地形）
//        {t:'ff',seq,time,u:[[id,x,y,a]...],n:[...],d:[id...]?,p:[credits...]}  快帧
//        {t:'cmdAck',...} {t:'chat',...} {t:'speed',v} {t:'roomOver'} {t:'roomClosed'} {t:'pong',id}
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');
const zlib = require('zlib');
const { WebSocketServer } = require('ws');
const { createGameContext } = require('./shim');
const { Room, BASELINE_MS, FF_MS, REPLAY_MAX_FILES, REPLAY_MAX_FRAMES, REPLAY_DIR } = require('./room.js');

const VERSION = '5.8.12-online';
const PORT = parseInt(process.env.RW_PORT || '8089', 10);
const CORE = path.join(__dirname, 'game-core.js');
const CLIENT_DIR = path.join(__dirname, '..', 'client');
const CLOUD_DIR = path.join(__dirname, 'cloudsaves');
const MAX_ROOMS = parseInt(process.env.RW_MAX_ROOMS || '10', 10);   // v4.8.17：上限 4→10
const ROOM_IDLE_MS = 30 * 60 * 1000;                                  // 空房回收
const CLOUD_MAX_FILES = 60;

for (const d of [REPLAY_DIR, CLOUD_DIR]) if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });

const coreCode = fs.readFileSync(CORE, 'utf8');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.ico': 'image/x-icon', '.svg': 'image/svg+xml' };
const log = (msg) => console.log(`[${new Date().toLocaleTimeString('zh-CN', { hour12: false })}] ${msg}`);

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

// ---------------- 房间句柄：主进程 / worker 两种承载的统一接口 ----------------
// v4.8.10：默认每个房间跑在独立 worker 线程（Node 单线程下多房会互相抢 CPU，
//           一个房的高倍速仿真会拖慢其它房的 tick 与指令响应；Pi 4B 四核可真正并行）
const { Worker } = require('worker_threads');
const USE_WORKERS = (process.env.RW_WORKER_ROOMS || '1') !== '0';

class InProcRoom {          // 主进程内直接跑（回退模式 / 调试用）
  constructor(cfg){
    this.room = new Room(cfg);
    this.clients = this.room.clients;
    this.id = this.room.id;
    this.mode = this.room.mode;   // v4.8.13：补透传 mode——join() 依赖它授予指挥官（此前回退模式建房只会得到观战）
  }
  describe(){ return this.room.describe(); }
  command(client, cmd, args, cb){ const r = this.room.command(client, cmd, args); cb(r.ok, r.result); }
  broadcast(obj){ this.room.broadcast(obj); }
  destroy(){ this.room.destroy(); }
  addClient(ws, role){ ws.rwRole = role; this.room.clients.add(ws); }
  removeClient(ws){ this.room.clients.delete(ws); }
  finalizeReplay(){ return this.room.finalizeReplay(); }
}

class WorkerRoom {          // 房间跑在 worker 线程
  constructor(cfg){
    this.clients = new Set();          // 主线程侧真实客户端
    this.clientMap = new Map();        // clientId -> ws
    this.seq = 0;
    this.cmdSeq = 0;
    this.cmdWaiters = new Map();
    this.desc = { id: 'w' + Date.now().toString(36), name: cfg.name || '房间', mode: (cfg.mode === 'spectate' ? 'spectate' : 'battle'), players: 0, commanders: 0, time: 0, status: 'booting',
      map: cfg.map || cfg.mapId || null, size: cfg.size || cfg.mapSize || null, rule: cfg.rule || (['battle', 'spectate'].includes(cfg.mode) ? null : (cfg.mode || null)) || null, hidden: !!cfg.hidden, host: String(cfg.host || '').slice(0, 16) };   // v5.0.2：就绪前也带全大厅字段
    this.id = this.desc.id;
    this.mode = this.desc.mode;
    this.name = this.desc.name;
    this.ready = new Promise((res, rej) => { this._res = res; this._rej = rej; });
    this.worker = new Worker(path.join(__dirname, 'room-worker.js'), { workerData: { cfg } });
    this.worker.on('message', (m) => this.onMsg(m));
    this.worker.on('error', (e) => { log('房间 worker 出错: ' + e.message); this._rej(e); });
    this.worker.on('exit', (code) => {
      if (code !== 0 && this.status !== 'closed') {
        log('房间 worker 异常退出 code=' + code + ' → 清理死房 ' + this.id);
        this.status = 'closed';
        // v4.8.13 审查修复：从注册表删除并广播，玩家不再进死房
        for (const [rid, r] of rooms) if (r === this) { rooms.delete(rid); break; }
        for (const c of this.clients) { try { c.send(JSON.stringify({ t: 'roomClosed', reason: '房间进程异常退出' })); c.rwRoom = null; } catch (e) {} }
        this.clients.clear();
        for (const w of this.cmdWaiters.values()) { try { w(false, '房间已退出'); } catch (e) {} }
        this.cmdWaiters.clear();
      }
    });
  }
  onMsg(m){
    if(m.t === 'ready'){ this.id = m.id; this.desc = m.desc; this.mode = m.desc.mode; this.name = m.desc.name; this.status = 'running'; this._res(this); }
    else if(m.t === 'fatal'){ log('房间 worker 致命错误: ' + m.error); this._rej(new Error(m.error)); }
    else if(m.t === 'status'){ this.desc = m.desc; this.status = m.desc.status; }
    else if(m.t === 'to'){ const c = this.clientMap.get(m.id); if(c && c.readyState === 1) c.send(m.data); }
    else if(m.t === 'cmdAck'){ const w = this.cmdWaiters.get(m.reqId); if(w){ this.cmdWaiters.delete(m.reqId); w(m.ok, m.result); } }
  }
  describe(){ return Object.assign({}, this.desc, { players: this.clients.size }); }
  sendSnap(ws, full){
    // v4.8.13 审查修复：worker 模式的 snapReq 转发（此前 TypeError 被吞、客户端永远收不到完整快照）
    const cid = ws ? ws.rwClientId : null;
    if(cid === null || cid === undefined) return;
    this.worker.postMessage({ t: 'snapReq', id: cid, full: !!full });
  }
  command(client, cmd, args, cb){
    const cid = client ? client.rwClientId : null;
    if(cid === null || cid === undefined){ cb(false, '客户端不在房间'); return; }
    const reqId = ++this.cmdSeq;
    this.cmdWaiters.set(reqId, cb);
    this.worker.postMessage({ t: 'cmd', clientId: cid, cmd, args: args || {}, reqId });
  }
  broadcast(obj){ this.worker.postMessage({ t: 'broadcast', obj }); }
  addClient(ws, role){
    ws.rwRole = role;
    const cid = ++this.seq;
    ws.rwClientId = cid;
    this.clients.add(ws);
    this.clientMap.set(cid, ws);
    this.worker.postMessage({ t: 'addClient', id: cid, role, needFull: !!ws.rwNeedFull });   // v4.8.13：rwNeedFull 传进 worker
  }
  removeClient(ws){
    const cid = ws.rwClientId;
    this.clients.delete(ws);
    if(cid !== undefined) this.clientMap.delete(cid);
    this.worker.postMessage({ t: 'removeClient', id: cid });
  }
  destroy(){
    this.status = 'closed';
    try { this.worker.postMessage({ t: 'destroy' }); } catch (e) {}
    // v4.8.13 审查修复：gzip 落盘在 Pi 上可达秒级，300ms 强杀会截断录制——放宽到 10s
    setTimeout(() => { try { this.worker.terminate(); } catch (e) {} }, 10000);
  }
  finalizeReplay(){ /* 回放由 worker 侧落盘 */ }
}

// ---------------- 房间管理 ----------------
const rooms = new Map();

function createRoom(cfg) {
  // v4.8.17：已结束(over)房间不算活房——从注册表清出（不再占列表与上限）
  for (const [rid, r] of rooms) {
    if (r.describe().status === 'over' && !r.keepAlive && (!r.clients || r.clients.size === 0)) {
      try { r.destroy(); } catch (e) {}
      rooms.delete(rid);
      log(`清理已结束房间 ${rid}（不占列表与上限）`);
    }
  }
  let liveRooms = 0;
  for (const r of rooms.values()) if (r.describe().status !== 'over') liveRooms++;
  if (liveRooms >= MAX_ROOMS) throw new Error(`进行中房间数已达上限 ${MAX_ROOMS}`);
  const r = USE_WORKERS ? new WorkerRoom(cfg) : new InProcRoom(cfg);
  r.keepAlive = !!cfg.keepAlive;   // v4.8.11：常驻房（演示房）不参与空房回收
  r.hiddenBy = cfg.hidden ? String(cfg.host || '').slice(0, 16) : null;   // v5.0.2：私密房可见性归属
  const tmpId = r.id;
  rooms.set(tmpId, r);
  if (USE_WORKERS) {
    // worker 就绪后房间 id 才是最终值 → 重新入表
    r.ready.then(() => { rooms.delete(tmpId); rooms.set(r.id, r); })
           .catch(() => { rooms.delete(tmpId); });
  }
  return r;
}

setInterval(() => {
  const now = Date.now();
  for (const [id, r] of rooms) {
    if (!r.clients.size) {
      // v4.8.17：已结束且无人的房间即时回收（不占列表与上限）
      if (!r.keepAlive && r.describe().status === 'over') { try { r.destroy(); } catch (e) {} rooms.delete(id); continue; }
      r.idleSince = r.idleSince || now;
      if (!r.keepAlive && now - r.idleSince > ROOM_IDLE_MS) { r.destroy(); rooms.delete(id); }
    } else r.idleSince = 0;
  }
}, 60 * 1000);

// ---------------- HTTP ----------------
function serveStatic(req, res) {
  let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (p === '/' || p === '/index.html' || p === '/client.html') p = '/rw-v5-online.html';   // v5.0.2：默认客户端
  const file = path.normalize(path.join(CLIENT_DIR, p));
  if (!file.startsWith(CLIENT_DIR)) { res.writeHead(403); return res.end('forbidden'); }
  fs.readFile(file, (err, buf) => {
    if (err) {
      // 在线版客户端未构建时回退到最新可用 html
      const fb = fs.readdirSync(CLIENT_DIR).filter(f => f.endsWith('.html') && !f.includes('online-module')).sort().pop();
      if (fb) return fs.readFile(path.join(CLIENT_DIR, fb), (e2, b2) => {
        if (e2) { res.writeHead(404); res.end('not found'); }
        else { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' }); res.end(b2); }
      });
      res.writeHead(404); return res.end('not found');
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(buf);
  });
}

function readBody(req, cb, cap) {
  let b = '';
  req.on('data', c => { b += c; if (b.length > (cap || 1048576)) req.destroy(); });
  req.on('end', () => cb(b));
}

function cloudTrim() {
  try {
    const files = fs.readdirSync(CLOUD_DIR).filter(f => f.endsWith('.json'))
      .map(f => ({ f, t: fs.statSync(path.join(CLOUD_DIR, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t);
    for (const x of files.slice(CLOUD_MAX_FILES)) fs.unlinkSync(path.join(CLOUD_DIR, x.f));
  } catch (e) {}
}

const KEY_RE = /^[A-Za-z0-9_-]{4,40}$/;

// ===== v5.1.7 admin（口令 X-RW-Admin = RW_ADMIN_TOKEN，默认仅内网可读） =====
const _rwLogBuf = [];
function _rwLog(line){ try{ _rwLogBuf.push({ t: Date.now(), s: String(line).slice(0, 500) }); if(_rwLogBuf.length > 400) _rwLogBuf.shift(); }catch(e){} }
const RW_ADMIN_OK = (req) => {
  const tok = process.env.RW_ADMIN_TOKEN || '';
  if (!tok) return false;
  return String(req.headers['x-rw-admin'] || '') === tok;
};
function _rwJson(res, code, obj){ try{ res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'X-RW-Admin, Content-Type' }); res.end(JSON.stringify(obj)); }catch(e){} }
function _rwAdminRoutes(req, res, url){
  const u = url.pathname;
  if (u === '/admin' || u === '/admin/') {
    try{ const html = fs.readFileSync(path.join(__dirname, '..', 'admin.html')); res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(html); return true; }catch(e){ _rwJson(res, 500, { ok:false, error:'admin.html 缺失' }); return true; }
  }
  if (u.startsWith('/api/admin/')) {
    if (req.method === 'OPTIONS') { _rwJson(res, 204, {}); return true; }
    if (!RW_ADMIN_OK(req)) { _rwJson(res, 403, { ok:false, error:'无管理口令' }); return true; }
    if (u === '/api/admin/logs') { const since = Number(url.searchParams.get('since') || 0); _rwJson(res, 200, { ok:true, logs: _rwLogBuf.filter(x => x.t > since) }); return true; }
    if (u === '/api/admin/announce' && req.method === 'POST') {
      let body = ''; req.on('data', c => body += c); req.on('end', () => {
        let text = ''; try{ text = String(JSON.parse(body || '{}').text || '').slice(0, 200); }catch(e){}
        if(!text){ _rwJson(res, 400, { ok:false, error:'text 为空' }); return; }
        let n = 0;
        try{ if (typeof rooms !== 'undefined' && rooms) for (const r of rooms.values()) { try{ r.broadcast({ t:'error', reason:'📢 ' + text }); n++; }catch(e){} } }catch(e){}
        _rwLog('announce: ' + text);
        _rwJson(res, 200, { ok:true, rooms: n });
      });
      return true;
    }
    if (u === '/api/admin/config' && req.method === 'POST') {
      let body = ''; req.on('data', c => body += c); req.on('end', () => {
        let o = {}; try{ o = JSON.parse(body || '{}'); }catch(e){}
        const ff = Number(o.ffMs), sn = Number(o.snapMs);
        if (ff && ff >= 50 && ff <= 5000) { global.RW_FF_MS = ff; }
        if (sn && sn >= 500 && sn <= 10000) { global.RW_SNAP_MS = sn; }
        _rwJson(res, 200, { ok:true, ffMs: global.RW_FF_MS || null, snapMs: global.RW_SNAP_MS || null, note:'新房间生效' });
      });
      return true;
    }
    if (u === '/api/admin/kick' && req.method === 'POST') {
      let body = ''; req.on('data', c => body += c); req.on('end', () => {
        let o = {}; try{ o = JSON.parse(body || '{}'); }catch(e){}
        const wantRoom = String(o.room || ''), wantName = String(o.name || '');
        let hit = 0;
        try{
          if (typeof rooms !== 'undefined' && rooms) for (const r of rooms.values()) {
            if (wantRoom && r.id !== wantRoom) continue;
            for (const c of r.clients) {
              if (!wantName || String(c.rwName || '') === wantName) { try{ c.close(4001, 'kicked'); hit++; }catch(e){} }
            }
          }
        }catch(e){}
        _rwLog('kick ' + wantRoom + '/' + wantName + ' → ' + hit);
        _rwJson(res, 200, { ok:true, kicked: hit });
      });
      return true;
    }
    if (u === '/api/admin/backup') {
      try{
        const { execSync } = require('child_process');
        const out = execSync('tar -czf - -C ' + __dirname + ' . 2>/dev/null | base64 -w0', { maxBuffer: 64 * 1024 * 1024 }).toString();
        _rwJson(res, 200, { ok:true, b64: out });
      }catch(e){ _rwJson(res, 500, { ok:false, error: String(e.message || e) }); }
      return true;
    }
    _rwJson(res, 404, { ok:false, error:'unknown admin api' });
    return true;
  }
  return false;
}

var __MD_DIR__ = require('path').join(__dirname, 'matches');
function serve(req, res) {
  try{ const _u = new URL(req.url, 'http://x'); if(_rwAdminRoutes(req, res, _u)) return; }catch(e){}
  const u = new URL(req.url, 'http://x');
  cors(res);
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }



  // __R17M__ v5.3.4 工坊市场 MVP（索引/订阅取件/点赞；数据 market.json）
  if (u.pathname === '/api/ws/market' && req.method === 'GET') {
    try {
      const mk17 = JSON.parse(fs.readFileSync(path.join(__dirname, 'market.json'), 'utf8'));
      res.end(JSON.stringify({ ok: true, items: (mk17.items || []).map(it => ({ id: it.id, type: it.type, name: it.name, desc: it.desc, author: it.author, ts: it.ts, tags: it.tags || [], downloads: it.downloads || 0, likes: it.likes || 0, size: it.payload ? JSON.stringify(it.payload).length : 0 })) }));
    } catch (e17) { res.end(JSON.stringify({ ok: true, items: [] })); }
    return;
  }
  const _mkGet17 = u.pathname.match(/^\/api\/ws\/market\/([^/]+)$/);
  if (_mkGet17 && req.method === 'GET') {
    try {
      const mk17 = JSON.parse(fs.readFileSync(path.join(__dirname, 'market.json'), 'utf8'));
      const it17 = (mk17.items || []).find(x => x.id === decodeURIComponent(_mkGet17[1]));
      if (!it17) { res.writeHead(404); return res.end(JSON.stringify({ ok: false, error: 'no-item' })); }
      it17.downloads = (it17.downloads || 0) + 1;
      fs.writeFileSync(path.join(__dirname, 'market.json'), JSON.stringify(mk17));
      res.end(JSON.stringify({ ok: true, item: { id: it17.id, type: it17.type, name: it17.name, desc: it17.desc, author: it17.author, ts: it17.ts, tags: it17.tags || [] }, payload: it17.payload }));
    } catch (e17) { res.writeHead(500); res.end(JSON.stringify({ ok: false, error: e17.message })); }
    return;
  }
  const _mkLike17 = u.pathname.match(/^\/api\/ws\/market\/([^/]+)\/like$/);
  if (_mkLike17 && req.method === 'POST') {
    try {
      const mk17 = JSON.parse(fs.readFileSync(path.join(__dirname, 'market.json'), 'utf8'));
      const it17 = (mk17.items || []).find(x => x.id === decodeURIComponent(_mkLike17[1]));
      if (!it17) { res.writeHead(404); return res.end(JSON.stringify({ ok: false, error: 'no-item' })); }
      it17.likes = (it17.likes || 0) + 1;
      fs.writeFileSync(path.join(__dirname, 'market.json'), JSON.stringify(mk17));
      res.end(JSON.stringify({ ok: true, likes: it17.likes }));
    } catch (e17) { res.writeHead(500); res.end(JSON.stringify({ ok: false, error: e17.message })); }
    return;
  }
  // __R20M__ R20.4 云存档对局记录（POST 落盘 + GET 列表/单局；matches/ 目录 JSONL）
  if (u.pathname === '/api/matchsave' && req.method === 'POST') {
    return readBody(req, (b) => {
      try {
        const rec = JSON.parse(b || '{}');
        if (!rec || !rec.id) { res.writeHead(400); return res.end(JSON.stringify({ ok: false, error: 'no-id' })); }
        fs.mkdirSync(path.join(__dirname, "matches"), { recursive: true });
        const safe = String(rec.id).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
        fs.writeFileSync(path.join(__MD_DIR__, safe + '.json'), JSON.stringify(rec));
        res.end(JSON.stringify({ ok: true, id: rec.id, saved: safe }));
      } catch (e17) { res.writeHead(500); res.end(JSON.stringify({ ok: false, error: e17.message })); }
    });
  }
  if (u.pathname === '/api/matchsave' && req.method === 'GET') {
    try {
      fs.mkdirSync(path.join(__dirname, "matches"), { recursive: true });
      const files = fs.readdirSync(__MD_DIR__).filter(f => f.endsWith('.json')).sort().reverse();
      const items = [];
      for (const f of files) {
        try { const r = JSON.parse(fs.readFileSync(path.join(__MD_DIR__, f), 'utf8'));
          items.push({ id: r.id, mode: r.mode, ts: r.ts, summary: r.summary }); } catch (e17) {}
      }
      res.end(JSON.stringify({ ok: true, items: items.slice(0, 40) }));
    } catch (e17) { res.end(JSON.stringify({ ok: true, items: [] })); }
    return;
  }
  const _msGet17 = u.pathname.match(/^\/api\/matchsave\/([^/]+)$/);
  if (_msGet17 && req.method === 'GET') {
    try {
      const safe = decodeURIComponent(_msGet17[1]).replace(/[^a-zA-Z0-9_-]/g, '_');
      const f = path.join(__MD_DIR__, safe + '.json');
      if (!fs.existsSync(f)) { res.writeHead(404); return res.end(JSON.stringify({ ok: false, error: 'not-found' })); }
      res.end(fs.readFileSync(f, 'utf8'));
    } catch (e17) { res.writeHead(500); res.end(JSON.stringify({ ok: false, error: e17.message })); }
    return;
  }
  if (u.pathname === '/api/health') {
    return res.end(JSON.stringify({ ok: true, version: VERSION, uptime: Math.round(process.uptime()), rooms: rooms.size, mem: Math.round(process.memoryUsage().rss / 1048576) + 'MB', node: process.version, ffMs: FF_MS, snapMs: BASELINE_MS }));
  }
  if (u.pathname === '/api/rooms') {
    if (req.method === 'POST') {
      return readBody(req, (b) => {
        try {
          const cfg = b ? JSON.parse(b) : {};
          const r = createRoom(cfg);
          res.end(JSON.stringify({ ok: true, room: r.describe() }));
        } catch (e) { res.writeHead(400); res.end(JSON.stringify({ ok: false, error: e.message })); }
      });
    }
    return res.end(JSON.stringify({ ok: true, rooms: visibleRooms(null) }));   // v5.0.2：HTTP 列表不含私密房（无身份上下文）
  }
  if (u.pathname === '/api/cloudsave') {
    // v4.8.10：云存档改为「文件库」——每个存档一个独立 .json 文件，全员可见/可恢复/可下载/可删除
    //   kind=auto   → auto_<key>.json    （滚动覆盖，每台设备一份最新）
    //   kind=manual → m_<key>_<ts>.json   （手动归档，永久保留）
    //   kind=final  → f_<key>_<ts>.json   （对局结束自动归档）
    if (req.method === 'POST') {
      return readBody(req, (b) => {
        try {
          const m = JSON.parse(b);
          if (!KEY_RE.test(String(m.key || ''))) throw new Error('非法 key');
          if (typeof m.data !== 'string' || m.data.length > 2097152) throw new Error('存档过大（上限 2MB）');
          const kind = ['auto', 'manual', 'final'].includes(m.kind) ? m.kind : 'auto';
          const ts = Date.now();
          const id = kind === 'auto' ? ('auto_' + m.key)
                  : (kind === 'final' ? 'f' : 'm') + '_' + m.key + '_' + ts.toString(36);
          const rec = {
            id, kind, key: m.key, nick: String(m.nick || '玩家').slice(0, 16),
            name: String(m.name || '存档').slice(0, 40), ts,
            gameMode: m.gameMode || 'single', time: m.time || 0, size: m.data.length, data: m.data
          };
          fs.writeFileSync(path.join(CLOUD_DIR, id + '.json'), JSON.stringify(rec));
          cloudTrim();
          log(`云存档 ${id}（${rec.nick} · ${rec.name} ${(rec.size/1024).toFixed(0)}KB）`);
          res.end(JSON.stringify({ ok: true, id, ts, size: rec.size }));
        } catch (e) { res.writeHead(400); res.end(JSON.stringify({ ok: false, error: e.message })); }
      }, 3145728);
    }
    const fileId = u.searchParams.get('file');
    if (fileId && /^[A-Za-z0-9_.-]{3,80}$/.test(fileId)) {
      const fp = path.join(CLOUD_DIR, fileId.endsWith('.json') ? fileId : fileId + '.json');
      if (!fp.startsWith(CLOUD_DIR)) { res.writeHead(403); return res.end('forbidden'); }
      if (req.method === 'DELETE') {
        try { fs.unlinkSync(fp); res.end(JSON.stringify({ ok: true, id: fileId })); }
        catch (e) { res.writeHead(404); res.end(JSON.stringify({ ok: false, error: '无此云存档' })); }
        return;
      }
      if (u.searchParams.get('download')) {
        // 以「文件」形式下载（Content-Disposition 附件）
        let rec = null;
        try { rec = JSON.parse(fs.readFileSync(fp, 'utf8')); } catch (e) {}
        if (!rec) { res.writeHead(404); return res.end(JSON.stringify({ ok: false, error: '无此云存档' })); }
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Content-Disposition': `attachment; filename="warfront-save-${rec.key}-${rec.gameMode}-${rec.time}s.json"`
        });
        return res.end(JSON.stringify(rec, null, 1));
      }
      try {
        const rec = JSON.parse(fs.readFileSync(fp, 'utf8'));
        return res.end(JSON.stringify({ ok: true, rec }));
      } catch (e) { res.writeHead(404); return res.end(JSON.stringify({ ok: false, error: '无此云存档' })); }
    }
    const key = u.searchParams.get('key');
    if (key && KEY_RE.test(key)) {
      try {
        const rec = JSON.parse(fs.readFileSync(path.join(CLOUD_DIR, 'auto_' + key + '.json'), 'utf8'));
        return res.end(JSON.stringify({ ok: true, rec }));
      } catch (e) { res.writeHead(404); return res.end(JSON.stringify({ ok: false, error: '无此云存档' })); }
    }
    try {
      // 公开库：所有用户的存档都列出（家庭局域网内互访）
      const list = fs.readdirSync(CLOUD_DIR).filter(f => f.endsWith('.json')).map(f => {
        try {
          const rec = JSON.parse(fs.readFileSync(path.join(CLOUD_DIR, f), 'utf8'));
          return { id: rec.id || f.replace(/\.json$/, ''), key: rec.key, nick: rec.nick, name: rec.name,
                   kind: rec.kind || 'auto', ts: rec.ts, size: rec.size, gameMode: rec.gameMode, time: rec.time };
        } catch (e) { return null; }
      }).filter(Boolean).sort((a, b) => b.ts - a.ts);
      return res.end(JSON.stringify({ ok: true, list }));
    } catch (e) { return res.end(JSON.stringify({ ok: true, list: [] })); }
  }
  if (u.pathname === '/api/replays') {
    if (req.method === 'POST') {
      return readBody(req, (b) => {
        try {
          const rp = JSON.parse(b);
          if ((rp.v !== 1 && rp.v !== 2) || !Array.isArray(rp.frames) || !rp.frames.length) throw new Error('回放格式不对');   // v5.1.5：kind=full 1Hz 全量录制 v:2
          if (rp.frames.length > 7200 || b.length > 64 * 1048576) throw new Error('回放过大');
          const rid = 'up_' + Date.now().toString(36) + crypto.randomBytes(2).toString('hex');
          rp.id = rid; rp.kind = (rp.kind === 'full' ? 'full' : 'upload'); rp.createdAt = rp.createdAt || new Date().toISOString();
          // v4.8.10：压缩存储 + 元数据旁车（列表不再解析大文件）
          const gz = zlib.gzipSync(Buffer.from(JSON.stringify(rp), 'utf8'), { level: 6 });
          fs.writeFileSync(path.join(REPLAY_DIR, rid + '.json.gz'), gz);
          fs.writeFileSync(path.join(REPLAY_DIR, rid + '.meta.json'), JSON.stringify({
            id: rid, kind: rp.kind, name: rp.name || '对局', mode: rp.mode || 'spectate',
            frames: rp.frames.length, durationT: rp.durationT || 0, createdAt: rp.createdAt, bytes: gz.length
          }));
          log(`收到客户端上传对局 ${rid}（${rp.name || ''} ${rp.frames.length} 帧 / ${(gz.length/1024).toFixed(0)}KB）`);
          trimGlobal();
          res.end(JSON.stringify({ ok: true, id: rid }));
        } catch (e) { res.writeHead(400); res.end(JSON.stringify({ ok: false, error: e.message })); }
      }, 70 * 1048576);
    }
    try {
      // v4.8.10：只读元数据旁车（避免解析 60MB 级大文件把响应拖死）
      const list = fs.readdirSync(REPLAY_DIR).filter(f => f.endsWith('.meta.json')).map(f => {
        try { return JSON.parse(fs.readFileSync(path.join(REPLAY_DIR, f), 'utf8')); }
        catch (e) { return null; }
      }).filter(Boolean).sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
      return res.end(JSON.stringify({ ok: true, list }));
    } catch (e) { return res.end(JSON.stringify({ ok: true, list: [] })); }
  }
  const rm = u.pathname.match(/^\/api\/replays\/([A-Za-z0-9_.-]{4,60})$/);
  if (rm) {
    const base = path.normalize(path.join(REPLAY_DIR, rm[1].replace(/\.json(\.gz)?$/, '')));
    if (!base.startsWith(REPLAY_DIR)) { res.writeHead(403); return res.end('forbidden'); }
    const gzFile = base + '.json.gz';
    if (fs.existsSync(gzFile)) {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' });
      return fs.createReadStream(gzFile).pipe(res);
    }
    const jsonFile = base + '.json';
    return fs.readFile(jsonFile, (err, buf) => {
      if (err) { res.writeHead(404); return res.end(JSON.stringify({ ok: false, error: '对局不存在' })); }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(buf);
    });
  }
  serveStatic(req, res);
}

function trimGlobal() {
  try {
    const metas = fs.readdirSync(REPLAY_DIR).filter(f => f.endsWith('.meta.json'))
      .map(f => ({ f, t: fs.statSync(path.join(REPLAY_DIR, f)).mtimeMs })).sort((a, b) => b.t - a.t);
    for (const x of metas.slice(REPLAY_MAX_FILES)) {
      const base = x.f.replace(/\.meta\.json$/, '');
      for (const ext of ['.meta.json', '.json.gz', '.json']) { try { fs.unlinkSync(path.join(REPLAY_DIR, base + ext)); } catch (e) {} }
    }
  } catch (e) {}
}

const server = http.createServer((req, res) => { try { const _u2 = new URL(req.url, 'http://x'); if(_rwAdminRoutes(req,res,_u2)) return; } catch(e){} try { serve(req, res); } catch (e) { log('HTTP 异常: ' + e.message); res.writeHead(500); res.end('{}'); } });

// ---------------- WebSocket ----------------
const wss = new WebSocketServer({ server, maxPayload: 4 * 1024 * 1024 });

wss.on('connection', (ws) => {
  ws.rwName = '无名指挥官';
  ws.rwRole = 'spectator';
  ws.rwRoom = null;
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('message', (buf) => {
    let m;
    try { m = JSON.parse(buf.toString()); } catch (e) { return; }
    try { handle(ws, m); } catch (e) { log('处理消息异常: ' + e.message); }
  });
  ws.on('close', () => {
    if (ws.rwRoom) {
      ws.rwRoom.removeClient(ws);
      ws.rwRoom.broadcast({ t: 'chat', from: '系统', text: `${ws.rwName} 离开了` });
    }
  });
});

function handle(ws, m) {
  switch (m.t) {
    case 'hello': {
      ws.rwName = String(m.name || ws.rwName).slice(0, 16);
      hello(ws);
      break;
    }
    case 'create': {
      if (ws.rwRoom) ws.rwRoom.removeClient(ws);
      try {
        // v5.0.2：建房 payload 支持 {map, size, mode(规则id或battle/spectate), rule, ais, humanTeam, humanCredits, fog, hidden}
        //         map/size/rule 透传到 room-worker 的 configure()；房间列表回显 map/size/rule 供大厅显示
        const r = createRoom({
          name: m.name, mode: m.mode, rule: m.rule || m.gameModeRule,
          map: m.map || m.mapId, size: m.size || m.mapSize,
          ais: m.ais, fog: m.fog, mapType: m.mapType, spawnPoints: m.spawnPoints,
          humanTeam: m.humanTeam, humanCredits: m.humanCredits,
          hidden: !!m.hidden, host: ws.rwName
        });
        Promise.resolve(r.ready || r).then(() => {
          join(ws, r, r.mode === 'spectate' ? 'spectator' : 'commander');   // v5.0.2：作战房（含规则 id）房主即指挥官
        }).catch(e => { ws.rwRoom = null; ws.send(JSON.stringify({ t: 'error', reason: e.message })); });
      } catch (e) { ws.send(JSON.stringify({ t: 'error', reason: e.message })); }
      break;
    }
    case 'join': {
      const r = rooms.get(String(m.room || ''));
      if (!r) { ws.send(JSON.stringify({ t: 'error', reason: '房间不存在或已关闭' })); return hello(ws); }
      if (ws.rwRoom && ws.rwRoom !== r) ws.rwRoom.removeClient(ws);
      Promise.resolve(r.ready || r).then(() => {
        join(ws, r, m.role === 'commander' ? 'commander' : 'spectator');
      }).catch(e => { ws.rwRoom = null; ws.send(JSON.stringify({ t: 'error', reason: e.message })); });
      break;
    }
    case 'snapReq': {
      if (ws.rwRoom) { ws.rwRoom.sendSnap(ws, true); ws.rwNeedFull = false; }
      break;
    }
    case 'cmd': {
      if (!ws.rwRoom) { ws.send(JSON.stringify({ t: 'cmdAck', cmd: m.cmd, ok: false, result: '未加入房间' })); break; }
      ws.rwRoom.command(ws, String(m.cmd), m.args || {}, function(ok, result){
        try { ws.send(JSON.stringify({ t: 'cmdAck', cmd: m.cmd, ok: ok, result: result })); } catch (e) {}
      });
      break;
    }
    case 'ping': {
      ws.send(JSON.stringify({ t: 'pong', id: m.id }));
      break;
    }
    case 'chat': {
      if (!ws.rwRoom) break;
      ws.rwRoom.broadcast({ t: 'chat', from: ws.rwName, text: String(m.text || '').slice(0, 120) });
      break;
    }
    case 'leave': {
      if (ws.rwRoom) { ws.rwRoom.removeClient(ws); ws.rwRoom = null; }
      hello(ws);
      break;
    }
  }
}

function visibleRooms(ws) {
  // v5.0.2：私密房（hidden）只对房主本人可见（按建房时的昵称匹配）；无身份上下文（HTTP 列表）一律不显示
  return [...rooms.values()].map(r => r.describe()).filter(d => {
    if (d.status === 'over') return false;
    if (!d.hidden) return true;
    const r = rooms.get(d.id);
    return !!ws && !!r && !!r.hiddenBy && r.hiddenBy === ws.rwName;
  });
}

function hello(ws) {
  ws.send(JSON.stringify({ t: 'welcome', version: VERSION, you: ws.rwName, ffMs: FF_MS, snapMs: BASELINE_MS, rooms: visibleRooms(ws) }));
}

function join(ws, r, role) {
  if (r.mode === 'battle') {
    const hasCmd = [...r.clients].some(c => c.rwRole === 'commander');
    role = (role === 'commander' && !hasCmd) ? 'commander' : 'spectator';
  } else {
    role = 'spectator';
  }
  ws.rwRoom = r;
  ws.rwNeedFull = true;   // v5.0.2：先置标记再入房——首包快照必须带地形（房间地图/尺寸可变，客户端不能靠本地默认图）
  r.addClient(ws, role);
  ws.send(JSON.stringify({ t: 'joined', room: r.describe(), you: { name: ws.rwName, role: ws.rwRole }, snapMs: BASELINE_MS, ffMs: FF_MS }));
  r.broadcast({ t: 'chat', from: '系统', text: `${ws.rwName} 以${ws.rwRole === 'commander' ? '指挥官' : '观战'}身份加入` });
  log(`${ws.rwName} 加入 ${r.id}（${ws.rwRole}），当前 ${r.clients.size} 人`);
}

const beat = setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
}, 30000);
wss.on('close', () => clearInterval(beat));

server.listen(PORT, () => {
  // v4.8.11：可选的常驻演示房（空房 30 分钟自动回收后不再自动重建）
  if((process.env.RW_DEMO_ROOM || '0') === '1'){
    try { const d = createRoom({ name: '看海演示房', mode: 'spectate', keepAlive: true }); log(`已创建常驻演示房 ${d.id}`); }
    catch(e){ log('演示房创建失败: ' + e.message); }
  }
  log(`战争风云 v${VERSION} 服务器已启动`);
  log(`  HTTP+WS 端口: ${PORT}（房间上限 ${MAX_ROOMS}，基准快照 ${BASELINE_MS}ms + 快帧 ${FF_MS}ms）`);
  log(`  云存档: /api/cloudsave ｜ 对局库: /api/replays ｜ 健康: /api/health`);
});
