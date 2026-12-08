'use strict';
// room-worker.js —— 房间 worker 入口：整间房的仿真沙箱跑在独立线程
// 动机：Node 单线程里多个房间互相抢 CPU（一个房的高倍速仿真会拖慢其它房的 tick 与指令响应）。
//       每房一 worker → Pi 4B 四核可真正并行多房，且房间崩溃/卡死互不影响（线程隔离）。
const { parentPort, workerData } = require('worker_threads');
const { Room } = require('./room.js');

const clients = new Map();     // clientId -> 代理对象（在 worker 侧的替身）
let room = null;

function mkProxy(id, role, needFull) {
  return {
    id, rwRole: role, readyState: 1, rwNeedFull: !!needFull,
    send(s) { try { parentPort.postMessage({ t: 'to', id, data: s }); } catch (e) {} }
  };
}

try {
  room = new Room(workerData.cfg || {});
  parentPort.postMessage({ t: 'ready', id: room.id, desc: room.describe() });
} catch (e) {
  parentPort.postMessage({ t: 'fatal', error: e.message });
  process.exit(1);
}

parentPort.on('message', (m) => {
  try {
    switch (m.t) {
      case 'addClient': {
        const p = mkProxy(m.id, m.role, m.needFull);
        clients.set(m.id, p);
        room.clients.add(p);
        break;
      }
      case 'snapReq': {
        // v4.8.13 审查修复：worker 内响应 snapReq（此前只在主线程实现、worker 模式必然失败）
        const sp = clients.get(m.id);
        if(sp && room.sendSnap){ room.sendSnap(sp, !!m.full); sp.rwNeedFull = false; }
        break;
      }
      case 'removeClient': {
        const p = clients.get(m.id);
        if (p) { room.clients.delete(p); clients.delete(m.id); }
        break;
      }
      case 'broadcast': {
        room.broadcast(m.obj);          // 广播到 worker 内的客户端代理
        break;
      }
      case 'cmd': {
        const p = clients.get(m.clientId);
        if (!p) { parentPort.postMessage({ t: 'cmdAck', reqId: m.reqId, ok: false, result: '客户端不在房间' }); break; }
        const ret = room.command(p, m.cmd, m.args || {});
        parentPort.postMessage({ t: 'cmdAck', reqId: m.reqId, ok: ret.ok, result: ret.result });
        break;
      }
      case 'destroy': {
        try { room.destroy(); } catch (e) {}
        process.exit(0);
        break;
      }
    }
  } catch (e) {
    parentPort.postMessage({ t: 'fatal', error: e.message });
  }
});

// 状态回报：房间列表/健康检查用
setInterval(() => { try { parentPort.postMessage({ t: 'status', desc: room.describe() }); } catch (e) {} }, 1000);
