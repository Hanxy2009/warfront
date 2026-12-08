// rw-online shim.js —— 战争风云 Node.js 无浏览器垫片（v4.8.x online）
// 零侵入原则：不修改 game-core.js（与主线 index.html <script> 完全一致），
// 全部浏览器能力由本垫片提供。每个游戏房间 = 一个独立 vm 沙箱 + 一份垫片实例。
'use strict';
const vm = require('vm');

// ---------- 万能哑对象：可调用、可取任意属性、参与运算时退化为 0 ----------
function makeANY() {
  const ANY = new Proxy(function () {}, {
    get(t, p) {
      if (p === Symbol.toPrimitive) return () => 0;
      if (p === 'length' || p === 'width' || p === 'height') return 0;
      if (p === 'then') return undefined; // 防止被当 thenable
      return ANY;
    },
    set() { return true; },
    apply() { return ANY; },
    construct() { return ANY; },
    has() { return true; }
  });
  return ANY;
}

// ---------- Canvas 2D 上下文垫片 ----------
function makeCtx(canvas) {
  const ANY = makeANY();
  const noop = () => {};
  const methods = {
    save: noop, restore: noop, beginPath: noop, closePath: noop,
    moveTo: noop, lineTo: noop, arc: noop, arcTo: noop, ellipse: noop,
    rect: noop, fill: noop, stroke: noop, clip: noop,
    fillRect: noop, strokeRect: noop, clearRect: noop,
    translate: noop, rotate: noop, scale: noop, transform: noop, setTransform: noop,
    drawImage: noop, fillText: noop, strokeText: noop,
    quadraticCurveTo: noop, bezierCurveTo: noop,
    putImageData: noop, drawFocusIfNeeded: noop,
    createLinearGradient: () => ({ addColorStop: noop }),
    createRadialGradient: () => ({ addColorStop: noop }),
    createConicGradient: () => ({ addColorStop: noop }),
    createPattern: () => ({}),
    measureText: (t) => ({ width: String(t == null ? '' : t).length * 7 }),
    getImageData: (x, y, w, h) => ({ data: new Uint8ClampedArray(Math.max(4, (w | 0) * (h | 0) * 4)), width: w | 0, height: h | 0 }),
    getLineDash: () => [],
    setLineDash: noop,
    isPointInPath: () => false,
    canvas
  };
  return new Proxy({}, {
    get(t, p) {
      if (p in methods) return methods[p];
      return ANY;
    },
    set() { return true; }
  });
}

// ---------- 元素垫片（捕获事件监听器，供外部触发点击等） ----------
function makeEl(registry, tag, id) {
  const listeners = {};
  const el = {
    tagName: String(tag || 'div').toUpperCase(),
    children: [],
    style: {},   // 可读写的普通对象（v4.8.10：便于测试断言 style.display 等）
    className: '',
    classList: { add(c) { el.className = (el.className ? el.className + ' ' : '') + c; }, remove(c) { el.className = el.className.split(/\s+/).filter(x => x && x !== c).join(' '); }, toggle() {}, contains: (c) => el.className.split(/\s+/).includes(c) },
    dataset: {},
    value: '', textContent: '', innerHTML: '', checked: false, disabled: false, hidden: false,
    offsetWidth: 100, offsetHeight: 30, clientWidth: 100, clientHeight: 30,
    addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
    removeEventListener(type, fn) {
      const a = listeners[type]; if (!a) return;
      const i = a.indexOf(fn); if (i >= 0) a.splice(i, 1);
    },
    appendChild(c) { el.children.push(c); return c; },
    insertBefore(c) { el.children.push(c); return c; },
    removeChild(c) { return c; }, remove() {},
    querySelector(sel) { return registry.docResolve ? registry.docResolve(sel) : null; }, querySelectorAll() { return []; },
    closest() { return makeEl(registry, 'div'); },
    contains() { return false; },
    getBoundingClientRect() { return { left: 0, top: 0, right: 1280, bottom: 720, width: 1280, height: 720 }; },
    focus() {}, blur() {}, click() { el.dispatch('click'); },
    setPointerCapture() {}, releasePointerCapture() {}, hasPointerCapture(){ return false; },
    setAttribute() {}, getAttribute() { return null; }, removeAttribute() {},
    getContext() { return makeCtx(el); },
    width: 1280, height: 720,
    // 测试/服务器专用：同步触发事件处理器（保持注册顺序，this 绑定元素）
    dispatch(type, ev) {
      ev = ev || { preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {},
        clientX: 0, clientY: 0, button: 0, button2: 0, key: '', code: '', target: el, currentTarget: el, type, touches: [], changedTouches: [] };
      const list = (listeners[type] || []).slice();
      let err = null;
      for (const fn of list) { try { fn.call(el, ev); } catch (e) { err = err || e; } }
      if (err) throw err;
      return list.length;
    },
    __listeners: listeners
  };
  if (id) registry.elements[id] = el;
  // id 属性赋值即注册（动态创建的元素后设 id 也能被 fire 触达）
  let curId = id || '';
  Object.defineProperty(el, 'id', {
    get() { return curId; },
    set(v) {
      curId = v || '';
      if (curId) registry.elements[curId] = el;
    },
    configurable: true
  });
  return el;
}

// ---------- 每实例上下文 ----------
function createGameContext(opts) {
  opts = opts || {};
  const registry = { elements: {}, documentListeners: {}, globalListeners: {} };
  const store = new Map();

  const localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(String(k), String(v)),
    removeItem: (k) => store.delete(k),
    clear: () => store.clear(),
    key: (i) => Array.from(store.keys())[i] || null,
    get length() { return store.size; }
  };

  // 选择器解析：含 #id 时映射到注册元素（保住监听器与状态），否则返回缓存的通用哑元素
  function docResolve(sel) {
    if (typeof sel === 'string') {
      const m = sel.match(/#([A-Za-z0-9_-]+)/);
      if (m) return registry.elements[m[1]] || makeEl(registry, 'div', m[1]);
    }
    if (!registry.generic) registry.generic = {};
    if (!registry.generic[sel]) registry.generic[sel] = makeEl(registry, 'div');
    return registry.generic[sel];
  }
  registry.docResolve = docResolve;

  const document = {
    documentElement: makeEl(registry, 'html'),
    body: makeEl(registry, 'body'),
    head: makeEl(registry, 'head'),
    hidden: false, visibilityState: 'visible',
    getElementById: (id) => {
      if(registry.elements[id]) return registry.elements[id];
      // 哑元素：游戏代码假定 getElementById 永不返回 null，这里返回缓存哑元素并打标
      const d = makeEl(registry, 'div', id);
      d.__dummy = true;
      return d;
    },
    createElement: (tag) => makeEl(registry, tag),
    createDocumentFragment: () => makeEl(registry, '#fragment'),
    createTextNode: (t) => ({ textContent: t }),
    querySelector: (sel) => docResolve(sel),
    querySelectorAll: () => [],
    addEventListener: (type, fn) => { (registry.documentListeners[type] = registry.documentListeners[type] || []).push(fn); },
    removeEventListener: () => {},
    dispatch: (type, ev) => {
      ev = ev || { preventDefault() {}, stopPropagation() {}, clientX: 0, clientY: 0, key: '', code: '', type };
      const list = (registry.documentListeners[type] || []).slice();
      let err = null;
      for (const fn of list) { try { fn(ev); } catch (e) { err = err || e; } }
      if (err) throw err;
      return list.length;
    }
  };

  const location = {
    href: 'http://localhost:8089/index.html',
    search: '?headless=1',
    hash: '',
    origin: 'http://localhost:8089',
    pathname: '/index.html',
    protocol: 'http:',
    host: 'localhost:8089', hostname: 'localhost', port: '8089',
    reload() {}, replace() {}, assign() {}
  };

  const navigator = {
    userAgent: 'RW-Online-Server/4.8.8 (Node.js; headless)',
    language: 'zh-CN', languages: ['zh-CN'],
    maxTouchPoints: 0, platform: 'Linux arm64',
    onLine: true,
    hardwareConcurrency: opts.cores || 4,
    vibrate() { return false; },
    wakeLock: { request: async () => ({ release: async () => {}, addEventListener() {} }) }
  };

  const screen = { width: 1280, height: 720, availWidth: 1280, availHeight: 720, colorDepth: 24, pixelDepth: 24 };

  function makeMatchMedia() {
    return { matches: false, media: '', onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return false; } };
  }

  const timers = [];
  const sandbox = {
    // Web API
    document, location, navigator, screen, localStorage,
    console: { log() {}, info() {}, warn() {}, error(...a) { if (opts.debugErrors !== false) console.error('[game]', ...a); }, trace() {}, group() {}, groupEnd() {}, time() {}, timeEnd() {} },
    performance: { now: () => Date.now() },
    requestAnimationFrame: (cb) => setTimeout(() => cb(Date.now()), 16),
    cancelAnimationFrame: (id) => clearTimeout(id),
    setTimeout, clearTimeout, setInterval: (fn, ms) => { const t = setInterval(fn, ms); timers.push(t); return t; }, clearInterval,
    requestIdleCallback: (cb) => setTimeout(() => cb({ didTimeout: false, timeRemaining: () => 5 }), 1),
    cancelIdleCallback: (id) => clearTimeout(id),
    // 关键：headless 驱动的 MessageChannel 自循环会占满事件循环，
    // 让构造器抛错 → 游戏落入 setTimeout(16ms) 分支 → 服务器可优雅共存的 60Hz 步进
    MessageChannel: function () { throw new Error('rw-online: server-driven ticking (setTimeout fallback)'); },
    matchMedia: makeMatchMedia,
    getComputedStyle: () => new Proxy({}, { get: () => '', set: () => true }),
    ResizeObserver: function () { this.observe = () => {}; this.unobserve = () => {}; this.disconnect = () => {}; },
    MutationObserver: function () { this.observe = () => {}; this.unobserve = () => {}; this.disconnect = () => {}; },
    IntersectionObserver: function () { this.observe = () => {}; this.unobserve = () => {}; this.disconnect = () => {}; },
    Image: function () { this.style = {}; this.addEventListener = () => {}; this.src = ''; },
    Audio: function () { this.addEventListener = () => {}; this.play = () => {}; this.pause = () => {}; this.load = () => {}; },
    AudioContext: function () { this.currentTime = 0; this.destination = {}; this.createOscillator = () => ({ connect() {}, start() {}, stop() {}, frequency: { value: 0, setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} }, type: '' }); this.createGain = () => ({ connect() {}, gain: { value: 0, setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} } }); this.resume = async () => {}; this.close = async () => {}; this.state = 'running'; },
    webkitAudioContext: null,
    DeviceMotionEvent: function () {}, DeviceOrientationEvent: function () {},
    history: { pushState() {}, replaceState() {}, back() {} },
    addEventListener: (type, fn) => { (registry.globalListeners[type] = registry.globalListeners[type] || []).push(fn); },
    removeEventListener: () => {},
    innerWidth: 1280, innerHeight: 720,
    devicePixelRatio: 1,
    pageXOffset: 0, pageYOffset: 0, scrollX: 0, scrollY: 0,
    scrollTo() {}, scrollBy() {},
    alert() {}, confirm() { return false; }, prompt() { return null; },
    open() { return null; }, close() {},
    btoa, atob,
    structuredClone,
    crypto: require('crypto').webcrypto,
    TextEncoder, TextDecoder,
    Blob: class { constructor(parts) { this.parts = parts; } },
    URL: { createObjectURL: () => 'blob:noop', revokeObjectURL() {} },
    ontouchstart: undefined
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  sandbox.top = sandbox;
  sandbox.parent = sandbox;
  sandbox.frames = sandbox;

  const ctx = vm.createContext(sandbox);

  return {
    sandbox, ctx, registry, localStorage, store, location, timers,
    fire(id, type, ev) {
      const el = registry.elements[id];
      if (!el) return 0;
      return el.dispatch(type, ev);
    },
    fireDocument(type, ev) { return document.dispatch(type, ev); },
    dispose() { for (const t of timers) { try { clearInterval(t); } catch (e) {} } }
  };
}

module.exports = { createGameContext, makeCtx, makeEl, makeANY };
