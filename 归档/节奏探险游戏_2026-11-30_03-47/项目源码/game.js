/**
 * 节奏方格探险 · 游戏主逻辑
 * 时钟以 AudioContext.currentTime 为准，视觉与判定共用同一时间轴。
 */
(function () {
  'use strict';

  const CFG = window.GAME_CONFIG;
  const DEFAULTS = JSON.parse(JSON.stringify(CFG));
  const $ = (id) => document.getElementById(id);

  // 音轨可视参数：判定线左侧留约 2 拍回溯，右侧留约 5 拍提前量
  const TRACK = { width: 760, height: 112, judgeX: 210, pxPerBeat: 105 };
  // 方向名 → 网格向量（y 轴向下为正）
  const DIRS = { up: [0, -1], down: [0, 1], left: [-1, 0], right: [1, 0] };

  /* ================= 跳跃曲线（游戏渲染与调参窗口共用） ================= */
  const JUMP_VIEW = { w: 560, h: 220, left: 44, right: 16, top: 16, bottom: 30, maxH: 26 };

  function jumpEase(t, mode) {
    switch (mode) {
      case 'linear': return t;
      case 'in': return t * t * t;
      case 'inout': return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
      case 'out':
      default: return 1 - Math.pow(1 - t, 3);
    }
  }

  // 两段平滑抛物线拼接：峰值处高度为 heightPx、斜率为 0，peakAt 可调
  function jumpHeight(t, cfg) {
    const peak = Math.min(0.85, Math.max(0.15, Number(cfg.peakAt) || 0.5));
    const h = Math.max(0, Number(cfg.heightPx) || 0);
    if (t <= peak) {
      const u = t / peak;
      return h * (1 - (1 - u) * (1 - u));
    }
    const u = (t - peak) / (1 - peak);
    return h * (1 - u * u);
  }

  // 起跳压扁 → 空中拉长 → 落地压扁回弹
  function jumpSquash(t, cfg) {
    const amt = Math.min(0.5, Math.max(0, Number(cfg.squash) || 0));
    if (amt === 0) return { sx: 1, sy: 1 };
    if (t < 0.2) {
      const k = (0.2 - t) / 0.2;
      return { sx: 1 + amt * 0.6 * k, sy: 1 - amt * k };
    }
    if (t < 0.8) {
      const k = Math.sin((t - 0.2) / 0.6 * Math.PI);
      return { sx: 1 - amt * 0.3 * k, sy: 1 + amt * 0.45 * k };
    }
    const k = (t - 0.8) / 0.2;
    return { sx: 1 + amt * 0.6 * (1 - k), sy: 1 - amt * (1 - k) };
  }

  // 把单位当前动画换算成视觉网格坐标 / 抬升 / 缩放
  function jumpVisual(unit) {
    const idle = { x: unit.x, y: unit.y, lift: 0, sx: 1, sy: 1, t: 1 };
    const j = unit.jump;
    if (!CFG.jump.enabled || !j) return idle;
    const t = Math.min(1, Math.max(0,
      (performance.now() - j.at) / Math.max(1, CFG.jump.durationMs)));
    const e = jumpEase(t, CFG.jump.horizontalEase);
    const s = jumpSquash(t, CFG.jump);
    return {
      x: j.fx + (unit.x - j.fx) * e,
      y: j.fy + (unit.y - j.fy) * e,
      lift: jumpHeight(t, CFG.jump),
      sx: s.sx, sy: s.sy, t: t
    };
  }

  /* ================= 透视投影（顶部最远、底部最近） =================
   * 每一行有自己的横向缩放，纵向按缩放的累积积分排布，因此近处格子更宽更高。
   * enabled=false 时所有缩放为 1，退化为原来的纯俯视棋盘。
   */
  const VIEW_DEFAULTS = {
    enabled: true, farScale: 0.62, nearScale: 1,
    curve: 1, heightScale: 0.78, billboardScale: 1, blockHeight: 8
  };
  function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }
  function viewCfg(c) { return c || CFG.view || VIEW_DEFAULTS; }

  function makeProjection(cfg, cols, rows, cell, W, H) {
    const c = viewCfg(cfg);
    const enabled = !!c.enabled;
    const near = clamp(Number(c.nearScale) || 1, 0.7, 1.6);
    const far = clamp(Number(c.farScale) || 0.62, 0.35, 1.2);
    const curve = clamp(Number(c.curve) || 1, 0.3, 3);
    const heightScale = clamp(Number(c.heightScale) || 1, 0.5, 1.4);
    const scaleAtDepth = (d) => {
      if (!enabled) return 1;
      return (far + (near - far) * Math.pow(clamp(d, 0, 1), curve)) / near;
    };
    // 累积每行的相对高度，保证远处行被压缩、近处行被拉长，总高度不变
    const N = 192;
    const cum = new Float64Array(N + 1);
    for (let i = 1; i <= N; i++) cum[i] = cum[i - 1] + scaleAtDepth(i / N);
    // cum 以 N 段为单位累积，换算回网格行单位
    const perRow = rows / N;
    const total = (cum[N] || N) * perRow;
    const boardH = rows * cell * heightScale;
    const top = (H - boardH) / 2;
    const yFactor = enabled ? boardH / total : cell * heightScale;

    function scaleAt(gy) { return scaleAtDepth(clamp(gy / rows, 0, 1)); }
    function cumAt(gy) {
      const f = clamp(gy / rows, 0, 1) * N;
      const i = Math.floor(f);
      const raw = i >= N ? cum[N] : cum[i] + (cum[i + 1] - cum[i]) * (f - i);
      return raw * perRow;
    }
    function project(gx, gy) {
      const s = scaleAt(gy);
      return {
        x: W / 2 + (gx - cols / 2) * cell * s,
        y: top + cumAt(gy) * yFactor,
        s: s
      };
    }
    return {
      enabled: enabled, far: far, near: near, curve: curve, heightScale: heightScale,
      scaleAt: scaleAt, cumAt: cumAt, project: project,
      cols: cols, rows: rows, cell: cell, W: W, H: H,
      billboardScale: clamp(Number(c.billboardScale) || 1, 0.4, 2),
      blockHeight: clamp(Number(c.blockHeight) || 0, 0, 24)
    };
  }

  function pathPoints(g, pts) {
    g.beginPath();
    g.moveTo(pts[0].x, pts[0].y);
    for (let i = 1; i < pts.length; i++) g.lineTo(pts[i].x, pts[i].y);
    g.closePath();
  }

  function cellCorners(p, gx, gy, inset) {
    const i = inset || 0;
    return [
      p.project(gx + i, gy + i), p.project(gx + 1 - i, gy + i),
      p.project(gx + 1 - i, gy + 1 - i), p.project(gx + i, gy + 1 - i)
    ];
  }

  function fillCell(g, p, gx, gy, inset, color) {
    pathPoints(g, cellCorners(p, gx, gy, inset));
    g.fillStyle = color;
    g.fill();
  }

  // 绘制有厚度的格子：正面 + 顶面，随深度一起缩放
  function drawBlock(g, p, gx, gy, inset, opts) {
    const pts = cellCorners(p, gx, gy, inset);
    const a = pts[0], b = pts[1], c = pts[2], d = pts[3];
    const s = (a.s + b.s + c.s + d.s) / 4;
    const h = p.enabled ? p.blockHeight * s : 0;
    if (h > 0.5) {
      pathPoints(g, [d, c, { x: c.x, y: c.y - h }, { x: d.x, y: d.y - h }]);
      g.fillStyle = opts.front; g.fill();
      pathPoints(g, [a, b, { x: b.x, y: b.y - h }, { x: a.x, y: a.y - h }]);
      g.fillStyle = opts.top; g.fill();
      if (opts.stroke) { g.strokeStyle = opts.stroke; g.lineWidth = 1; g.stroke(); }
    } else {
      pathPoints(g, pts);
      g.fillStyle = opts.top; g.fill();
      if (opts.stroke) { g.strokeStyle = opts.stroke; g.lineWidth = 2; g.stroke(); }
    }
    return { x: (a.x + c.x) / 2, y: (a.y + c.y) / 2 - h / 2, s: s, h: h };
  }

  // 单位作为「垂直于棋盘的纸片人」绘制：脚踩格子，整体随深度缩放
  function drawBillboard(g, p, unit, size, drawFn) {
    const v = jumpVisual(unit);
    const ground = p.project(v.x + 0.5, v.y + 0.78);
    const s = ground.s * (p.enabled ? p.billboardScale : 1);
    const lift = v.lift * (p.enabled ? s : 1);
    if (p.enabled) {
      g.save();
      g.globalAlpha = 0.16;
      g.fillStyle = '#0f172a';
      g.beginPath();
      g.ellipse(ground.x, ground.y, 8 * s, 3 * s, 0, 0, Math.PI * 2);
      g.fill();
      g.restore();
    }
    const px = ground.x, py = ground.y - lift;
    g.save();
    g.translate(px, py);
    g.scale(s * v.sx, s * v.sy);
    drawFn(g, size);
    g.restore();
    return { x: px, y: py, s: s, v: v };
  }

  /* ================= 状态 ================= */
  const state = {
    running: false,
    paused: false,
    ended: false,
    dying: null,              // 角色倒地动画状态（生命归零后设置）
    player: { x: 0, y: 0, life: 5, stamina: 2, dir: [0, 1] },
    enemies: [],
    breakables: [],   // 土块
    chests: [],       // 宝箱
    rewards: [],      // 宝箱破坏后的奖励占位
    usedBeats: new Set(),
    logs: [],
    lastJudge: '—',
    beatFlash: null,
    moveFx: null,
    attackFx: null,
    floatText: null,
    keyMap: {},
    images: {}
  };

  /* ================= 音频 ================= */
  let ctx = null;
  let master = null;
  let noiseBuf = null;
  let schedulerTimer = null;
  let nextBeatTime = 0;
  let beatCounter = 0;
  let scheduled = [];

  function initAudio() {
    if (ctx) return;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) { toast('当前浏览器不支持 Web Audio'); return; }
    ctx = new AC();
    master = ctx.createGain();
    master.gain.value = CFG.audio.masterVolume;
    master.connect(ctx.destination);

    const len = Math.floor(ctx.sampleRate * 0.4);
    noiseBuf = ctx.createBuffer(1, len, ctx.sampleRate);
    const data = noiseBuf.getChannelData(0);
    for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
  }

  // 贝斯鼓：160Hz 快速下滑到 45Hz
  function scheduleKick(t) {
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(160, t);
    osc.frequency.exponentialRampToValueAtTime(45, t + 0.16);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.9, t + 0.006);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.28);
    osc.connect(g).connect(master);
    osc.start(t);
    osc.stop(t + 0.3);
  }

  // 军鼓：高通噪声 + 短促三角波鼓身
  function scheduleSnare(t) {
    const src = ctx.createBufferSource();
    src.buffer = noiseBuf;
    const hp = ctx.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = 1200;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.42, t + 0.003);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.19);
    src.connect(hp).connect(g).connect(master);
    src.start(t);
    src.stop(t + 0.22);

    const osc = ctx.createOscillator();
    const g2 = ctx.createGain();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(190, t);
    g2.gain.setValueAtTime(0.0001, t);
    g2.gain.exponentialRampToValueAtTime(0.2, t + 0.004);
    g2.gain.exponentialRampToValueAtTime(0.0001, t + 0.1);
    osc.connect(g2).connect(master);
    osc.start(t);
    osc.stop(t + 0.12);
  }

  // 踩镲：高通短噪声，给出「呲」的闭合镲片声
  function scheduleHiHat(t) {
    const src = ctx.createBufferSource();
    src.buffer = noiseBuf;
    const hp = ctx.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = 7000;
    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = 9500;
    bp.Q.value = 0.7;
    const g = ctx.createGain();
    const vol = Math.max(0.001, Number(CFG.audio.hihatGain) || 0.16);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(vol, t + 0.002);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.055);
    src.connect(hp).connect(bp).connect(g).connect(master);
    src.start(t);
    src.stop(t + 0.07);
  }

  // 轻击 / 预备拍
  function scheduleClick(t, vol) {
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(1050, t);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(Math.max(0.001, vol * 0.25), t + 0.002);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.045);
    osc.connect(g).connect(master);
    osc.start(t);
    osc.stop(t + 0.05);
  }

  function resetClock() {
    clearInterval(schedulerTimer);
    schedulerTimer = null;
    scheduled = [];
    beatCounter = 0;
    nextBeatTime = ctx ? ctx.currentTime + 0.25 : 0;
  }

  function startScheduler() {
    clearInterval(schedulerTimer);
    scheduleAhead();
    schedulerTimer = setInterval(scheduleAhead, CFG.audio.schedulerTickMs);
  }

  // 提前调度音频事件；BPM 改动在下一个未调度的拍点生效
  function scheduleAhead() {
    if (!ctx || !state.running || state.paused || state.ended) return;
    const horizon = ctx.currentTime + CFG.audio.scheduleAheadSec;
    let guard = 0;
    while (nextBeatTime < horizon && guard++ < 64) {
      const spb = 60 / CFG.bpm;
      const beatInBar = beatCounter % CFG.beatsPerBar;
      const bar = Math.floor(beatCounter / CFG.beatsPerBar);
      const countIn = beatCounter < CFG.beatsPerBar * CFG.countInBars;
      const t = nextBeatTime;

      if (countIn) {
        scheduleClick(t, beatInBar === 0 ? 0.9 : 0.5);
      } else {
        // 各声部独立触发，允许同一拍叠加（如第 4 拍军鼓 + 踩镲）
        if (CFG.audio.kickBeats.includes(beatInBar)) scheduleKick(t);
        if (CFG.audio.snareBeats.includes(beatInBar)) scheduleSnare(t);
        if (CFG.audio.clickBeats.includes(beatInBar)) scheduleClick(t, 0.4);
        if (CFG.audio.hihatBeats && CFG.audio.hihatBeats.includes(beatInBar)) scheduleHiHat(t);
      }

      scheduled.push({
        time: t, index: beatCounter, beatInBar: beatInBar,
        bar: bar, countIn: countIn, spb: spb, processed: false
      });
      nextBeatTime += spb;
      beatCounter++;
    }
  }

  function processDueBeats() {
    if (!ctx) return;
    const now = ctx.currentTime;
    for (const ev of scheduled) {
      if (ev.processed || ev.time > now) continue;
      ev.processed = true;
      state.beatFlash = { at: now, beatInBar: ev.beatInBar, countIn: ev.countIn };
      if (!ev.countIn && !state.ended && !state.dying) onBeat(ev);
    }
    if (scheduled.length > 48) scheduled = scheduled.filter((e) => e.time > now - 2.5);
  }

  /* ================= 关卡库（与地图编辑器共享 localStorage） ================= */
  const LIB = window.LEVEL_LIB || null;
  let activeLevelId = null;

  function applyLevel(level) {
    // 先恢复配置默认值，再套用所选关卡的地图字段，避免上一次关卡残留
    Object.assign(CFG, JSON.parse(JSON.stringify(DEFAULTS)));
    if (level) {
      CFG.map.cols = level.cols;
      CFG.map.rows = level.rows;
      CFG.map.walls = level.walls.slice();
      CFG.map.breakableCells = level.breakableCells.slice();
      CFG.map.chestCells = level.chestCells.slice();
      CFG.map.exitCell = level.exitCell.slice();
      CFG.enemy.spawnCells = level.enemySpawnCells.slice();
      CFG.player.startCell = level.startCell.slice();
      activeLevelId = level.id;
    } else {
      activeLevelId = null;
    }
    if (master) master.gain.value = CFG.audio.masterVolume;
    rebuildKeyMap();
    resetState();
    resetClock();
    updateHud();
  }

  function refreshLevelSelect(preferId) {
    const sel = $('levelSelect');
    if (!sel || !LIB) return;
    // 关卡库为空时，用 config.js 当前地图生成一个默认关卡作为种子，
    // 保证下拉框始终至少有一个可选关卡（与地图编辑器行为一致）。
    let lib = LIB.load();
    if (!lib.levels.length) {
      const seed = LIB.fromConfig(CFG, '默认关卡');
      LIB.save({ levels: [seed], activeId: seed.id });
      lib = LIB.load();
    }
    sel.innerHTML = lib.levels.map((l) =>
      '<option value="' + l.id + '">' + String(l.name).replace(/&/g, '&amp;').replace(/</g, '&lt;') + '</option>'
    ).join('');
    let chosen = preferId || activeLevelId || LIB.activeId();
    if (!lib.levels.some((l) => l.id === chosen)) chosen = lib.levels.length ? lib.levels[0].id : null;
    if (chosen) {
      sel.value = chosen;
      const level = lib.levels.find((l) => l.id === chosen);
      applyLevel(level);
      LIB.setActiveId(chosen);
    } else {
      applyLevel(null);
    }
  }

  function switchLevel(id) {
    if (!LIB) return;
    const level = LIB.get(id);
    if (!level) { toast('找不到该关卡'); return; }
    // 切关时结束当前对局，避免节拍与角色状态串关
    state.running = false;
    state.paused = false;
    state.ended = false;
    state.dying = null;
    clearInterval(schedulerTimer);
    schedulerTimer = null;
    $('overlay').classList.remove('hidden');
    $('prestartNotice').classList.remove('hidden');
    $('btnStart').disabled = false;
    $('btnStart').textContent = '开始游戏';
    $('btnPause').disabled = true;
    $('btnPause').textContent = '暂停';
    $('btnRestart').disabled = true;
    applyLevel(level);
    LIB.setActiveId(id);
    toast('已切换到关卡：' + level.name);
    addLog('已切换到关卡「' + level.name + '」', 'good');
  }

  /* ================= 从 levels 文件夹加载关卡 JSON =================
   * 点「加载关卡 JSON」→ 弹出面板，列出 levels 文件夹里所有关卡 JSON
   * （读 manifest.json 清单；清单缺失时回退到代码内登记的常见文件名），
   * 用户点选某一份 → 导入关卡库并切换到该关卡。
   */
  const LEVELS_DIR = 'levels/';
  let levelFileCache = [];   // [{ file, name, cols, rows, levels:[...] }]

  // 解析一份关卡 JSON 文本 → 标准化关卡数组
  // 兼容：单关卡对象 / 关卡数组 / 整库备份 {format:'rhythm-level-lib', levels:[...]}
  function parseLevelJson(text, fileName) {
    const obj = JSON.parse(text);
    const arr = Array.isArray(obj) ? obj
      : (obj && Array.isArray(obj.levels) && obj.format !== 'rhythm-level-manifest') ? obj.levels
      : (obj && (obj.cols || obj.walls || obj.name)) ? [obj]
      : [];
    return arr.filter((x) => x && typeof x === 'object').map((x) => {
      const raw = Object.assign({}, x);
      if (!raw.name && fileName) raw.name = String(fileName).replace(/\.json$/i, '');
      return LIB.normalize(raw);
    });
  }

  // 导入关卡到关卡库：同名覆盖（沿用已有 id），避免重复关卡
  function importLevels(list) {
    if (!LIB || !Array.isArray(list) || !list.length) return [];
    const lib = LIB.load();
    list.forEach((lv) => {
      const same = lib.levels.find((x) => x.name === lv.name);
      if (same) lv.id = same.id;
      LIB.upsert(lv);
    });
    return list;
  }

  // 读取 levels 文件夹里的关卡文件列表（含每个文件的关卡数据）
  async function scanLevelFiles() {
    let files = [];
    // 1) 优先读清单
    try {
      const res = await fetch(LEVELS_DIR + 'manifest.json', { cache: 'no-store' });
      if (res.ok) {
        const man = await res.json();
        if (Array.isArray(man.levels)) files = man.levels.filter((f) => typeof f === 'string');
      }
    } catch (e) { /* file:// 下 fetch 被禁止，继续尝试其它来源 */ }
    // 2) 清单为空时回退：用配置里登记的文件名 + 常见默认名
    if (!files.length) {
      const extra = (CFG.levelFiles || []).filter((f) => typeof f === 'string');
      files = extra.length ? extra : ['示例关卡.json', 'level1.json', 'level.json'];
    }
    // 3) 逐个读取并解析
    const result = [];
    for (const f of files) {
      try {
        const r = await fetch(LEVELS_DIR + encodeURI(f), { cache: 'no-store' });
        if (!r.ok) continue;
        const levels = parseLevelJson(await r.text(), f);
        if (!levels.length) continue;
        const first = levels[0];
        result.push({ file: f, name: first.name, cols: first.cols, rows: first.rows, levels: levels });
      } catch (e) { /* 单个文件失败不影响其它关卡 */ }
    }
    return result;
  }

  function escapeHtml(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  // 渲染关卡文件列表
  function renderLevelFiles(items) {
    const box = $('levelFileList');
    if (!box) return;
    if (!items.length) {
      box.innerHTML = '<div class="level-load-empty">在 levels 文件夹里没有找到可读取的关卡 JSON 文件。<br>请把地图编辑器导出的关卡 JSON 放进该文件夹。</div>';
      return;
    }
    const activeId = activeLevelId;
    box.innerHTML = items.map((it, i) => {
      const isActive = it.levels.some((l) => l.id === activeId);
      return '<div class="level-file-item' + (isActive ? ' active' : '') + '">' +
        '<div class="level-file-info">' +
          '<strong>' + escapeHtml(it.name) + (it.levels.length > 1 ? '（' + it.levels.length + ' 关）' : '') + '</strong>' +
          '<small>' + escapeHtml(it.file) + ' · ' + it.cols + '×' + it.rows + ' 格' + (isActive ? ' · 当前关卡' : '') + '</small>' +
        '</div>' +
        '<button class="btn btn-primary btn-sm level-file-load" data-idx="' + i + '">' + (isActive ? '重新加载' : '加载') + '</button>' +
      '</div>';
    }).join('');
    box.querySelectorAll('.level-file-load').forEach((btn) => {
      btn.addEventListener('click', () => {
        const it = items[Number(btn.getAttribute('data-idx'))];
        if (!it) return;
        const imported = importLevels(it.levels);
        const first = imported[0];
        if (first) {
          refreshLevelSelect(first.id);
          switchLevel(first.id);
          toast('已加载关卡：' + first.name);
          addLog('已从 levels 加载关卡「' + first.name + '」', 'good');
        }
        renderLevelFiles(levelFileCache);
      });
    });
  }

  async function openLevelLoadModal() {
    const modal = $('levelLoadModal');
    if (!modal) return;
    modal.classList.remove('hidden');
    $('levelLoadTip').textContent = '正在读取 levels 文件夹中的关卡列表…';
    $('levelLoadNote').textContent = '';
    const box = $('levelFileList');
    if (box) box.innerHTML = '<div class="level-load-empty">读取中…</div>';
    levelFileCache = await scanLevelFiles();
    renderLevelFiles(levelFileCache);
    if (levelFileCache.length) {
      $('levelLoadTip').textContent = '共找到 ' + levelFileCache.length + ' 份关卡文件，点「加载」即可开始该关卡：';
      $('levelLoadNote').textContent = '文件路径：游戏目录 / levels/ 。要新增关卡，把地图编辑器导出的 JSON 放进该文件夹，并在 manifest.json 的 "levels" 数组里登记文件名（若未登记会尝试常见文件名）。';
    } else {
      $('levelLoadTip').textContent = '未能从 levels 文件夹读取到关卡。';
      $('levelLoadNote').textContent = '直接双击 index.html（file://）打开时浏览器会禁止读取本地文件夹。请用本地服务器打开游戏，或预览面板打开。文件路径：游戏目录 / levels/ 。';
    }
  }

  function closeLevelLoadModal() {
    const modal = $('levelLoadModal');
    if (modal) modal.classList.add('hidden');
  }

  async function loadLevelsFromFolder() { await openLevelLoadModal(); }

  /* ================= 玩法 ================= */
  // 土块 / 宝箱的血量：在配置范围内随机生成
  function randomHp(range, fallback) {
    const r = range || fallback || [1, 5];
    const lo = Math.max(1, Math.floor(Math.min(r[0], r[1])));
    const hi = Math.max(lo, Math.floor(Math.max(r[0], r[1])));
    return Math.floor(Math.random() * (hi - lo + 1)) + lo;
  }

  function buildBreakables() {
    return (CFG.map.breakableCells || []).map((c) => ({
      x: c[0], y: c[1], hp: randomHp(CFG.map.breakableHpRange, [1, 5]), kind: 'breakable'
    }));
  }

  function buildChests() {
    return (CFG.map.chestCells || []).map((c) => ({
      x: c[0], y: c[1], hp: randomHp(CFG.map.chestHpRange, [1, 5]), kind: 'chest', opened: false
    }));
  }

  function resetState() {
    state.player = {
      x: CFG.player.startCell[0],
      y: CFG.player.startCell[1],
      life: Math.min(CFG.player.startLife, CFG.player.maxLife),
      stamina: CFG.player.startStamina,
      staminaZero: false,
      dir: [0, 1],
      jump: null
    };
    state.dying = null;
    state.enemies = CFG.enemy.spawnCells.map((c) => ({
      // 敌人的 hp 字段即「体力」，显示在头顶，清零即消灭
      x: c[0], y: c[1], hp: CFG.enemy.stamina, kind: 'enemy'
    }));
    state.breakables = buildBreakables();
    state.chests = buildChests();
    state.rewards = [];
    state.usedBeats = new Set();
    state.lastJudge = '—';
    state.beatFlash = null;
    state.moveFx = null;
    state.attackFx = null;
    state.floatText = null;
    state.logs = [];
    addLog('等待预备拍…', 'muted');
    updateHud();
  }

  function onBeat(ev) {
    // 按小节内的拍点结算体力回复：默认第 2、4 拍各 +1
    const gains = CFG.player.staminaGainByBeat || [0, 1, 0, 1];
    const gain = gains[ev.beatInBar % gains.length] || 0;
    if (gain > 0) {
      const before = state.player.stamina;
      state.player.stamina = Math.min(CFG.player.maxStamina, before + gain);
      const actual = state.player.stamina - before;
      const label = `第 ${ev.bar + 1} 小节第 ${ev.beatInBar + 1} 拍`;
      addLog(actual > 0 ? `${label} · 体力 +${actual}` : `${label} · 体力已满`, actual > 0 ? 'good' : '');
    }

    // 清理过期的已用拍点记录
    if (state.usedBeats.size > 24) {
      state.usedBeats = new Set([...state.usedBeats].filter((i) => i >= ev.index - 12));
    }

    // 敌人只在配置的小节拍点移动（默认第 2、4 拍）
    if (CFG.enemy.moveBeats.includes(ev.beatInBar)) moveEnemies();
    updateHud();
    // 敌人主动走到主角格子上 → 不做体力判定，直接结束
    checkCaught();
  }

  function isInside(x, y) {
    return x >= 0 && y >= 0 && x < CFG.map.cols && y < CFG.map.rows;
  }

  function isWall(x, y) {
    return CFG.map.walls.some((w) => w[0] === x && w[1] === y);
  }

  function isFreeForPlayer(x, y) {
    return isInside(x, y) && !isWall(x, y)
      && !state.enemies.some((e) => e.x === x && e.y === y)
      && !state.breakables.some((b) => b.x === x && b.y === y)
      && !state.chests.some((c) => c.x === x && c.y === y && !c.opened);
  }

  // 该格上可攻击的对象：敌人、土块或未打开的宝箱
  function getAttackableAt(x, y) {
    const enemy = state.enemies.find((e) => e.x === x && e.y === y);
    if (enemy) return enemy;
    const chest = state.chests.find((c) => c.x === x && c.y === y && !c.opened);
    if (chest) return chest;
    const breakable = state.breakables.find((b) => b.x === x && b.y === y);
    return breakable || null;
  }

  /* ============ 攻击行为（统一判定） ============
   * 防守方为角色：不扣体力，攻击方体力全额直接扣「生命」。
   * 防守方为其它对象：体力 -= 攻击方体力；
   * 体力 ≤ 0 时挂后台状态「体力归零」，按对象类型结算。
   */
  // 不同对象内部字段历史命名不同（角色/新对象用 stamina，敌人/土块/宝箱用 hp），统一读取
  function staminaOf(o) {
    return Math.max(0, Number(o.stamina !== undefined ? o.stamina : o.hp) || 0);
  }
  function setStaminaOf(o, v) {
    if (o.stamina !== undefined) o.stamina = v;
    else o.hp = v;
  }

  function applyAttack(attacker, defender) {
    const atk = staminaOf(attacker);
    const beforeDef = staminaOf(defender);
    let zeroed = false;
    let overflow = 0;
    let lifeLost = 0;

    if (defender === state.player) {
      // 角色被攻击：体力不变，攻击方体力直接全额扣生命
      lifeLost = Math.min(defender.life, atk);
      defender.life = Math.max(0, defender.life - atk);
    } else {
      // 其它对象：体力相减，归零后挂后台状态
      setStaminaOf(defender, Math.max(0, beforeDef - atk));
      zeroed = staminaOf(defender) <= 0;
      overflow = Math.max(0, atk - beforeDef);
      if (zeroed) defender.staminaZero = true; // 后台状态，不显示在画面上
    }

    return {
      damage: Math.min(atk, beforeDef),  // 攻击方实际用于击破的体力
      overflow: overflow,
      zeroed: zeroed,
      lifeLost: lifeLost
    };
  }

  // 「体力归零」状态按对象类型结算
  function removeTarget(target) {
    if (target.kind === 'enemy') {
      state.enemies = state.enemies.filter((e) => e !== target);
      addLog('敌人体力归零 · 已消灭', 'good');
    } else if (target.kind === 'chest') {
      target.opened = true; // 宝箱不消失，只把状态改为「打开」
      if (!state.rewards.some((r) => r.x === target.x && r.y === target.y)) {
        state.rewards.push({ x: target.x, y: target.y });
      }
      addLog('宝箱体力归零 · 状态改为「打开」并出现奖励占位', 'good');
    } else {
      state.breakables = state.breakables.filter((b) => b !== target);
      addLog('土块体力归零 · 消失，格子恢复通行', 'good');
    }
  }

  function movePlayer(dir) {
    let moved = 0;
    let attack = null;
    let reason = '';
    const startX = state.player.x, startY = state.player.y;
    for (let i = 0; i < CFG.player.moveCellsPerAction; i++) {
      const nx = state.player.x + dir[0];
      const ny = state.player.y + dir[1];
      const target = getAttackableAt(nx, ny);

      // 前方有可攻击对象 → 原地触发「攻击行为」
      if (target) {
        if (state.player.stamina <= 0) {
          reason = '体力不足，无法攻击';
          break;
        }
        const result = applyAttack(state.player, target);
        state.player.stamina = Math.max(0, state.player.stamina - result.damage);
        attack = { type: 'attack', kind: target.kind, damage: result.damage, destroyed: result.zeroed };
        state.attackFx = { at: ctx ? ctx.currentTime : 0, x: nx, y: ny };
        if (result.zeroed) removeTarget(target);
        break;
      }

      // 前方无攻击对象 → 正常移动（障碍仍会挡路）
      if (!isFreeForPlayer(nx, ny)) {
        reason = '前方受阻';
        break;
      }
      state.player.x = nx;
      state.player.y = ny;
      moved++;
    }

    if (moved > 0) {
      state.player.stamina = Math.max(0, state.player.stamina - CFG.player.staminaCostPerAction);
      state.moveFx = { at: ctx ? ctx.currentTime : 0 };
      state.player.jump = { fx: startX, fy: startY, at: performance.now() };
    }
    updateHud();
    if (state.player.x === CFG.map.exitCell[0] && state.player.y === CFG.map.exitCell[1]) {
      endGame(true);
    }
    return { moved: moved, attack: attack, reason: reason };
  }

  function moveEnemies() {
    if (CFG.enemy.static) return;
    for (const en of state.enemies) {
      const fromX = en.x, fromY = en.y;
      for (let step = 0; step < CFG.enemy.moveCellsPerBeat; step++) {
        let candidates = [];
        if (CFG.enemy.chasePlayer) {
          const dx = state.player.x - en.x;
          const dy = state.player.y - en.y;
          const horiz = [Math.sign(dx), 0];
          const vert = [0, Math.sign(dy)];
          candidates = Math.abs(dx) >= Math.abs(dy) ? [horiz, vert] : [vert, horiz];
        } else {
          candidates = [[1, 0], [-1, 0], [0, 1], [0, -1]].sort(() => Math.random() - 0.5);
        }
        let moved = false;
        for (const [dx, dy] of candidates) {
          if (!dx && !dy) continue;
          const nx = en.x + dx;
          const ny = en.y + dy;
          if (!isInside(nx, ny) || isWall(nx, ny)) continue;
          if (state.breakables.some((b) => b.x === nx && b.y === ny)) continue;
          if (state.chests.some((c) => c.x === nx && c.y === ny && !c.opened)) continue;
          if (state.enemies.some((o) => o !== en && o.x === nx && o.y === ny)) continue;
          // 敌人主动撞向主角 → 触发「攻击行为」，不进入主角格子
          if (nx === state.player.x && ny === state.player.y) {
            enemyAttack(en);
            break;
          }
          en.x = nx;
          en.y = ny;
          moved = true;
          break;
        }
        if (!moved) break;
      }
      if (en.x !== fromX || en.y !== fromY) {
        en.jump = { fx: fromX, fy: fromY, at: performance.now() };
      }
    }
  }

  // 敌人主动发起「攻击行为」：角色不扣体力，伤害全额扣生命
  function enemyAttack(en) {
    if (state.ended || state.dying || !en) return;
    const p = state.player;
    const result = applyAttack(en, p);
    state.attackFx = { at: ctx ? ctx.currentTime : 0, x: p.x, y: p.y };
    addLog(`敌人发起攻击 · 生命 -${result.lifeLost}（体力不变）`, 'bad');
    updateHud();
    if (p.life <= 0) beginDeath();
  }

  // 兜底：若出现重叠，同样按攻击行为处理，不再直接结束
  function checkCaught() {
    if (state.ended || state.dying) return;
    const en = state.enemies.find((e) => e.x === state.player.x && e.y === state.player.y);
    if (en) enemyAttack(en);
  }

  // 生命归零 → 先播倒地动画，播完再结算失败
  function beginDeath() {
    if (state.dying || state.ended) return;
    state.dying = {
      at: performance.now(),
      duration: Math.max(0.2, (CFG.player.deathAnimMs || 1200) / 1000)
    };
    state.ended = true;
    state.running = false;
    clearInterval(schedulerTimer);
    $('btnPause').disabled = true;
    addLog('生命归零 · 角色倒地', 'bad');
    toast('生命归零');
    // 不依赖帧率的兜底：动画播完立即结算失败
    setTimeout(finishDeath, state.dying.duration * 1000);
  }

  function finishDeath() {
    if (!state.dying) return;
    state.dying = null;
    endGame(false, 'life');
  }

  // 判定：找到离当前音频时间最近的拍点
  function judgeInput(dir) {
    if (!ctx) return;
    const now = ctx.currentTime;
    let best = null;
    let delta = Infinity;
    for (const ev of scheduled) {
      if (ev.countIn) continue;
      const d = (now - ev.time) * 1000;
      if (Math.abs(d) < Math.abs(delta)) { delta = d; best = ev; }
    }

    if (!best || Math.abs(delta) > CFG.judge.windowMs) {
      const inCountIn = scheduled.some((ev) =>
        ev.countIn && Math.abs(now - ev.time) * 1000 <= CFG.judge.windowMs);
      if (inCountIn) {
        setJudge('预备中', '预备拍不可操作，等正式第 1/3 拍', 'bad');
      } else {
        const ms = best ? Math.round(Math.abs(delta)) : '—';
        setJudge('MISS', `偏离拍点 ${ms}ms`, 'bad');
      }
      return;
    }
    if (!CFG.judge.activeBeats.includes(best.beatInBar)) {
      setJudge('无效', `第 ${best.beatInBar + 1} 拍不可操作`, 'bad');
      return;
    }
    if (state.usedBeats.has(best.index)) {
      setJudge('重复', '本拍已行动', 'bad');
      return;
    }
    if (state.player.stamina < CFG.player.staminaCostPerAction) {
      setJudge('失败', '体力不足', 'bad');
      return;
    }

    state.usedBeats.add(best.index);
    state.player.dir = dir;
    const result = movePlayer(dir);
    if (state.ended) return;

    const grade = Math.abs(delta) <= CFG.judge.perfectMs ? 'PERFECT' : 'GOOD';
    const ms = Math.round(Math.abs(delta));
    if (result.attack) {
      const what = result.attack.kind === 'enemy' ? '敌人'
        : (result.attack.kind === 'chest' ? '宝箱' : '土块');
      setJudge(grade, `${ms}ms · 攻击${what} ${result.attack.damage} 点${result.attack.destroyed ? ' · 摧毁' : ''}`, 'good');
    } else if (result.moved > 0) {
      setJudge(grade, `${ms}ms · 移动 ${result.moved} 格`, 'good');
    } else {
      setJudge(grade, `${ms}ms · ${result.reason || '前方受阻'}`, 'good');
    }
  }

  function setJudge(title, detail, cls) {
    state.lastJudge = `${title} (${detail})`;
    $('lastJudge').textContent = state.lastJudge;
    addLog(`${title} · ${detail}`, cls);
    state.floatText = { text: title, at: ctx ? ctx.currentTime : 0, cls: cls };
    toast(`${title} · ${detail}`);
  }

  function addLog(text, cls) {
    state.logs.unshift({ text, cls: cls || '' });
    if (state.logs.length > 7) state.logs.pop();
    const box = $('eventLog');
    box.innerHTML = '';
    state.logs.forEach((l) => {
      const div = document.createElement('div');
      div.className = `log-item ${l.cls}`;
      div.innerHTML = `<b>·</b> ${l.text}`;
      box.appendChild(div);
    });
  }

  function toast(msg) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => el.classList.remove('show'), 1100);
  }

  /* ================= 流程控制 ================= */
  function startGame() {
    initAudio();
    if (ctx && ctx.state === 'suspended') ctx.resume();
    resetState();
    resetClock();
    state.running = true;
    state.paused = false;
    state.ended = false;
    startScheduler();
    $('overlay').classList.add('hidden');
    $('prestartNotice').classList.add('hidden');
    $('btnStart').disabled = true;
    $('btnStart').textContent = '进行中';
    $('btnPause').disabled = false;
    $('btnPause').textContent = '暂停';
    $('btnRestart').disabled = false;
    addLog('游戏开始 · 预备拍后进入正式节奏', 'good');
  }

  function togglePause() {
    if (!state.running || state.ended) return;
    state.paused = !state.paused;
    $('btnPause').textContent = state.paused ? '继续' : '暂停';
    if (state.paused) {
      if (ctx) ctx.suspend();
      addLog('已暂停', 'muted');
      toast('已暂停');
    } else {
      if (ctx) ctx.resume();
      addLog('继续游戏', 'good');
    }
  }

  function endGame(win, reason) {
    state.ended = true;
    state.running = false;
    clearInterval(schedulerTimer);
    $('btnPause').disabled = true;
    $('overlayTitle').textContent = win ? '通关！' : (reason === 'life' ? '生命耗尽' : '被抓住了');
    $('overlayText').textContent = win
      ? '你成功抵达终点格。可以调整 BPM、判定窗口或键位后再挑战。'
      : (reason === 'life'
        ? '生命归零，角色倒地。角色被攻击时不扣体力、伤害直接扣生命；记得利用第 2、4 拍回复体力来移动或反击。'
        : '敌人主动接触到了你。试试在第 1/3 拍稳定按键，或利用每小节第 2、4 拍的回复。');
    $('overlayBtn').textContent = '再来一局';
    $('overlay').classList.remove('hidden');
    addLog(win ? '抵达终点 · 通关' : (reason === 'life' ? '生命归零 · 游戏结束' : '被敌人抓住 · 失败'), win ? 'good' : 'bad');
  }

  /* ================= 绘制：音轨 ================= */
  // 音轨预览：在音频调度窗口之外按当前 BPM 预生成未来拍点，
  // 让判定点提前出现在轨道右侧；判定逻辑仍只使用已调度的 scheduled 事件。
  function getVisualBeats() {
    const list = scheduled.slice();
    if (!ctx || !state.running || state.ended) return list;
    const spb = 60 / CFG.bpm;
    const previewCount = Math.ceil((TRACK.width - TRACK.judgeX) / TRACK.pxPerBeat) + 2;
    for (let i = 0; i < previewCount; i++) {
      const idx = beatCounter + i;
      list.push({
        time: nextBeatTime + i * spb,
        index: idx,
        beatInBar: idx % CFG.beatsPerBar,
        bar: Math.floor(idx / CFG.beatsPerBar),
        countIn: idx < CFG.beatsPerBar * CFG.countInBars,
        spb: spb,
        processed: false,
        preview: true
      });
    }
    return list;
  }

  function drawTrack() {
    const canvas = $('trackCanvas');
    const g = canvas.getContext('2d');
    g.setTransform(2, 0, 0, 2, 0, 0);
    const W = TRACK.width, H = TRACK.height;
    const judgeX = TRACK.judgeX;
    const pxPerBeat = TRACK.pxPerBeat;
    const now = ctx ? ctx.currentTime : 0;

    g.clearRect(0, 0, W, H);
    g.fillStyle = '#fbfcfe';
    g.fillRect(0, 0, W, H);

    // 上下两条轨道参考线
    g.strokeStyle = '#e2e8f0';
    g.lineWidth = 1;
    g.beginPath();
    g.moveTo(0, 30.5); g.lineTo(W, 30.5);
    g.moveTo(0, 82.5); g.lineTo(W, 82.5);
    g.stroke();

    // 判定窗口带
    const half = (CFG.judge.windowMs / 1000) * pxPerBeat;
    g.fillStyle = 'rgba(37, 99, 235, 0.10)';
    g.fillRect(judgeX - half, 12, half * 2, H - 24);

    // 节拍块（含提前预览的拍点）
    if (ctx) {
      for (const ev of getVisualBeats()) {
        const x = judgeX + ((ev.time - now) / ev.spb) * pxPerBeat;
        if (x < -70 || x > W + 70) continue;
        const active = CFG.judge.activeBeats.includes(ev.beatInBar);
        const color = ev.countIn ? '#f59e0b' : (active ? '#2563eb' : '#94a3b8');
        const h = ev.countIn ? 26 : (active ? 52 : 38);
        g.fillStyle = color;
        roundRect(g, x - 7, 56 - h / 2, 14, h, 4);
        g.fill();

        g.fillStyle = color;
        g.font = '600 11px sans-serif';
        g.textAlign = 'center';
        g.fillText(ev.countIn ? '预备' : `${ev.beatInBar + 1}`, x, 22);
        g.font = '10px sans-serif';
        g.fillStyle = '#94a3b8';
        g.fillText(`${ev.bar + 1} 小节`, x, 99);
      }
    } else {
      g.fillStyle = '#94a3b8';
      g.font = '13px sans-serif';
      g.textAlign = 'center';
      g.fillText('点击「开始游戏」启用音频与节奏时钟', W / 2, H / 2);
    }

    // 判定线
    g.save();
    g.strokeStyle = '#1d4ed8';
    g.lineWidth = 2;
    g.beginPath();
    g.moveTo(judgeX + 0.5, 8);
    g.lineTo(judgeX + 0.5, H - 8);
    g.stroke();
    g.fillStyle = '#1d4ed8';
    g.font = '700 10px sans-serif';
    g.textAlign = 'right';
    g.fillText('判定线', judgeX - 20, 17);

    if (state.beatFlash && ctx && now - state.beatFlash.at < 0.16) {
      const a = 1 - (now - state.beatFlash.at) / 0.16;
      g.fillStyle = `rgba(37, 99, 235, ${0.22 * a})`;
      g.fillRect(judgeX - 16, 8, 32, H - 16);
    }
    g.restore();
  }

  function roundRect(g, x, y, w, h, r) {
    g.beginPath();
    g.moveTo(x + r, y);
    g.lineTo(x + w - r, y);
    g.quadraticCurveTo(x + w, y, x + w, y + r);
    g.lineTo(x + w, y + h - r);
    g.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    g.lineTo(x + r, y + h);
    g.quadraticCurveTo(x, y + h, x, y + h - r);
    g.lineTo(x, y + r);
    g.quadraticCurveTo(x, y, x + r, y);
    g.closePath();
  }

  function updateBarInfo() {
    const now = ctx ? ctx.currentTime : 0;
    let current = null;
    for (const ev of scheduled) {
      if (ev.time <= now && (!current || ev.index > current.index)) current = ev;
    }
    const el = $('barInfo');
    if (!current) { el.textContent = '第 — 小节 · 第 — 拍'; return; }
    if (current.countIn) {
      el.textContent = `预备 · ${current.beatInBar + 1} / ${CFG.beatsPerBar}`;
    } else {
      el.textContent = `第 ${current.bar + 1} 小节 · 第 ${current.beatInBar + 1} 拍`;
    }
  }

  /* ================= 绘制：地图 ================= */
  function drawMap() {
    const canvas = $('mapCanvas');
    const g = canvas.getContext('2d');
    g.setTransform(2, 0, 0, 2, 0, 0);
    const W = 560, H = 560;
    const cell = CFG.map.cellSize;
    const p = makeProjection(CFG.view, CFG.map.cols, CFG.map.rows, cell, W, H);
    const now = ctx ? ctx.currentTime : 0;

    g.clearRect(0, 0, W, H);
    g.fillStyle = '#ffffff';
    g.fillRect(0, 0, W, H);

    // 地面格子：远处窄、近处宽
    for (let y = 0; y < CFG.map.rows; y++) {
      for (let x = 0; x < CFG.map.cols; x++) {
        fillCell(g, p, x, y, 0, (x + y) % 2 === 0 ? '#ffffff' : '#f8fafc');
      }
    }

    // 细网格线
    g.strokeStyle = '#e2e8f0';
    g.lineWidth = 1;
    g.beginPath();
    for (let i = 0; i <= CFG.map.cols; i++) {
      const a = p.project(i, 0), b = p.project(i, CFG.map.rows);
      g.moveTo(a.x + 0.5, a.y); g.lineTo(b.x + 0.5, b.y);
    }
    for (let j = 0; j <= CFG.map.rows; j++) {
      const a = p.project(0, j), b = p.project(CFG.map.cols, j);
      g.moveTo(a.x, a.y + 0.5); g.lineTo(b.x, b.y + 0.5);
    }
    g.stroke();

    // 终点格（贴地）
    const ex = CFG.map.exitCell[0], ey = CFG.map.exitCell[1];
    const exitP = p.project(ex + 0.5, ey + 0.5);
    fillCell(g, p, ex, ey, 0.06, '#dcfce7');
    g.fillStyle = '#16a34a';
    g.font = `700 ${Math.max(9, 14 * exitP.s)}px sans-serif`;
    g.textAlign = 'center'; g.textBaseline = 'middle';
    g.fillText('旗', exitP.x, exitP.y);

    // 奖励占位（贴地）
    for (const r of state.rewards) {
      const overlapChest = state.chests.some((c) => c.opened && c.x === r.x && c.y === r.y);
      if (overlapChest) {
        const mark = p.project(r.x + 0.86, r.y + 0.12);
        const w = 10 * mark.s;
        g.fillStyle = CFG.map.rewardColor;
        roundRect(g, mark.x - w / 2, mark.y - w / 2, w, w, 2 * mark.s);
        g.fill();
        g.fillStyle = '#fff';
        g.font = `700 ${Math.max(6, 8 * mark.s)}px sans-serif`;
        g.textAlign = 'center'; g.textBaseline = 'middle';
        g.fillText('奖', mark.x, mark.y);
      } else {
        const rp = p.project(r.x + 0.5, r.y + 0.5);
        fillCell(g, p, r.x, r.y, 0.06, CFG.map.rewardColor);
        g.fillStyle = '#fff';
        g.font = `700 ${Math.max(9, 14 * rp.s)}px sans-serif`;
        g.textAlign = 'center'; g.textBaseline = 'middle';
        g.fillText('奖', rp.x, rp.y);
      }
    }

    // 地面特效：攻击命中 / 移动波纹
    if (state.attackFx && ctx && now - state.attackFx.at < 0.35) {
      const a = 1 - (now - state.attackFx.at) / 0.35;
      const c = p.project(state.attackFx.x + 0.5, state.attackFx.y + 0.5);
      g.strokeStyle = `rgba(220, 38, 38, ${0.7 * a})`;
      g.lineWidth = 3;
      g.beginPath();
      g.arc(c.x, c.y, (6 + (1 - a) * 14) * c.s, 0, Math.PI * 2);
      g.stroke();
    }
    if (state.moveFx && ctx && now - state.moveFx.at < 0.28) {
      const a = 1 - (now - state.moveFx.at) / 0.28;
      const c = p.project(state.player.x + 0.5, state.player.y + 0.5);
      g.strokeStyle = `rgba(37, 99, 235, ${0.5 * a})`;
      g.lineWidth = 2;
      g.beginPath();
      g.arc(c.x, c.y, (8 + (1 - a) * 18) * c.s, 0, Math.PI * 2);
      g.stroke();
    }

    // 场景对象按深度排序：远处的先画，近处的覆盖远处
    const items = [];
    for (const w of CFG.map.walls) {
      items.push({ y: w[1], draw: () => {
        drawBlock(g, p, w[0], w[1], 0.06, {
          front: '#334155', top: '#64748b', stroke: '#1e293b'
        });
      }});
    }
    for (const b of state.breakables) {
      items.push({ y: b.y, draw: () => {
        const c = drawBlock(g, p, b.x, b.y, 0.06, {
          front: '#ea580c', top: '#fed7aa', stroke: '#c2410c'
        });
        g.fillStyle = '#7c2d12';
        g.font = `700 ${Math.max(9, 15 * c.s)}px sans-serif`;
        g.textAlign = 'center'; g.textBaseline = 'middle';
        g.fillText(String(b.hp), c.x, c.y);
      }});
    }
    for (const c of state.chests) {
      items.push({ y: c.y, draw: () => {
        const q = drawBlock(g, p, c.x, c.y, 0.06, {
          front: c.opened ? '#a16207' : '#b45309',
          top: c.opened ? '#fde68a' : '#fef3c7',
          stroke: '#92400e'
        });
        g.fillStyle = '#78350f';
        g.textAlign = 'center'; g.textBaseline = 'middle';
        g.font = `700 ${Math.max(8, 11 * q.s)}px sans-serif`;
        g.fillText(c.opened ? '开' : '宝', q.x, q.y - (q.h > 0 ? 4 * q.s : 6 * q.s));
        if (!c.opened) g.fillText(String(c.hp), q.x, q.y + (q.h > 0 ? 5 * q.s : 7 * q.s));
      }});
    }

    let playerVisual = null;
    for (const en of state.enemies) {
      items.push({ y: jumpVisual(en).y, draw: () => {
        const u = drawBillboard(g, p, en, cell - 6, (gg, size) => {
          drawSprite(gg, 'enemy', 0, -12, size, () => drawEnemy(gg, 0, -12));
        });
        const capW = 18 * u.s, capH = 12 * u.s;
        const capY = u.y - (p.enabled ? 38 : 23) * u.s;
        g.fillStyle = '#ffffff';
        roundRect(g, u.x - capW / 2, capY, capW, capH, 4 * u.s);
        g.fill();
        g.fillStyle = '#7f1d1d';
        g.font = `700 ${Math.max(7, 9 * u.s)}px sans-serif`;
        g.textAlign = 'center'; g.textBaseline = 'middle';
        g.fillText(String(en.hp), u.x, capY + capH / 2);
      }});
    }
    items.push({ y: jumpVisual(state.player).y, draw: () => {
      playerVisual = drawBillboard(g, p, state.player, cell - 2, (gg, size) => {
        if (state.dying) {
          const t = Math.min(1, Math.max(0,
            (performance.now() - state.dying.at) / (state.dying.duration * 1000)));
          gg.save();
          gg.rotate(t * Math.PI / 2 * 0.92);
          gg.globalAlpha = 1 - t * 0.3;
          gg.translate(0, -12);
          drawStick(gg, 0, 0, state.player.dir);
          gg.restore();
        } else {
          drawSprite(gg, 'player', 0, -12, size, () => drawStick(gg, 0, -12, state.player.dir));
        }
      });
      if (state.dying && playerVisual) {
        g.fillStyle = '#dc2626';
        g.font = `700 ${Math.max(8, 10 * playerVisual.s)}px sans-serif`;
        g.textAlign = 'center';
        g.fillText('倒地', playerVisual.x, playerVisual.y - 16 * playerVisual.s);
      }
    }});
    items.sort((a, b) => a.y - b.y).forEach((it) => it.draw());

    // 判定飘字
    if (state.floatText && ctx && now - state.floatText.at < 0.8 && playerVisual) {
      const a = 1 - (now - state.floatText.at) / 0.8;
      g.globalAlpha = a;
      g.fillStyle = state.floatText.cls === 'bad' ? '#dc2626' : '#2563eb';
      g.font = `700 ${Math.max(9, 13 * playerVisual.s)}px sans-serif`;
      g.textAlign = 'center';
      g.fillText(state.floatText.text, playerVisual.x,
        playerVisual.y - (20 + (1 - a) * 14) * playerVisual.s);
      g.globalAlpha = 1;
    }

    // 地图外轮廓加粗描边（最后画，保证在最上层）
    const corners = [
      p.project(0, 0), p.project(CFG.map.cols, 0),
      p.project(CFG.map.cols, CFG.map.rows), p.project(0, CFG.map.rows)
    ];
    pathPoints(g, corners);
    g.strokeStyle = '#0f172a';
    g.lineWidth = 6;
    g.stroke();
  }

  function drawTile(g, key, x, y, size, fallback) {
    const img = state.images[key];
    if (img && img.complete && img.naturalWidth > 0) {
      g.drawImage(img, x, y, size, size);
    } else {
      fallback();
    }
  }

  function drawSprite(g, key, cx, cy, size, fallback) {
    const img = state.images[key];
    if (img && img.complete && img.naturalWidth > 0) {
      g.drawImage(img, cx - size / 2, cy - size / 2, size, size);
    } else {
      fallback();
    }
  }

  function drawStick(g, cx, cy, dir) {
    const dx = Number(dir && dir[0]) || 0;
    const dy = Number(dir && dir[1]) || 0;
    g.save();
    g.strokeStyle = '#1d4ed8';
    g.lineWidth = 2.4;
    g.lineCap = 'round';
    g.fillStyle = '#dbeafe';
    g.beginPath(); g.arc(cx, cy - 8, 5.5, 0, Math.PI * 2); g.fill(); g.stroke();
    g.beginPath(); g.moveTo(cx, cy - 2.5); g.lineTo(cx, cy + 6); g.stroke();
    g.beginPath(); g.moveTo(cx - 7, cy + 1); g.lineTo(cx + 7, cy + 1); g.stroke();
    g.beginPath();
    g.moveTo(cx, cy + 6); g.lineTo(cx - 5, cy + 12);
    g.moveTo(cx, cy + 6); g.lineTo(cx + 5, cy + 12);
    g.stroke();
    // 朝向标记
    g.fillStyle = '#1d4ed8';
    g.beginPath();
    g.arc(cx + dx * 10, cy + dy * 10 - 2, 2.4, 0, Math.PI * 2);
    g.fill();
    g.restore();
  }

  function drawEnemy(g, cx, cy) {
    g.save();
    g.fillStyle = '#dc2626';
    g.beginPath(); g.arc(cx, cy, 9.5, 0, Math.PI * 2); g.fill();
    g.fillStyle = '#fff';
    g.beginPath(); g.arc(cx - 3.2, cy - 1.5, 2, 0, Math.PI * 2); g.fill();
    g.beginPath(); g.arc(cx + 3.2, cy - 1.5, 2, 0, Math.PI * 2); g.fill();
    g.fillStyle = '#7f1d1d';
    g.fillRect(cx - 4, cy + 5, 8, 1.5);
    g.restore();
  }

  /* ================= HUD / 设置 ================= */
  function updateHud() {
    const p = state.player;
    $('lifeText').textContent = `${p.life} / ${CFG.player.maxLife}`;
    const lifeBox = $('lifePips');
    lifeBox.innerHTML = '';
    for (let i = 0; i < CFG.player.maxLife; i++) {
      const pip = document.createElement('span');
      pip.className = 'pip life' + (i < p.life ? ' on' : '');
      lifeBox.appendChild(pip);
    }
    $('staminaText').textContent = `${p.stamina} / ${CFG.player.maxStamina}`;
    $('posText').textContent = `(${p.x}, ${p.y})`;
    const pipBox = $('staminaPips');
    pipBox.innerHTML = '';
    for (let i = 0; i < CFG.player.maxStamina; i++) {
      const pip = document.createElement('span');
      pip.className = 'pip' + (i < p.stamina ? ' on' : '');
      pipBox.appendChild(pip);
    }
    $('judgeWindowLabel').textContent = `判定 ±${CFG.judge.windowMs}ms`;
    const leadBeats = (TRACK.width - TRACK.judgeX) / TRACK.pxPerBeat;
    $('leadLabel').textContent = `提前 ≈ ${leadBeats.toFixed(1)} 拍 / ${(leadBeats * 60 / CFG.bpm).toFixed(1)}s`;
  }

  function rebuildKeyMap() {
    state.keyMap = {};
    for (const dir of ['up', 'down', 'left', 'right']) {
      for (const code of CFG.judge.keys[dir] || []) {
        state.keyMap[String(code).toLowerCase()] = dir;
      }
    }
  }

  function parseKeys(str) {
    return str.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean);
  }

  function applySettings() {
    const num = (id, min, max, fallback, integer) => {
      const raw = parseFloat($(id).value);
      if (!Number.isFinite(raw)) return fallback;
      const v = Math.min(max, Math.max(min, raw));
      return integer ? Math.round(v) : v;
    };
    CFG.bpm = num('setBpm', 40, 240, CFG.bpm, true);
    CFG.judge.windowMs = num('setWindow', 30, 400, CFG.judge.windowMs, true);
    CFG.judge.perfectMs = num('setPerfect', 10, 200, CFG.judge.perfectMs, true);
    CFG.player.moveCellsPerAction = num('setMoveCells', 1, 6, CFG.player.moveCellsPerAction, true);
    CFG.player.startLife = num('setLife', 1, 99, CFG.player.startLife, true);
    CFG.player.maxLife = num('setMaxLife', 1, 99, CFG.player.maxLife, true);
    CFG.player.startLife = Math.min(CFG.player.startLife, CFG.player.maxLife);
    if (!state.running || state.ended) state.player.life = CFG.player.startLife;
    else state.player.life = Math.min(state.player.life, CFG.player.maxLife);
    CFG.player.maxStamina = num('setMaxStamina', 1, 30, CFG.player.maxStamina, true);
    CFG.player.staminaGainByBeat = [
      num('setGain1', 0, 10, CFG.player.staminaGainByBeat[0], true),
      num('setGain2', 0, 10, CFG.player.staminaGainByBeat[1], true),
      num('setGain3', 0, 10, CFG.player.staminaGainByBeat[2], true),
      num('setGain4', 0, 10, CFG.player.staminaGainByBeat[3], true)
    ];
    CFG.countInBars = num('setCountIn', 0, 4, CFG.countInBars, true);
    CFG.audio.masterVolume = num('setVolume', 0, 1, CFG.audio.masterVolume, false);
    CFG.audio.hihatBeats = $('setHihatBeats').value
      .split(',').map((s) => parseInt(s.trim(), 10))
      .filter((n) => Number.isInteger(n) && n >= 0 && n < CFG.beatsPerBar);
    CFG.enemy.static = $('setEnemyStatic').checked;
    const hpMin = num('setHpMin', 1, 20, CFG.map.breakableHpRange[0], true);
    const hpMax = num('setHpMax', 1, 20, CFG.map.breakableHpRange[1], true);
    CFG.map.breakableHpRange = [Math.min(hpMin, hpMax), Math.max(hpMin, hpMax)];
    const cHpMin = num('setChestHpMin', 1, 20, CFG.map.chestHpRange[0], true);
    const cHpMax = num('setChestHpMax', 1, 20, CFG.map.chestHpRange[1], true);
    CFG.map.chestHpRange = [Math.min(cHpMin, cHpMax), Math.max(cHpMin, cHpMax)];
    CFG.enemy.stamina = num('setEnemyHp', 1, 20, CFG.enemy.stamina, true);
    // 应用设置时重新随机土块 / 宝箱血量，并同步已有敌人体力
    state.breakables = buildBreakables();
    state.chests = buildChests();
    state.rewards = [];
    state.enemies.forEach((e) => { e.hp = CFG.enemy.stamina; });
    CFG.judge.keys = {
      up: parseKeys($('keyUp').value),
      down: parseKeys($('keyDown').value),
      left: parseKeys($('keyLeft').value),
      right: parseKeys($('keyRight').value)
    };
    if (master) master.gain.value = CFG.audio.masterVolume;
    rebuildKeyMap();
    updateHud();
    toast('设置已应用（土块 / 宝箱血量已重新随机）');
    addLog('参数已更新', 'good');
  }

  function syncSettingsUI() {
    $('setBpm').value = CFG.bpm;
    $('setWindow').value = CFG.judge.windowMs;
    $('setPerfect').value = CFG.judge.perfectMs;
    $('setMoveCells').value = CFG.player.moveCellsPerAction;
    $('setLife').value = CFG.player.startLife;
    $('setMaxLife').value = CFG.player.maxLife;
    $('setMaxStamina').value = CFG.player.maxStamina;
    $('setGain1').value = CFG.player.staminaGainByBeat[0];
    $('setGain2').value = CFG.player.staminaGainByBeat[1];
    $('setGain3').value = CFG.player.staminaGainByBeat[2];
    $('setGain4').value = CFG.player.staminaGainByBeat[3];
    $('setCountIn').value = CFG.countInBars;
    $('setVolume').value = CFG.audio.masterVolume;
    $('setHihatBeats').value = (CFG.audio.hihatBeats || []).join(', ');
    $('setEnemyStatic').checked = CFG.enemy.static;
    $('setHpMin').value = CFG.map.breakableHpRange[0];
    $('setHpMax').value = CFG.map.breakableHpRange[1];
    $('setChestHpMin').value = CFG.map.chestHpRange[0];
    $('setChestHpMax').value = CFG.map.chestHpRange[1];
    $('setEnemyHp').value = CFG.enemy.stamina;
    $('keyUp').value = CFG.judge.keys.up.join(', ');
    $('keyDown').value = CFG.judge.keys.down.join(', ');
    $('keyLeft').value = CFG.judge.keys.left.join(', ');
    $('keyRight').value = CFG.judge.keys.right.join(', ');
    updateHud();
  }

  function restoreDefaults() {
    const cur = activeLevelId && LIB ? LIB.get(activeLevelId) : null;
    applyLevel(cur);
    syncSettingsUI();
    toast('已恢复默认参数（保留当前关卡地图）');
  }

  /* ================= 跳跃曲线调参窗口 ================= */
  let jumpDraft = null;       // 编辑中的临时参数，点「应用」才写入 CFG.jump
  let jumpPreviewAt = null;   // 预览播放起点
  let jumpDragging = false;

  function cloneJump(j) { return JSON.parse(JSON.stringify(j)); }

  function syncJumpUI() {
    if (!jumpDraft) return;
    $('jumpDuration').value = jumpDraft.durationMs;
    $('jumpHeight').value = jumpDraft.heightPx;
    $('jumpPeak').value = jumpDraft.peakAt;
    $('jumpSquash').value = jumpDraft.squash;
    $('jumpEase').value = jumpDraft.horizontalEase;
    $('jumpEnabled').checked = jumpDraft.enabled;
    syncJumpLabels();
  }

  function syncJumpLabels() {
    $('jumpDurationVal').textContent = jumpDraft.durationMs;
    $('jumpHeightVal').textContent = jumpDraft.heightPx;
    $('jumpPeakVal').textContent = jumpDraft.peakAt.toFixed(2);
    $('jumpSquashVal').textContent = jumpDraft.squash.toFixed(2);
  }

  function readJumpUI() {
    jumpDraft.durationMs = Number($('jumpDuration').value);
    jumpDraft.heightPx = Number($('jumpHeight').value);
    jumpDraft.peakAt = Number($('jumpPeak').value);
    jumpDraft.squash = Number($('jumpSquash').value);
    jumpDraft.horizontalEase = $('jumpEase').value;
    jumpDraft.enabled = $('jumpEnabled').checked;
    syncJumpLabels();
    drawJumpCurve();
  }

  function drawJumpCurve() {
    const canvas = $('jumpCurveCanvas');
    if (!canvas || !jumpDraft) return;
    const g = canvas.getContext('2d');
    g.setTransform(2, 0, 0, 2, 0, 0);
    const V = JUMP_VIEW;
    const plotW = V.w - V.left - V.right;
    const plotH = V.h - V.top - V.bottom;
    const px = (t) => V.left + t * plotW;
    const py = (h) => V.top + plotH - (h / V.maxH) * plotH;

    g.clearRect(0, 0, V.w, V.h);
    g.fillStyle = '#ffffff';
    g.fillRect(0, 0, V.w, V.h);

    // 网格与刻度
    g.strokeStyle = '#e2e8f0';
    g.lineWidth = 1;
    for (let i = 0; i <= 4; i++) {
      const x = V.left + plotW * i / 4;
      const y = V.top + plotH * i / 4;
      g.beginPath(); g.moveTo(x + 0.5, V.top); g.lineTo(x + 0.5, V.top + plotH); g.stroke();
      g.beginPath(); g.moveTo(V.left, y + 0.5); g.lineTo(V.left + plotW, y + 0.5); g.stroke();
    }
    g.fillStyle = '#94a3b8';
    g.font = '10px sans-serif';
    g.textAlign = 'center'; g.textBaseline = 'top';
    for (let i = 0; i <= 4; i++) {
      g.fillText(`${Math.round(jumpDraft.durationMs * i / 4)}ms`, V.left + plotW * i / 4, V.top + plotH + 8);
    }
    g.textAlign = 'right'; g.textBaseline = 'middle';
    for (let i = 0; i <= 4; i++) {
      g.fillText(String(Math.round(V.maxH * i / 4)), V.left - 8, V.top + plotH - plotH * i / 4);
    }

    // 高度抛物线（橙色）+ 填充
    g.beginPath();
    for (let i = 0; i <= 160; i++) {
      const t = i / 160;
      const x = px(t), y = py(jumpHeight(t, jumpDraft));
      if (i === 0) g.moveTo(x, y); else g.lineTo(x, y);
    }
    g.lineTo(px(1), py(0)); g.lineTo(px(0), py(0)); g.closePath();
    g.fillStyle = 'rgba(249, 115, 22, 0.13)'; g.fill();
    g.beginPath();
    for (let i = 0; i <= 160; i++) {
      const t = i / 160;
      const x = px(t), y = py(jumpHeight(t, jumpDraft));
      if (i === 0) g.moveTo(x, y); else g.lineTo(x, y);
    }
    g.strokeStyle = '#ea580c'; g.lineWidth = 3; g.stroke();

    // 水平缓动曲线（蓝色虚线，右轴 0~1）
    g.setLineDash([5, 4]);
    g.strokeStyle = '#2563eb'; g.lineWidth = 2;
    g.beginPath();
    for (let i = 0; i <= 120; i++) {
      const t = i / 120;
      const x = px(t), y = V.top + plotH - jumpEase(t, jumpDraft.horizontalEase) * plotH;
      if (i === 0) g.moveTo(x, y); else g.lineTo(x, y);
    }
    g.stroke();
    g.setLineDash([]);

    // 可拖拽控制点 + 辅助线
    const cx = px(jumpDraft.peakAt);
    const cy = py(jumpDraft.heightPx);
    g.setLineDash([3, 3]);
    g.strokeStyle = 'rgba(234, 88, 12, .45)'; g.lineWidth = 1;
    g.beginPath(); g.moveTo(cx, cy); g.lineTo(cx, V.top + plotH); g.stroke();
    g.beginPath(); g.moveTo(V.left, cy); g.lineTo(cx, cy); g.stroke();
    g.setLineDash([]);
    g.fillStyle = '#ea580c';
    g.beginPath(); g.arc(cx, cy, 8, 0, Math.PI * 2); g.fill();
    g.strokeStyle = '#ffffff'; g.lineWidth = 2; g.stroke();

    // 预览播放标记
    if (jumpPreviewAt !== null) {
      const t = Math.min(1, Math.max(0, (performance.now() - jumpPreviewAt) / Math.max(1, jumpDraft.durationMs)));
      const bx = px(t), by = py(jumpHeight(t, jumpDraft));
      g.fillStyle = '#1d4ed8';
      roundRect(g, bx - 6, by - 6, 12, 12, 3); g.fill();
      const gx = V.left + jumpEase(t, jumpDraft.horizontalEase) * plotW;
      g.fillStyle = '#93c5fd';
      g.fillRect(gx - 4, V.top + plotH - 7, 8, 7);
    }

    g.font = '700 10px sans-serif';
    g.textAlign = 'left'; g.textBaseline = 'top';
    g.fillStyle = '#ea580c'; g.fillText('跳跃高度', V.left + 8, V.top + 4);
    g.fillStyle = '#2563eb'; g.fillText('水平缓动', V.left + 68, V.top + 4);
  }

  function jumpPointerPos(e) {
    const rect = $('jumpCurveCanvas').getBoundingClientRect();
    return {
      x: (e.clientX - rect.left) / rect.width * JUMP_VIEW.w,
      y: (e.clientY - rect.top) / rect.height * JUMP_VIEW.h
    };
  }

  function updateJumpFromPoint(pos) {
    const V = JUMP_VIEW;
    const plotW = V.w - V.left - V.right;
    const plotH = V.h - V.top - V.bottom;
    const t = (pos.x - V.left) / plotW;
    const h = (V.top + plotH - pos.y) / plotH * V.maxH;
    const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
    jumpDraft.peakAt = Math.round(clamp(t, 0.15, 0.85) * 100) / 100;
    jumpDraft.heightPx = Math.round(clamp(h, 1, 24) * 2) / 2;
    syncJumpUI();
    drawJumpCurve();
  }

  function openJumpEditor() {
    jumpDraft = cloneJump(CFG.jump);
    jumpPreviewAt = null;
    syncJumpUI();
    $('jumpModal').classList.remove('hidden');
    drawJumpCurve();
  }

  function closeJumpEditor() {
    $('jumpModal').classList.add('hidden');
    jumpPreviewAt = null;
    jumpDragging = false;
  }

  /* ================= 视角调整窗口 ================= */
  const VIEW_VIEW = { w: 560, h: 260, cols: 8, rows: 8, cell: 26 };
  let viewDraft = null;
  let viewPreviewAt = null;
  let viewDragging = null;   // 'far' | 'curve'

  function cloneView(v) { return JSON.parse(JSON.stringify(viewCfg(v))); }

  function syncViewUI() {
    if (!viewDraft) return;
    $('viewFar').value = viewDraft.farScale;
    $('viewNear').value = viewDraft.nearScale;
    $('viewCurve').value = viewDraft.curve;
    $('viewHeight').value = viewDraft.heightScale;
    $('viewBillboard').value = viewDraft.billboardScale;
    $('viewBlock').value = viewDraft.blockHeight;
    $('viewEnabled').checked = viewDraft.enabled;
    $('viewFarVal').textContent = Number(viewDraft.farScale).toFixed(2);
    $('viewNearVal').textContent = Number(viewDraft.nearScale).toFixed(2);
    $('viewCurveVal').textContent = Number(viewDraft.curve).toFixed(2);
    $('viewHeightVal').textContent = Number(viewDraft.heightScale).toFixed(2);
    $('viewBillboardVal').textContent = Number(viewDraft.billboardScale).toFixed(2);
    $('viewBlockVal').textContent = viewDraft.blockHeight;
  }

  function readViewUI() {
    if (!viewDraft) return;
    viewDraft.farScale = Number($('viewFar').value);
    viewDraft.nearScale = Number($('viewNear').value);
    viewDraft.curve = Number($('viewCurve').value);
    viewDraft.heightScale = Number($('viewHeight').value);
    viewDraft.billboardScale = Number($('viewBillboard').value);
    viewDraft.blockHeight = Number($('viewBlock').value);
    viewDraft.enabled = $('viewEnabled').checked;
    syncViewUI();
    drawViewPreview();
  }

  function drawViewPreview() {
    const canvas = $('viewCanvas');
    if (!canvas || !viewDraft) return;
    const g = canvas.getContext('2d');
    g.setTransform(2, 0, 0, 2, 0, 0);
    const V = VIEW_VIEW;
    const p = makeProjection(viewDraft, V.cols, V.rows, V.cell, V.w, V.h);

    g.clearRect(0, 0, V.w, V.h);
    g.fillStyle = '#ffffff';
    g.fillRect(0, 0, V.w, V.h);

    for (let y = 0; y < V.rows; y++) {
      for (let x = 0; x < V.cols; x++) {
        fillCell(g, p, x, y, 0, (x + y) % 2 === 0 ? '#ffffff' : '#f8fafc');
      }
    }
    g.strokeStyle = '#e2e8f0';
    g.lineWidth = 1;
    g.beginPath();
    for (let i = 0; i <= V.cols; i++) {
      const a = p.project(i, 0), b = p.project(i, V.rows);
      g.moveTo(a.x + 0.5, a.y); g.lineTo(b.x + 0.5, b.y);
    }
    for (let j = 0; j <= V.rows; j++) {
      const a = p.project(0, j), b = p.project(V.cols, j);
      g.moveTo(a.x, a.y + 0.5); g.lineTo(b.x, b.y + 0.5);
    }
    g.stroke();

    const items = [
      { y: 1, draw: () => {
        drawBillboard(g, p, { x: 5, y: 1, jump: null }, V.cell - 4, (gg, size) =>
          drawSprite(gg, 'player', 0, -12, size, () => drawStick(gg, 0, -12, [0, -1])));
      }},
      { y: 2, draw: () => {
        drawBlock(g, p, 2, 2, 0.05, { front: '#334155', top: '#64748b', stroke: '#1e293b' });
      }},
      { y: 4, draw: () => {
        drawBlock(g, p, 5, 4, 0.05, { front: '#ea580c', top: '#fed7aa', stroke: '#c2410c' });
      }},
      { y: 6, draw: () => {
        drawBillboard(g, p, { x: 1, y: 6, jump: null }, V.cell - 4, (gg, size) =>
          drawSprite(gg, 'player', 0, -12, size, () => drawStick(gg, 0, -12, [0, 1])));
      }}
    ];
    if (viewPreviewAt !== null) {
      const t = ((performance.now() - viewPreviewAt) % 1800) / 1800;
      const gy = V.rows * t;
      items.push({ y: gy, draw: () => {
        const m = p.project(V.cols / 2, gy);
        g.save();
        g.translate(m.x, m.y);
        g.scale(m.s, m.s);
        drawStick(g, 0, -12, [0, 1]);
        g.restore();
      }});
    }
    items.sort((a, b) => a.y - b.y).forEach((it) => it.draw());

    pathPoints(g, [
      p.project(0, 0), p.project(V.cols, 0),
      p.project(V.cols, V.rows), p.project(0, V.rows)
    ]);
    g.strokeStyle = '#0f172a'; g.lineWidth = 3; g.stroke();

    // 两个可拖拽控制点：远端宽度 / 透视曲线
    const farPt = p.project(V.cols, 0);
    const midPt = p.project(V.cols, V.rows / 2);
    g.setLineDash([4, 3]);
    g.strokeStyle = 'rgba(234, 88, 12, .5)'; g.lineWidth = 1;
    g.beginPath(); g.moveTo(V.w / 2, farPt.y); g.lineTo(farPt.x, farPt.y); g.stroke();
    g.strokeStyle = 'rgba(37, 99, 235, .5)';
    g.beginPath(); g.moveTo(V.w / 2, midPt.y); g.lineTo(midPt.x, midPt.y); g.stroke();
    g.setLineDash([]);
    for (const q of [
      { pt: farPt, color: '#ea580c', label: '远端宽度' },
      { pt: midPt, color: '#2563eb', label: '透视曲线' }
    ]) {
      g.fillStyle = q.color;
      g.beginPath(); g.arc(q.pt.x, q.pt.y, 8, 0, Math.PI * 2); g.fill();
      g.strokeStyle = '#fff'; g.lineWidth = 2; g.stroke();
      g.fillStyle = q.color;
      g.font = '700 10px sans-serif';
      g.textAlign = 'right'; g.textBaseline = 'middle';
      g.fillText(q.label, q.pt.x - 13, q.pt.y);
    }
    g.fillStyle = '#94a3b8';
    g.font = '600 10px sans-serif';
    g.textAlign = 'center';
    g.fillText('远端（小）', V.w / 2, Math.max(11, p.project(0, 0).y - 12));
    g.fillText('近端（大）', V.w / 2, Math.min(V.h - 4, p.project(0, V.rows).y + 14));
  }

  function viewPointerPos(e) {
    const rect = $('viewCanvas').getBoundingClientRect();
    return {
      x: (e.clientX - rect.left) / rect.width * VIEW_VIEW.w,
      y: (e.clientY - rect.top) / rect.height * VIEW_VIEW.h
    };
  }

  function updateViewFromPoint(pos) {
    const V = VIEW_VIEW;
    const p = makeProjection(viewDraft, V.cols, V.rows, V.cell, V.w, V.h);
    const farPt = p.project(V.cols, 0), midPt = p.project(V.cols, V.rows / 2);
    const dFar = Math.hypot(pos.x - farPt.x, pos.y - farPt.y);
    const dMid = Math.hypot(pos.x - midPt.x, pos.y - midPt.y);
    const which = dFar <= dMid ? 'far' : 'curve';
    viewDraft.enabled = true;
    const halfW = V.cols * V.cell / 2;
    const cx = V.w / 2;
    const near = clamp(Number(viewDraft.nearScale) || 1, 0.7, 1.6);
    const ratio = clamp((pos.x - cx) / halfW, 0.3, 1.25);
    if (which === 'far') {
      viewDraft.farScale = Math.round(clamp(ratio * near, 0.35, 1.1) * 100) / 100;
    } else {
      const far = clamp(Number(viewDraft.farScale) || 0.62, 0.35, 1.2);
      const span = near - far;
      if (Math.abs(span) > 0.002) {
        const frac = (ratio * near - far) / span;
        if (frac > 0.02 && frac < 0.98) {
          viewDraft.curve = Math.round(clamp(Math.log(frac) / Math.log(0.5), 0.3, 3) * 100) / 100;
        }
      }
    }
    syncViewUI();
    drawViewPreview();
  }

  function openViewEditor() {
    viewDraft = cloneView(CFG.view);
    viewPreviewAt = null;
    syncViewUI();
    $('viewModal').classList.remove('hidden');
    drawViewPreview();
  }

  function closeViewEditor() {
    $('viewModal').classList.add('hidden');
    viewPreviewAt = null;
    viewDragging = null;
  }

  function closeTuneMenu() {
    $('tuneMenu').classList.add('hidden');
    $('btnTuneMenu').setAttribute('aria-expanded', 'false');
  }

  /* ================= 事件绑定 ================= */
  function bindEvents() {
    // 开始前 / 结束后都能打开设置面板，遮罩不会挡住调参
    function openSettingsPanel() {
      $('overlay').classList.add('hidden');
      $('settingsPanel').open = true;
      $('prestartNotice').classList.remove('hidden');
      $('btnStart').disabled = false;
      $('btnStart').textContent = '开始游戏';
      setTimeout(() => $('settingsPanel').scrollIntoView({ behavior: 'smooth', block: 'start' }), 0);
    }
    $('btnSettings').addEventListener('click', openSettingsPanel);
    $('overlaySettingsBtn').addEventListener('click', openSettingsPanel);

    $('levelSelect').addEventListener('change', (e) => switchLevel(e.target.value));
    $('btnLoadLevels').addEventListener('click', openLevelLoadModal);
    $('levelLoadClose').addEventListener('click', closeLevelLoadModal);
    $('levelLoadModal').addEventListener('click', (e) => {
      if (e.target === $('levelLoadModal')) closeLevelLoadModal();
    });
    $('levelLoadRefresh').addEventListener('click', async () => {
      $('levelLoadTip').textContent = '正在重新读取 levels 文件夹…';
      levelFileCache = await scanLevelFiles();
      renderLevelFiles(levelFileCache);
      $('levelLoadTip').textContent = levelFileCache.length
        ? '共找到 ' + levelFileCache.length + ' 份关卡文件，点「加载」即可开始该关卡：'
        : '未能从 levels 文件夹读取到关卡。';
    });
    $('levelOpenFolder').addEventListener('click', () => {
      toast('关卡文件夹路径：游戏目录下 levels/');
    });
    $('btnStart').addEventListener('click', startGame);
    $('btnPause').addEventListener('click', togglePause);
    $('btnRestart').addEventListener('click', startGame);
    $('overlayBtn').addEventListener('click', startGame);
    $('btnApply').addEventListener('click', applySettings);
    $('btnDefaults').addEventListener('click', restoreDefaults);

    document.querySelectorAll('.char-card').forEach((card) => {
      card.addEventListener('click', () => {
        const ch = card.dataset.char;
        if (ch !== 'A') {
          toast(`角色 ${ch} 的操作方式待补充，窗口已预留`);
          return;
        }
        document.querySelectorAll('.char-card').forEach((c) => c.classList.remove('active'));
        card.classList.add('active');
        CFG.player.character = 'A';
      });
    });

    // 调参窗口父级菜单
    $('btnTuneMenu').addEventListener('click', (e) => {
      e.stopPropagation();
      const pop = $('tuneMenu');
      const opening = pop.classList.contains('hidden');
      pop.classList.toggle('hidden', !opening);
      $('btnTuneMenu').setAttribute('aria-expanded', String(opening));
    });
    document.addEventListener('click', (e) => {
      if (!e.target.closest('#tuneWrap')) closeTuneMenu();
    });
    $('btnJumpTune').addEventListener('click', () => { closeTuneMenu(); openJumpEditor(); });
    $('btnViewTune').addEventListener('click', () => { closeTuneMenu(); openViewEditor(); });

    // 跳跃曲线窗口
    $('jumpClose').addEventListener('click', closeJumpEditor);
    $('jumpApply').addEventListener('click', () => {
      if (!jumpDraft) return;
      Object.assign(CFG.jump, jumpDraft);
      closeJumpEditor();
      toast('跳跃曲线已应用到游戏');
      addLog('跳跃曲线参数已更新', 'good');
    });
    $('jumpReset').addEventListener('click', () => {
      jumpDraft = cloneJump(DEFAULTS.jump);
      jumpPreviewAt = null;
      syncJumpUI();
      drawJumpCurve();
    });
    $('jumpPreview').addEventListener('click', () => {
      if (!jumpDraft) return;
      jumpPreviewAt = performance.now();
      drawJumpCurve();
    });
    ['jumpDuration', 'jumpHeight', 'jumpPeak', 'jumpSquash', 'jumpEase', 'jumpEnabled'].forEach((id) => {
      const el = $(id);
      el.addEventListener('input', readJumpUI);
      el.addEventListener('change', readJumpUI);
    });
    const curveCanvas = $('jumpCurveCanvas');
    curveCanvas.addEventListener('mousedown', (e) => {
      jumpDragging = true;
      updateJumpFromPoint(jumpPointerPos(e));
    });
    curveCanvas.addEventListener('mousemove', (e) => {
      if (jumpDragging) updateJumpFromPoint(jumpPointerPos(e));
    });
    window.addEventListener('mouseup', () => { jumpDragging = false; });

    // 视角调整窗口
    $('viewClose').addEventListener('click', closeViewEditor);
    $('viewApply').addEventListener('click', () => {
      if (!viewDraft) return;
      if (!CFG.view) CFG.view = cloneView(VIEW_DEFAULTS);
      Object.assign(CFG.view, viewDraft);
      closeViewEditor();
      toast('视角设置已应用到游戏');
      addLog('透视视角参数已更新', 'good');
    });
    $('viewReset').addEventListener('click', () => {
      viewDraft = cloneView(DEFAULTS.view || VIEW_DEFAULTS);
      viewPreviewAt = null;
      syncViewUI();
      drawViewPreview();
    });
    $('viewPreview').addEventListener('click', () => {
      viewPreviewAt = performance.now();
      drawViewPreview();
    });
    ['viewFar', 'viewNear', 'viewCurve', 'viewHeight', 'viewBillboard', 'viewBlock', 'viewEnabled'].forEach((id) => {
      const el = $(id);
      el.addEventListener('input', readViewUI);
      el.addEventListener('change', readViewUI);
    });
    const viewCanvas = $('viewCanvas');
    viewCanvas.addEventListener('mousedown', (e) => {
      const pos = viewPointerPos(e);
      const p = makeProjection(viewDraft, VIEW_VIEW.cols, VIEW_VIEW.rows, VIEW_VIEW.cell, VIEW_VIEW.w, VIEW_VIEW.h);
      const dFar = Math.hypot(pos.x - p.project(VIEW_VIEW.cols, 0).x, pos.y - p.project(VIEW_VIEW.cols, 0).y);
      const dMid = Math.hypot(pos.x - p.project(VIEW_VIEW.cols, VIEW_VIEW.rows / 2).x,
        pos.y - p.project(VIEW_VIEW.cols, VIEW_VIEW.rows / 2).y);
      viewDragging = dFar <= dMid ? 'far' : 'curve';
      updateViewFromPoint(pos);
    });
    viewCanvas.addEventListener('mousemove', (e) => {
      if (viewDragging) updateViewFromPoint(viewPointerPos(e));
    });
    window.addEventListener('mouseup', () => { viewDragging = null; });

    window.addEventListener('keydown', (e) => {
      if (e.code === 'Escape') {
        if (!$('viewModal').classList.contains('hidden')) { closeViewEditor(); return; }
        if (!$('jumpModal').classList.contains('hidden')) { closeJumpEditor(); return; }
        closeTuneMenu();
        return;
      }
      if (!$('jumpModal').classList.contains('hidden') || !$('viewModal').classList.contains('hidden')) return;
      if (e.target && /INPUT|TEXTAREA/.test(e.target.tagName)) return;
      const dirName = state.keyMap[String(e.code).toLowerCase()];
      if (!dirName || !DIRS[dirName]) return;
      e.preventDefault();
      if (e.repeat || !state.running || state.paused || state.ended) return;
      judgeInput(DIRS[dirName]);
    });
  }

  function loadAssets() {
    for (const key of Object.keys(CFG.assets)) {
      const path = CFG.assets[key];
      if (!path) continue;
      const img = new Image();
      img.onload = () => { state.images[key] = img; };
      img.onerror = () => { state.images[key] = null; };
      img.src = path;
    }
  }

  function loop() {
    if (ctx && state.running && !state.paused) processDueBeats();
    if (state.dying && performance.now() - state.dying.at >= state.dying.duration * 1000) finishDeath();
    if (jumpPreviewAt !== null) {
      if (performance.now() - jumpPreviewAt >= jumpDraft.durationMs) jumpPreviewAt = null;
      if (!$('jumpModal').classList.contains('hidden')) drawJumpCurve();
    }
    if (viewPreviewAt !== null && !$('viewModal').classList.contains('hidden')) drawViewPreview();
    drawTrack();
    drawMap();
    updateBarInfo();
    requestAnimationFrame(loop);
  }

  /* ================= 调试入口 =================
   * 浏览器控制台可读取：window.__RHYTHM__.config / state / audioTime / scheduledBeats
   */
  window.__RHYTHM__ = {
    config: CFG,
    state: state,
    levelLib: LIB,
    switchLevel: switchLevel,
    refreshLevels: refreshLevelSelect,
    loadLevelsFromFolder: loadLevelsFromFolder,
    openLevelLoadModal: openLevelLoadModal,
    closeLevelLoadModal: closeLevelLoadModal,
    scanLevelFiles: scanLevelFiles,
    parseLevelJson: parseLevelJson,
    importLevels: importLevels,
    get activeLevelId() { return activeLevelId; },
    dirs: DIRS,
    movePlayer: (name) => movePlayer(DIRS[name] || DIRS.down),
    applyAttack: applyAttack,          // (attacker, defender) → { damage, overflow, zeroed, lifeLost }
    enemyAttack: (index) => enemyAttack(state.enemies[index || 0]),
    beginDeath: beginDeath,
    jumpHeight: jumpHeight,
    jumpEase: jumpEase,
    jumpVisual: jumpVisual,
    openJumpEditor: openJumpEditor,
    get jumpDraft() { return jumpDraft; },
    openViewEditor: openViewEditor,
    closeViewEditor: closeViewEditor,
    makeProjection: (cfg) => makeProjection(cfg || CFG.view,
      CFG.map.cols, CFG.map.rows, CFG.map.cellSize, 560, 560),
    viewProjection: (cfg) => makeProjection(cfg, VIEW_VIEW.cols, VIEW_VIEW.rows,
      VIEW_VIEW.cell, VIEW_VIEW.w, VIEW_VIEW.h),
    get viewDraft() { return viewDraft; },
    onBeat: (bar, beatInBar) => onBeat({
      bar: bar, beatInBar: beatInBar, index: bar * CFG.beatsPerBar + beatInBar, countIn: false
    }),
    get audioTime() { return ctx ? ctx.currentTime : 0; },
    get scheduledBeats() { return scheduled; }
  };

  /* ================= 启动 ================= */
  rebuildKeyMap();
  bindEvents();
  loadAssets();
  refreshLevelSelect();   // 加载关卡库并应用当前关卡（内部会 resetState）
  syncSettingsUI();
  requestAnimationFrame(loop);
})();
