'use strict';
// room.js —— 房间沙箱（可在主线程或 worker_threads 中运行）
// 服务器权威仿真：每房间一个独立 vm 沙箱 + Node 垫片（无浏览器），指令经 RW 桥执行游戏自身校验。
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');
const zlib = require('zlib');
const { createGameContext } = require('./shim');
const coreCode = fs.readFileSync(path.join(__dirname, 'game-core.js'), 'utf8');
const log = (msg) => console.log(`[${new Date().toLocaleTimeString('zh-CN', { hour12: false })}] ${msg}`);
// 共享常量（server.js 也从这里取，避免两处定义漂移）
const BASELINE_MS = parseInt(process.env.RW_SNAP_MS || '1500', 10);   // 基准快照周期
const FF_MS = parseInt(process.env.RW_FF_MS || '100', 10);            // 快帧周期（10Hz）
const REPLAY_MAX_FILES = 24, REPLAY_MAX_FRAMES = 600;                 // 30 分钟
const REPLAY_DIR = path.join(__dirname, 'replays');

// v5.0.2-online：建房参数白名单（与主线 GAME_MODES / MAP_DEFS 对齐；改主线时同步这里）
const RULE_IDS = ['normal', 'fast', 'classic', 'snow', 'thousand', 'grand', 'custom', 'barren', 'limited'];
const SIZE_IDS = ['s', 'm', 'l'];
const MAP_ID_RE = /^(random|legacy|m([1-9]|1[0-2]))$/;

class Room {
  constructor(cfg) {
    this.id = 'r' + crypto.randomBytes(3).toString('hex');
    this.name = String(cfg.name || ('房间 ' + this.id)).slice(0, 24);
    // v5.0.2：mode 只有 'spectate' 是观战房；battle / 9 种模式 id（新协议把规则放进 mode）/ 缺省 → 作战房
    const modeRaw = String(cfg.mode || '');
    this.mode = modeRaw === 'spectate' ? 'spectate' : 'battle';
    // v5.0.2：规则 id —— 旧协议 mode=battle|spectate 时从 rule/gameModeRule 取；新协议 mode 直接是规则 id
    const ruleRaw = RULE_IDS.includes(modeRaw) ? modeRaw : (cfg.rule || cfg.gameModeRule);
    this.rule = (typeof ruleRaw === 'string' && RULE_IDS.includes(ruleRaw)) ? ruleRaw : null;
    this.fog = cfg.fog === 'on' ? 'on' : 'off';
    this.ais = Array.isArray(cfg.ais) ? cfg.ais.slice(0, 7) : null;
    // v4.8.13：建房对标离线——地图类型 / 手动出生点 / 人类队伍（协议缺省时走主线默认）
    this.mapType = cfg.mapType === 'random' ? 'random' : (cfg.mapType === 'fixed' ? 'fixed' : null);
    // v5.0.2：地图 id（'random'|'legacy'|'m1'..'m12'）与尺寸（'s'|'m'|'l'）
    const mapRaw = String(cfg.map || cfg.mapId || '');
    this.map = MAP_ID_RE.test(mapRaw) ? mapRaw : null;
    this.size = SIZE_IDS.includes(cfg.size || cfg.mapSize) ? (cfg.size || cfg.mapSize) : null;
    this.spawnPoints = Array.isArray(cfg.spawnPoints)
      ? cfg.spawnPoints.filter(p => p && typeof p.x === 'number' && typeof p.y === 'number' && isFinite(p.x) && isFinite(p.y)).slice(0, 8)
      : null;
    this.humanTeam = (cfg.humanTeam === undefined || cfg.humanTeam === null || isNaN(parseInt(cfg.humanTeam, 10)))
      ? undefined : Math.max(0, Math.min(7, parseInt(cfg.humanTeam, 10)));   // v5.0.2：8 队（0-7）
    this.humanCredits = parseInt(cfg.humanCredits, 10) > 0 ? Math.min(1000000, parseInt(cfg.humanCredits, 10)) : null;
    this.host = String(cfg.host || '').slice(0, 16);          // v5.0.2：房主（大厅显示）
    this.hidden = !!cfg.hidden;                               // v5.0.2：私密房（列表对非房主隐藏）
    this.clients = new Set();
    this.createdAt = Date.now();
    this.lastActive = Date.now();
    this.snapSeq = 0;
    this.over = false;
    this.timers = [];
    this.status = 'booting';

    // 快帧差分状态
    this.prevU = new Map();       // id -> {x,y,a}
    this.prevB = new Map();       // id -> hp

    // 对局录制
    this.recTerrain = null;
    this.recFrames = [];

    this.g = createGameContext({ debugErrors: false });
    try {
      vm.runInContext(coreCode, this.g.ctx, { filename: 'game-core.js' });
      const S = this.g.sandbox;
      this.S = S;
      this.g.fire(this.mode === 'spectate' ? 'spectateBtn' : 'singleBtn', 'click');
      // v4.8.13：configure 在 startBtn 之前应用全部建房参数——mapType 决定地形（fixed/random），
      // spawnPoints 由桥按队伍映射进主线 previewSpots（setupGame 自带落水吸附保险），humanTeam 决定人类阵营
      const conf = { fog: this.fog };
      if (this.ais && this.ais.length) conf.ais = this.ais;
      if (this.mapType) conf.mapType = this.mapType;
      if (this.map) conf.mapId = this.map;                       // v5.0.2：'random'|'legacy'|m1..m12
      if (this.size) conf.mapSize = this.size;                   // v5.0.2：'s'|'m'|'l'
      if (this.rule) conf.gameModeRule = this.rule;              // v5.0.2：9 种模式 id
      if (this.spawnPoints && this.spawnPoints.length) conf.spawnPoints = this.spawnPoints;
      if (this.humanTeam !== undefined) conf.humanTeam = this.humanTeam;
      if (this.humanCredits) conf.humanCredits = this.humanCredits;
      S.__ONLINE.configure(conf);
      S.__ONLINE.setAutosave(false);
      this.g.fire('startBtn', 'click');
      if (!S.__ONLINE.started()) throw new Error('房间开局失败');
      this.status = 'running';
      this.timers.push(setInterval(() => this.baselineTick(), BASELINE_MS));
      this.timers.push(setInterval(() => this.fastFrame(), FF_MS));
      const confChk = S.__ONLINE.configure({});
      log(`房间 ${this.id}「${this.name}」开局 mode=${this.mode} ai=${confChk.ais} fog=${this.fog} map=${confChk.mapId}${confChk.mapSize !== 'm' ? '/' + confChk.mapSize : ''}${confChk.gameModeRule !== 'normal' ? ' · ' + confChk.gameModeRule : ''} spawn=${this.spawnPoints ? this.spawnPoints.length : 'auto'} humanTeam=${this.humanTeam === undefined ? 0 : this.humanTeam}${this.humanCredits ? ' cr=' + this.humanCredits : ''}`);
    } catch (e) {
      this.status = 'error';
      this.error = e.message;
      try { this.g.dispose(); } catch (e2) {}
      throw e;
    }
  }

  touch() { this.lastActive = Date.now(); }

  // ---- 基准存档快照（供 loadGameData 完整恢复）----
  buildSnap(full) {
    const raw = this.S.__ONLINE.saveJSON();
    const data = JSON.parse(raw);
    delete data.cam;                                   // 服务器视角对客户端无意义——视角修复根因
    // v4.8.11：保留 explored（迷雾）——客户端迷雾与服务端对齐，回放不再因迷雾重置而闪
    if (!full) { delete data.terrain; }
    if (data.units) for (const u of data.units) { u.path = null; if (u.marchWaypoints) u.marchWaypoints = null; }
    return data;
  }

  sendSnap(ws, full) {
    try {
      ws.send(JSON.stringify({ t: 'snap', seq: ++this.snapSeq, room: this.id, full: !!full, time: this.S.__ONLINE.getTime(), mode: this.mode, data: this.buildSnap(full) }));
    } catch (e) { log('快照失败: ' + e.message); }
  }

  baselineTick() {
    if (this.over !== this.S.__ONLINE.gameOver()) {
      this.over = this.S.__ONLINE.gameOver();
      if (this.over) {
        this.broadcast({ t: 'roomOver', time: this.S.__ONLINE.getTime() });
        this.finalizeReplay();                          // 终局落盘一次
      }
    }
    // 录制：每基准帧一个关键帧（地形首帧单独取一次）
    const data = this.buildSnap(false);
    if (this.recFrames.length < REPLAY_MAX_FRAMES && !this.recStopped) {
      this.recFrames.push({ t: Math.round(this.S.__ONLINE.getTime() * 10) / 10, d: data });
      if (!this.recTerrain) this.recTerrain = this.S.__ONLINE.terrainOf();
    } else if (this.recFrames.length >= REPLAY_MAX_FRAMES) this.recStopped = true;

    if (!this.clients.size) return;
    const stripped = JSON.stringify({ t: 'snap', seq: ++this.snapSeq, room: this.id, full: false, time: this.S.__ONLINE.getTime(), mode: this.mode, data });
    for (const c of this.clients) {
      if (c.rwNeedFull) { this.sendSnap(c, true); c.rwNeedFull = false; continue; }
      if (c.readyState === 1) c.send(stripped);
    }
  }

  // ---- 快帧：只发「动了的」单位（差分），供客户端插值 ----
  fastFrame() {
    if (!this.clients.size || this.status !== 'running') return;
    const S = this.S;
    const cur = S.__ONLINE.unitsRaw();
    const moved = [], born = [];
    const seen = new Set();
    for (const u of cur) {
      seen.add(u.id);
      const p = this.prevU.get(u.id);
      const qa = Math.round(u.a * 10) / 10, qx = Math.round(u.x), qy = Math.round(u.y);
      if (!p) { born.push([u.id, qx, qy, qa]); }
      else if (Math.abs(p.x - u.x) > 0.5 || Math.abs(p.y - u.y) > 0.5 || Math.abs(p.a - u.a) > 0.02) {
        moved.push([u.id, qx, qy, qa]);
      }
      this.prevU.set(u.id, { x: u.x, y: u.y, a: u.a });
    }
    const dead = [];
    for (const id of this.prevU.keys()) if (!seen.has(id)) { this.prevU.delete(id); dead.push(id); }
    for (const id of this.prevB.keys()) {
      // 建筑差分：只报血量与消亡（id 在 unitsRaw 里不会出现，建筑单独 map）
    }
    const curB = S.__ONLINE.buildingsRaw();
    const bseen = new Set(); const bchg = [];
    for (const b of curB) {
      bseen.add(b.id);
      const pb = this.prevB.get(b.id);
      if (!pb || pb !== b.hp) { bchg.push([b.id, Math.round(b.hp)]); this.prevB.set(b.id, b.hp); }
    }
    for (const id of this.prevB.keys()) if (!bseen.has(id)) { this.prevB.delete(id); dead.push(id); }

    const time = Math.round(S.__ONLINE.getTime() * 100) / 100;
    const players = S.__ONLINE.credits();
    if (!moved.length && !born.length && !dead.length && !bchg.length) {
      // 无位移变化也发轻量心跳（血量/资金/时间）
      const h = JSON.stringify({ t: 'ff', seq: ++this.snapSeq, room: this.id, time, p: players });
      for (const c of this.clients) if (c.readyState === 1) c.send(h);
      return;
    }
    const payload = { t: 'ff', seq: ++this.snapSeq, room: this.id, time, u: moved, d: dead.length ? dead : undefined, b: bchg.length ? bchg : undefined, p: players };
    if (born.length) payload.n = born;
    const s = JSON.stringify(payload);
    for (const c of this.clients) if (c.readyState === 1) c.send(s);
  }

  broadcast(obj) {
    const s = JSON.stringify(obj);
    for (const c of this.clients) if (c.readyState === 1) c.send(s);
  }

  command(ws, cmd, args) {
    if (this.S.__ONLINE.gameOver()) return { ok: false, result: '对局已结束' };
    const isSpectateSpeed = (cmd === 'setSpeed' && this.mode === 'spectate');
    if (!isSpectateSpeed && ws.rwRole !== 'commander') return { ok: false, result: '仅指挥官可下令' };
    this.touch();
    const RW = this.S.RW;
    let r;
    try {
      switch (cmd) {
        case 'moveArmy': r = RW.moveArmy(+args.x, +args.y, !!args.onlyIdle); break;
        case 'attackNearest': r = RW.attackNearestFoeBase(); break;
        case 'build': r = RW.build(String(args.type), +args.x, +args.y); break;
        case 'queue': r = RW.queue(args.bIdx === undefined ? undefined : +args.bIdx, String(args.type)); break;
        case 'setSpeed': RW.setSpeed(+args.v); this.broadcast({ t: 'speed', v: this.S.RW.getSpeed() }); return { ok: true, result: 'speed=' + this.S.RW.getSpeed() };
        case 'pause': if (this.mode !== 'battle') return { ok: false, result: '观战房不可暂停' }; RW.setPaused(!!args.v); return { ok: true, result: 'paused=' + !!args.v };
        case 'status': return { ok: true, result: RW.snapshot() };
        default: return { ok: false, result: '未知指令 ' + cmd };
      }
    } catch (e) { return { ok: false, result: '执行异常: ' + e.message }; }
    return { ok: /^ok|moving|attacking/.test(String(r)), result: r };
  }

  // ---- 对局落盘 ----
  replayFile(id) {
    return path.join(REPLAY_DIR, (id || this.id) + '.json');
  }

  finalizeReplay(id) {
    if (this.recFrames.length < 8) return null;         // 太短不值得存
    const rid = id || this.id;
    const obj = {
      v: 1, kind: 'room', id: rid, name: this.name, mode: this.mode, ais: this.ais,
      createdAt: new Date().toISOString(), durationT: this.recFrames[this.recFrames.length - 1].t,
      terrain: this.recTerrain, frames: this.recFrames
    };
    try {
      // v4.8.10：gzip 压缩（全量存档帧原本 60MB/房 → 压缩后约 1/15）+ 元数据旁车（列表不再解析大文件）
      const gz = zlib.gzipSync(Buffer.from(JSON.stringify(obj), 'utf8'), { level: 6 });
      fs.writeFileSync(this.replayFile(rid) + '.gz', gz);
      fs.writeFileSync(this.replayFile(rid) + '.meta.json', JSON.stringify({
        id: rid, kind: 'room', name: this.name, mode: this.mode, frames: obj.frames.length,
        durationT: obj.durationT, createdAt: obj.createdAt, bytes: gz.length
      }));
      log(`对局录制落盘 ${rid}.json.gz（${this.recFrames.length} 关键帧 / T${obj.durationT}s / ${(gz.length / 1048576).toFixed(2)}MB）`);
      this.trimReplays();
      return obj;
    } catch (e) { log('对局落盘失败: ' + e.message); return null; }
  }

  trimReplays() {
    try {
      // 按 meta 旁车的时间排序，只保留最近 N 局（连带清理 .gz/.json）
      const metas = fs.readdirSync(REPLAY_DIR).filter(f => f.endsWith('.meta.json'))
        .map(f => ({ f, t: fs.statSync(path.join(REPLAY_DIR, f)).mtimeMs })).sort((a, b) => b.t - a.t);
      for (const x of metas.slice(REPLAY_MAX_FILES)) {
        const base = x.f.replace(/\.meta\.json$/, '');
        for (const ext of ['.meta.json', '.gz', '.json']) { try { fs.unlinkSync(path.join(REPLAY_DIR, base + ext)); } catch (e) {} }
      }
    } catch (e) {}
  }

  describe() {
    return {
      id: this.id, name: this.name, mode: this.mode,
      players: this.clients.size, commanders: [...this.clients].filter(c => c.rwRole === 'commander').length,
      time: this.S ? Math.round(this.S.__ONLINE.getTime()) : 0,
      status: this.over ? 'over' : this.status,
      ais: this.ais || null,
      mapType: this.mapType || 'fixed',
      map: this.map, size: this.size, rule: this.rule,          // v5.0.2：大厅回显（地图/尺寸/模式）
      host: this.host, hidden: this.hidden,                     // v5.0.2：房主 / 私密房
      roster: [...this.clients].map(c => ({ name: c.rwName || '指挥官', role: c.rwRole || 'spectator' }))   // v4.8.15：成员花名册
    };
  }

  destroy() {
    for (const t of this.timers) clearInterval(t);
    this.finalizeReplay();
    try { this.g.dispose(); } catch (e) {}
    this.broadcast({ t: 'roomClosed', reason: '房间已关闭' });
    for (const c of this.clients) { c.rwRoom = null; }
    this.clients.clear();
    log(`房间 ${this.id}「${this.name}」已销毁`);
  }
}


module.exports = { Room, coreCode, BASELINE_MS, FF_MS, REPLAY_MAX_FILES, REPLAY_MAX_FRAMES, REPLAY_DIR };
