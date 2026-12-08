#!/usr/bin/env node
// spectate-v5.js —— v5.0 PART 10 无头看海验收
// 用法:
//   $NODE server/spectate-v5.js --map m1 [--size m] [--sec 360] [--mode normal|classic]
//   $NODE server/spectate-v5.js --all [--sec 360]        # 12 图 × 尺寸 m（3 路并行）
// 产物: server/reports/spectate/<map>-<size>.json + SUMMARY.md
// 断言: 无异常 / ≥2 家 AI 60s 后仍生产 / ≥1 次战斗 / 卡死 ≤15% / 科技推进（满科技跳过）/ 岩浆黑嶂不可入 ≥10 样本
'use strict';
const { createGameContext } = require('./shim');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { spawn } = require('child_process');

const REPORTS = path.join(__dirname, 'reports', 'spectate');
const MAPS = ['m1','m2','m3','m4','m5','m6','m7','m8','m9','m10','m11','m12'];
const MAP_NAMES = { m1:'狭路相逢', m2:'登陆作战', m3:'四海为家', m4:'大湖', m5:'网状岛链', m6:'一夫当关',
  m7:'热流涌动', m8:'大陆漂移的地下', m9:'火山口', m10:'孤立无缘', m11:'机场繁忙', m12:'蹬几不可登' };

function parseArgs(argv) {
  const out = { map:null, size:'m', sec:360, all:false, mode:'normal', concurrency:3 };
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--all') out.all = true;
    else if (k === '--map') out.map = argv[++i];
    else if (k === '--size') out.size = argv[++i];
    else if (k === '--sec') out.sec = Math.max(1, parseInt(argv[++i], 10) || 360);
    else if (k === '--mode') out.mode = argv[++i];
    else if (k === '--jobs') out.concurrency = Math.max(1, parseInt(argv[++i], 10) || 3);
  }
  return out;
}
function ensureDir() { try { fs.mkdirSync(REPORTS, { recursive: true }); } catch (e) {} }
function jsonPath(map, size) { return path.join(REPORTS, map + '-' + size + '.json'); }

function sampleTerrain(RW) {
  const mi = RW.mapInfo();
  const lava = [], black = [];
  for (let cy = 0; cy < mi.rows; cy++) {
    for (let cx = 0; cx < mi.cols; cx++) {
      const code = RW.terrainCode(cx, cy);
      if (code === 2) lava.push([cx, cy]);
      else if (code === 3) black.push([cx, cy]);
    }
  }
  // 等距抽样，避免只看同一片地形
  const pick = (arr, n) => {
    if (!arr.length) return [];
    const out = [];
    const step = Math.max(1, Math.floor(arr.length / n));
    for (let i = 0; i < arr.length && out.length < n; i += step) out.push(arr[i]);
    return out;
  };
  const lavaSamples = pick(lava, 12), blackSamples = pick(black, 12);
  return {
    lavaCells: lava.length, blackCells: black.length,
    lavaSamples: lavaSamples.map(c => {
      const [cx, cy] = c;
      return { cx, cy, infantry: RW.enterable('infantry', cx, cy), tank: RW.enterable('tank', cx, cy),
               builder: RW.enterable('builder', cx, cy), fighter: RW.enterable('fighter', cx, cy) };
    }),
    blackSamples: blackSamples.map(c => {
      const [cx, cy] = c;
      return { cx, cy, infantry: RW.enterable('infantry', cx, cy), tank: RW.enterable('tank', cx, cy),
               builder: RW.enterable('builder', cx, cy), fighter: RW.enterable('fighter', cx, cy) };
    })
  };
}

function runOne(map, size, sec, mode) {
  return new Promise((resolve) => {
    ensureDir();
    const report = {
      map, name: MAP_NAMES[map] || map, size, mode, requestedSec: sec,
      generatedAt: new Date().toISOString(), gameSec: 0, wallSec: 0, ended: false,
      terrain: null, curves: [], players: [], firstCombatSec: null, endSec: null,
      stuck: [], stuckCount: 0, maxUnits: 0, tech: [], elementSamples: {},
      assertions: [], result: 'FAIL', errors: []
    };
    const errors = report.errors;
    let finished = false;
    let timer = null, uncaught = null;
    const t0 = Date.now();
    const finish = (extra) => {
      if (finished) return;
      finished = true;
      if (extra) Object.assign(report, extra);
      if (timer) clearInterval(timer);
      if (uncaught) process.removeListener('uncaughtException', uncaught);
      if (report.startedOk && !report._asserted) {
        report._asserted = true;
        try { finalizeAssertions(); } catch (e) { errors.push('assert: ' + e.message); }
      }
      try { ctx.dispose(); } catch (e) {}
      const failed = report.assertions.filter(a => !a.ok && !a.skipped);
      report.result = (failed.length || !report.startedOk || report.uncaught || errors.length) ? 'FAIL' : 'PASS';
      try { fs.writeFileSync(jsonPath(map, size), JSON.stringify(report, null, 2)); } catch (e) { errors.push('write: ' + e.message); }
      resolve(report);
    };

    let ctx, S, RW, O;
    try {
      ctx = createGameContext({ debugErrors: false });
      ctx.sandbox.console.error = function () { errors.push(Array.prototype.join.call(arguments, ' ')); };
      const core = fs.readFileSync(path.join(__dirname, 'game-core.js'), 'utf8');
      vm.runInContext(core, ctx.ctx, { filename: 'game-core.js' });
      S = ctx.sandbox; RW = S.RW; O = S.__ONLINE;
      if (!RW || !O) throw new Error('game-core 未注册 RW/__ONLINE');
      uncaught = (e) => finish({ uncaught: String(e && e.stack || e) });
      process.once('uncaughtException', uncaught);
    } catch (e) {
      finish({ uncaught: String(e && e.stack || e) });
      return;
    }

    try {
      // 地图/尺寸/模式须在开局前设置
      if (!RW.setGameModeRule(mode)) throw new Error('未知模式 ' + mode);
      const sz = RW.setMapSize(size);
      if (!sz || sz.size !== size) throw new Error('地图尺寸失败 ' + size);
      if (RW.setMap(map) !== map) throw new Error('未知地图 ' + map);
      report.terrain = RW.mapInfo();
      report.terrainStats = {
        landPct: +(report.terrain.land / report.terrain.total * 100).toFixed(1),
        waterPct: +(report.terrain.water / report.terrain.total * 100).toFixed(1),
        lavaPct: +(report.terrain.lava / report.terrain.total * 100).toFixed(1),
        blackPct: +(report.terrain.black / report.terrain.total * 100).toFixed(1),
        regions: report.terrain.regions
      };
      report.elementSamples = sampleTerrain(RW);
      ctx.fire('spectateBtn', 'click');
      ctx.fire('startBtn', 'click');
      if (!O.started()) throw new Error('开局失败');
      report.startedOk = true;
      RW.setSpeed(16);
      if (O.setAutosave) O.setAutosave(false);
      if (O.setPaused) O.setPaused(false);
    } catch (e) {
      finish({ uncaught: String(e && e.stack || e), assertions: [
        { name: '开局', ok: false, detail: String(e && e.message || e) }
      ] });
      return;
    }

    // ---- 卡死跟踪 / 生产跟踪 ----
    const anchors = new Map();       // id -> {x,y,t}
    const stuckIds = new Set();
    const stuckDetail = new Map();   // id -> {type,owner,x,y,t}
    const hpById = new Map();
    let closeCombat = false, closeCombatT = null;
    let nextSample = 0;
    let unitsAt60 = null;
    const growthAfter60 = {};
    const maxUnitsAfter60 = {};
    const playerInfo = {};

    function sampleAt(t) {
      const snap = RW.snapshot(0);
      const states = RW.unitStates();
      const cs = RW.combatStats ? RW.combatStats() : { dmg: 0, firstT: null };
      if (cs.firstT !== null && report.firstCombatSec === null) report.firstCombatSec = cs.firstT;
      report.combat = cs;
      const alive = states.length;
      if (alive > report.maxUnits) report.maxUnits = alive;
      for (const p of snap.players) {
        if (!playerInfo[p.id]) playerInfo[p.id] = { id: p.id, team: p.team, credits: [], units: [], buildings: [], maxUnits: 0 };
        const pi = playerInfo[p.id];
        pi.credits.push(p.credits); pi.units.push(p.units); pi.buildings.push(p.buildings);
        if (p.units > pi.maxUnits) pi.maxUnits = p.units;
        if (t >= 60) {
          const cur = maxUnitsAfter60[p.id] || 0;
          if (p.units > cur) maxUnitsAfter60[p.id] = p.units;
        }
      }
      if (t >= 60 && !unitsAt60) {
        unitsAt60 = snap.players.map(p => p.units);
      }
      report.curves.push({ t: Math.round(t), players: snap.players.map(p => [p.credits, p.units, p.buildings, p.defeated ? 1 : 0]) });

      // 科技（满科技跳过）
      try {
        report.tech = snap.players.map(p => {
          const st = RW.techState(p.id);
          return { id: p.id, preset: st.preset, researched: st.researchedCount, techs: st.techs };
        });
      } catch (e) { errors.push('tech: ' + e.message); }

      // 卡死：连续 90 游戏秒位移 <12px 且无目标/无施工/无运输任务
      const nowAlive = new Set();
      for (const u of states) {
        nowAlive.add(u.id);
        const busy = u.at || u.tg || u.bt || u.hv || u.mv || u.pt || u.sl || u.post;
        if (busy || u.spd <= 0) { anchors.delete(u.id); continue; }
        const a = anchors.get(u.id);
        if (!a) { anchors.set(u.id, { x: u.x, y: u.y, t }); continue; }
        const moved = Math.hypot(u.x - a.x, u.y - a.y);
        if (moved >= 12) { anchors.set(u.id, { x: u.x, y: u.y, t }); continue; }
        if (t - a.t >= 90) {
          if (!stuckIds.has(u.id)) {
            stuckIds.add(u.id);
            stuckDetail.set(u.id, { id: u.id, type: u.t, owner: u.o, x: u.x, y: u.y, hp: u.hp, since: Math.round(a.t) });
          }
        }
      }
      for (const id of Array.from(anchors.keys())) if (!nowAlive.has(id)) anchors.delete(id);

      // 兜底战斗判定：敌我相距 <150 且血量下降（warLog/combatStats 之外）
      for (const u of states) {
        const prev = hpById.get(u.id);
        if (prev !== undefined && u.hp < prev) {
          for (const v of states) {
            if (v.o === u.o) continue;
            if (Math.hypot(v.x - u.x, v.y - u.y) < 150) {
              closeCombat = true;
              if (closeCombatT === null) closeCombatT = Math.round(t);
              break;
            }
          }
        }
        hpById.set(u.id, u.hp);
      }
      // 陆军不得站在岩浆/黑嶂（地图要素实测）
      try {
        const bad = RW.auditGround();
        if (bad.length) {
          report.groundViolations = report.groundViolations || [];
          if (report.groundViolations.length < 20) report.groundViolations.push({ t: Math.round(t), bad: bad.slice(0, 5) });
        }
      } catch (e) {}
    }

    const wallLimit = Math.max(90000, sec * 80 + 120000);   // 16× 下 1 游戏秒 ≈ 62.5ms，留足余量
    timer = setInterval(() => {
      if (finished) return;
      try {
        const t = O.getTime();
        while (t >= nextSample && nextSample <= sec) {
          sampleAt(nextSample);
          nextSample += 5;
        }
        if (O.gameOver()) report.ended = true;
        if (O.gameOver() || t >= sec) {
          report.gameSec = +t.toFixed(1);
          report.endSec = O.gameOver() ? +t.toFixed(1) : null;
          report.wallSec = +((Date.now() - t0) / 1000).toFixed(1);
          finish();
          return;
        }
        if (Date.now() - t0 > wallLimit) {
          report.timeout = true;
          report.gameSec = +t.toFixed(1);
          report.wallSec = +((Date.now() - t0) / 1000).toFixed(1);
          finish();
        }
      } catch (e) {
        errors.push('sample: ' + (e && e.stack || e));
        report.gameSec = +O.getTime().toFixed(1);
        finish();
      }
    }, 100);

    // 完成后统一断言（finish 内部调用；函数声明提升，变量此时均已初始化）
    function finalizeAssertions() {
      const A = report.assertions;
      A.push({ name: '无未捕获异常', ok: errors.length === 0 && !report.uncaught,
        detail: report.uncaught || (errors.length ? errors.slice(0, 3).join(' | ') : '0 errors') });

      const grew = Object.keys(maxUnitsAfter60).filter(id => unitsAt60 && maxUnitsAfter60[id] > (unitsAt60[+id] || 0)).length;
      A.push({ name: '≥2 家 AI 60s 后仍有生产', ok: grew >= 2, detail: 'grew=' + grew + ' at60=' + JSON.stringify(unitsAt60) + ' maxAfter=' + JSON.stringify(maxUnitsAfter60) });

      const cs = report.combat || {};
      const combatOk = (cs.dmg > 0) || closeCombat || (report.firstCombatSec !== null);
      if (closeCombat && report.firstCombatSec === null) report.firstCombatSec = closeCombatT;
      A.push({ name: '≥1 次战斗', ok: combatOk, detail: 'dmg=' + (cs.dmg || 0) + ' kills=' + (cs.kills || 0) + ' bldKills=' + (cs.bldKills || 0) + ' close=' + closeCombat + ' first=' + report.firstCombatSec });

      const total = Math.max(1, report.maxUnits);
      const ratio = stuckIds.size / total;
      report.stuckCount = stuckIds.size;
      report.stuck = Array.from(stuckDetail.values()).sort((a, b) => a.since - b.since).slice(0, 10);
      A.push({ name: '卡死单位 ≤15%', ok: ratio <= 0.15, detail: 'stuck=' + stuckIds.size + '/' + report.maxUnits + ' (' + (ratio * 100).toFixed(1) + '%)' });

      const techInfo = report.tech || [];
      const preset = techInfo.length ? techInfo[0].preset : 'unknown';
      if (preset === 'full') {
        A.push({ name: '科技树推进（满科技跳过）', ok: true, skipped: true, detail: 'preset=full' });
      } else {
        const best = techInfo.reduce((m, x) => Math.max(m, x.researched || 0), 0);
        const who = techInfo.filter(x => (x.researched || 0) === best).map(x => 'p' + x.id + ':' + x.researched).join(',');
        A.push({ name: '至少 1 家完成 ≥2 项研究', ok: best >= 2, detail: 'best=' + best + ' (' + who + ')' });
      }

      // 地图要素：岩浆/黑嶂不可入样本 ≥10；陆军不落岩浆/黑嶂
      const es = report.elementSamples || {};
      const need = (es.lavaCells || 0) > 0 || (es.blackCells || 0) > 0;
      if (!need) {
        A.push({ name: '地图要素（无岩浆/黑嶂，跳过）', ok: true, skipped: true, detail: 'lava=0 black=0' });
      } else {
        let samples = 0, badEntry = 0, badAir = 0;
        for (const s of es.lavaSamples || []) {
          samples++;
          if (s.infantry !== false || s.tank !== false || s.builder !== false) badEntry++;
          if (s.fighter !== true) badAir++;
        }
        for (const s of es.blackSamples || []) {
          samples++;
          if (s.infantry !== false || s.tank !== false || s.builder !== false) badEntry++;
          if (s.fighter !== false) badAir++;
        }
        const violate = (report.groundViolations || []).length;
        A.push({ name: '岩浆/黑嶂不可入样本 ≥10 且无陆军违章', ok: samples >= 10 && badEntry === 0 && badAir === 0 && violate === 0,
          detail: 'samples=' + samples + ' badEntry=' + badEntry + ' badAir=' + badAir + ' groundViolations=' + violate });
      }

      report.players = Object.keys(playerInfo).map(id => {
        const p = playerInfo[id], last = p.credits.length - 1;
        return { id: +id, team: p.team, finalCredits: p.credits[last] || 0, finalUnits: p.units[last] || 0,
          finalBuildings: p.buildings[last] || 0, maxUnits: p.maxUnits,
          creditsSeries: p.credits, unitsSeries: p.units, buildingsSeries: p.buildings };
      });
    }
    // finishRef 由 finalize 使用（见下方定义，避免 TDZ）
  });
}

module.exports = { runOne, MAPS };

// ---- CLI ----
if (require.main === module) {
  const args = parseArgs(process.argv);
  if (!args.all && !args.map) {
    console.log('用法: node spectate-v5.js --map m1 [--size m] [--sec 360] [--mode normal|classic]');
    console.log('      node spectate-v5.js --all [--sec 360] [--jobs 3]');
    process.exit(2);
  }
  if (!args.all) {
    runOne(args.map, args.size, args.sec, args.mode).then(r => {
      printResult(r);
      writeSummary([r]);
      process.exit(r.result === 'PASS' ? 0 : 1);
    }).catch(e => { console.error('异常:', e && e.stack || e); process.exit(2); });
  } else {
    runAll(args).then(ok => process.exit(ok ? 0 : 1)).catch(e => { console.error('异常:', e && e.stack || e); process.exit(2); });
  }
}

function printResult(r) {
  console.log('[' + r.map + '] ' + r.name + ' size=' + r.size + ' mode=' + r.mode +
    ' → ' + r.result + '  game=' + r.gameSec + 's wall=' + r.wallSec + 's' +
    ' units=' + r.maxUnits + ' firstCombat=' + r.firstCombatSec + ' stuck=' + r.stuckCount);
  for (const a of r.assertions) {
    console.log('  ' + (a.skipped ? '○' : (a.ok ? '✓' : '✗')) + ' ' + a.name + (a.detail ? '  ' + a.detail : ''));
  }
  if (r.uncaught) console.log('  uncaught: ' + String(r.uncaught).split('\n')[0]);
}

async function runAll(args) {
  const results = [];
  const queue = MAPS.slice();
  const workers = [];
  const runChild = (map) => new Promise((resolve) => {
    const outPath = jsonPath(map, args.size);
    try { fs.unlinkSync(outPath); } catch (e) {}
    const child = spawn(process.execPath, [__filename, '--map', map, '--size', args.size, '--sec', String(args.sec), '--mode', args.mode], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stdout.on('data', () => {});
    child.stderr.on('data', d => { stderr += String(d); });
    const killT = setTimeout(() => { try { child.kill('SIGKILL'); } catch (e) {} }, Math.max(180000, args.sec * 120 + 120000));
    child.on('close', (code) => {
      clearTimeout(killT);
      let r = null;
      try { r = JSON.parse(fs.readFileSync(outPath, 'utf8')); } catch (e) {}
      if (!r) r = { map, name: MAP_NAMES[map] || map, size: args.size, result: 'FAIL', assertions: [{ name: '子进程报告', ok: false, detail: 'exit=' + code + ' ' + stderr.slice(0, 300) }], errors: [stderr], gameSec: 0, wallSec: 0, stuckCount: 0, maxUnits: 0, players: [] };
      console.log((r.result === 'PASS' ? '✓ ' : '✗ ') + map + ' ' + r.result + ' game=' + r.gameSec + 's wall=' + r.wallSec + 's' + (r.result === 'FAIL' ? '  ' + (r.assertions || []).filter(a => !a.ok).map(a => a.name).join('; ') : ''));
      results.push(r);
      resolve(r);
    });
    child.on('error', (e) => {
      clearTimeout(killT);
      resolve({ map, name: MAP_NAMES[map] || map, size: args.size, result: 'FAIL', assertions: [{ name: '子进程启动', ok: false, detail: e.message }], errors: [e.message], players: [] });
    });
  });
  const worker = async () => {
    while (queue.length) {
      const m = queue.shift();
      const r = await runChild(m);
      if (!results.includes(r)) results.push(r);
    }
  };
  for (let i = 0; i < Math.min(args.concurrency, MAPS.length); i++) workers.push(worker());
  await Promise.all(workers);
  results.sort((a, b) => MAPS.indexOf(a.map) - MAPS.indexOf(b.map));
  writeSummary(results);
  const fails = results.filter(r => r.result !== 'PASS');
  console.log('\n===== 看海汇总: ' + (results.length - fails.length) + '/' + results.length + ' 图通过 =====');
  return fails.length === 0;
}

function writeSummary(results) {
  ensureDir();
  let all = [];
  try {
    all = fs.readdirSync(REPORTS).filter(n => /^m\d+-(s|m|l)\.json$/.test(n)).map(n => {
      try { return JSON.parse(fs.readFileSync(path.join(REPORTS, n), 'utf8')); } catch (e) { return null; }
    }).filter(Boolean);
  } catch (e) {}
  for (const r of results) {
    const i = all.findIndex(x => x.map === r.map && x.size === r.size);
    if (i >= 0) all[i] = r; else all.push(r);
  }
  const order = new Map();
  MAPS.forEach((m, i) => order.set(m, i));
  all.sort((a, b) => (order.get(a.map) || 0) - (order.get(b.map) || 0) || String(a.size).localeCompare(String(b.size)));
  const lines = [];
  lines.push('# v5.0 无头看海汇总');
  lines.push('');
  lines.push('- 生成时间：' + new Date().toISOString());
  lines.push('- 命令：`node server/spectate-v5.js --all --sec 360`（12 图 × 尺寸 m，16× 速度，5 游戏秒采样）');
  lines.push('- 判定口径：无异常 / ≥2 家 60s 后仍生产 / ≥1 次战斗 / 卡死 ≤15% / 非满科技至少 2 项研究 / 岩浆黑嶂不可入 ≥10 样本且无陆军违章');
  lines.push('');
  lines.push('| 地图 | 尺寸 | 结果 | 游戏秒 | 墙钟秒 | 首次交战 | 卡死/峰值 | 科技(最高) | 终局经济/兵力/建筑 | 备注 |');
  lines.push('|---|---|---|---|---|---|---|---|---|---|');
  for (const r of all) {
    if (!r) continue;
    const tech = (r.tech || []).length ? Math.max.apply(null, r.tech.map(x => x.researched || 0)) : 0;
    const preset = (r.tech || []).length ? r.tech[0].preset : '-';
    const pl = (r.players || []).map(p => p.finalCredits + '/' + p.finalUnits + '/' + p.finalBuildings).join(' ');
    const note = r.result === 'PASS' ? (r.ended ? '提前结束' : '打满 ' + r.gameSec + 's') : (r.assertions || []).filter(a => !a.ok).map(a => a.name).join('; ');
    lines.push('| ' + r.map + ' ' + (r.name || '') + ' | ' + r.size + ' | ' + (r.result === 'PASS' ? '✅ PASS' : '❌ FAIL') + ' | ' + r.gameSec + ' | ' + r.wallSec + ' | ' + (r.firstCombatSec === null || r.firstCombatSec === undefined ? '未交战' : r.firstCombatSec + 's') + ' | ' + (r.stuckCount || 0) + '/' + (r.maxUnits || 0) + ' | ' + tech + ' (' + preset + ') | ' + pl + ' | ' + note + ' |');
  }
  lines.push('');
  lines.push('> 备注列中的玩家数据为 「资金/兵力/建筑」，按 pid 顺序用空格分隔。JSON 明细见同目录 `<map>-<size>.json`。');
  try { fs.writeFileSync(path.join(REPORTS, 'SUMMARY.md'), lines.join('\n') + '\n'); } catch (e) {}
}
