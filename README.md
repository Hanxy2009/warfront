# 战争风云 · Warfront

一款**单文件 HTML5 即时战略（RTS）**游戏：全部代码、美术（程序化绘制）与音效都在一个 `game5.html` 里，双击即玩，无需构建、无需联网。

> **在线游玩**：<https://<pi-node>.<tailnet>.ts.net/game5.html>
> （公开演示服，包含多人联机房间）

---

## 特性

- **零依赖单文件**：`game5.html` 约 2 MB，含游戏引擎、UI、渲染与音频，离线可玩
- **即时战略玩法**：资源采集 → 建造 → 出兵 → 攻防 → 超武，含 AI 对手与多档难度
- **多人联机**：内置 WebSocket 房间服务（`server/`），支持建房/加入/观战/云存档
- **地图编辑与工坊**：内置地图编辑器、单位积木建模器、模组（`.rwmod`，STORE-ZIP）订阅
- **触屏适配**：手机/平板可直接游玩（单指滑动、点选、编队）

## 快速开始

### 单机游玩

```
直接用浏览器打开 game5.html
```

### 多人联机（自建服务器）

```bash
cd server
npm install
node server.js          # 默认端口 8089，可用 RW_PORT 覆盖
```

然后把游戏客户端里的联机地址指向 `ws://<你的服务器>:8089`（客户端内「多人」页可填写自定义入口）。

## 目录结构

```
.
├── game5.html          # 游戏本体（单文件，含全部逻辑与美术）
└── server/
    ├── server.js       # HTTP + WebSocket 房间服务
    ├── room.js         # 房间状态机
    ├── room-worker.js  # 房间线程
    ├── game-core.js    # 服务端权威游戏核心（与客户端同源逻辑）
    ├── shim.js         # 服务端运行环境适配层
    ├── build-core.js   # 客户端核心构建辅助
    ├── spectate-v5.js  # 观战数据通道
    └── package.json
```

## 技术说明

- 渲染：Canvas 2D，全程序化绘制（无外部图片资源）
- 音频：WebAudio 程序化音效 + 可选 BGM
- 服务端：Node.js + `ws`，房间 Worker 线程，服务端权威模拟
- 存档：对局快照 JSON（服务端 `/api/matchsave` 系）

## 许可

[MIT](LICENSE)。游戏内使用的名称「战争风云 / Warfront」为本项目自有名称。

## 致谢

RTS 玩法参考了经典即时战略游戏的设计范式；所有代码与美术均为本项目原创实现。
