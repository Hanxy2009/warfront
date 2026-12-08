#!/usr/bin/env node
// build-core.js —— 从主线 index.html 提取游戏脚本为 game-core.js（零改动构建）
// 用法: node build-core.js [源index.html路径] [输出路径]
'use strict';
const fs = require('fs');
const path = require('path');

const src = process.argv[2] || path.join(__dirname, '..', '..', '..', 'default', 'warfront', 'index.html');
const out = process.argv[3] || path.join(__dirname, 'game-core.js');

const html = fs.readFileSync(src, 'utf8');

// 取最后一个 <script>...</script>（游戏主体在 </body> 前）
const matches = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gi)];
if (!matches.length) { console.error('未找到 <script>'); process.exit(1); }
const body = matches[matches.length - 1][1];

// 仅为服务器桥注入 window.__ONLINE 服务端钩子（不改任何既有逻辑，插入在 IIFE 结束前）
// 说明：客户端版 v4.8.8-online.html 有自己的同名钩子（含 UI 交互），服务器版只需纯状态通道。
const marker = 'try{ window.RW = RW; }catch(e){}';
let core = null;
// v5.1.4 适配：主线尾部有无内容外链 script（rw-switch.js），从后往前找含 RW 桥 marker 的主 script
for (let i = matches.length - 1; i >= 0; i--) {
  if (matches[i][1] && matches[i][1].includes(marker)) { core = matches[i][1]; break; }
}
if (core === null) {
  console.error('安全阀：未找到 RW 桥注册点，拒绝构建（主线结构可能已变化，请人工核对）');
  process.exit(2);
}
const inject = `
// ==== v4.8.x online 服务器桥（构建注入，主线代码零改动） ====
window.__ONLINE = {
  version: function(){ return (typeof RW !== 'undefined' && RW && RW.version) || 'unknown'; },
  configure: function(o){
    o = o || {};
    if(o.fog === 'off') cfg.fog = 'off'; else if(o.fog === 'on') cfg.fog = 'on';
    if(o.ais && o.ais.length) cfg.ais = o.ais.map(function(a){ return { difficulty:a.difficulty||'normal', strategy:a.strategy||'balanced', team:(a.team===undefined?1:a.team) }; });
    if(o.humanCredits) cfg.humanCredits = o.humanCredits;
    if(o.humanTeam !== undefined) cfg.humanTeam = Math.max(0, Math.min(7, parseInt(o.humanTeam, 10) || 0));
    // v5.0.2-online：联机建房参数（mapId m1..m12/random/legacy + mapSize s/m/l + gameModeRule 9 种）
    // 统一走主线 v5ApplyOnlineConf：应用 cfg 并重建地形/出生点，开局后再传则同配置重开一局。
    var v5Applied = null;
    if(o.mapId !== undefined || o.mapSize !== undefined || o.gameModeRule !== undefined){
      try{
        v5Applied = (typeof v5ApplyOnlineConf === 'function')
          ? v5ApplyOnlineConf({ mapId: o.mapId, mapSize: o.mapSize, gameModeRule: o.gameModeRule })
          : null;
      }catch(e){ if(typeof console !== 'undefined' && console.error) console.error('[__ONLINE.configure] v5ApplyOnlineConf: ' + e.message); }
    }
    // v4.8.13-online（旧协议）：mapType（fixed=固定海域 / random=随机地图）。
    // v5.0.2 起：新协议用 mapId，两者同传时以 mapId 为准（legacy 分支只在没有 mapId 时生效）。
    if((o.mapType === 'fixed' || o.mapType === 'random') && o.mapId === undefined){
      cfg.mapType = o.mapType;
      if(mapType !== o.mapType){
        mapType = o.mapType;
        if(o.mapType === 'fixed') generateFixedMap(); else generateRandomMap();
        previewSpots = findSpawnPoints(gameMode === 'spectate' ? cfg.ais.length : 1 + cfg.ais.length);
      }
    }
    // v4.8.13-online：手动出生点（[{x,y,team}]，存 cfg）。
    // 应用方式（最小侵入）：开局前把 spawnPoints 按队伍映射进主线 previewSpots——
    // setupGame 在 previewSpots.length >= 玩家数时直接采用，并自带「绝不落水/不困孤礁」
    // 的 findNearestLandInRegion 吸附保险，因此无需开局后再迁移 HQ。
    if(Array.isArray(o.spawnPoints) && o.spawnPoints.length){
      var pts = [];
      for(var sp = 0; sp < o.spawnPoints.length && sp < 8; sp++){
        var p = o.spawnPoints[sp];
        if(p && typeof p.x === 'number' && typeof p.y === 'number' && isFinite(p.x) && isFinite(p.y))
          pts.push({ x: p.x, y: p.y, team: (p.team === undefined ? 0 : (parseInt(p.team, 10) || 0)) });
      }
      if(pts.length){
        cfg.spawnPoints = pts;
        // 玩家顺序：battle = [人类(cfg.humanTeam)] + cfg.ais；spectate = cfg.ais
        var ents = gameMode === 'spectate' ? cfg.ais : [{ team: cfg.humanTeam }].concat(cfg.ais);
        if(pts.length >= ents.length){
          var pool = pts.slice(), ordered = [];
          for(var ei = 0; ei < ents.length; ei++){
            var pick = 0;   // 无同队点时按剩余顺序消费
            for(var pk = 0; pk < pool.length; pk++){ if(pool[pk].team === ents[ei].team){ pick = pk; break; } }
            var chosen = pool.splice(pick, 1)[0];
            ordered.push({ x: chosen.x, y: chosen.y });
          }
          previewSpots = ordered;
        }
      }
    }
    return { mode: gameMode, fog: cfg.fog, ais: cfg.ais.length, mapType: cfg.mapType || mapType, spawnPoints: (cfg.spawnPoints || []).length, humanTeam: cfg.humanTeam,
             mapId: mapId, mapSize: mapSize, gameModeRule: cfg.gameModeRule || 'normal', applied: v5Applied ? v5Applied.changed : null };   // v5.0.2：+mapId/mapSize/gameModeRule
  },
  gameMode: function(){ return gameMode; },
  saveJSON: function(){ saveGameData(true); return localStorage.getItem(SAVE_KEY); },
  loadJSON: function(json){ localStorage.setItem(SAVE_KEY, json); return loadGameData(); },
  // 审计/增量帧用：原始浮点坐标+朝向（不做整数取整，供服务器 diff 与回归审计）
  unitsRaw: function(){ var out=[]; for(var i=0;i<units.length;i++){ var u=units[i]; if(u.dead) continue; out.push({id:u.id,t:u.type,o:u.owner,x:u.x,y:u.y,a:u.bodyAngle||0,atk:u.attackTarget?1:0,tgt:u.target?1:0,hp:u.hp,mv:u.moveTo?1:0,rep:u.repairTarget&&!u.repairTarget.dead?1:0,repId:u.repairTarget?u.repairTarget.id:null,repAge:u.repairSince?+(NOW()-u.repairSince).toFixed(1):null,bt:u.buildTarget&&!u.buildTarget.dead?u.buildTarget.id:null,hn:u.harvestNode&&!u.harvestNode.dead?1:0,up:u.upgradeTarget&&!u.upgradeTarget.dead?u.upgradeTarget.id:null,nup:u.nodeUpgradeTarget&&!u.nodeUpgradeTarget.dead?1:0,slt:u.seaLift?1:0,stuck:u.stuckTimer>3?1:0}); } return out; },  // v4.8.16：任务/停滞探针（无头看海取证）
  buildingsRaw: function(){ var out=[]; for(var i=0;i<buildings.length;i++){ var b=buildings[i]; if(b.dead) continue; out.push({id:b.id,t:b.type,o:b.owner,x:b.x,y:b.y,hp:b.hp,mhp:b.maxHp,w:b.w,h:b.h,prog:b.progress||0,complete:!!b.complete,upg:!!b.upgrading}); } return out; },  // v4.8.16：+mhp/upg（修理取证）
  credits: function(){ return players.map(function(p){ return Math.round(p.credits); }); },
  terrainOf: function(){ return terrain; },
  // v4.8.12 探针：陆路跨点 / 海上滩头点（海运用）
  crossPoints: function(ux, uy, tx, ty){
    var r1 = regionOf(ux, uy), r2 = regionOf(tx, ty);
    return { land: findCrossPoints(r1, r2, tx, ty), sea: findSeaCrossPoints(r1, r2, tx, ty) };
  },
  // v4.8.12 探针：网格代价（建筑周边加权）抽样
  costSample: function(cx, cy){ if(navClearDirty) rebuildNavClear(); return navCost ? navCost[cy*COLS + cx] : 1; },
  // v4.8.14 测试探针：打残/查询指定建筑，统计修理者
  // v4.8.14 测试探针
  addUnitAt: function(type, owner, x, y){ return addUnit(type, owner, x, y).id; },
  setUnitAttack: function(id, tid){ for(var i=0;i<units.length;i++){ var u=units[i]; if(u.id===id){ for(var j=0;j<units.length;j++){ if(units[j].id===tid){ u.attackTarget=units[j]; u.marchWaypoints=null; u.post=null; u.flowX=null; u.flowY=null; u.path=null; u.moveTo=null; return true; } } } } return false; },
  setUnitAttackB: function(id, bid){ for(var i=0;i<units.length;i++){ var u=units[i]; if(u.id===id){ for(var j=0;j<buildings.length;j++){ if(buildings[j].id===bid && !buildings[j].dead){ u.attackTarget=buildings[j]; u.marchWaypoints=null; u.post=null; u.flowX=null; u.flowY=null; u.path=null; u.moveTo=null; return true; } } } } return false; },   // v4.8.16：海军贴岸炮击测试
  setUnitMoveTo: function(id, x, y){ for(var i=0;i<units.length;i++){ var u=units[i]; if(u.id===id){ u.moveTo={x:x,y:y}; u.path=null; u.pathIdx=0; return true; } } return false; },   // v4.8.17：空撞复现（残留 moveTo 注入）
  setUnitFlow: function(id, x, y){ for(var i=0;i<units.length;i++){ var u=units[i]; if(u.id===id){ u.flowX=x; u.flowY=y; u.flowFX=null; u.flowFY=null; u.path=null; u.moveTo=null; return true; } } return false; },
  unitHpPct: function(id){ for(var i=0;i<units.length;i++){ var u=units[i]; if(!u.dead && u.id===id) return Math.round(u.hp/u.maxHp*100); } return -1; },
  seaAudit: function(){ var bad=[]; for(var i=0;i<units.length;i++){ var u=units[i]; if(u.dead) continue; var T=UNIT_TYPES[u.type]; if(T.sea && !T.air && !isWaterAt(u.x,u.y)) bad.push({id:u.id,t:u.type,x:Math.round(u.x),y:Math.round(u.y)}); } return bad; },
  postStat: function(pid){ var n=0; for(var i=0;i<units.length;i++){ var u=units[i]; if(!u.dead && u.owner===pid && u.post) n++; } return n; },
  squadStat: function(pid){ var p=players[pid]; if(!p || !p.squads) return []; return p.squads.map(function(s){ return { kind:s.kind, n:s.ids.filter(function(id){ var u=unitById[id]; return u && !u.dead; }).length }; }); },
  depotsNear: function(pid, hqId){ var hq=null; for(var i=0;i<buildings.length;i++){ var b=buildings[i]; if(!b.dead&&b.id===hqId){hq=b;break;} } if(!hq) return null; var out=[]; for(var j=0;j<buildings.length;j++){ var d=buildings[j]; if(d.dead||d.owner!==pid||d.type!=='depot'||!d.complete) continue; out.push(Math.round(Math.hypot(d.x-hq.x,d.y-hq.y))); } return out; },
  hurtBuilding: function(id, pct){ for(var i=0;i<buildings.length;i++){ var b=buildings[i]; if(b.id===id){ b.hp = b.maxHp*pct; return true; } } return false; },
  bldProbe: function(id){ for(var i=0;i<buildings.length;i++){ var b=buildings[i]; if(b.id===id) return { hp:Math.round(b.hp), mhp:b.maxHp, complete:!!b.complete, upg:!!b.upgrading, prog:Math.round((b.progress||0)*100), regCnt:b.builders?b.builders.length:0, regIds:b.builders?b.builders.slice(0,12):[] }; } return null; },   // v4.8.16：修理冻结取证
  bldState: function(id){ for(var i=0;i<buildings.length;i++){ var b=buildings[i]; if(b.dead || b.id!==id) continue; var rp=0; for(var j=0;j<units.length;j++){ var u=units[j]; if(!u.dead && u.repairTarget && u.repairTarget.id===id) rp++; } return { hp: Math.round(b.hp/b.maxHp*100), repairers: rp, complete: !!b.complete }; } return null; },
  aiAudit: function(){
    var out = [];
    for(var pi=0; pi<players.length; pi++){
      var p = players[pi];
      var bt = {}, bsum = 0, ucnt = 0, bl = 0;
      for(var i=0;i<buildings.length;i++){
        var b = buildings[i];
        if(b.dead || b.owner !== pi) continue;
        bt[b.type] = (bt[b.type]||0)+1; bsum++;
      }
      for(var j=0;j<units.length;j++){
        var u = units[j];
        if(u.dead || u.owner !== pi) continue;
        ucnt++; if(u.type === 'builder') bl++;
      }
      var D = p.cfg || {};
      out.push({ id: pi, team: p.team, def: !!p.defeated, credits: Math.round(p.credits), builders: bl, units: ucnt,
                 blds: bt, maxAp: D.maxAirport, maxSy: D.maxShipyard, maxFa: D.maxFactory,
                 agg: D.buildAggression, diff: p.difficulty, strat: p.strategy, tension: Math.round(p.tension||0) });
    }
    return out;
  },
  camPos: function(){ return { x: cam.x, y: cam.y, z: cam.zoom }; },   // v4.8.16：手势测试（服务端桥补齐）
  waterAt: function(x,y){ return isWaterAt(x,y); },   // v4.8.16：看海取证（舰船停滞点环境判定）
  mapInfo: function(){ var w=0, regs={}; for(var y=0;y<ROWS;y++){ for(var x=0;x<COLS;x++){ if(terrain[y][x]===1) w++; var r=regionMap?regionMap[y][x]:-1; regs[r]=(regs[r]||0)+1; } } return { water: w, land: ROWS*COLS - w, regions: Object.keys(regs).length,
    mapId: mapId, mapSize: mapSize, cols: COLS, rows: ROWS, world: WORLD.w, gameModeRule: (typeof cfg !== 'undefined' && cfg.gameModeRule) || 'normal' }; },   // v5.0.2：+mapId/mapSize/gameModeRule（建房参数一致性断言用）
  modeRule: function(){ var r = modeRule(); return { id: r.id, econ: r.econ || 1, tech: r.tech, unitCap: !!r.unitCap }; },   // v5.0.2：模式规则探针（注意：调用的是主线 modeRule()，非本对象属性）
  setMapConf: function(o){ try{ return (typeof v5ApplyOnlineConf === 'function') ? v5ApplyOnlineConf(o || {}) : null; }catch(e){ return null; } },   // v5.0.2：与客户端桥同名的参数应用口
  mapConf: function(){ return { mapId: mapId, mapSize: mapSize, gameModeRule: (typeof cfg !== 'undefined' && cfg.gameModeRule) || 'normal', started: !!started }; },   // v5.0.2：当前配置探针
  setPaused: function(v){ paused = !!v; },
  setAutosave: function(v){ autosaveOn = !!v; },
  started: function(){ return !!started; },
  gameOver: function(){ return !!gameOver; },
  getTime: function(){ return gameTimeSec; }
};
`;
core = core.replace(marker, marker + '\n' + inject);   // v5.1.4 适配：对主 script 注入
fs.writeFileSync(out, core);
console.log('game-core.js 构建完成:', out, (core.length / 1024).toFixed(1) + 'KB', '来源:', src);
