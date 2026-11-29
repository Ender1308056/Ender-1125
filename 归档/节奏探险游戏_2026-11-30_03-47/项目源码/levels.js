/**
 * 节奏方格探险 · 共享关卡库
 * 编辑器和游戏都引入本文件，读写同一份关卡数据。
 *
 * 存储自适应（关键）：预览面板等沙盒 iframe 会禁用 localStorage / sessionStorage /
 * IndexedDB / cookie，只有 window.name 可写。因此这里按优先级选择存储：
 *   1) localStorage —— 普通浏览器 / 本地文件直接打开时可用，跨标签页共享
 *   2) window.name  —— 沙盒 iframe 兜底，同一浏览上下文内导航/刷新可保留
 *   3) 内存 + 种子文件 —— 最后兜底，保证当前会话可编辑，不抛错
 * 另外提供 exportAll / importAll，可把整个关卡库导出为文件做永久备份。
 *
 * 每个关卡：{ id, name, cols, rows, walls, breakableCells, chestCells, enemySpawnCells, startCell, exitCell }
 */
(function () {
  'use strict';

  const KEY = 'rhythm-level-lib-v1';
  const ACTIVE_KEY = 'rhythm-level-active-v1';
  const NAME_PREFIX = 'RHYTHM_LEVELS_V1:';

  let lastWriteOk = true;
  let mode = 'memory';                 // 'local' | 'name' | 'memory'
  let memoryState = null;

  function uid() {
    return 'lv_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
  }
  function clone(o) { return JSON.parse(JSON.stringify(o)); }
  function pair(p, fallback) {
    return Array.isArray(p) && p.length >= 2 ? [Number(p[0]), Number(p[1])] : fallback.slice();
  }
  function cells(list) {
    return Array.isArray(list) ? list.filter(Array.isArray).map((p) => [Number(p[0]), Number(p[1])]) : [];
  }
  function normalize(raw) {
    const cols = Math.max(4, Math.min(40, Math.round(Number(raw && raw.cols) || 16)));
    const rows = Math.max(4, Math.min(40, Math.round(Number(raw && raw.rows) || 16)));
    const start = pair(raw && raw.startCell, [0, 0]);
    const exit = pair(raw && raw.exitCell, [cols - 1, rows - 1]);
    return {
      id: String((raw && raw.id) || uid()),
      name: String((raw && raw.name) || '未命名关卡'),
      cols: cols, rows: rows,
      walls: cells(raw && raw.walls),
      breakableCells: cells(raw && raw.breakableCells),
      chestCells: cells(raw && raw.chestCells),
      enemySpawnCells: cells(raw && raw.enemySpawnCells),
      startCell: [Math.max(0, Math.min(cols - 1, start[0])), Math.max(0, Math.min(rows - 1, start[1]))],
      exitCell: [Math.max(0, Math.min(cols - 1, exit[0])), Math.max(0, Math.min(rows - 1, exit[1]))]
    };
  }

  function detectMode() {
    try {
      localStorage.setItem('__rhythm_probe__', '1');
      localStorage.removeItem('__rhythm_probe__');
      return 'local';
    } catch (e) {
      return 'name';   // 沙盒 iframe：localStorage 被禁用
    }
  }
  mode = detectMode();

  // 读取完整状态：localStorage → window.name → 种子文件 → 内存
  function readState() {
    if (mode === 'local') {
      try {
        const raw = localStorage.getItem(KEY);
        if (raw) {
          const obj = JSON.parse(raw);
          if (obj && Array.isArray(obj.levels)) {
            return { levels: obj.levels, activeId: obj.activeId || null };
          }
        }
      } catch (e) { /* 损坏或不可用，继续降级 */ }
    }
    try {
      const nm = window.name || '';
      if (nm.indexOf(NAME_PREFIX) === 0) {
        const obj = JSON.parse(nm.slice(NAME_PREFIX.length));
        if (obj && Array.isArray(obj.levels)) {
          return { levels: obj.levels, activeId: obj.activeId || null };
        }
      }
    } catch (e) { /* 继续降级 */ }
    try {
      const seed = window.LEVELS_SEED;
      if (seed && Array.isArray(seed.levels)) {
        return { levels: seed.levels, activeId: seed.activeId || null };
      }
    } catch (e) { /* 继续降级 */ }
    if (memoryState) return memoryState;
    return { levels: [], activeId: null };
  }

  // 写入完整状态：尽可能写所有可用介质，任何一个成功即视为保存成功
  function writeState(state) {
    let ok = false;
    if (mode === 'local') {
      try {
        localStorage.setItem(KEY, JSON.stringify(state));
        localStorage.setItem(ACTIVE_KEY, state.activeId || '');
        ok = true;
      } catch (e) {
        mode = 'name';   // 运行时被禁用（如隐私模式），降级
      }
    }
    try {
      window.name = NAME_PREFIX + JSON.stringify(state);
      ok = true;
    } catch (e) { /* 忽略 */ }
    memoryState = clone(state);
    lastWriteOk = ok;
    return ok;
  }

  function load() {
    try {
      const obj = readState();
      const levels = obj.levels.map(normalize);
      let activeId = obj.activeId || null;
      if (!levels.some((l) => l.id === activeId)) activeId = levels.length ? levels[0].id : null;
      return { levels: levels, activeId: activeId };
    } catch (e) {
      return { levels: [], activeId: null };
    }
  }

  function save(lib) {
    const state = {
      levels: Array.isArray(lib.levels) ? lib.levels.map(normalize) : [],
      activeId: lib.activeId || null
    };
    return writeState(state);
  }

  function activeId() { return load().activeId; }
  function setActiveId(id) {
    const lib = load();
    // 不能因为 id 暂时不在库里就返回 false：存储写入失败时 upsert 的内存态
    // 可能没落盘，导致这里 load() 读不到刚写的关卡，误判为「保存失败」。
    // activeId 允许先设置，load() 会自动纠正到有效关卡。
    lib.activeId = id;
    return save(lib);
  }
  function saveSucceeded() { return lastWriteOk; }
  function storageMode() { return mode; }

  function upsert(level) {
    const lib = load();
    const norm = normalize(level);
    const i = lib.levels.findIndex((l) => l.id === norm.id);
    if (i >= 0) lib.levels[i] = norm; else lib.levels.push(norm);
    if (!lib.activeId) lib.activeId = norm.id;
    save(lib);
    return norm;
  }

  function remove(id) {
    const lib = load();
    lib.levels = lib.levels.filter((l) => l.id !== id);
    if (lib.activeId === id) lib.activeId = lib.levels.length ? lib.levels[0].id : null;
    save(lib);
    return lib;
  }

  function get(id) {
    const lib = load();
    return lib.levels.find((l) => l.id === id) || null;
  }

  // 整个关卡库导出 / 导入（用于跨窗口、跨浏览器永久备份）
  function exportAll() {
    const lib = load();
    return JSON.stringify({
      format: 'rhythm-level-lib', version: 1,
      activeId: lib.activeId,
      levels: lib.levels
    }, null, 2);
  }
  function importAll(text) {
    try {
      const obj = JSON.parse(text);
      const list = Array.isArray(obj) ? obj : (obj && obj.levels);
      if (!Array.isArray(list) || !list.length) return false;
      const levels = list.map(normalize);
      let activeId = obj.activeId || (levels[0] && levels[0].id);
      if (!levels.some((l) => l.id === activeId)) activeId = levels[0].id;
      return save({ levels: levels, activeId: activeId });
    } catch (e) { return false; }
  }

  // 用游戏配置里的当前地图生成一个关卡（首次启动时用）
  function fromConfig(cfg, name) {
    return normalize({
      id: uid(),
      name: name || '默认关卡',
      cols: cfg.map && cfg.map.cols,
      rows: cfg.map && cfg.map.rows,
      walls: cfg.map && cfg.map.walls,
      breakableCells: cfg.map && cfg.map.breakableCells,
      chestCells: cfg.map && cfg.map.chestCells,
      enemySpawnCells: cfg.enemy && cfg.enemy.spawnCells,
      startCell: cfg.player && cfg.player.startCell,
      exitCell: cfg.map && cfg.map.exitCell
    });
  }

  function blank(name, cols, rows) {
    const c = Math.max(4, Math.min(40, Math.round(cols) || 16));
    const r = Math.max(4, Math.min(40, Math.round(rows) || 16));
    return normalize({
      id: uid(), name: name || '新关卡', cols: c, rows: r,
      walls: [], breakableCells: [], chestCells: [], enemySpawnCells: [],
      startCell: [0, 0], exitCell: [c - 1, r - 1]
    });
  }

  window.LEVEL_LIB = {
    KEY: KEY, ACTIVE_KEY: ACTIVE_KEY,
    uid: uid, clone: clone, normalize: normalize,
    load: load, save: save, activeId: activeId, setActiveId: setActiveId,
    saveSucceeded: saveSucceeded, storageMode: storageMode,
    exportAll: exportAll, importAll: importAll,
    upsert: upsert, remove: remove, get: get, fromConfig: fromConfig, blank: blank
  };
})();
