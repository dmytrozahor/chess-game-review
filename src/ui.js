// ===== Userscript runtime: storage, network, engine, game-page overlay, profile batch =====
(function () {
  'use strict';
    const BOOK = FGR.loadBook(FGR_BOOK_RAW);
  const ATTEMPTS = {}; // retries per game id while waiting for a finished game
  const FEN_CACHE = new Map(); // position|depth -> analysis, shared by all reviews on this page
  const VERSION = '1.0.0';
  const log = (...a) => console.log('[fgr]', ...a);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const $ = (sel, root) => (root || document).querySelector(sel);

  // ---------------- settings ----------------
  const DEPTHS = { quick: 12, normal: 16, deep: 20 };
  const SDEF = Object.assign({}, FGR.DEFAULTS, {
    me: '', depthPreset: 'normal', workers: Math.max(1, Math.min(3, Math.floor((navigator.hardwareConcurrency || 2) / 2))), // half the cores: the browser stays responsive
    arrows: true, threat: true, evalBar: true, badges: true, jumpBoard: true, onlyMine: false,
    engineUrl: '', batchMode: 'fast', orientation: 'auto', autoBril: true, autoBrilN: 20, liveBots: false, showHint: false, level: 0, moveRatings: true, movesBest: false,
  });
  const lsGet = (k, d) => { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } };
  const lsSet = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { log('localStorage write failed', e); } };
  const S = Object.assign({}, SDEF, lsGet('fgr:settings', {}));
  const saveSettings = () => lsSet('fgr:settings', S);
  // one-time: older versions defaulted to (almost) all cores, which made the browser sluggish during analysis
  if (!S.cpuV2) { S.cpuV2 = true; S.workers = Math.min(+S.workers || 1, SDEF.workers); saveSettings(); }
  const depth = () => DEPTHS[S.depthPreset] || 16;
  const thresholds = () => { const o = {}; Object.keys(FGR.DEFAULTS).forEach((k) => (o[k] = +S[k])); return o; };
  const thrKey = () => Object.keys(FGR.DEFAULTS).map((k) => S[k]).join(',');

  // ---------------- IndexedDB key/value ----------------
  const idb = (() => {
    let dbp;
    const open = () => (dbp = dbp || new Promise((res, rej) => {
      const r = indexedDB.open('free-game-review', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('kv');
      r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
    }));
    const run = (mode, fn) => open().then((db) => new Promise((res, rej) => {
      const t = db.transaction('kv', mode); const req = fn(t.objectStore('kv'));
      t.oncomplete = () => res(req ? req.result : undefined); t.onerror = () => rej(t.error);
    }));
    const range = (p) => IDBKeyRange.bound(p, p + '\uffff');
    return {
      get: (k) => run('readonly', (s) => s.get(k)),
      set: (k, v) => run('readwrite', (s) => s.put(v, k)),
      del: (k) => run('readwrite', (s) => s.delete(k)),
      all: (p) => run('readonly', (s) => s.getAll(range(p))),
      clear: (p) => run('readwrite', (s) => s.delete(range(p))),
    };
  })();

  // ---------------- network (public API only, fetched by the extension's background worker) ----------------
  function getJSON(url) {
    return new Promise((res, rej) => chrome.runtime.sendMessage({ type: 'fgr:json', url }, (r) => {
      if (chrome.runtime.lastError) return rej(new Error(chrome.runtime.lastError.message));
      if (!r || !r.ok) return rej(new Error((r && r.error) || 'request failed: ' + url));
      res(r.data);
    }));
  }
  const monthCache = {};
  async function archiveMonths(user) {
    const k = user.toLowerCase();
    if (!monthCache[k]) monthCache[k] = (await getJSON(`https://api.chess.com/pub/player/${encodeURIComponent(k)}/games/archives`)).archives || [];
    return monthCache[k];
  }
  const monthGames = {};
  async function gamesOfMonth(url) { if (!monthGames[url]) monthGames[url] = (await getJSON(url)).games || []; return monthGames[url]; }
  // The public API lists finished games only → this lookup is also the fair-play gate.
  async function findFinishedGame(id, users, onStep, maxMonths) {
    const idx = lsGet('fgr:idx', {});
    if (idx[id]) {
      try { const g = (await gamesOfMonth(idx[id])).find((x) => (x.url || '').split('/').pop() === id); if (g) return g; } catch (e) { /* fall through */ }
    }
    for (const u of users) {
      let months;
      try { months = await archiveMonths(u); } catch (e) { log('archives failed for', u, e.message); continue; }
      const list = months.slice().reverse().slice(0, maxMonths || 6);
      for (const m of list) {
        onStep && onStep(`Looking up the game in ${u}'s ${m.split('/').slice(-2).join('-')} archive…`);
        const g = (await gamesOfMonth(m)).find((x) => (x.url || '').split('/').pop() === id);
        if (g) { idx[id] = m; lsSet('fgr:idx', idx); return g; }
        await sleep(80);
      }
    }
    return null;
  }

  // ---------------- engine ----------------
  function chesscomEngineUrls() {
    const out = [];
    if (S.engineUrl) out.push(S.engineUrl);
    try {
      performance.getEntriesByType('resource').forEach((e) => { if (/assets-chess-engine\/Stockfish\/stockfish-[^/?#]*single[^/?#]*\.js/.test(e.name)) out.push(e.name); });
    } catch (e) { /* ignore */ }
    out.push('https://www.chess.com/r2/assets-chess-engine/Stockfish/stockfish-19-lite-single-d82b9d9.js');
    return [...new Set(out)];
  }
  let engineSource = '';
  // A transport is {send(cmd), onLine(fn), close()} — offscreen-document worker (preferred) or an in-page Worker.
  function portTransport() {
    const port = chrome.runtime.connect({ name: 'fgr-engine' });
    let fn = null, dead = false;
    port.onMessage.addListener((m) => fn && fn(String(m)));
    port.onDisconnect.addListener(() => { dead = true; });
    return { send: (c) => { if (!dead) port.postMessage(c); }, onLine: (f) => (fn = f), close: () => port.disconnect() };
  }
  function workerTransport(w) {
    let fn = null;
    w.onmessage = (e) => fn && fn(String(e.data));
    return { send: (c) => w.postMessage(c), onLine: (f) => (fn = f), close: () => w.terminate(), w };
  }
  function probe(tr, label) {
    return new Promise((res, rej) => {
      const t = setTimeout(() => { tr.close(); rej(new Error(label + ': no answer')); }, 20000);
      if (tr.w) tr.w.onerror = (e) => { clearTimeout(t); tr.close(); rej(new Error(label + ': ' + (e.message || 'failed to load'))); };
      tr.onLine((l) => { if (l.trim() === 'uciok') { clearTimeout(t); engineSource = label; res(tr); } });
      tr.send('uci');
    });
  }
  async function createTransport() {
    const errs = [];
    try {
      const r = await new Promise((res) => chrome.runtime.sendMessage({ type: 'fgr:offscreen' }, (x) => res(chrome.runtime.lastError ? { ok: false, error: chrome.runtime.lastError.message } : x)));
      if (!r || !r.ok) throw new Error((r && r.error) || 'offscreen document unavailable');
      return await probe(portTransport(), 'Stockfish 19 lite (bundled, GPL) · extension worker');
    } catch (e) { errs.push('offscreen: ' + e.message); }
    try {
      const js = await fetch(chrome.runtime.getURL('engine/stockfish-19-lite-single.js')).then((r) => r.text());
      const wasm = await fetch(chrome.runtime.getURL('engine/stockfish-19-lite-single.wasm')).then((r) => r.arrayBuffer());
      const wasmUrl = URL.createObjectURL(new Blob([wasm], { type: 'application/wasm' }));
      const jsUrl = URL.createObjectURL(new Blob([js], { type: 'application/javascript' }));
      return await probe(workerTransport(new Worker(jsUrl + '#' + encodeURIComponent(wasmUrl))), 'Stockfish 19 lite (bundled, GPL) · in-page worker');
    } catch (e) { errs.push('in-page: ' + e.message); }
    for (const u of chesscomEngineUrls()) {
      try { return await probe(workerTransport(new Worker(u)), 'chess.com engine file ' + u.split('/').pop()); } catch (e) { errs.push(e.message); }
    }
    throw new Error('No engine could be started: ' + errs.join(' | '));
  }
  // A position the engine can safely search: one king each, no pawns on the back ranks, side not to move not in check.
  function fenOk(fen) {
    try {
      const f = fen.split(' ');
      if (f.length < 4 || (f[0].match(/K/g) || []).length !== 1 || (f[0].match(/k/g) || []).length !== 1) return false;
      const rows = f[0].split('/');
      if (rows.length !== 8 || /[pP]/.test(rows[0]) || /[pP]/.test(rows[7])) return false;
      const c = new Chess(fen);
      if (placeOf(c.fen()) !== f[0]) return false;
      const flipped = new Chess([f[0], f[1] === 'w' ? 'b' : 'w', f[2], '-', 0, 1].join(' '));
      return !flipped.in_check();
    } catch (e) { return false; }
  }
  const softTimeout = (d) => (d <= 12 ? 15000 : d <= 16 ? 45000 : 120000);
  class Engine {
    constructor(tr) {
      this.tr = tr; this.mpv = 0; this.listener = null; this.q = Promise.resolve(); this.dead = false; this.cur = null;
      tr.onLine((l) => { if (this.listener) this.listener(l); });
      tr.send('setoption name Hash value 32');
    }
    // Every search has a watchdog: "stop" after a soft timeout, and if the engine still doesn't answer, it is shut down
    // (the pool replaces it). A dead engine answers every queued job immediately, so nothing waits forever.
    analyse(fen, d, multipv) {
      const job = () => new Promise((res) => {
        const col = FGR.uciCollector();
        if (this.dead || !fenOk(fen)) { res({ depth: 0, lines: [] }); return; }
        let done = false, t1 = null, t2 = null;
        const finish = () => { if (done) return; done = true; clearTimeout(t1); clearTimeout(t2); this.listener = null; this.cur = null; res(col.result()); };
        this.cur = finish;
        this.listener = (l) => { col.feed(l); if (l.startsWith('bestmove')) finish(); };
        if (this.mpv !== multipv) { this.tr.send('setoption name MultiPV value ' + multipv); this.mpv = multipv; }
        this.tr.send('position fen ' + fen);
        this.tr.send('go depth ' + d);
        t1 = setTimeout(() => this.tr.send('stop'), softTimeout(d));
        t2 = setTimeout(() => { log('engine did not answer, replacing it'); this.stop(); }, softTimeout(d) + 4000);
      });
      return (this.q = this.q.then(job));
    }
    newGame() { if (!this.dead && !this.cur) this.tr.send('ucinewgame'); }
    stop() { this.dead = true; try { this.tr.close(); } catch (e) { /* already gone */ } if (this.cur) this.cur(); }
  }
  function resetEngines() {
    pool.forEach((e) => e.stop()); pool = [];
    for (const pr of [...levelPool.filter(Boolean).map((x) => x.eng), auxPromise]) if (pr) pr.then((e) => e.stop()).catch(() => {});
    levelPool = []; auxPromise = null;
  }
  let pool = [];
  async function getPool(n) {
    pool = pool.filter((e) => !e.dead);
    while (pool.length < n) pool.push(new Engine(await createTransport()));
    return pool.slice(0, n);
  }

  // ---- training level: what would a player of a given rating play here? ----
  // Stockfish's own strength limiter (UCI_Elo >= 1320, Skill Level below), sampled several times per position.
  const LEVELS = [800, 1000, 1200, 1400, 1600, 1800, 2000, 2200, 2400];
  const LEVEL_SAMPLES = 4;
  // weaker levels see fewer moves ahead: a simple model of human tactical vision on top of Stockfish's strength limiter
  const LEVEL_DEPTH = { 800: 1, 1000: 2, 1200: 3, 1400: 4, 1600: 5, 1800: 6, 2000: 7, 2200: 8, 2400: 10 };
  const LEVEL_SLOTS = 2; // strength-limited engines working in parallel
  const LEVEL_CACHE = new Map(); // fen|level -> {rows,total,levelWin}
  const LV = { above: { sym: '▲', c: '#a970ff', t: 'above' }, at: { sym: '≈', c: '#8b8987', t: 'at' }, below: { sym: '▼', c: '#e0703a', t: 'below' } };
  const ratingColor = (idx) => (idx < 0 ? '#5d5a55' : ['#6b6965', '#6b6965', '#4a7fb5', '#4a7fb5', '#3f6fd8', '#5c5cd6', '#7a52d9', '#9446d4', '#a970ff', '#26c2a3'][idx]);
  let levelPool = [], auxPromise = null;
  const auxEngine = () => (auxPromise = auxPromise || createTransport().then((tr) => { const e = new Engine(tr); tr.send('setoption name Hash value 8'); return e; }));
  async function levelSample(fen, level, slot) {
    slot = slot || 0;
    if (!levelPool[slot] || levelPool[slot].dead) levelPool[slot] = { eng: createTransport().then((tr) => { const e = new Engine(tr); tr.send('setoption name Hash value 4'); return e; }), level: null };
    const ls = levelPool[slot];
    const eng = await ls.eng;
    if (eng.dead) { levelPool[slot] = null; return levelSample(fen, level, slot); }
    if (ls.level !== level) {
      if (level >= 1320) { eng.tr.send('setoption name Skill Level value 20'); eng.tr.send('setoption name UCI_LimitStrength value true'); eng.tr.send('setoption name UCI_Elo value ' + level); }
      else { eng.tr.send('setoption name UCI_LimitStrength value false'); eng.tr.send('setoption name Skill Level value ' + (level <= 800 ? 0 : level <= 1000 ? 1 : 3)); }
      ls.level = level;
    }
    const counts = {};
    for (let k = 0; k < LEVEL_SAMPLES; k++) {
      eng.newGame();
      const r = await eng.analyse(fen, LEVEL_DEPTH[level] || 10, 1);
      const u = r.lines[0] ? r.lines[0].uci : null;
      if (u) counts[u] = (counts[u] || 0) + 1;
    }
    return Object.entries(counts).sort((a, b) => b[1] - a[1]);
  }

  // Analyse all positions of a game; `existing` = partial array (resume). multipvAt(i) lets fast mode skip MultiPV.
  async function analysePositions(fens, terminal, d, existing, multipvAt, onPos, shouldStop) {
    const an = existing ? existing.slice() : new Array(fens.length).fill(null);
    const todo = [];
    for (let i = 0; i < fens.length; i++) {
      if (!an[i] && FEN_CACHE.has(fens[i] + '|' + d)) { an[i] = FEN_CACHE.get(fens[i] + '|' + d); onPos && onPos(i, an); }
      if (an[i]) continue;
      if (i === fens.length - 1 && terminal) { an[i] = { terminal }; onPos && onPos(i, an); continue; }
      todo.push(i);
    }
    const engines = await getPool(Math.max(1, Math.min(S.workers, todo.length || 1)));
    engines.forEach((e) => e.newGame());
    let k = 0;
    await Promise.all(engines.map(async (e) => {
      while (k < todo.length && !(shouldStop && shouldStop())) {
        const i = todo[k++];
        const r = await e.analyse(fens[i], d, multipvAt ? multipvAt(i) : 3);
        if (!r.lines.length) continue; // engine stopped or position not searchable: retried by the next run
        an[i] = { depth: r.depth, lines: r.lines.map((l) => ({ uci: l.uci, cp: l.cp, pv: l.pv.slice(0, 10) })) };
        if (!multipvAt || multipvAt(i) === 3) FEN_CACHE.set(fens[i] + '|' + d, an[i]);
        onPos && onPos(i, an);
      }
    }));
    return an;
  }

  // ---------------- shared styles ----------------
  const CSS = `
  #fgr{position:fixed;right:16px;top:72px;z-index:2147483000;width:390px;max-width:calc(100vw - 32px);max-height:calc(100vh - 90px);display:flex;flex-direction:column;
    background:#262421;color:#e8e6e3;font:13px/1.45 system-ui,Segoe UI,sans-serif;border-radius:10px;box-shadow:0 8px 28px rgba(0,0,0,.55)}
  #fgr *{box-sizing:border-box}
  #fgr header{display:flex;align-items:center;gap:8px;padding:9px 12px;border-bottom:1px solid #3a3835;cursor:move;user-select:none}
  #fgr header b{color:#81b64c;font-size:14px;flex:1}
  #fgr.collapsed{width:auto;max-width:280px}
  #fgr.collapsed .body{display:none}
  #fgr.collapsed header{border-bottom:0;cursor:pointer}
  #fgr .x{cursor:pointer;opacity:.75;background:none;border:0;color:inherit;font-size:15px}
  #fgr .body{overflow:auto;padding:10px 12px}
  #fgr button.btn{padding:6px 10px;border:0;border-radius:6px;background:#81b64c;color:#fff;font-weight:600;cursor:pointer}
  #fgr button.sec{background:#3a3835}
  #fgr button:disabled{opacity:.5;cursor:default}
  #fgr .row{display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin-bottom:8px}
  #fgr button.btn,#fgr select{height:30px}
  #fgr .status{font-size:12px;opacity:.85;margin-bottom:6px;min-height:1.3em}
  #fgr .prog{height:4px;background:#3a3835;border-radius:2px;margin-bottom:8px;overflow:hidden}
  #fgr .prog i{display:block;height:100%;background:#81b64c;width:0}
  #fgr .tabs{display:flex;gap:2px;border-bottom:1px solid #3a3835;margin-bottom:8px}
  #fgr .tabs button{flex:1;padding:6px 0;background:none;border:0;border-bottom:2px solid transparent;color:#bbb;cursor:pointer;font-weight:600}
  #fgr .tabs button.on{color:#fff;border-bottom-color:#81b64c}
  #fgr table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums;font-size:12px;line-height:1.35}
  #fgr.wide{width:500px}
  #fgr td,#fgr th{white-space:nowrap}
  #fgr td:first-child{white-space:normal;max-width:150px}
  #fgr th{font-size:11px;font-weight:600;opacity:.7;text-align:right;padding:3px 4px}
  #fgr th:first-child,#fgr td:first-child{text-align:left}
  #fgr td{padding:3px 4px;text-align:right;border-top:1px solid #33312e}
  #fgr h4{margin:12px 0 4px;font-size:12px;opacity:.85}
  #fgr a{color:#8fd3ff}
  #fgr select,#fgr input{background:#1f1e1c;color:#eee;border:1px solid #444;border-radius:5px;padding:4px}
  #fgr input[type=date]{width:118px}
  #fgr .acc{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:8px}
  #fgr .acc div{background:#1f1e1c;border-radius:8px;padding:8px;text-align:center}
  #fgr .acc strong{display:block;font-size:24px;color:#fff}
  #fgr .acc span{font-size:12px;opacity:.75}
  #fgr .ic{display:inline-flex;align-items:center;justify-content:center;min-width:18px;height:18px;padding:0 3px;border-radius:9px;color:#fff;font-size:10px;font-weight:800;line-height:1}
  #fgr .card{background:#1f1e1c;border-radius:8px;padding:9px 10px;margin:8px 0}
  #fgr .card .t{font-size:14px;font-weight:700;display:flex;gap:6px;align-items:center}
  #fgr .muted{opacity:.7;font-size:12px}
  #fgr .pv{font-family:ui-monospace,Consolas,monospace;font-size:12px}
  #fgr .chips{display:flex;flex-wrap:wrap;gap:4px}
  #fgr .chip{background:#33312e;border-radius:12px;padding:2px 8px;cursor:pointer;font-size:12px;display:inline-flex;gap:4px;align-items:center}
  #fgr .chip:hover{background:#45423e}
  #fgr .mv{display:grid;grid-template-columns:34px 1fr 1fr;gap:2px 6px;font-size:12px}
  #fgr .mv span{cursor:pointer;padding:1px 4px;border-radius:4px;display:flex;gap:4px;align-items:center}
  #fgr .mv span.cur{background:#45423e}
  #fgr .mv span{flex-wrap:wrap}
  #fgr .mv em.bm{font-style:normal;color:#81b64c;font-size:11px;font-weight:600;white-space:nowrap}
  #fgr .bar i{display:block;height:8px;border-radius:4px;background:#81b64c}
  #fgr details{margin-top:8px;font-size:12px}
  #fgr .grid2{display:grid;grid-template-columns:1fr 80px;gap:4px 8px;align-items:center}
  #fgr .warn{color:#f7c045}
  .fgr-badge{display:inline-flex;align-items:center;justify-content:center;width:15px;height:15px;border-radius:50%;color:#fff;font:800 8.5px/1 system-ui,sans-serif;margin:0 3px;vertical-align:middle;flex:none;pointer-events:auto}
  .fgr-badge.fgr-rt{width:auto;min-width:15px;padding:0 3px;border-radius:7px;font-size:8px;letter-spacing:-.3px;gap:1px}
  .fgr-node{display:inline-flex !important;flex-wrap:wrap;align-items:center;min-width:8.2em;max-width:100%;box-sizing:border-box;row-gap:1px}
  .fgr-tags{display:inline-flex;align-items:center;gap:2px;margin-left:auto;padding-left:4px;flex:none}
  .fgr-tags .fgr-badge{margin:0}
  .fgr-wait{background:#6b6966!important;color:#ddd!important}
  #fgr .vline{font-size:12px;line-height:1.9;padding:2px 0;border-left:2px solid #5c8bb0;padding-left:6px;margin:3px 0}
  #fgr .vm{cursor:pointer;padding:1px 3px;border-radius:4px;display:inline-flex;gap:3px;align-items:center;white-space:nowrap}
  #fgr .vm.cur{background:#45423e}
  .fgr-lvarrow{font-style:normal;font-size:8px;margin-left:1px}
  #fgr-evalbar{position:fixed;z-index:2147482999;width:16px;border-radius:3px;overflow:hidden;background:#403d39;pointer-events:none;box-shadow:0 0 0 1px rgba(0,0,0,.4)}
  #fgr-evalbar i{position:absolute;left:0;right:0;bottom:0;background:#f0f0f0;transition:height .25s}
  #fgr-evalbar b{position:absolute;left:0;right:0;font:700 8px/1 system-ui;text-align:center;color:#888}
  #fgr-overlay{position:fixed;z-index:2147482998;pointer-events:none}
  #fgr-pill{position:fixed;right:16px;bottom:16px;z-index:2147483000;display:flex;gap:8px;align-items:center;max-width:440px;background:#262421;color:#e8e6e3;font:13px/1.4 system-ui,sans-serif;padding:8px 12px;border-radius:20px;box-shadow:0 6px 20px rgba(0,0,0,.5)}
  #fgr-pill b{color:#81b64c;white-space:nowrap}
  #fgr-pill button{background:#3a3835;color:#eee;border:0;border-radius:12px;padding:3px 9px;cursor:pointer}`;
  function injectCss() { if ($('#fgr-css')) return; const s = document.createElement('style'); s.id = 'fgr-css'; s.textContent = CSS; document.head.appendChild(s); }
  const VERDICT = { brilliant: 'brilliant', great: 'a great move', best: 'best', excellent: 'excellent', good: 'good', book: 'a book move', inaccuracy: 'an inaccuracy', mistake: 'a mistake', miss: 'a miss', blunder: 'a blunder' };
  const icon = (cls, title) => (cls ? `<span class="ic" style="background:${FGR.META[cls].c}" title="${esc(title || FGR.META[cls].label)}">${FGR.META[cls].sym}</span>` : '');
  // Never lose the panel: if a saved position is outside the window (other screen, smaller window), go back to the default spot.
  function keepInView(root) {
    const r = root.getBoundingClientRect();
    if (r.width && (r.left > innerWidth - 80 || r.right < 80 || r.top > innerHeight - 40 || r.top < 0)) {
      root.style.left = ''; root.style.top = ''; root.style.right = '';
      lsSet('fgr:pos', null);
    }
  }
  window.addEventListener('resize', () => { const el = document.getElementById('fgr'); if (el) keepInView(el); });
  // Clicking the extension's toolbar icon brings the panel back, expanded, in its default spot.
  try {
    chrome.runtime.onMessage.addListener((msg) => {
      if (!msg || msg.type !== 'fgr:show') return;
      lsSet('fgr:pos', null); lsSet('fgr:collapsed', false); lsSet('fgr:hideBotPill', false);
      const el = document.getElementById('fgr');
      if (el) { el.style.left = ''; el.style.top = ''; el.style.right = ''; el.classList.remove('collapsed'); const b = el.querySelector('[data-a=min]'); if (b) b.textContent = '–'; }
      else { lastPath = null; route(); }
    });
  } catch (e) { /* not in an extension context */ }
  function makePanel(title) {
    injectCss();
    const root = document.createElement('div');
    root.id = 'fgr';
    root.innerHTML = `<header><b>${esc(title)}</b><button class="x" data-a="min" title="Minimise">–</button><button class="x" data-a="close" title="Close">✕</button></header><div class="body"></div>`;
    document.body.appendChild(root);
    const pos = lsGet('fgr:pos', null);
    if (pos) { root.style.left = pos.x + 'px'; root.style.top = pos.y + 'px'; root.style.right = 'auto'; }
    keepInView(root);
    const head = root.querySelector('header');
    head.addEventListener('mousedown', (e) => {
      if (e.target.closest('button')) return;
      const r = root.getBoundingClientRect(), dx = e.clientX - r.left, dy = e.clientY - r.top;
      const sx = e.clientX, sy = e.clientY;
      const mv = (ev) => { if (Math.abs(ev.clientX - sx) + Math.abs(ev.clientY - sy) > 4) head.dataset.dragged = '1'; root.style.left = Math.max(0, ev.clientX - dx) + 'px'; root.style.top = Math.max(0, ev.clientY - dy) + 'px'; root.style.right = 'auto'; };
      const up = () => { document.removeEventListener('mousemove', mv); document.removeEventListener('mouseup', up); const rr = root.getBoundingClientRect(); lsSet('fgr:pos', { x: rr.left, y: rr.top }); };
      document.addEventListener('mousemove', mv); document.addEventListener('mouseup', up);
    });
    // Collapsed by default: only the title bar shows until it is clicked; the choice is remembered.
    const setCollapsed = (c) => { root.classList.toggle('collapsed', c); root.querySelector('[data-a=min]').textContent = c ? '▾' : '–'; root.querySelector('[data-a=min]').title = c ? 'Show review' : 'Hide review'; lsSet('fgr:collapsed', c); };
    setCollapsed(lsGet('fgr:collapsed', true));
    root.querySelector('[data-a=min]').onclick = (e) => { e.stopPropagation(); setCollapsed(!root.classList.contains('collapsed')); };
    head.addEventListener('click', (e) => { if (!e.target.closest('button') && !head.dataset.dragged) setCollapsed(!root.classList.contains('collapsed')); delete head.dataset.dragged; });
    return root;
  }
  function settingsHtml(extra) {
    const num = (k, label, step) => `<label>${label}</label><input data-s="${k}" type="number" step="${step || 1}" value="${esc(S[k])}">`;
    return `<details><summary>Settings &amp; method</summary>
      <div class="row">Your chess.com username <input data-s="me" value="${esc(S.me)}" placeholder="e.g. dzahorodnij" style="flex:1"></div>
      <div class="row"><label><input type="checkbox" data-s="liveBots" ${S.liveBots ? 'checked' : ''}> Live analysis while playing against chess.com <b>bots</b> (labels, eval bar, best move). Never in games against people.</label></div>
      <div class="row"><label><input type="checkbox" data-s="moveRatings" ${S.moveRatings ? 'checked' : ''}> Estimate the rating each of my moves corresponds to (badge next to the classification)</label></div>
      <div class="row">Depth <select data-s="depthPreset">${Object.entries(DEPTHS).map(([k, v]) => `<option value="${k}" ${S.depthPreset === k ? 'selected' : ''}>${k} (${v})</option>`).join('')}</select>
        Engines in parallel <input data-s="workers" type="number" min="1" max="8" value="${S.workers}" style="width:52px"></div>
      <div class="muted" style="margin:-4px 0 6px">Each engine keeps one CPU core busy (this computer has ${navigator.hardwareConcurrency || '?'}). More engines = faster review but a slower browser; ${SDEF.workers} is recommended. Analysis pauses while the tab is in the background.</div>
      ${extra || ''}
      <p class="muted">Win% = 50 + 50·(2/(1+e<sup>−0.00368208·cp</sup>) − 1), from the mover's side. Loss = Win%(best) − Win%(played).
      Best = engine top move · Excellent ≤ a · Good ≤ b · Inaccuracy ≤ c · Mistake ≤ d · Blunder above.
      Great = (near-)best and the 2nd-best line is ≥ gap worse and lands in a worse band (only move), or it turns the game after an opponent error.
      Miss = after an opponent mistake/blunder, a non-blunder that lets ≥ miss-gain Win% slip.
      Brilliant = calibrated sacrifice rule (static exchange ≥ sac-min, near-best within cp limit, not already ≥ before-max, not worse than after-min; mating sacs always count).
      Accuracy per move = 103.1668·e<sup>−0.04354·loss</sup> − 3.1669; game accuracy = mean of volatility-weighted and harmonic mean (lichess method).</p>
      <div class="grid2">
        ${num('excellent', 'a · Excellent ≤ (Win%)', 0.5)}${num('good', 'b · Good ≤', 0.5)}${num('inaccuracy', 'c · Inaccuracy ≤', 0.5)}${num('mistake', 'd · Mistake ≤', 0.5)}
        ${num('greatGap', 'Great: gap to 2nd line (Win%)', 0.5)}${num('missGain', 'Miss: Win% let slip ≥', 0.5)}
        ${num('sacMin', 'Brilliant: sacrifice ≥ (pawns)')}${num('brilLossCp', 'Brilliant: within cp of best')}${num('brilBeforeMax', 'Brilliant: eval before ≤ cp')}${num('brilAfterMin', 'Brilliant: eval after ≥ cp')}
        ${num('timeTrouble', 'Time trouble: clock < s')}${num('fastMove', 'Fast move: spent < s', 0.5)}
      </div>
      <div class="row" style="margin-top:6px">Fallback engine URL <input data-s="engineUrl" value="${esc(S.engineUrl)}" placeholder="auto-detect chess.com's stockfish-19-lite-single" style="flex:1"></div>
      <div class="row muted">Engine: ${esc(engineSource || 'not started yet')} · v${VERSION}</div>
      <div class="row"><button class="btn sec" data-a="defaults">Reset thresholds</button></div>
    </details>`;
  }
  function bindSettings(root, onChange) {
    root.addEventListener('change', (e) => {
      const k = e.target.dataset && e.target.dataset.s;
      if (!k) return;
      S[k] = e.target.type === 'checkbox' ? e.target.checked : e.target.type === 'number' ? +e.target.value : e.target.value.trim();
      if (k === 'workers') S.workers = Math.max(1, Math.min(8, S.workers || 1));
      saveSettings(); onChange && onChange(k);
    });
    root.addEventListener('click', (e) => {
      if (e.target.dataset && e.target.dataset.a === 'defaults') { Object.keys(FGR.DEFAULTS).forEach((k) => (S[k] = FGR.DEFAULTS[k])); saveSettings(); onChange && onChange('thresholds'); }
    });
  }
  function download(name, text, type) {
    chrome.runtime.sendMessage({ type: 'fgr:download', name, text, mime: type || 'text/plain' }, (r) => {
      if (!chrome.runtime.lastError && r && r.ok) return;
      const el = Object.assign(document.createElement('a'), { href: 'data:' + (type || 'text/plain') + ';charset=utf-8,' + encodeURIComponent(text), download: name });
      document.body.appendChild(el); el.click(); el.remove();
    });
  }
  async function copy(text) {
    try { await navigator.clipboard.writeText(text); return true; } catch (e) {
      try { const ta = Object.assign(document.createElement('textarea'), { value: text }); document.body.appendChild(ta); ta.select(); const ok = document.execCommand('copy'); ta.remove(); return ok; } catch (e2) { return false; }
    }
  }

  // =====================================================================================
  // PART 1 — game page review
  // =====================================================================================
  // chess.com is a single-page app: (re)start when the path changes.
  let lastPath = null, gen = 0;
  const alive = (g) => g === gen;
  function route() {
    if (location.pathname === lastPath) return;
    lastPath = location.pathname; gen++;
    const old = document.getElementById('fgr'); if (old) old.remove();
    ['fgr-overlay', 'fgr-evalbar'].forEach((x) => { const el = document.getElementById(x); if (el) el.remove(); });
    document.querySelectorAll('.fgr-badge').forEach((b) => b.remove());
    if (/^\/analysis\/?$/.test(location.pathname)) { analysisBoardPage(); return; } // chess.com's standalone analysis board
    if (/^\/play\/computer(\/|$)/.test(location.pathname)) { liveBotPage(); return; } // bots only, and only if switched on
    if (/^\/(play|puzzles|puzzle|lessons|live)(\/|$)/.test(location.pathname)) return; // never during play against people / puzzles
    const gm = location.pathname.match(/^\/(analysis\/)?game\/(live|daily|computer)\/([\w-]+)/);
    const mm = location.pathname.match(/^\/member\/([^/?#]+)\/?$/i);
    const fail = (e) => console.error('[fgr] startup failed', e && e.stack ? e.stack : e);
    if (gm && gm[2] === 'computer' && !gm[1] && S.liveBots) liveBotPage();
    else if (gm) gamePage(gm[2], gm[3], !!gm[1], gen).catch(fail);
    else if (mm) profilePage(decodeURIComponent(mm[1]), gen).catch(fail);
  }
  // Live analysis while playing against chess.com bots (switch in Settings, off by default).
  // Never used for games against people: only /play/computer and /game/computer pages get here.
  let liveLoop = 0;
  function liveBotPage() {
    const path = location.pathname, me = ++liveLoop;
    if (!S.liveBots) {
      if (!lsGet('fgr:hideBotPill', false)) pill('Live analysis against bots is off.', () => { S.liveBots = true; saveSettings(); lastPath = null; route(); }, 'Turn on');
      return;
    }
    let lastMoves = null, lastSig = null;
    const tick = () => {
      if (me !== liveLoop || location.pathname !== path || !S.liveBots) return;
      // cheap check first: only parse the move list when it changed
      const nodes = moveNodes();
      const ml = findMoveList();
      const sig = nodes ? nodes.size + '|' + ((ml && ml.parentElement ? ml.parentElement.innerText : '') || '').length + '|' + [...nodes.values()].slice(-2).map((el) => nodeSan(el)).join(',') : null;
      if (sig === lastSig) { setTimeout(tick, 400); return; }
      lastSig = sig;
      let g = null;
      try { g = readFinishedGameFromPage(true); } catch (e) { log('live read failed', e.message); }
      const moves = g && !g.error ? g.pgn.split('\n\n')[1] : null;
      if (g && g.error) log('live:', g.error);
      if (g && !g.error && moves !== lastMoves) {
        log('live: position changed, analysing new moves');
        lastMoves = moves;
        const old = document.getElementById('fgr'); if (old) old.remove();
        ['fgr-overlay', 'fgr-evalbar', 'fgr-pill'].forEach((x) => { const el = document.getElementById(x); if (el) el.remove(); });
        gen++;
        gamePage('computer', 'live', false, gen, { liveGame: g }).catch((e) => console.error('[fgr] live', e));
      }
      setTimeout(tick, 400);
    };
    tick();
  }
  // Standalone analysis board (chess.com/analysis): classify the moves entered there, including from set-up positions.
  function analysisBoardPage() {
    const path = location.pathname, me = ++liveLoop;
    let lastSig = null, startFen = null;
    const tick = () => {
      if (me !== liveLoop || location.pathname !== path) return;
      try {
        const nodes = moveNodes();
        const n = nodes ? nodes.size : 0;
        const pl = boardPlacement(findBoard());
        const urlFen = new URLSearchParams(location.search).get('fen');
        if (urlFen) startFen = urlFen;
        else if (!n && pl) startFen = guessFen(pl, 'w'); // the position before the first move (set-up or start)
        let g = n ? readFinishedGameFromPage(true, startFen || null) : null;
        if (!n && startFen) {
          const std = new Chess();
          const isStd = placeOf(std.fen()) === placeOf(startFen);
          g = { url: location.href, rules: 'chess', time_class: 'analysis', eco: '', white: { username: 'White' }, black: { username: 'Black' },
            pgn: `[Event "Analysis board"]\n[White "White"]\n[Black "Black"]\n[Result "*"]\n${isStd ? '' : `[SetUp "1"]\n[FEN "${startFen}"]\n`}\n*` };
        }
        if (g && g.error) log('board:', g.error);
        const sig = g && !g.error ? g.pgn : null;
        if (sig && sig !== lastSig) {
          lastSig = sig;
          const old = document.getElementById('fgr'); if (old) old.remove();
          ['fgr-overlay', 'fgr-evalbar'].forEach((x) => { const el = document.getElementById(x); if (el) el.remove(); });
          gen++;
          gamePage('board', 'analysis-board', true, gen, { liveGame: g, board: true }).catch((e) => console.error('[fgr] board', e));
        }
      } catch (e) { log('board read failed', e.message); }
      setTimeout(tick, 1000);
    };
    tick();
  }
  route();
  setInterval(route, 1000);

  // Candidate usernames for the archive lookup. The lookup itself matches on the game id, so an extra name only costs a request.
  function pageUsernames() {
    const out = new Set();
    const add = (t) => { t = (t || '').trim().replace(/^@/, ''); if (/^[A-Za-z0-9_-]{3,25}$/.test(t)) out.add(t.toLowerCase()); };
    new URLSearchParams(location.search).getAll('username').forEach(add);
    document.querySelectorAll('[data-test-element="user-tagline-username"], .user-username-component, .cc-user-username-component, .user-tagline-username, [class*="player"] [class*="username"]').forEach((el) => add(el.textContent));
    document.querySelectorAll('#board-layout-player-top a[href*="/member/"], #board-layout-player-bottom a[href*="/member/"], [class*="player"] a[href*="/member/"]').forEach((a) => add(decodeURIComponent((a.getAttribute('href').match(/\/member\/([^/?#]+)/) || [])[1] || '')));
    const t = document.title.match(/^\s*([A-Za-z0-9_-]{3,25})\s+(?:vs\.?|-)\s+([A-Za-z0-9_-]{3,25})\b/i);
    if (t) { add(t[1]); add(t[2]); }
    return [...out];
  }
  // True only once the page itself shows a final result (read-only check), so nothing ever appears during play.
  function pageShowsResult() {
    const ml = findMoveList();
    const txt = ((ml && ml.parentElement ? ml.parentElement.innerText : '') || '').slice(-400);
    return /(^|\s)(1-0|0-1|1\/2-1\/2|½-½)(\s|$)/.test(txt) || !!document.querySelector('.game-over-modal-content, [class*="game-over-modal"], .board-modal-header-component');
  }
  // Reads a FINISHED game from the move list (bot games only; those are not in the public archive).
  // Returns null while no result is shown, {error} if the moves can't be read, else an API-like game object.
  function readFinishedGameFromPage(allowUnfinished, startFen) {
    const nodes = moveNodes();
    if (!nodes || !nodes.size) return null;
    const sans = [...nodes.entries()].sort((a, b) => a[0] - b[0]).map(([, el]) => nodeSan(el)).filter((x) => x && !/^(1-0|0-1|1\/2-1\/2|½-½|\*)$/.test(x));
    // try the normal start, then the set-up position (with either side to move)
    const starts = [null];
    if (startFen) { starts.push(startFen); const f = startFen.split(' '); starts.push([f[0], f[1] === 'w' ? 'b' : 'w', ...f.slice(2)].join(' ')); }
    let c = null, start = null, bad = null;
    for (const st0 of starts) {
      const cc = st0 ? new Chess(st0) : new Chess();
      if (st0 && placeOf(cc.fen()) !== placeOf(st0)) continue; // invalid FEN for chess.js
      let ok = true;
      for (const san of sans) if (!cc.move(san, { sloppy: true })) { ok = false; bad = san; break; }
      if (ok) { c = cc; start = st0; break; }
    }
    if (!c) return { error: `Could not read the move "${bad}" from the page.` };
    const ml = findMoveList();
    const tail = ((ml && ml.parentElement ? ml.parentElement.innerText : '') || '').slice(-300);
    const shown = (tail.match(/(?:^|\s)(1-0|0-1|1\/2-1\/2|½-½)(?=\s|$)/g) || []).pop();
    let result = shown ? shown.trim().replace('½-½', '1/2-1/2') : null;
    if (!result && c.in_checkmate()) result = c.turn() === 'w' ? '0-1' : '1-0';
    if (!result && (c.in_stalemate() || c.insufficient_material() || c.in_threefold_repetition())) result = '1/2-1/2';
    if (!result && allowUnfinished) result = '*';
    if (!result) return null;
    const nameOf = (sel) => { const el = document.querySelector(`${sel} [data-test-element="user-tagline-username"], ${sel} [class*="username"]`); return el ? el.textContent.trim() : null; };
    const flipped = boardFlipped(findBoard());
    const top = nameOf('#board-layout-player-top') || 'Bot', bottom = nameOf('#board-layout-player-bottom') || (S.me || 'You');
    const white = flipped ? top : bottom, black = flipped ? bottom : top;
    let pgn = `[Event "${startFen !== undefined ? 'Analysis board' : 'vs Computer'}"]\n[Site "Chess.com"]\n[White "${white}"]\n[Black "${black}"]\n[Result "${result}"]\n${start ? `[SetUp "1"]\n[FEN "${start}"]\n` : ''}\n`;
    const c2 = start ? new Chess(start) : new Chess();
    sans.forEach((s2, i) => { const mv = c2.fen().split(' '); pgn += (mv[1] === 'w' ? `${mv[5]}. ` : i === 0 ? `${mv[5]}... ` : '') + s2 + ' '; c2.move(s2, { sloppy: true }); });
    pgn += result;
    return { url: location.href, pgn, rules: 'chess', time_class: 'computer', eco: '', white: { username: white }, black: { username: black } };
  }
  function pill(text, onRetry, label) {
    injectCss();
    let el = document.getElementById('fgr-pill');
    if (!text) { if (el) el.remove(); return; }
    if (!el) { el = document.createElement('div'); el.id = 'fgr-pill'; document.body.appendChild(el); }
    el.innerHTML = `<b>★ Free Game Review</b> <span>${esc(text)}</span>${onRetry ? ` <button>${esc(label || 'Retry now')}</button>` : ''}<button title="Hide">✕</button>`;
    const [retry, hide] = el.querySelectorAll('button').length === 2 ? el.querySelectorAll('button') : [null, el.querySelector('button')];
    if (retry) retry.onclick = onRetry;
    hide.onclick = () => { el.remove(); if (label === 'Turn on') lsSet('fgr:hideBotPill', true); };
  }

  // ---- chess.com DOM adapters (read-only) ----
  function findBoard() {
    return $('wc-chess-board') || $('chess-board') || $('#board-layout-chessboard .board') || $('.board');
  }
  function boardFlipped(board) {
    if (S.orientation === 'white') return false;
    if (S.orientation === 'black') return true;
    if (board && board.classList.contains('flipped')) return true;
    return /[?&]flip=true/.test(location.search);
  }
  // Position on chess.com's board, read from its piece elements (class "piece wp square-52" = white pawn on e2).
  function placeOf(fen) { return fen.split(' ')[0]; }
  function boardPlacement(board) {
    if (!board) return null;
    const pcs = board.querySelectorAll('.piece');
    if (!pcs.length) return null;
    const g = Array.from({ length: 8 }, () => new Array(8).fill(null));
    let wk = 0, bk = 0;
    for (const el of pcs) {
      if (el.classList.contains('dragging')) return null;
      let t = null, sq = null;
      for (const c of el.classList) { if (/^[wb][pnbrqk]$/.test(c)) t = c; else if (/^square-[1-8][1-8]$/.test(c)) sq = c; }
      if (!t || !sq) continue;
      const f = +sq[7] - 1, r = +sq[8];
      g[8 - r][f] = t[0] === 'w' ? t[1].toUpperCase() : t[1];
      if (t === 'wk') wk++; if (t === 'bk') bk++;
    }
    if (wk !== 1 || bk !== 1) return null;
    return g.map((row) => row.map((x) => x || '1').join('').replace(/1+/g, (m) => String(m.length))).join('/');
  }
  function guessFen(placement, turn) {
    const at = (sq) => { const rows = placement.split('/').map((r) => r.replace(/\d/g, (d) => '.'.repeat(+d))); return rows[8 - +sq[1]]['abcdefgh'.indexOf(sq[0])]; };
    let cr = '';
    if (at('e1') === 'K') { if (at('h1') === 'R') cr += 'K'; if (at('a1') === 'R') cr += 'Q'; }
    if (at('e8') === 'k') { if (at('h8') === 'r') cr += 'k'; if (at('a8') === 'r') cr += 'q'; }
    return `${placement} ${turn} ${cr || '-'} - 0 1`;
  }

  function findMoveList() {
    return $('wc-simple-move-list') || $('.analysis-view-movelist') || $('#move-list') || $('.move-list-wrapper') || $('.move-list') || $('[class*="move-list"]');
  }
  // Map of ply -> DOM node for main-line moves.
  function moveNodes() {
    const root = findMoveList();
    if (!root) return null;
    const map = new Map();
    const withData = root.querySelectorAll('[data-node]');
    if (withData.length) {
      withData.forEach((el) => { const m = (el.getAttribute('data-node') || '').match(/^0-(\d+)$/); if (m) map.set(+m[1], el); });
      if (map.size) return map;
    }
    const rows = root.querySelectorAll('.main-line-row');
    const nodes = rows.length ? [...rows].flatMap((r) => [...r.querySelectorAll('.node')]) : [...root.querySelectorAll('.node')];
    nodes.forEach((el, i) => map.set(i, el));
    return map.size ? map : null;
  }
  // SAN of one move-list node (figurine icons + text), without our own badges.
  function nodeSan(el) {
    const fig = el.querySelector('[data-figurine]');
    const clean = el.cloneNode(true); clean.querySelectorAll('.fgr-tags, .fgr-badge').forEach((b) => b.remove());
    const txt = (clean.textContent || '').replace(/\s+/g, '').replace(/^\d+\.+/, '').replace(/[?!]+$/, '');
    return fig && !/^[KQRBNO]/.test(txt) ? fig.getAttribute('data-figurine') + txt : txt;
  }
  function currentPly(nodes) {
    if (nodes) {
      for (const [ply, el] of nodes) if (el.classList.contains('selected') || el.querySelector('.selected')) return ply;
    }
    const m = location.search.match(/[?&]move=(\d+)/);
    if (m) return +m[1];
    return nodes ? -1 : null;
  }

  async function gamePage(kind, id, isAnalysis, myGen, opts) {
    opts = opts || {};
    // live analysis: bot games, and chess.com's own standalone analysis board (which already runs Stockfish)
    const live = !!opts.liveGame && /^\/((play|game)\/computer|analysis\/?$)/.test(location.pathname);
    let overlay = null, bar = null;
    const fmtClock = (x) => `${Math.floor(x / 60)}:${String(Math.floor(x % 60)).padStart(2, '0')}`;
    // On /game/ pages stay invisible until the public archive confirms the game is finished.
    let root = isAnalysis || live ? makePanel(opts.board ? '★ Analysis board review' : live ? '★ Live analysis · vs bot' : '★ Free Game Review') : null;
    let body = root ? root.querySelector('.body') : null;
    if (body) body.innerHTML = '<div class="status">Checking that this game is finished…</div>';
    const st = {
      level: {}, game: null, plies: null, fens: null, terminal: null, an: null, moves: null, summary: null, headers: {}, clocks: [],
      me: null, running: false, stop: false, done: 0, tab: 'review', cursor: null, boardPly: null, filter: S.onlyMine ? 'mine' : 'all', status: 'Checking that this game is finished…', error: null,
    };
    // variations found in chess.com's move list (declared early: render() can run before the helpers below)
    const varEls = new Map(); // move-list element -> variation entry
    let varSig = null, bgBusy = false;
    const bgQueue = [];
    const key = () => (live ? null : `g:${kind}:${id}:d${depth()}`);
    // Playing moves on the board is offered only where nothing is at stake: the analysis board and finished-game reviews.
    const canPlay = (!live || !!opts.board) && !/^\/(play|puzzles?|lessons?|live)(\/|$)/.test(location.pathname);
    // Showing the best move of the current position: analysis pages and games against bots (never against people).
    const liveBot = live && !opts.board;
    const canHint = canPlay || (live && /^\/(play|game)\/computer/.test(location.pathname));
    const effDepth = () => (live ? Math.min(depth(), 12) : depth()); // live games: fast labels
    const setStatus = (s) => { st.status = s; const el = body && body.querySelector('.status'); if (el) el.textContent = s; };

    // ---- 1. Fair-play gate + game data ----
    let g = null;
    if (live) g = opts.liveGame;
    else if (kind === 'computer') {
      // Games against bots are not in the public archive: read them from the page, but only once the page shows a result.
      const r = readFinishedGameFromPage();
      if (r && r.error) st.error = r.error;
      else if (!r) st.error = 'The review starts when the game against the bot is over.';
      else g = r;
    } else try {
      const users = [...new Set([...pageUsernames(), S.me && S.me.toLowerCase()].filter(Boolean))];
      if (!users.length) { st.error = 'Set your chess.com username in Settings (or open a game where the player names are visible).'; }
      else g = await findFinishedGame(id, users, setStatus, 6);
      if (!g && !st.error) st.error = 'This game is not in the public archive of ' + users.join(' / ') + ' (last 6 months). Only finished games can be reviewed — the review stays off.';
      if (g && g.rules !== 'chess') { st.error = `${g.rules === 'chess960' ? 'Chess960' : 'Variant'} games aren't supported yet (this game: ${g.rules}).`; g = null; }
    } catch (e) { st.error = 'Could not reach api.chess.com: ' + e.message; }
    if (g) {
      const p = FGR.parsePgn(g.pgn);
      if (!live && (!p.headers.Result || p.headers.Result === '*')) { st.error = 'The PGN has no result — not reviewing.'; g = null; }
      else {
        st.game = g; st.headers = p.headers; st.clocks = p.clocks;
        const b = FGR.buildPlies(Chess, p.sans, p.headers.SetUp === '1' && p.headers.FEN ? p.headers.FEN : undefined);
        Object.assign(st, b);
        const me = (S.me || '').toLowerCase();
        st.me = g.white.username.toLowerCase() === me ? 'w' : g.black.username.toLowerCase() === me ? 'b' : null;
        const cached = key() ? await idb.get(key()) : null;
        st.an = cached && cached.an && cached.an.length === st.fens.length ? cached.an : new Array(st.fens.length).fill(null);
        st.done = st.an.filter(Boolean).length;
        reclassify();
        setStatus(st.done === st.fens.length ? `Review loaded from cache (depth ${depth()}).` : st.done ? `Resuming: ${st.done}/${st.fens.length} positions cached.` : 'Ready.');
      }
    }
    if (!alive(myGen)) return;
    if (!root) {
      if (!st.game) {
        // Not (yet) in the public archive. chess.com publishes finished games within seconds to minutes,
        // so keep looking quietly; show a status pill only once the page itself shows the result.
        log('not a confirmed finished game yet:', st.error);
        const attempt = (ATTEMPTS[id] = (ATTEMPTS[id] || 0) + 1);
        const retry = () => { pill(null); Object.keys(monthGames).forEach((k) => delete monthGames[k]); if (alive(myGen)) gamePage(kind, id, isAnalysis, myGen).catch((e) => console.error('[fgr]', e)); };
        if (kind === 'computer') {
          // bot game still running (or result not shown yet): check the page again in a few seconds, for up to ~3 hours
          if (pageShowsResult() && st.error && !/is over/.test(st.error)) pill(st.error, retry);
          if (attempt < 2000) setTimeout(() => { if (alive(myGen)) retry(); }, 5000);
          return;
        }
        if (pageShowsResult()) pill(attempt < 20 ? 'Waiting for chess.com to publish this game in the public archive…' : st.error, retry);
        if (attempt < 20) setTimeout(() => { if (alive(myGen)) retry(); }, attempt < 4 ? 15000 : 45000);
        return;
      }
      pill(null);
      root = makePanel('★ Free Game Review'); body = root.querySelector('.body');
    }
    root.querySelector('[data-a=close]').onclick = () => { st.stop = true; root.remove(); cleanupOverlay(); };
    bindEvents();
    if (live) st.cursor = null;
    render();
    if (st.game && st.done < st.fens.length) run(); else if (st.game) computeLevels();
    if (st.game) startTracking();

    // Move ratings + training level. For each of your moves: at which rating does a typical player do at least as well?
    // Stockfish's strength limiter is sampled at a few levels (binary search over 800..2400).
    function levelKey() { return live ? null : `R3:${kind}:${id}:d${depth()}`; }
    async function levelStats(ply, L, slot) {
      const fen = st.fens[ply], ck = fen + '|' + L;
      if (LEVEL_CACHE.has(ck)) return LEVEL_CACHE.get(ck);
      const dist = await levelSample(fen, L, slot);
      const total = dist.reduce((a, [, n]) => a + n, 0) || 1;
      const rows = [];
      for (const [uci, n] of dist) {
        const line = ((st.an[ply] && st.an[ply].lines) || []).find((l) => l.uci === uci);
        let cp = line ? line.cp : null;
        if (cp == null) {
          const c = new Chess(fen); c.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
          const after = c.fen();
          if (c.in_checkmate()) cp = 10000; else if (c.in_stalemate() || c.insufficient_material()) cp = 0;
          else { const k2 = after + '|8'; let a = FEN_CACHE.get(after + '|12') || FEN_CACHE.get(k2); if (!a) { const r = await (await auxEngine()).analyse(after, 8, 1); a = { lines: r.lines }; FEN_CACHE.set(k2, a); } cp = a.lines && a.lines[0] ? -a.lines[0].cp : 0; }
        }
        rows.push([uci, FGR.pvToSan(Chess, fen, [uci])[0], n, cp]);
      }
      const res = { rows, total, levelWin: rows.reduce((a, [, , n, cp]) => a + (n / total) * FGR.winPct(cp), 0) };
      LEVEL_CACHE.set(ck, res);
      return res;
    }
    // Difficulty rating of a move: the lowest level at which most sampled players (>= 50%) find a move at least this good.
    // "<800": clearly worse than what a typical 800 player plays here. "2400+": most 2400 players miss it.
    async function rateMove(m, slot) {
      const played = m.winAfter;
      // already decided (won and still won, or lost anyway): practically every sensible move does as well
      if ((m.winBest >= 97 && played >= 95) || m.winBest <= 3) return { idx: 0, label: String(LEVELS[0]), decided: true };
      const q = async (i) => { const ls = await levelStats(m.ply, LEVELS[i], slot); return ls.rows.reduce((a, [, , n, cp]) => a + (FGR.winPct(cp) >= played - 1 ? n : 0), 0) / ls.total; };
      const last = LEVELS.length - 1;
      if ((await levelStats(m.ply, LEVELS[0], slot)).levelWin - played >= 5) return { idx: -1, label: '<' + LEVELS[0] };
      if ((await q(0)) >= 0.5) return { idx: 0, label: String(LEVELS[0]) };
      if ((await q(last)) < 0.5) return { idx: last + 1, label: LEVELS[last] + '+' };
      let lo = 0, hi = last; // q(lo) < .5 <= q(hi)
      while (hi - lo > 1) { const mid = (lo + hi) >> 1; if ((await q(mid)) >= 0.5) hi = mid; else lo = mid; }
      return { idx: hi, label: String(LEVELS[hi]) };
    }
    let renderTimer = null;
    const renderSoon = () => { if (!renderTimer) renderTimer = setTimeout(() => { renderTimer = null; render(true); }, 300); };
    async function computeLevels() {
      if ((!S.moveRatings && !+S.level) || !st.moves || st.levelBusy) return;
      if (liveBot && (st.headers.Result || '*') === '*') return; // during a bot game: ratings come once it is over (keeps the game smooth)
      st.levelBusy = true;
      const lk = levelKey();
      if (lk && !Object.keys(st.level).length) Object.assign(st.level, (await idb.get(lk)) || {});
      const me = myColor();
      const L = +S.level;
      const need = (m) => {
        if (!m.cls || m.forced || m.cls === 'book') return false;
        const r = st.level[m.ply];
        return !r || (S.moveRatings && r.idx === undefined) || (L && m.color === me && !r[L] && !(r.decided && !r[L]));
      };
      // the move on the board first, then the rest of the game
      const here = st.cursor != null ? st.cursor : st.boardPly;
      const queue = st.moves.filter(need).sort((a, b) => (a.ply === here ? -1 : b.ply === here ? 1 : a.ply - b.ply));
      const work = async (slot) => {
        while (queue.length && document.body.contains(root) && alive(myGen) && !st.paused && !document.hidden) {
          const m = queue.shift();
          const r = st.level[m.ply] || (st.level[m.ply] = {});
          if (S.moveRatings && r.idx === undefined) Object.assign(r, await rateMove(m, slot));
          if (L && m.color === me && !r[L]) {
            if (r.decided) r[L] = { rows: [], total: 1, levelWin: m.winAfter };
            else { const ls = await levelStats(m.ply, L, slot); r[L] = { rows: ls.rows, total: ls.total, levelWin: ls.levelWin }; }
          }
          renderSoon();
        }
      };
      try { await Promise.all(Array.from({ length: Math.max(1, Math.min(LEVEL_SLOTS, +S.workers || 1)) }, (_, k) => work(k))); } catch (e) { log('move ratings failed', e.message); }
      if (lk) idb.set(lk, st.level);
      st.levelBusy = false;
      render(true);
    }
    function levelTag(ply) {
      const r = st.level[ply], L = +S.level;
      if (!r || !L || !st.moves[ply] || st.moves[ply].color !== myColor()) return null;
      if (!r[L]) return null;
      const played = st.moves[ply].winAfter;
      if (r[L].levelWin - played >= 5) return 'below';                       // clearly worse than a typical player of your level
      if (r.idx !== undefined) return r.idx > LEVELS.indexOf(L) ? 'above' : 'at'; // found a move most players of your level miss
      return played - r[L].levelWin >= 5 ? 'above' : 'at';
    }
    function lvBadgeRaw(t) { return `<span class="ic" style="background:${LV[t].c}">${LV[t].sym}</span>`; }
    // compact label for the move list: 800, 1.2k, 2.4k+, <800
    function shortLabel(r) { if (r.idx < 0) return '<' + LEVELS[0]; const v = LEVELS[Math.min(r.idx, LEVELS.length - 1)]; return (v >= 1000 ? (v / 1000).toFixed(1) + 'k' : String(v)) + (r.idx >= LEVELS.length ? '+' : ''); }
    function rtTitle(r) { return r.idx < 0 ? `Weaker than what a typical ${LEVELS[0]} player plays here` : r.idx >= LEVELS.length ? `Most ${LEVELS[LEVELS.length - 1]} players miss a move this good` : `Most players from ~${r.label} find a move this good`; }
    function rtBadge(ply) { const r = S.moveRatings && st.level[ply]; return r && r.label ? `<span class="ic" style="background:${ratingColor(r.idx)};font-size:9px" title="${rtTitle(r)}">${r.label}</span>` : ''; }
    function lvBadge(ply) {
      const r = S.moveRatings && st.level[ply] && st.level[ply].label ? st.level[ply] : null, t = levelTag(ply);
      if (!r && !t) return '';
      return `<span class="ic" style="background:${r ? ratingColor(r.idx) : LV[t].c};font-size:9px" title="${esc([r ? rtTitle(r) : '', t ? `${LV[t].t} your ${S.level} level` : ''].filter(Boolean).join(' · '))}">${r ? esc(shortLabel(r)) : ''}${t ? ' ' + LV[t].sym : ''}</span>`;
    }
    function levelBlock(m) {
      if (!S.moveRatings && !(+S.level && m.color === myColor())) return '';
      const r = st.level[m.ply], L = m.color === myColor() ? +S.level : 0;
      if (!r || (S.moveRatings && r.idx === undefined) || (L && !r[L])) return m.forced || m.cls === 'book' ? '' : `<div class="muted" style="margin-top:4px">${st.levelBusy ? 'Estimating the rating of this move…' : ''}</div>`;
      const t = levelTag(m.ply), v = t ? LV[t] : null;
      return `<div style="margin-top:6px;padding-top:6px;border-top:1px solid #33312e">
        ${r.label ? `<div>${rtBadge(m.ply)} <b>Move rating ${r.label}</b> <span class="muted">· ${esc(rtTitle(r))}</span></div>` : ''}
        ${L && r[L] ? `<div style="margin-top:2px">${lvBadgeRaw(t)} <b style="color:${v.c}">${t === 'at' ? 'At' : t === 'above' ? 'Above' : 'Below'} your ${L} level</b></div>
        <div class="muted">${r.decided ? 'The game is already decided here: practically any sensible move keeps the result.' : `A ~${L} player here: `}${r[L].rows.map(([, san, n]) => `<b>${esc(san)}</b> ${Math.round((100 * n) / r[L].total)}%`).join(' · ')} · expected Win% ${r[L].levelWin.toFixed(0)}, yours ${m.winAfter.toFixed(0)}</div>` : ''}</div>`;
    }
    function myColor() {
      if (st.me) return st.me;
      return boardFlipped(findBoard()) ? 'b' : 'w';
    }
    function reclassify() {
      st.moves = FGR.classifyGame(Chess, { plies: st.plies }, st.an, thresholds(), st.headers.SetUp === '1' ? null : BOOK);
      st.summary = FGR.summarize(st.moves, st.an, st.clocks, st.headers.TimeControl, st.fens[0].split(' ')[1]);
    }
    // Free the analysis engines once the game is done (memory); they are started again when needed.
    function releaseSoon() {
      clearTimeout(st.releaseT);
      if (liveBot) return; // during a bot game the engine stays warm for the next move
      st.releaseT = setTimeout(() => { if (!st.running && alive(myGen) && !pool.some((e) => e.cur)) { pool.forEach((e) => e.stop()); pool = []; log('engines released'); } }, 15000);
    }
    // Background tab: stop working, pick up where it left off when the tab is visible again.
    function onVisibility() {
      if (!document.body.contains(root) || !alive(myGen)) { document.removeEventListener('visibilitychange', onVisibility); return; }
      if (document.hidden || st.paused) return;
      if (st.autoPaused || (st.game && st.done < st.fens.length && !st.running && !st.stop)) run();
      else if (st.game && st.done === st.fens.length) { computeLevels(); runBg(); }
    }
    document.addEventListener('visibilitychange', onVisibility);
    async function forceRestart() {
      setStatus('Restarting the engine…');
      st.stop = true;
      resetEngines();
      for (let k = 0; k < 50 && st.running; k++) await sleep(100);
      st.running = false; st.retries = 0;
      run();
    }
    async function run() {
      if (st.running) return;
      st.running = true; st.stop = false; st.paused = false; st.autoPaused = false; render();
      const t0 = Date.now(); let lastSave = 0; let n0 = st.done;
      try {
        setStatus('Starting engine…');
        await analysePositions(st.fens, st.terminal, effDepth(), st.an, null, (i, an) => {
          st.an = an; st.done = an.filter(Boolean).length;
          const per = (Date.now() - t0) / Math.max(1, st.done - n0);
          setStatus(`Analysing ${st.done}/${st.fens.length} positions · depth ${depth()} · ~${Math.ceil((per * (st.fens.length - st.done)) / 1000)} s left`);
          if (Date.now() - lastSave > 1500) { lastSave = Date.now(); reclassify(); if (key()) idb.set(key(), { an, ts: Date.now() }); render(true); }
        }, () => st.stop || document.hidden);
        reclassify();
        if (key()) await idb.set(key(), { an: st.an, ts: Date.now() });
        if (st.done === st.fens.length) computeLevels();
        if (st.done < st.fens.length && !st.stop && document.hidden) st.autoPaused = true;
        setStatus(st.done === st.fens.length ? `${live ? 'Up to date' : 'Done'} · depth ${effDepth()} · ${engineSource}` : st.autoPaused ? 'Paused while this tab is in the background.' : st.stop ? 'Paused.' : 'Some positions were not analysed — retrying…');
        if (st.done === st.fens.length) { releaseSoon(); setTimeout(runBg, 0); }
        if (st.done < st.fens.length && !st.stop && !st.autoPaused && (st.retries = (st.retries || 0) + 1) <= 3) setTimeout(() => { st.running = false; run(); }, 1500);
      } catch (e) { console.error('[fgr]', e); setStatus('Error: ' + e.message); }
      st.running = false; render();
    }

    // ---- navigation ----
    function nav(ply) {
      st.cursor = ply; render(true);
      if (opts.board) return; // standalone analysis board: no ?move= links
      if (!S.jumpBoard || ply === st.boardPly) return;
      const flip = myColor() === 'b' ? '&flip=true' : '';
      const target = isAnalysis
        ? location.pathname + '?' + (location.search.replace(/^\?/, '').split('&').filter((x) => x && !/^move=/.test(x)).concat('move=' + ply).join('&'))
        : `/analysis/game/${kind}/${id}?move=${ply}&tab=analysis${flip}`;
      location.assign(target);
    }
    const isErr = (m) => ['inaccuracy', 'mistake', 'miss', 'blunder'].includes(m.cls);
    function stepErr(dir) {
      if (!st.moves) return;
      const from = st.cursor != null ? st.cursor : st.boardPly != null ? st.boardPly : -1;
      const list = st.moves.filter((m) => isErr(m) && (st.filter !== 'mine' || m.color === myColor()));
      const t = dir > 0 ? list.find((m) => m.ply > from) : list.slice().reverse().find((m) => m.ply < from);
      if (t) nav(t.ply);
    }

    // ---- rendering ----
    function render(partial) {
      if (!root || !document.body.contains(root)) return;
      if (st.error) { body.innerHTML = `<div class="status warn">${esc(st.error)}</div>${settingsHtml()}`; return; }
      if (!st.moves) { body.innerHTML = `<div class="status">${esc(st.status)}</div>`; return; }
      const sum = st.summary, g = st.game;
      const pct = Math.round((100 * st.done) / st.fens.length);
      const shownPly = st.cursor != null ? st.cursor : st.boardPly;
      const scroll = body.scrollTop;
      body.innerHTML = `
        <div class="row">
          ${st.done < st.fens.length || st.paused ? `<button class="btn" data-a="run" ${st.running ? 'disabled' : ''}>${st.done ? 'Continue' : 'Analyse'}</button>` : ''}
          ${st.running || ((bgBusy || st.levelBusy) && !st.paused) || (st.done < st.fens.length && !st.paused) ? `<button class="btn sec" data-a="pause" ${(st.running || bgBusy || st.levelBusy) && !st.paused ? '' : 'disabled'}>Pause</button>` : ''}
          <select data-s="depthPreset" title="Engine depth">${Object.entries(DEPTHS).map(([k, v]) => `<option value="${k}" ${S.depthPreset === k ? 'selected' : ''}>${k} · d${v}</option>`).join('')}</select>
          <select data-s="level" title="Training level: compare your moves with what a player of this rating would play"><option value="0" ${!+S.level ? 'selected' : ''}>level: off</option>${LEVELS.map((l) => `<option value="${l}" ${+S.level === l ? 'selected' : ''}>level ${l}</option>`).join('')}</select>
          <span style="flex:1"></span>
          ${canHint ? `<button class="btn ${S.showHint ? '' : 'sec'}" data-a="hint" title="Show the best move in the current position for the side to move (blue arrow). Stays on until you switch it off">💡 ${S.showHint ? 'Hide best' : 'Show best'}</button>` : ''}
          ${canPlay ? `<button class="btn" data-a="play" title="Play the engine's best move on the board for the side to move (analysis only, also on flipped boards)">▶ Play best</button>` : ''}
          <button class="btn sec" data-a="force" title="Force analysis: restart the engine and analyse every position that is still missing">↻ Force</button>
          <button class="btn sec" data-a="pgn" title="Copy annotated PGN">Copy PGN</button>
          <button class="btn sec" data-a="pgnfile" title="Download annotated PGN">⬇</button>
        </div>
        <div class="status">${esc(st.status)}</div>
        <div class="prog"><i style="width:${pct}%"></i></div>
        <div class="tabs">${['review', 'moves', 'settings'].map((t) => `<button data-t="${t}" class="${st.tab === t ? 'on' : ''}">${t[0].toUpperCase() + t.slice(1)}</button>`).join('')}</div>
        ${st.tab === 'review' ? reviewTab(sum, g, shownPly) : st.tab === 'moves' ? movesTab(shownPly) : settingsHtml(`
          <div class="row"><label><input type="checkbox" data-s="badges" ${S.badges ? 'checked' : ''}> badges in move list</label>
          <label><input type="checkbox" data-s="arrows" ${S.arrows ? 'checked' : ''}> best-move arrow</label>
          <label><input type="checkbox" data-s="threat" ${S.threat ? 'checked' : ''}> opponent's reply</label>
          <label><input type="checkbox" data-s="evalBar" ${S.evalBar ? 'checked' : ''}> eval bar</label>
          <label><input type="checkbox" data-s="jumpBoard" ${S.jumpBoard ? 'checked' : ''}> navigation moves the board (reloads via ?move=)</label></div>
          <div class="row">Board orientation <select data-s="orientation">${['auto', 'white', 'black'].map((o) => `<option ${S.orientation === o ? 'selected' : ''}>${o}</option>`).join('')}</select></div>`)}`;
      if (partial) body.scrollTop = scroll;
      paintBadges(); paintOverlay();
    }
    function reviewTab(sum, g, ply) {
      const fmtA = (a) => (a == null ? '–' : a.toFixed(1));
      const rows = FGR.CLASSES.map((c) => `<tr><td>${icon(c)} ${FGR.META[c].label}</td><td>${sum.counts.w[c]}</td><td>${sum.counts.b[c]}</td></tr>`).join('');
      const ph = ['opening', 'middlegame', 'endgame'].map((p) => `<tr><td>${p[0].toUpperCase() + p.slice(1)}</td><td>${fmtA(sum.phaseAcc.w[p])}</td><td>${fmtA(sum.phaseAcc.b[p])}</td></tr>`).join('');
      const km = sum.keyMoments.map((k) => { const m = st.moves[k]; return `<span class="chip" data-ply="${k}">${icon(m.cls)}${m.moveNo}${m.color === 'w' ? '.' : '…'} ${esc(m.san)} <span class="muted">−${m.loss.toFixed(0)}%</span></span>`; }).join('') || '<span class="muted">none yet</span>';
      const opening = st.moves.filter((m) => m.book).pop();
      return `
        <div class="acc">
          <div><span>${esc(g.white.username)} (${g.white.rating || '?'})</span><strong>${fmtA(sum.acc.w)}</strong><span>White accuracy</span></div>
          <div><span>${esc(g.black.username)} (${g.black.rating || '?'})</span><strong>${fmtA(sum.acc.b)}</strong><span>Black accuracy</span></div>
        </div>
        <div class="muted" style="margin-bottom:4px">${esc(st.headers.Result || '')} · ${esc(g.time_class)} · ${esc(opening && opening.opening ? opening.opening : (g.eco || '').split('/').pop().replace(/-/g, ' '))}</div>
        ${graphSvg(ply)}
        ${moveCard(ply)}
        <div class="row" style="margin-top:6px">
          <button class="btn sec" data-a="prevErr">◀ prev mistake</button><button class="btn sec" data-a="nextErr">next mistake ▶</button>
          <select data-a="filter"><option value="all" ${st.filter === 'all' ? 'selected' : ''}>both sides</option><option value="mine" ${st.filter === 'mine' ? 'selected' : ''}>only ${myColor() === 'w' ? 'White' : 'Black'} (me)</option></select>
        </div>
        ${+S.level ? (() => { const tags = Object.keys(st.level).map((k) => levelTag(+k)).filter(Boolean); const c = (t) => tags.filter((x) => x === t).length; return `<div class="muted" style="margin-top:6px">Your moves vs. level ${S.level}: ${lvBadgeRaw('above')} ${c('above')} above · ${lvBadgeRaw('at')} ${c('at')} at · ${lvBadgeRaw('below')} ${c('below')} below${st.levelBusy ? ' · sampling…' : ''}</div>`; })() : ''}
        <h4>Key moments</h4><div class="chips">${km}</div>
        <h4>Move classification</h4>
        <table><thead><tr><th></th><th>White</th><th>Black</th></tr></thead><tbody>${rows}</tbody></table>
        <h4>Accuracy by phase</h4>
        <table><thead><tr><th></th><th>White</th><th>Black</th></tr></thead><tbody>${ph}</tbody></table>
        ${timeInsight()}`;
    }
    function timeInsight() {
      const flagged = st.moves.filter((m) => m.timeFlag);
      const mine = st.moves.filter((m) => m.color === myColor() && m.spent != null);
      if (!mine.length) return '';
      const avg = mine.reduce((a, m) => a + m.spent, 0) / mine.length;
      const longest = mine.slice().sort((a, b) => b.spent - a.spent).slice(0, 3);
      return `<h4>Time</h4><div class="muted">Your average ${avg.toFixed(1)} s/move · longest thinks: ${longest.map((m) => `<a href="#" data-ply="${m.ply}">${m.moveNo}${m.color === 'w' ? '.' : '…'}${esc(m.san)}</a> ${m.spent.toFixed(0)}s`).join(', ')}</div>
        ${flagged.length ? `<div class="chips" style="margin-top:4px">${flagged.map((m) => `<span class="chip" data-ply="${m.ply}">${icon(m.cls)}${m.moveNo}${m.color === 'w' ? '.' : '…'}${esc(m.san)} <span class="muted">${m.timeFlag === 'fast' ? 'played in ' + m.spent.toFixed(1) + 's' : m.clock.toFixed(0) + 's left'}</span></span>`).join('')}</div>` : '<div class="muted">No mistakes made in time trouble or on fast moves.</div>'}`;
    }
    function moveCard(ply) {
      if (st.varPos) return varCard(st.varPos);
      if (ply == null || ply < 0 || !st.moves[ply]) return `<div class="card muted">Select a move on the board (or a key moment) to see its review. Moves you try on the board are analysed too.</div>`;
      const m = st.moves[ply];
      if (!m.cls) return `<div class="card muted">${m.moveNo}${m.color === 'w' ? '.' : '…'} ${esc(m.san)} — not analysed yet.</div>`;
      return cardFor(m, { ply });
    }
    function cardFor(m, o) {
      const meta = FGR.META[m.cls];
      const wpov = (cp) => FGR.fmtCp(m.color === 'w' ? cp : -cp);
      const alts = m.alts.map((a) => `<tr><td class="pv">${esc(a.san)}${a.uci === m.uci ? ` <span class="muted">(${o.variation ? 'yours' : 'played'})</span>` : ''}</td><td>${wpov(a.cp)}</td><td class="pv" style="text-align:left">${esc(a.pv.slice(1, 6).join(' '))}</td></tr>`).join('');
      const bad = ['inaccuracy', 'mistake', 'miss', 'blunder'].includes(m.cls);
      return `<div class="card"${o.variation ? ' style="box-shadow:inset 3px 0 0 #5c8bb0"' : ''}>
        ${o.variation ? `<div class="muted" style="margin-bottom:2px">Your variation${o.depthNote ? ' · ' + o.depthNote : ''}</div>` : ''}
        <div class="t">${icon(m.cls)}<span style="color:${meta.c}">${m.moveNo}${m.color === 'w' ? '.' : '…'} ${esc(m.san)} is ${VERDICT[m.cls]}</span></div>
        <div style="margin:4px 0">${esc(m.reason)}</div>
        <div class="muted">Eval ${wpov(m.bestCp)} → ${wpov(m.afterCp)} · Win% ${m.winBest.toFixed(0)} → ${m.winAfter.toFixed(0)}${m.loss > 0.05 ? ` (−${m.loss.toFixed(1)})` : ''} · depth ${m.depth || '?'}
          ${m.clock != null ? ` · clock ${fmtClock(m.clock)}${m.spent != null ? `, spent ${m.spent.toFixed(1)}s` : ''}` : ''}${m.timeFlag ? ` <b class="warn">${m.timeFlag === 'fast' ? 'fast move' : 'time trouble'}</b>` : ''}</div>
        ${!m.isTop && m.bestSan ? `<div style="margin-top:4px">${bad ? 'Best was' : 'Engine prefers'} <b>${esc(m.bestSan)}</b> <span class="pv muted">${esc(m.bestPv.slice(1).join(' '))}</span></div>` : ''}
        ${m.reply ? `<div class="muted">${bad && !m.isTop ? "Opponent's best reply now" : 'Best reply'}: <span class="pv">${esc(m.reply.san)}</span></div>` : ''}
        <table style="margin-top:4px"><tbody>${alts}</tbody></table>
        ${o.variation && o.played ? `<div class="muted" style="margin-top:4px">In the game: ${esc(o.played)}</div>` : ''}
        ${o.variation ? '' : levelBlock(m)}
        ${!o.variation && o.ply !== st.boardPly ? `<div style="margin-top:4px"><a href="#" data-goto="${o.ply}">Show this move on the board ↗</a></div>` : ''}
      </div>`;
    }
    function varCard(v) {
      if (v.state !== 'done') return `<div class="card muted" style="box-shadow:inset 3px 0 0 #5c8bb0">Your variation${v.move ? ` · ${esc(v.move.san)}` : ''} — analysing…</div>`;
      if (v.error) return `<div class="card warn">Could not analyse this position: ${esc(v.error)}</div>`;
      if (v.res && v.res.cls) {
        const k = v.prevFen ? st.fens.indexOf(v.prevFen) : -1;
        const played = k >= 0 && st.moves[k] ? `${st.moves[k].moveNo}${st.moves[k].color === 'w' ? '.' : '…'} ${st.moves[k].san} (${FGR.META[st.moves[k].cls] ? FGR.META[st.moves[k].cls].label.toLowerCase() : 'not analysed'})` : '';
        return cardFor(v.res, { variation: true, played }) + currentLineHtml(v);
      }
      // position reached without a known move (e.g. after a jump): show its evaluation and best line
      const a = v.after; const turn = v.fen.split(' ')[1];
      const e = FGR.evalOf(a); const w = e == null ? null : turn === 'w' ? e : -e;
      const lines = (a && a.lines) || [];
      return `<div class="card" style="box-shadow:inset 3px 0 0 #5c8bb0"><div class="muted">Your variation · position</div>
        <div class="t">Eval ${FGR.fmtCp(w)}</div>
        <table style="margin-top:4px"><tbody>${lines.map((l) => { const san = FGR.pvToSan(Chess, v.fen, l.pv, 6); return `<tr><td class="pv">${esc(san[0] || '')}</td><td>${FGR.fmtCp(turn === 'w' ? l.cp : -l.cp)}</td><td class="pv" style="text-align:left">${esc(san.slice(1).join(' '))}</td></tr>`; }).join('')}</tbody></table></div>`;
    }
    function movesTab(ply) {
      let h = `<label class="row muted"><input type="checkbox" data-s="movesBest" ${S.movesBest ? 'checked' : ''}> Show the best move next to each move</label><div class="mv">`;
      const best = (m) => {
        if (!S.movesBest || !m.cls || m.isTop || !m.bestSan || ['best', 'book', 'brilliant', 'great'].includes(m.cls) || m.forced) return '';
        const w = (cp) => FGR.fmtCp(m.color === 'w' ? cp : -cp);
        return `<em class="bm" title="Best: ${esc(m.bestSan)} (${w(m.bestCp)}) ${esc(m.bestPv.slice(1, 6).join(' '))} · played ${w(m.afterCp)}">→ ${esc(m.bestSan)}</em>`;
      };
      const cell = (m) => (m ? `<span data-ply="${m.ply}" class="${m.ply === ply ? 'cur' : ''}" title="${esc(m.reason || '')}">${icon(m.cls)}${esc(m.san)}${lvBadge(m.ply)}${best(m)}</span>` : '<span class="muted">…</span>');
      let i = 0;
      while (i < st.moves.length) {
        const first = st.moves[i];
        const w = first.color === 'w' ? first : null;
        const b = w ? (st.moves[i + 1] && st.moves[i + 1].color === 'b' ? st.moves[i + 1] : null) : first;
        h += `<span class="muted">${first.moveNo}.</span>${cell(w)}${b ? cell(b) : '<span></span>'}`;
        i += w && b ? 2 : 1;
      }
      return h + '</div>' + variationsHtml();
    }
    function graphSvg(ply) {
      const n = st.fens.length, Wd = 366, H = 90;
      const pts = st.an.map((a, k) => { const e = FGR.evalOf(a); if (e == null) return null; const wp = st.fens[k].split(' ')[1] === 'w' ? FGR.winPct(e) : 100 - FGR.winPct(e); return [(k / Math.max(1, n - 1)) * Wd, H - (wp / 100) * H]; });
      let d = '', started = false;
      pts.forEach((p) => { if (!p) return; d += (started ? 'L' : 'M') + p[0].toFixed(1) + ',' + p[1].toFixed(1); started = true; });
      const area = started ? `M0,${H} ` + d.replace(/^M/, 'L') + ` L${(pts.filter(Boolean).pop()[0]).toFixed(1)},${H} Z` : '';
      const dots = st.moves.filter((m) => m.cls && ['brilliant', 'great', 'inaccuracy', 'mistake', 'miss', 'blunder'].includes(m.cls) && pts[m.ply + 1]).map((m) => {
        const p = pts[m.ply + 1];
        return `<circle cx="${p[0].toFixed(1)}" cy="${p[1].toFixed(1)}" r="4" fill="${FGR.META[m.cls].c}" stroke="#1f1e1c" data-ply="${m.ply}" style="cursor:pointer"><title>${m.moveNo}${m.color === 'w' ? '.' : '…'} ${esc(m.san)} · ${FGR.META[m.cls].label}</title></circle>`;
      }).join('');
      const cx = ply != null && ply >= 0 ? ((ply + 1) / Math.max(1, n - 1)) * Wd : null;
      // invisible hit areas: click anywhere on the graph to jump
      const hits = st.moves.map((m) => `<rect x="${(((m.ply + 0.5) / Math.max(1, n - 1)) * Wd).toFixed(1)}" y="0" width="${(Wd / Math.max(1, n - 1)).toFixed(2)}" height="${H}" fill="transparent" data-ply="${m.ply}" style="cursor:pointer"/>`).join('');
      return `<svg viewBox="0 0 ${Wd} ${H}" width="100%" style="display:block;background:#403d39;border-radius:6px;margin:6px 0">
        <path d="${area}" fill="#f0f0f0"/><line x1="0" y1="${H / 2}" x2="${Wd}" y2="${H / 2}" stroke="#888" stroke-dasharray="3 3" stroke-width=".6"/>
        ${cx != null ? `<line x1="${cx}" y1="0" x2="${cx}" y2="${H}" stroke="#81b64c" stroke-width="1.5"/>` : ''}${hits}${dots}</svg>`;
    }

    // ---- badges in chess.com's move list (re-applied when their list re-renders) ----
    // Badges in chess.com's move list: one right-aligned container per move (classification + rating/level pill),
    // so they line up in a column whatever the length of the move.
    function paintBadges() {
      if (S.badges !== false) paintVarBadges();
      const nodes = moveNodes();
      if (!nodes || !st.moves) return;
      for (const [ply, el] of nodes) {
        const m = st.moves[ply];
        let box = el.querySelector(':scope > .fgr-tags');
        el.querySelectorAll(':scope > .fgr-badge').forEach((x) => x.remove()); // badges of older builds
        if (!S.badges || !m || !m.cls) { if (box) box.remove(); el.classList.remove('fgr-node'); continue; }
        el.classList.add('fgr-node');
        if (!box) { box = document.createElement('span'); box.className = 'fgr-tags'; el.appendChild(box); }
        const meta = FGR.META[m.cls];
        const r = S.moveRatings && st.level[ply] && st.level[ply].label ? st.level[ply] : null;
        const t = levelTag(ply);
        const sig = [m.cls, r ? r.label : '', t || ''].join('|');
        if (box.dataset.sig === sig) continue;
        box.dataset.sig = sig;
        box.innerHTML = `<span class="fgr-badge" style="background:${meta.c}" title="${esc(meta.label + ' — ' + m.reason)}">${esc(meta.sym)}</span>`
          + (r || t ? `<span class="fgr-badge fgr-rt" style="background:${r ? ratingColor(r.idx) : LV[t].c}" title="${esc([r ? rtTitle(r) : '', t ? `${LV[t].t} your ${S.level} level` : ''].filter(Boolean).join(' · '))}">${r ? esc(shortLabel(r)) : ''}${t ? `<i class="fgr-lvarrow" style="color:${t === 'at' ? '#ddd' : '#fff'}">${LV[t].sym}</i>` : ''}</span>` : '');
      }
    }


    // ---- board overlay: arrows, classification icon, eval bar ----
    function cleanupOverlay() { if (overlay) overlay.remove(); if (bar) bar.remove(); overlay = bar = null; }
    function removeStrays() { document.querySelectorAll('#fgr-overlay, #fgr-evalbar').forEach((el) => { if (el !== overlay && el !== bar) el.remove(); }); }
    function sqXY(sq, flipped) {
      const f = 'abcdefgh'.indexOf(sq[0]), r = +sq[1];
      const x = flipped ? 7 - f : f, y = flipped ? r - 1 : 8 - r;
      return [x * 100 + 50, y * 100 + 50];
    }
    function arrow(from, to, flipped, color, dashed) {
      const [x1, y1] = sqXY(from, flipped), [x2, y2] = sqXY(to, flipped);
      const ang = Math.atan2(y2 - y1, x2 - x1), len = Math.hypot(x2 - x1, y2 - y1) - 18;
      const ex = x1 + Math.cos(ang) * len, ey = y1 + Math.sin(ang) * len;
      const hx = ex - Math.cos(ang) * 26, hy = ey - Math.sin(ang) * 26, px = Math.sin(ang) * 20, py = -Math.cos(ang) * 20;
      return `<line x1="${x1}" y1="${y1}" x2="${hx}" y2="${hy}" stroke="${color}" stroke-width="16" stroke-linecap="round" opacity=".82" ${dashed ? 'stroke-dasharray="20 14"' : ''}/>
        <polygon points="${ex},${ey} ${hx + px},${hy + py} ${hx - px},${hy - py}" fill="${color}" opacity=".82"/>`;
    }
    function paintOverlay() {
      if (!alive(myGen) || !root || !document.body.contains(root)) { cleanupOverlay(); return; }
      removeStrays();
      const board = findBoard();
      if (!board || !st.moves) { cleanupOverlay(); return; }
      const r = board.getBoundingClientRect();
      if (r.width < 100) { cleanupOverlay(); return; }
      const flipped = boardFlipped(board);
      const ply = st.boardPly;
      // eval bar
      if (S.evalBar) {
        if (!bar) { bar = document.createElement('div'); bar.id = 'fgr-evalbar'; bar.innerHTML = '<i></i><b></b>'; document.body.appendChild(bar); }
        const left = r.left >= 26 ? r.left - 22 : r.right + 6;
        Object.assign(bar.style, { left: left + 'px', top: r.top + 'px', height: r.height + 'px' });
        const k = ply == null ? 0 : ply + 1;
        const vp = st.varPos && st.varPos.state === 'done' ? st.varPos : null;
        const e = vp ? FGR.evalOf(vp.after) : st.varPos ? null : FGR.evalOf(st.an[k]);
        const whiteToMove = vp ? vp.fen.split(' ')[1] === 'w' : (st.fens[k] || st.fens[0]).split(' ')[1] === 'w';
        const wcp = e == null ? null : whiteToMove ? e : -e;
        const wp = wcp == null ? 50 : FGR.winPct(wcp);
        const i = bar.querySelector('i'), b = bar.querySelector('b');
        // The white block always measures White's Win% and grows from White's side of the board.
        i.style.height = wp + '%';
        if (flipped) { i.style.top = '0'; i.style.bottom = 'auto'; } else { i.style.top = 'auto'; i.style.bottom = '0'; }
        const bt = wcp == null ? '' : FGR.fmtCp(wcp).replace('+', '');
        if (b.textContent !== bt) b.textContent = bt;
        // label sits at the leading side's end of the bar (like chess.com), dark text on white, light on dark
        const whiteEnd = wcp == null || wcp >= 0;
        const atBottom = whiteEnd !== flipped;
        b.style.top = atBottom ? 'auto' : '4px'; b.style.bottom = atBottom ? '4px' : 'auto';
        b.style.color = whiteEnd ? '#403d39' : '#f0f0f0';
      } else if (bar) { bar.remove(); bar = null; }
      // svg
      if (!overlay) { overlay = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); overlay.id = 'fgr-overlay'; overlay.setAttribute('viewBox', '0 0 800 800'); document.body.appendChild(overlay); }
      const ok = r.left + ',' + r.top + ',' + r.width + ',' + r.height;
      if (overlay.__pos !== ok) { overlay.__pos = ok; Object.assign(overlay.style, { left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px' }); }
      let m = st.varPos ? (st.varPos.state === 'done' ? st.varPos.res : null) : ply != null && ply >= 0 ? st.moves[ply] : null;
      let svg = '';
      if (st.varPos && st.varPos.state === 'done' && !m && st.varPos.after && st.varPos.after.lines && st.varPos.after.lines[0] && S.arrows) {
        const u = st.varPos.after.lines[0].uci; svg += arrow(u.slice(0, 2), u.slice(2, 4), flipped, '#81b64c');
      }
      if (m && m.cls) {
        const meta = FGR.META[m.cls];
        if (S.arrows && m.bestUci && !m.isTop && m.cls !== 'book') svg += arrow(m.bestUci.slice(0, 2), m.bestUci.slice(2, 4), flipped, '#81b64c');
        if (S.threat && m.reply && ['inaccuracy', 'mistake', 'miss', 'blunder'].includes(m.cls)) svg += arrow(m.reply.uci.slice(0, 2), m.reply.uci.slice(2, 4), flipped, '#fa412d', true);
        const LS = !st.varPos && +S.level && st.level[m.ply] && st.level[m.ply][+S.level];
        if (LS && LS.rows[0] && LS.rows[0][0] !== m.uci && LS.rows[0][0] !== m.bestUci) svg += arrow(LS.rows[0][0].slice(0, 2), LS.rows[0][0].slice(2, 4), flipped, '#a970ff', true);
        const [x, y] = sqXY(m.uci.slice(2, 4), flipped);
        svg += `<circle cx="${x + 34}" cy="${y - 34}" r="19" fill="${meta.c}" stroke="#fff" stroke-width="3"/><text x="${x + 34}" y="${y - 27}" text-anchor="middle" font-size="${meta.sym.length > 1 ? 17 : 21}" font-weight="800" font-family="system-ui,sans-serif" fill="#fff">${esc(meta.sym)}</text>`;
      }
      if (canHint && S.showHint && st.hint && st.hint.uci) {
        const fenNow = currentFen();
        if (fenNow === st.hint.fen) svg += arrow(st.hint.uci.slice(0, 2), st.hint.uci.slice(2, 4), flipped, '#3c8ce7');
      }
      if (overlay.__svg !== svg) { overlay.__svg = svg; overlay.innerHTML = svg; }
    }
    // Best move of the position on the board, for the side to move; recomputed when the position changes.
    async function updateHint() {
      if (!canHint || !S.showHint || !st.fens || !alive(myGen)) return;
      const fen = currentFen();
      if (!fen || (st.hint && st.hint.fen === fen)) return;
      const c = new Chess(fen);
      if (c.game_over()) { st.hint = { fen, uci: null }; return; }
      st.hint = { fen, uci: null };
      try {
        const uci = await bestFor(fen);
        if (!st.hint || st.hint.fen !== fen) return;
        st.hint.uci = uci;
        const mv = uci && c.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
        if (mv) setStatus(`Best move for ${c.turn() === 'w' ? 'Black' : 'White'}: ${mv.san}`);
        paintOverlay();
      } catch (e) { log('hint', e.message); }
    }

    const varHist = [];
    const varCache = new Map();
    let ienginePromise = null;
    const iengine = () => (ienginePromise = ienginePromise || createTransport().then((tr) => new Engine(tr)));
    function trackPosition(pl, ply) {
      const k = ply == null ? null : ply + 1;
      if (k != null && k >= 0 && st.fens[k] && placeOf(st.fens[k]) === pl) {
        st.lastFen = st.fens[k];
        if (st.varPos) { st.varPos = null; render(true); }
        return;
      }
      if (st.varPos && st.varPos.placement === pl) return;
      if (!st.varPos) {
        const mk = st.fens.findIndex((f) => placeOf(f) === pl);
        if (mk >= 0 && (k == null || k < 0)) { st.lastFen = st.fens[mk]; if (st.boardPly !== mk - 1) { st.boardPly = mk - 1; render(true); } return; }
      }
      let entry = varHist.find((v) => v.placement === pl);
      if (!entry) {
        const starts = [st.varPos && st.varPos.fen, st.lastFen, ...varHist.map((v) => v.fen), ...st.fens].filter(Boolean);
        for (const from of [...new Set(starts)]) {
          const c = new Chess(from);
          for (const mv of c.moves({ verbose: true })) {
            c.move(mv);
            if (placeOf(c.fen()) === pl) { entry = { placement: pl, fen: c.fen(), prevFen: from, move: mv }; }
            c.undo();
            if (entry) break;
          }
          if (entry) break;
        }
        if (!entry) {
          const base = (st.varPos && st.varPos.fen) || st.lastFen || st.fens[0];
          entry = { placement: pl, fen: guessFen(pl, base.split(' ')[1] === 'w' ? 'b' : 'w'), prevFen: null, move: null };
        }
        varHist.push(entry);
      }
      st.varPos = entry;
      log('variation', entry.move ? entry.move.san : '(position)', entry.fen);
      render(true);
      analyseVariation(entry);
    }
    async function analyseVariation(v, background) {
      if (v.state) return;
      v.state = 'running';
      const d = Math.min(depth(), background ? 14 : 18);
      const anOf = async (fen) => {
        const k = st.fens.indexOf(fen);
        if (k >= 0 && st.an[k]) return st.an[k];
        if (varCache.has(fen)) return varCache.get(fen);
        const c = new Chess(fen);
        let a;
        if (c.in_checkmate()) a = { terminal: 'mate' };
        else if (c.in_stalemate() || c.insufficient_material()) a = { terminal: 'draw' };
        else { const r = await (await iengine()).analyse(fen, d, 3); a = { depth: r.depth, lines: r.lines.map((l) => ({ uci: l.uci, cp: l.cp, pv: l.pv.slice(0, 10) })) }; }
        varCache.set(fen, a);
        return a;
      };
      try {
        const before = v.prevFen ? await anOf(v.prevFen) : null;
        v.after = await anOf(v.fen);
        if (v.move && before) {
          const c = new Chess(v.prevFen); const legal = c.moves().length;
          const mv = v.move;
          const pl = { ply: 0, color: mv.color, san: mv.san, uci: mv.from + mv.to + (mv.promotion || ''), from: mv.from, to: mv.to, piece: mv.piece,
            captured: mv.captured || null, promotion: mv.promotion || null, flags: mv.flags, fenBefore: v.prevFen, fenAfter: v.fen, legalCount: legal, moveNo: +v.prevFen.split(' ')[5] };
          v.res = FGR.classifyGame(Chess, { plies: [pl] }, [before, v.after], thresholds(), null)[0];
        }
      } catch (e) { v.error = e.message; console.error('[fgr] variation', e); }
      v.state = 'done';
      if (st.varPos === v) render(true);
    }
    // ---- "Play best move": analysis only (finished-game reviews and the analysis board), never in games being played ----
    // The position actually on the board (read from the pieces), matched to a game or variation position.
    function currentFen() {
      const pl = boardPlacement(findBoard());
      const ply = st.boardPly != null ? st.boardPly : currentPly(moveNodes());
      const k = ply == null ? null : ply + 1;
      if (!pl) return st.varPos ? st.varPos.fen : k != null && k >= 0 && st.fens[k] ? st.fens[k] : null;
      if (k != null && k >= 0 && st.fens[k] && placeOf(st.fens[k]) === pl) return st.fens[k];
      if (st.varPos && st.varPos.placement === pl) return st.varPos.fen;
      const v = varHist.find((x) => x.placement === pl);
      if (v) return v.fen;
      const i = st.fens.findIndex((f) => placeOf(f) === pl);
      return i >= 0 ? st.fens[i] : null;
    }
    async function bestFor(fen) {
      if (st.varPos && st.varPos.fen === fen && st.varPos.after && st.varPos.after.lines) return st.varPos.after.lines[0].uci;
      const k = st.fens.indexOf(fen);
      if (k >= 0 && st.an[k] && st.an[k].lines && st.an[k].lines[0]) return st.an[k].lines[0].uci;
      if (varCache.has(fen) && varCache.get(fen).lines) return varCache.get(fen).lines[0].uci;
      const c = new Chess(fen);
      if (c.game_over()) return null;
      const r = await (await iengine()).analyse(fen, Math.min(depth(), 18), 3);
      varCache.set(fen, { depth: r.depth, lines: r.lines.map((l) => ({ uci: l.uci, cp: l.cp, pv: l.pv.slice(0, 10) })) });
      return r.lines[0] ? r.lines[0].uci : null;
    }
    let playSeq = 0;
    function sendPlay(uci) {
      const id = 'p' + ++playSeq + Date.now();
      return new Promise((res) => {
        const on = (e) => { if (e.source === window && e.data && e.data.fgrPlayed && e.data.fgrPlayed.id === id) { window.removeEventListener('message', on); clearTimeout(to); res(e.data.fgrPlayed); } };
        const to = setTimeout(() => { window.removeEventListener('message', on); res({ ok: false, err: 'No answer from the page helper — reload the page after updating the extension.' }); }, 4000);
        window.addEventListener('message', on);
        window.postMessage({ fgrPlay: { id, uci } }, location.origin);
      });
    }
    async function playBest(btn) {
      if (!canPlay) return;
      const fen = currentFen();
      if (!fen) { setStatus('Could not match the board to a known position — make a move or click a move in the list first.'); return; }
      if (btn) btn.disabled = true;
      try {
        const c = new Chess(fen);
        if (c.game_over()) { setStatus('No move to play: the game is over in this position.'); return; }
        setStatus('Finding the best move…');
        const uci = await bestFor(fen);
        if (!uci) { setStatus('No best move found.'); return; }
        const mv = c.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
        const r = await sendPlay(uci);
        setStatus(r.ok ? `Played ${mv ? mv.san : uci} (${c.turn() === 'w' ? 'Black' : 'White'}'s best move).` : `Could not play ${mv ? mv.san : uci}: ${r.err}`);
        log('play best', uci, r);
      } catch (e) { setStatus('Could not play the move: ' + e.message); }
      finally { if (btn && document.body.contains(btn)) btn.disabled = false; }
    }
    // ---- variations in chess.com's move list: work out each move's position, analyse it in the background, badge it ----
    function depthOf(el, stop) { let d = 0; for (let x = el; x && x !== stop; x = x.parentElement) d++; return d; }
    function colorOf(el) { const c = el.className || ''; return /\bwhite\b|white-move/.test(c) ? 'w' : /\bblack\b|black-move/.test(c) ? 'b' : null; }
    function entryFor(before, after, mv) {
      let e = varHist.find((v) => v.prevFen === before && v.fen === after);
      if (!e) { e = { placement: placeOf(after), fen: after, prevFen: before, move: mv }; varHist.push(e); }
      return e;
    }
    function scanVariations() {
      const ml = findMoveList();
      if (!ml || !st.fens || !st.moves) return;
      const all = [...ml.querySelectorAll('[data-node]')];
      const sig = all.length + ':' + all.map((el) => el.getAttribute('data-node')).join(',').length + ':' + (ml.textContent || '').length;
      if (sig === varSig && [...varEls.keys()].every((el) => el.isConnected)) return;
      varSig = sig;
      const info = new Map(), byId = new Map(all.map((el) => [el.getAttribute('data-node'), el]));
      const known = new Map(); // remember what was worked out before (also positions visited on the board)
      for (const [el, e] of varEls) known.set(el, e);
      varEls.clear();
      for (let i = 0; i < all.length; i++) {
        const el = all[i], m = (el.getAttribute('data-node') || '').match(/^(.*)-(\d+)$/);
        if (!m) continue;
        const line = m[1], idx = +m[2];
        if (line === '0') { if (st.fens[idx] && st.fens[idx + 1]) info.set(el, { before: st.fens[idx], after: st.fens[idx + 1], main: true }); continue; }
        const san = nodeSan(el);
        if (!san) continue;
        const k = known.get(el);
        if (k && k.move && k.move.san.replace(/[+#]/g, '') === san.replace(/[+#]/g, '')) { info.set(el, { before: k.prevFen, after: k.fen, mv: k.move }); varEls.set(el, k); continue; }
        const cands = [];
        const prev = byId.get(`${line}-${idx - 1}`);
        if (prev && info.get(prev)) cands.push(info.get(prev).after);
        else {
          // first move of a variation: an alternative to an earlier move, so it starts from that move's position.
          // Prefer moves of the enclosing (less indented) line, then any earlier move.
          const color = colorOf(el), d = depthOf(el, ml);
          const pass = (shallower) => { for (let j = i - 1; j >= 0 && cands.length < 24; j--) { const p = info.get(all[j]); if (p && (!color || p.before.split(' ')[1] === color) && (!shallower || depthOf(all[j], ml) < d)) cands.push(p.before); } };
          pass(true); pass(false);
        }
        for (const f of cands) {
          const c = new Chess(f), mv = c.move(san, { sloppy: true });
          if (mv) { info.set(el, { before: f, after: c.fen(), mv }); varEls.set(el, entryFor(f, c.fen(), mv)); break; }
        }
      }
      if (!st.paused) for (const e of varEls.values()) if (!e.state && !bgQueue.includes(e)) bgQueue.push(e);
      runBg();
      if (st.tab === 'moves') render(true);
    }
    async function runBg() {
      if (bgBusy || st.running || st.paused || document.hidden || !st.fens || st.done < st.fens.length) return;
      bgBusy = true;
      try {
        while (bgQueue.length && alive(myGen) && document.body.contains(root) && !st.paused && !document.hidden && !st.running) {
          const e = bgQueue.shift();
          if (!e.state) { await analyseVariation(e, true); paintBadges(); if (st.tab === 'moves') renderSoon(); }
        }
      } finally { bgBusy = false; render(true); }
    }
    // The selected variation node shows the position on the board: link it to the analysed entry.
    function linkSelected() {
      const ml = findMoveList(); if (!ml || !st.varPos || !st.varPos.move) return;
      const sel = ml.querySelector('[data-node].selected, [data-node] .selected');
      const el = sel && (sel.matches('[data-node]') ? sel : sel.closest('[data-node]'));
      if (!el || /^0-\d+$/.test(el.getAttribute('data-node'))) return;
      if (varEls.get(el) !== st.varPos && nodeSan(el).replace(/[+#]/g, '') === st.varPos.move.san.replace(/[+#]/g, '')) { varEls.set(el, st.varPos); paintBadges(); }
    }
    function paintVarBadges() {
      for (const [el, e] of varEls) {
        if (!document.body.contains(el)) continue;
        el.classList.add('fgr-node');
        let box = el.querySelector(':scope > .fgr-tags');
        if (!box) { box = document.createElement('span'); box.className = 'fgr-tags'; el.appendChild(box); }
        const m = e.res;
        const sig = m && m.cls ? m.cls : e.state || 'q';
        if (box.dataset.sig === sig) continue;
        box.dataset.sig = sig;
        box.innerHTML = m && m.cls ? `<span class="fgr-badge" style="background:${FGR.META[m.cls].c}" title="${esc(FGR.META[m.cls].label + ' — ' + (m.reason || ''))}">${esc(FGR.META[m.cls].sym)}</span>`
          : `<span class="fgr-badge fgr-wait" title="analysing…">…</span>`;
      }
    }
    // Variation lines as move history (Moves tab and the variation card)
    function varLines() {
      const lines = new Map();
      for (const [el, e] of varEls) {
        if (!document.body.contains(el)) continue;
        const line = el.getAttribute('data-node').replace(/-\d+$/, '');
        if (!lines.has(line)) lines.set(line, []);
        lines.get(line).push({ el, e });
      }
      return [...lines.values()];
    }
    function varMoveHtml(x, i) {
      const e = x.e, mv = e.move, n = +e.prevFen.split(' ')[5];
      const num = mv.color === 'w' ? `${n}.` : i === 0 ? `${n}…` : '';
      const cur = st.varPos === e ? 'cur' : '';
      return `<span class="vm ${cur}" data-vn="${esc(x.el.getAttribute('data-node'))}" title="${esc(e.res && e.res.reason ? e.res.reason : e.state === 'done' ? '' : 'analysing…')}">${num ? `<span class="muted">${num}</span>` : ''}${e.res && e.res.cls ? icon(e.res.cls) : '<span class="muted">·</span>'}${esc(mv.san)}</span>`;
    }
    function variationsHtml() {
      const ls = varLines();
      if (!ls.length) return '';
      return `<h4>Variations</h4>${ls.map((l) => `<div class="vline">${l.map(varMoveHtml).join(' ')}</div>`).join('')}`;
    }
    function currentLineHtml(v) {
      const l = varLines().find((xs) => xs.some((x) => x.e === v));
      return l && l.length > 1 ? `<div class="vline" style="margin-top:6px">${l.map(varMoveHtml).join(' ')}</div>` : '';
    }
    function onView() { paintOverlay(); }
    function startTracking() {
      const iv = setInterval(() => tick(), 350);
      const tick = () => {
        if (!document.body.contains(root) || !alive(myGen)) {
          cleanupOverlay(); clearInterval(iv); st.stop = true; st.levelBusy = true;
          window.removeEventListener('resize', onView); window.removeEventListener('scroll', onView, true);
          return;
        }
        const ply = currentPly(moveNodes());
        if (ply !== st.boardPly) { st.boardPly = ply; if (st.cursor === ply) st.cursor = null; if (st.cursor == null || !S.jumpBoard) st.cursor = null; render(true); }
        else { paintBadges(); paintOverlay(); }
        // positions tried on the board (variations): read the board, work out the move, analyse it
        if (!liveBot) {
          const pl = boardPlacement(findBoard());
          if (pl && pl === st.lastPl) trackPosition(pl, st.boardPly); // act only once the board is stable for one tick
          st.lastPl = pl;
          try { scanVariations(); linkSelected(); } catch (e) { log('variations', e.message); }
        }
        if (S.showHint) updateHint();
      };
      window.addEventListener('resize', onView);
      window.addEventListener('scroll', onView, true);
    }

    function bindEvents() {
    root.addEventListener('click', async (e) => {
      const vn = e.target.closest('[data-vn]');
      if (vn) { const ml = findMoveList(); const el = ml && ml.querySelector(`[data-node="${CSS.escape(vn.dataset.vn)}"]`); if (el) (el.querySelector('.node-highlight-content') || el).click(); return; }
      const t = e.target.closest('[data-a],[data-t],[data-ply],[data-goto]');
      if (!t) return;
      if (t.dataset.t) { st.tab = t.dataset.t; render(); return; }
      if (t.dataset.goto != null) { e.preventDefault(); S.jumpBoard = true; nav(+t.dataset.goto); return; }
      if (t.dataset.ply != null) { e.preventDefault(); nav(+t.dataset.ply); return; }
      const a = t.dataset.a;
      if (a === 'run') { if (st.done < st.fens.length) run(); else { st.paused = false; st.stop = false; setStatus('Resuming…'); computeLevels(); varSig = null; scanVariations(); runBg(); render(true); } }
      if (a === 'pause') { st.stop = true; st.paused = true; bgQueue.length = 0; varSig = null; setStatus('Paused — nothing runs until you press Continue.'); render(true); }
      if (a === 'force') { st.cursor = null; forceRestart(); }
      if (a === 'play') playBest(t);
      if (a === 'hint') { S.showHint = !S.showHint; saveSettings(); st.hint = null; render(true); updateHint(); }
      if (a === 'prevErr') stepErr(-1);
      if (a === 'nextErr') stepErr(1);
      if (a === 'pgn' || a === 'pgnfile') {
        const txt = FGR.annotatedPgn(Object.assign({}, st.headers, { Annotator: 'Free Game Review (Stockfish 19 lite, depth ' + depth() + ')' }), st.moves);
        if (a === 'pgnfile') download(`${id}-review.pgn`, txt, 'application/x-chess-pgn');
        else setStatus((await copy(txt)) ? 'Annotated PGN copied to clipboard.' : 'Clipboard blocked — use ⬇ to download.');
      }
    });
    root.addEventListener('change', (e) => { if (e.target.dataset.a === 'filter') { st.filter = e.target.value; S.onlyMine = st.filter === 'mine'; saveSettings(); render(true); } });
    bindSettings(root, async (k) => {
      if (k === 'depthPreset') {
        st.stop = true;
        while (st.running) await sleep(100);
        const cached = await idb.get(key());
        st.an = cached && cached.an && cached.an.length === st.fens.length ? cached.an : new Array(st.fens.length).fill(null);
        st.done = st.an.filter(Boolean).length;
        reclassify(); render();
        if (st.done < st.fens.length) run();
        return;
      }
      if (k === 'liveBots') { lastPath = null; route(); return; }
      if (k === 'level' || k === 'moveRatings') { render(true); computeLevels(); return; }
      if (k === 'me') { const me = S.me.toLowerCase(); if (st.game) st.me = st.game.white.username.toLowerCase() === me ? 'w' : st.game.black.username.toLowerCase() === me ? 'b' : null; }
      if (st.moves) reclassify();
      render(true);
    });
    }
  }

  // =====================================================================================
  // PART 2 — cross-game analysis on the profile page
  // =====================================================================================
  async function profilePage(user, myGen) {
    const root = makePanel('★ Free Game Review · ' + user);
    root.classList.add('wide');
    const body = root.querySelector('.body');
    const ukey = user.toLowerCase();
    const st = { running: false, stop: false, status: '', gran: 'month', tc: 'all', color: 'all', from: '', to: '', recs: [], ptab: 'account', period: null, onlyB: false, acctTc: null };
    root.querySelector('[data-a=close]').onclick = () => { st.stop = true; root.remove(); };
    const setStatus = (s) => { st.status = s; const el = body.querySelector('.status'); if (el) el.textContent = s; log(s); };
    const recKey = (uuid) => `b:${ukey}:${uuid}`;
    const modeKey = () => `${S.batchMode}:${S.batchMode === 'fast' ? 12 : depth()}`;

    async function loadRecs() { st.recs = (await idb.all(`b:${ukey}:`)).filter((r) => r && r.mode === modeKey()); }
    // brilliant-only checks of recent games (cheap: only sacrifices go to the engine), kept separately from full reviews
    st.quick = new Map(((await idb.all(`q:${ukey}:`)) || []).filter((q) => q && q.thr === brilKey()).map((q) => [q.uuid, q]));
    function brilKey() { return ['sacMin', 'brilLossCp', 'brilBeforeMax', 'brilAfterMin', 'mateCp'].map((k) => S[k]).join(','); }
    async function autoBrilliants() {
      if (!S.autoBril || st.running || st.auto || st.autoDone || document.hidden || root.classList.contains('collapsed') || !alive(myGen)) return;
      st.auto = true;
      const want = Math.max(1, Math.min(200, +S.autoBrilN || 20));
      try {
        const months = await archiveMonths(ukey);
        const have = new Set([...st.recs.map((r) => r.uuid), ...st.quick.keys()]);
        const recent = [];
        for (let i = months.length - 1; i >= 0 && recent.length < want; i--) {
          const gs = (await gamesOfMonth(months[i])).filter((g) => g.rules === 'chess' && g.pgn && !/\[Result "\*"\]/.test(g.pgn)).sort((a, b) => b.end_time - a.end_time);
          recent.push(...gs);
        }
        const todo = recent.slice(0, want).filter((g) => !have.has(g.uuid));
        if (!todo.length) { st.autoDone = true; st.autoStatus = ''; return; }
        const eng = (await getPool(1))[0];
        const evaluate = async (fen) => { const r = await eng.analyse(fen, 12, 1); const l = r.lines[0]; return { cp: l ? l.cp : 0, uci: l ? l.uci : null }; };
        let n = 0, found = 0;
        for (const g of todo) {
          if (st.running || !S.autoBril || document.hidden || root.classList.contains('collapsed') || !alive(myGen)) break; // pause; resumes when the panel is open again
          const me = g.white.username.toLowerCase() === ukey ? 'w' : 'b';
          const p = FGR.parsePgn(g.pgn);
          const b = FGR.buildPlies(Chess, p.sans, p.headers.SetUp === '1' && p.headers.FEN ? p.headers.FEN : undefined);
          eng.newGame();
          const q = await FGR.quickBrilliants(Chess, b.plies, me, evaluate, thresholds());
          const opp = me === 'w' ? g.black : g.white, mine = me === 'w' ? g.white : g.black;
          const rec = { uuid: g.uuid, id: (g.url || '').split('/').pop(), live: /\/live\//.test(g.url || ''), e: g.end_time, tc: g.time_class, c: me, res: resultOf(g, me),
            op: (g.eco || '').split('/').pop().replace(/-/g, ' ').replace(/\s+\d+\..*$/, '').slice(0, 60), opp: opp.username, vr: opp.rating, mr: mine.rating,
            fen: p.headers.SetUp === '1' ? p.headers.FEN : null, b: q.brilliants, thr: brilKey(), quick: true };
          await idb.set(`q:${ukey}:${g.uuid}`, rec);
          st.quick.set(g.uuid, rec);
          n++; found += q.brilliants.length;
          st.autoStatus = `Checked your last ${n} of ${todo.length} new games for brilliants · ${found} found`;
          if ((st.ptab || 'account') === 'brilliants') render(true);
        }
        if (n === todo.length) { st.autoDone = true; st.autoStatus = `Checked ${n} recent games for brilliants · ${found} found`; }
      } catch (e) { log('brilliant check failed', e.message); st.autoDone = true; }
      st.auto = false;
      if ((st.ptab || 'account') === 'brilliants') render(true);
    }
    setInterval(() => { if (alive(myGen) && document.body.contains(root)) autoBrilliants(); }, 4000);

    const resultOf = (g, me) => {
      const r = (me === 'w' ? g.white : g.black).result;
      return r === 'win' ? 'W' : ['agreed', 'repetition', 'stalemate', 'insufficient', '50move', 'timevsinsufficient'].includes(r) ? 'D' : 'L';
    };
    function compact(g, me, p, moves, sum, an) {
      return {
        uuid: g.uuid, id: (g.url || '').split('/').pop(), live: /\/live\//.test(g.url || ''), e: g.end_time, tc: g.time_class, c: me, res: resultOf(g, me),
        op: (g.eco || '').split('/').pop().replace(/-/g, ' ').replace(/\s+\d+\..*$/, '').slice(0, 60), opp: (me === 'w' ? g.black : g.white).username,
        vr: (me === 'w' ? g.black : g.white).rating, mr: (me === 'w' ? g.white : g.black).rating,
        acc: sum.acc[me], oacc: sum.acc[me === 'w' ? 'b' : 'w'], pacc: sum.phaseAcc[me], mode: modeKey(), thr: thrKey(),
        cls: FGR.encodeClasses(moves), san: moves.map((m) => m.san).join(' '), loss: moves.map((m) => Math.round((m.loss || 0) * 10)),
        clk: moves.map((m) => (m.clock == null ? -1 : Math.round(m.clock))), ph: moves.map((m) => (m.phase || 'm')[0]).join(''),
        best: moves.map((m) => (m.color === me && ['inaccuracy', 'mistake', 'miss', 'blunder', 'brilliant'].includes(m.cls) ? m.bestSan || '' : '')),
        an: an.map((a) => (!a ? null : a.terminal ? { terminal: a.terminal } : { depth: a.depth, lines: a.lines.map((l) => ({ uci: l.uci, cp: l.cp, pv: l.pv.slice(0, 4) })) })),
        tch: p.headers.TimeControl || '', fen: p.headers.SetUp === '1' && p.headers.FEN ? p.headers.FEN : null,
      };
    }
    async function scan() {
      st.running = true; st.stop = false; render();
      try {
        setStatus('Loading your game list from api.chess.com…');
        const months = await archiveMonths(ukey);
        let games = [];
        for (let i = 0; i < months.length; i++) {
          setStatus(`Loading game list ${i + 1}/${months.length} (${months[i].split('/').slice(-2).join('-')})…`);
          games = games.concat((await gamesOfMonth(months[i])).filter((g) => g.rules === 'chess' && g.pgn && !/\[Result "\*"\]/.test(g.pgn)));
          await sleep(120);
        }
        const have = new Set(st.recs.map((r) => r.uuid));
        const todo = games.filter((g) => !have.has(g.uuid)).sort((a, b) => b.end_time - a.end_time);
        setStatus(`${games.length} finished games, ${games.length - todo.length} done, ${todo.length} to go. Starting ${S.workers} engine(s)…`);
        const d = S.batchMode === 'fast' ? 12 : depth();
        const t0 = Date.now(); let done = 0;
        const thr = thresholds();
        // one game per engine in parallel
        const engines = await getPool(S.workers);
        let k = 0;
        await Promise.all(engines.map(async (eng) => {
          while (k < todo.length && !st.stop && alive(myGen)) {
            const g = todo[k++];
            const me = g.white.username.toLowerCase() === ukey ? 'w' : 'b';
            try {
              const p = FGR.parsePgn(g.pgn);
              const b = FGR.buildPlies(Chess, p.sans, p.headers.SetUp === '1' && p.headers.FEN ? p.headers.FEN : undefined);
              eng.newGame();
              const an = new Array(b.fens.length).fill(null);
              for (let i = 0; i < b.fens.length && !st.stop; i++) {
                if (i === b.fens.length - 1 && b.terminal) { an[i] = { terminal: b.terminal }; continue; }
                const mover = b.fens[i].split(' ')[1];
                const r = await eng.analyse(b.fens[i], d, S.batchMode === 'fast' && mover !== me ? 1 : 3);
                an[i] = { depth: r.depth, lines: r.lines.map((l) => ({ uci: l.uci, cp: l.cp, pv: l.pv.slice(0, 6) })) };
              }
              if (st.stop) break;
              const moves = FGR.classifyGame(Chess, { plies: b.plies }, an, thr, BOOK);
              const sum = FGR.summarize(moves, an, p.clocks, p.headers.TimeControl, b.fens[0].split(' ')[1]);
              const rec = compact(g, me, p, moves, sum, an);
              await idb.set(recKey(g.uuid), rec);
              st.recs.push(rec);
            } catch (e) { console.warn('[fgr] game failed', g.url, e); }
            done++;
            const per = (Date.now() - t0) / done;
            setStatus(`Reviewed ${done}/${todo.length} new games · ~${fmtEta((per * (todo.length - done)) / 1000)} left`);
            if (done % 3 === 0) render(true);
          }
        }));
        setStatus(st.stop ? 'Paused. Scan again to continue where you left off.' : `Done: ${st.recs.length} games reviewed.`);
      } catch (e) { console.error('[fgr]', e); setStatus('Error: ' + e.message); }
      st.running = false; render();
    }
    const fmtEta = (s) => (s > 5400 ? (s / 3600).toFixed(1) + ' h' : s > 90 ? Math.round(s / 60) + ' min' : Math.round(s) + ' s');

    async function reclassifyAll() {
      st.running = true; render();
      const thr = thresholds(); let n = 0;
      for (const rec of st.recs) {
        if (rec.thr === thrKey()) continue;
        const b = FGR.buildPlies(Chess, rec.san.split(' '), rec.fen || undefined);
        const moves = FGR.classifyGame(Chess, { plies: b.plies }, rec.an, thr, BOOK);
        moves.forEach((m, i) => (m.clock = rec.clk[i] < 0 ? null : rec.clk[i]));
        const sum = FGR.summarize(moves, rec.an, rec.clk.map((x) => (x < 0 ? null : x)), rec.tch, rec.fen ? rec.fen.split(' ')[1] : 'w');
        Object.assign(rec, { acc: sum.acc[rec.c], oacc: sum.acc[rec.c === 'w' ? 'b' : 'w'], pacc: sum.phaseAcc[rec.c], thr: thrKey(), cls: FGR.encodeClasses(moves), loss: moves.map((m) => Math.round((m.loss || 0) * 10)), best: moves.map((m) => (m.color === rec.c && ['inaccuracy', 'mistake', 'miss', 'blunder', 'brilliant'].includes(m.cls) ? m.bestSan || '' : '')) });
        await idb.set(recKey(rec.uuid), rec);
        if (++n % 25 === 0) { setStatus(`Re-classifying with new thresholds: ${n}…`); await sleep(0); }
      }
      st.running = false; setStatus(`Re-classified ${n} games.`); render();
    }

    // ---- statistics ----
    function periodKey(ts, gran) {
      const d = new Date(ts * 1000);
      const y = d.getFullYear(), mo = d.getMonth();
      if (gran === 'year') return String(y);
      if (gran === 'quarter') return `${y} Q${Math.floor(mo / 3) + 1}`;
      if (gran === 'month') return `${y}-${String(mo + 1).padStart(2, '0')}`;
      const t = new Date(Date.UTC(y, mo, d.getDate())); const day = t.getUTCDay() || 7; t.setUTCDate(t.getUTCDate() + 4 - day);
      const y0 = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
      return `${t.getUTCFullYear()}-W${String(Math.ceil(((t - y0) / 864e5 + 1) / 7)).padStart(2, '0')}`;
    }
    const link = (r, ply) => `https://www.chess.com/analysis/game/${r.live ? 'live' : 'daily'}/${r.id}?move=${ply}&tab=analysis${r.c === 'b' ? '&flip=true' : ''}`;
    function myMoves(r) {
      const cls = FGR.decodeClasses(r.cls); const sans = r.san.split(' ');
      const out = [];
      const off = r.fen && r.fen.split(' ')[1] === 'b' ? 1 : 0;
      for (let i = 0; i < cls.length; i++) if (((i + off) % 2 === 0 ? 'w' : 'b') === r.c) out.push({ ply: i, cls: cls[i], san: sans[i], loss: r.loss[i] / 10, clk: r.clk[i], ph: r.ph[i], best: r.best[i] });
      return out;
    }
    function filtered(list) {
      const from = st.from ? Date.parse(st.from) / 1000 : -Infinity, to = st.to ? Date.parse(st.to) / 1000 + 86400 : Infinity;
      return (list || st.recs).filter((r) => (st.tc === 'all' || r.tc === st.tc) && (st.color === 'all' || r.c === st.color) && r.e >= from && r.e < to);
    }
    function agg(rows) {
      const a = { games: rows.length, wins: 0, acc: 0, accN: 0 };
      FGR.CLASSES.forEach((c) => (a[c] = 0));
      a.press = 0;
      for (const r of rows) {
        if (r.res === 'W') a.wins++;
        if (r.acc != null) { a.acc += r.acc; a.accN++; }
        for (const m of myMoves(r)) { if (m.cls) a[m.cls]++; if (['mistake', 'blunder', 'miss'].includes(m.cls) && m.clk >= 0 && m.clk < 60) a.press++; }
      }
      a.accAvg = a.accN ? a.acc / a.accN : null;
      return a;
    }
    const per = (a, c) => (a.games ? (a[c] / a.games).toFixed(2) : '–');
    // ---- account data (public API only), cached per month in IndexedDB ----
    const hist = { games: null, loading: false, player: null, stats: null, err: '' };
    const RESMAP = { win: 'W', agreed: 'D', repetition: 'D', stalemate: 'D', insufficient: 'D', '50move': 'D', timevsinsufficient: 'D' };
    const gameMeta = (g) => {
      const me = g.white.username.toLowerCase() === ukey ? 'w' : 'b';
      const mine = me === 'w' ? g.white : g.black, opp = me === 'w' ? g.black : g.white;
      return { e: g.end_time, tc: g.time_class, rules: g.rules, c: me, res: RESMAP[mine.result] || 'L', how: mine.result === 'win' ? opp.result : mine.result,
        mr: mine.rating, vr: opp.rating, vs: opp.username, op: (g.eco || '').split('/').pop().replace(/-/g, ' ').replace(/\s+\d+\..*$/, '').slice(0, 60),
        id: (g.url || '').split('/').pop(), live: /\/live\//.test(g.url || ''), n: Math.ceil(((g.pgn || '').match(/\d+\.(?!\.)/g) || []).length) };
    };
    async function loadAccount() {
      if (hist.loading) return;
      hist.loading = true; render(true);
      try {
        const [player, stats] = await Promise.all([getJSON(`https://api.chess.com/pub/player/${encodeURIComponent(ukey)}`), getJSON(`https://api.chess.com/pub/player/${encodeURIComponent(ukey)}/stats`).catch(() => null)]);
        hist.player = player; hist.stats = stats; render(true);
        const months = await archiveMonths(ukey);
        const nowKey = months[months.length - 1];
        const out = [];
        for (let i = months.length - 1; i >= 0; i--) {
          const k = `h:${ukey}:${months[i].split('/').slice(-2).join('-')}`;
          let list = months[i] !== nowKey ? await idb.get(k) : null;
          if (!list) { list = (await gamesOfMonth(months[i])).filter((g) => g.end_time).map(gameMeta); await idb.set(k, list); await sleep(80); }
          out.push(...list);
          if (i % 4 === 0) { hist.games = out.slice(); render(true); }
        }
        hist.games = out.sort((a, b) => a.e - b.e);
      } catch (e) { hist.err = e.message; }
      hist.loading = false; render(true);
    }
    const fmtDate = (ts) => new Date(ts * 1000).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
    const gameUrl = (g) => `https://www.chess.com/game/${g.live ? 'live' : 'daily'}/${g.id}`;
    const pct = (a, b) => (b ? Math.round((100 * a) / b) : 0);
    const per100 = (a, b) => (b ? ((100 * a) / b).toFixed(1) : '–');
    const flag = (cc) => (cc && /^[A-Z]{2}$/.test(cc) ? String.fromCodePoint(...[...cc].map((ch) => 0x1f1a5 + ch.charCodeAt(0))) : '');
    const ago = (ts) => { const d = Date.now() / 1000 - ts; return d < 3600 ? Math.max(1, Math.round(d / 60)) + ' min ago' : d < 86400 ? Math.round(d / 3600) + ' h ago' : Math.round(d / 86400) + ' days ago'; };
    const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const GRANS = { week: 'Week', month: 'Month', quarter: 'Quarter', year: 'Year' };
    function periodLabel(k, gran) {
      if (gran === 'month') { const [y, m] = k.split('-'); return `${MONTHS[+m - 1]} ${y}`; }
      if (gran === 'week') { const [y, w] = k.split('-W'); return `Week ${+w}, ${y}`; }
      return k;
    }
    const tbl = (head, list, empty) => `<table>${head ? `<thead><tr>${head.map((h) => `<th>${h}</th>`).join('')}</tr></thead>` : ''}<tbody>${list.join('') || `<tr><td colspan="${head ? head.length : 4}">${empty || 'No data yet — click Scan.'}</td></tr>`}</tbody></table>`;

    function ratingChart(list) {
      const pts = list.filter((g) => g.mr);
      if (pts.length < 2) return '<div class="muted">Not enough games for a rating chart.</div>';
      const W = 440, H = 110, t0 = pts[0].e, t1 = pts[pts.length - 1].e;
      const lo = Math.min(...pts.map((g) => g.mr)), hi = Math.max(...pts.map((g) => g.mr));
      const x = (t) => ((t - t0) / Math.max(1, t1 - t0)) * (W - 40) + 34, y = (r) => H - 14 - ((r - lo) / Math.max(1, hi - lo)) * (H - 26);
      const step = Math.max(1, Math.floor(pts.length / 300));
      const d = pts.filter((_, i) => i % step === 0 || i === pts.length - 1).map((g, i) => `${i ? 'L' : 'M'}${x(g.e).toFixed(1)},${y(g.mr).toFixed(1)}`).join('');
      return `<svg viewBox="0 0 ${W} ${H}" width="100%" style="display:block;background:#1f1e1c;border-radius:6px">
        <text x="4" y="${y(hi) + 4}" fill="#999" font-size="10">${hi}</text><text x="4" y="${y(lo) + 4}" fill="#999" font-size="10">${lo}</text>
        <text x="34" y="${H - 2}" fill="#777" font-size="9">${fmtDate(t0)}</text><text x="${W - 4}" y="${H - 2}" fill="#777" font-size="9" text-anchor="end">${fmtDate(t1)}</text>
        <path d="${d}" fill="none" stroke="#81b64c" stroke-width="1.6"/></svg>`;
    }

    function accountTab() {
      const P = hist.player, ST = hist.stats;
      if (!P && hist.loading) return '<div class="status">Loading the public profile…</div>';
      if (!P) return `<div class="status warn">${esc(hist.err || 'Profile not loaded.')}</div>`;
      const display = (P.url || '').split('/').pop() || P.username;
      const cc = (P.country || '').split('/').pop();
      const head = `<div class="card" style="display:flex;gap:10px;align-items:center">
        ${P.avatar ? `<img src="${esc(P.avatar)}" width="56" height="56" style="border-radius:6px">` : ''}
        <div><div class="t">${P.title ? `<span class="ic" style="background:#7c2929">${esc(P.title)}</span>` : ''}${esc(display)} ${flag(cc)}</div>
        <div class="muted">${P.name ? esc(P.name) + ' · ' : ''}joined ${fmtDate(P.joined)} · last online ${ago(P.last_online)}</div>
        <div class="muted">${P.followers || 0} followers · ${esc(P.status || '')}${P.league ? ' · ' + esc(P.league) + ' league' : ''}${P.is_streamer ? ' · streamer' : ''}${P.verified ? ' · verified' : ''}</div></div></div>`;
      const ratingRows = ST ? Object.entries(ST).filter(([k, v]) => /^chess/.test(k) && v && v.last).map(([k, v]) => {
        const r = v.record || {}; const n = (r.win || 0) + (r.loss || 0) + (r.draw || 0);
        return `<tr><td>${esc(k.replace('chess960_', '960 ').replace('chess_', ''))}</td><td><b>${v.last.rating}</b></td><td>${v.best ? `<a href="${esc(v.best.game)}" target="_blank">${v.best.rating}</a>` : '–'}</td><td>${r.win || 0}/${r.loss || 0}/${r.draw || 0}</td><td>${pct(r.win || 0, n)}%</td></tr>`;
      }) : [];
      const extra = ST ? [ST.tactics && ST.tactics.highest ? `Puzzles best <b>${ST.tactics.highest.rating}</b>` : '', ST.puzzle_rush && ST.puzzle_rush.best ? `Puzzle Rush best <b>${ST.puzzle_rush.best.score}</b>` : '', ST.fide ? `FIDE <b>${ST.fide}</b>` : ''].filter(Boolean).join(' · ') : '';
      const G = hist.games || [];
      const std = G.filter((g) => g.rules === 'chess');
      const tcList = Object.entries(std.reduce((o, g) => ((o[g.tc] = (o[g.tc] || 0) + 1), o), {})).sort((a, b) => b[1] - a[1]);
      const chartTc = st.acctTc && tcList.some(([k]) => k === st.acctTc) ? st.acctTc : tcList.length ? tcList[0][0] : null;
      const W_ = std.filter((g) => g.res === 'W').length, D_ = std.filter((g) => g.res === 'D').length, L_ = std.length - W_ - D_;
      let best = 0, cur = 0, curType = null, run = 0;
      std.forEach((g) => { if (g.res === 'W') { run++; best = Math.max(best, run); } else run = 0; });
      for (let i = std.length - 1; i >= 0; i--) { const r = std[i].res; if (curType == null) curType = r; if (r !== curType) break; cur++; }
      const bestWin = std.filter((g) => g.res === 'W' && g.vr).sort((a, b) => b.vr - a.vr)[0];
      const opps = Object.entries(std.reduce((o, g) => { const x = (o[g.vs] ||= { n: 0, w: 0, d: 0 }); x.n++; if (g.res === 'W') x.w++; if (g.res === 'D') x.d++; return o; }, {})).sort((a, b) => b[1].n - a[1].n).slice(0, 5);
      const opening = (c) => Object.entries(std.filter((g) => g.c === c).reduce((o, g) => { const x = (o[g.op || 'Unknown'] ||= { n: 0, s: 0 }); x.n++; x.s += g.res === 'W' ? 1 : g.res === 'D' ? 0.5 : 0; return o; }, {})).sort((a, b) => b[1].n - a[1].n).slice(0, 5);
      const HOW = { checkmated: 'checkmate', resigned: 'resignation', timeout: 'time', abandoned: 'abandonment', timevsinsufficient: 'time vs. insufficient material', lose: 'other' };
      const how = (res) => Object.entries(std.filter((g) => g.res === res).reduce((o, g) => { const k = HOW[g.how] || g.how; o[k] = (o[k] || 0) + 1; return o; }, {})).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${esc(k)} <b>${v}</b>`).join(' · ');
      const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
      const byDay = days.map((_, i) => std.filter((g) => new Date(g.e * 1000).getDay() === i));
      const maxDay = Math.max(1, ...byDay.map((x) => x.length));
      const firstE = std.length ? std[0].e : 0;
      const months = std.length ? Math.max(1, (std[std.length - 1].e - firstE) / (86400 * 30.44)) : 1;
      return `${head}
        <h4>Ratings</h4>${tbl(['', 'Now', 'Best', 'W/L/D', 'Win%'], ratingRows, 'No rated games.')}
        ${extra ? `<div class="muted" style="margin-top:4px">${extra}</div>` : ''}
        <h4>Game history ${hist.loading ? '<span class="muted">(loading…)</span>' : ''}</h4>
        ${std.length ? `<div class="acc" style="grid-template-columns:repeat(3,1fr)">
          <div><span>Finished games</span><strong>${std.length}</strong><span>${(std.length / months).toFixed(0)} per month</span></div>
          <div><span>W / D / L</span><strong style="font-size:18px">${W_} / ${D_} / ${L_}</strong><span>${pct(W_, std.length)}% won</span></div>
          <div><span>Streak now</span><strong style="font-size:18px">${cur} ${curType === 'W' ? 'wins' : curType === 'L' ? 'losses' : 'draws'}</strong><span>best win streak ${best}</span></div></div>
        <div class="row"><span class="muted">Rating history</span><select data-f="acctTc">${tcList.map(([k, n]) => `<option value="${esc(k)}" ${k === chartTc ? 'selected' : ''}>${esc(k)} · ${n} games</option>`).join('')}</select></div>
        ${chartTc ? ratingChart(std.filter((g) => g.tc === chartTc)) : ''}
        ${bestWin ? `<div style="margin-top:6px">Best win: <a href="${esc(gameUrl(bestWin))}" target="_blank">${esc(bestWin.vs)} (${bestWin.vr})</a> · ${fmtDate(bestWin.e)} · ${esc(bestWin.tc)}</div>` : ''}
        <div class="muted" style="margin-top:4px">Wins by: ${how('W') || '–'}</div><div class="muted">Losses by: ${how('L') || '–'}</div>
        <h4>Most played openings</h4>
        ${tbl(['As White', 'Games', 'Score'], opening('w').map(([k, v]) => `<tr><td>${esc(k)}</td><td>${v.n}</td><td>${pct(v.s, v.n)}%</td></tr>`))}
        ${tbl(['As Black', 'Games', 'Score'], opening('b').map(([k, v]) => `<tr><td>${esc(k)}</td><td>${v.n}</td><td>${pct(v.s, v.n)}%</td></tr>`))}
        <h4>Most frequent opponents</h4>${tbl(['', 'Games', 'W/D/L'], opps.map(([k, v]) => `<tr><td><a href="https://www.chess.com/member/${esc(k)}" target="_blank">${esc(k)}</a></td><td>${v.n}</td><td>${v.w}/${v.d}/${v.n - v.w - v.d}</td></tr>`))}
        <h4>When you play</h4><table><tbody>${byDay.map((x, i) => `<tr><td>${days[i]}</td><td>${x.length}</td><td>${pct(x.filter((g) => g.res === 'W').length, x.length)}% won</td><td class="bar" style="width:45%"><i style="width:${(100 * x.length) / maxDay}%"></i></td></tr>`).join('')}</tbody></table>`
        : `<div class="muted">${hist.loading ? 'Loading games from the public archive…' : 'No finished games found.'}</div>`}`;
    }

    // Brilliant Counter view: brilliants per period, drill-down into a period's games, breakdowns.
    function brilliantsTab(rows) {
      const full = new Set(rows.map((r) => r.uuid));
      const games = rows.map((r) => Object.assign({}, r, { b: myMoves(r).filter((m) => m.cls === 'brilliant').map((m) => [m.ply, m.san]) }))
        .concat(filtered([...st.quick.values()].filter((q) => !full.has(q.uuid) && !st.recs.some((r) => r.uuid === q.uuid))));
      const total = games.reduce((s, g) => s + g.b.length, 0);
      const perP = {};
      games.forEach((g) => { const k = periodKey(g.e, st.gran); const p = (perP[k] ||= { k, games: 0, bril: 0, withB: 0, wins: 0, winsB: 0 }); p.games++; p.bril += g.b.length; if (g.res === 'W') p.wins++; if (g.b.length) { p.withB++; if (g.res === 'W') p.winsB++; } });
      const periods = Object.values(perP).sort((a, b) => b.k.localeCompare(a.k));
      const max = Math.max(1, ...periods.map((p) => p.bril));
      const bestP = periods.reduce((m, p) => (p.bril > (m ? m.bril : -1) ? p : m), null);
      const brilLinks = (g) => g.b.map(([ply, san]) => `<a href="${esc(link(g, ply))}" target="_blank">!! ${esc(san)}</a>`).join(' ');
      const kpis = `<div class="acc" style="grid-template-columns:repeat(4,1fr)">
        <div><span>Brilliants</span><strong>${total}</strong></div><div><span>Games</span><strong>${games.length}</strong></div>
        <div><span>Per 100 games</span><strong>${per100(total, games.length)}</strong></div>
        <div><span>Best ${GRANS[st.gran].toLowerCase()}</span><strong style="font-size:15px">${bestP && bestP.bril ? esc(periodLabel(bestP.k, st.gran)) : '–'}</strong></div></div>`;
      const tabs = `<div class="tabs">${Object.entries(GRANS).map(([g, l]) => `<button data-g="${g}" class="${st.gran === g ? 'on' : ''}">${l}</button>`).join('')}</div>`;
      if (st.period) {
        const inP = games.filter((g) => periodKey(g.e, st.gran) === st.period).sort((a, b) => b.e - a.e);
        const shown = st.onlyB ? inP.filter((g) => g.b.length) : inP;
        const bril = inP.reduce((s, g) => s + g.b.length, 0);
        return `${kpis}${tabs}
          <div class="row"><button class="btn sec" data-a="back">← All ${GRANS[st.gran].toLowerCase()}s</button><b style="font-size:15px">${esc(periodLabel(st.period, st.gran))}</b></div>
          <div class="muted">${inP.length} games · <b>${bril}</b> brilliants · ${per100(bril, inP.length)} per 100 games · ${pct(inP.filter((g) => g.res === 'W').length, inP.length)}% won</div>
          <label class="row"><input type="checkbox" data-f="onlyB" ${st.onlyB ? 'checked' : ''}> Only games with a brilliant</label>
          ${tbl(['Date', 'TC', 'Opponent', 'Res', 'Acc', 'Brilliants', ''], shown.map((g) => `<tr><td>${fmtDate(g.e)}</td><td>${esc(g.tc)}</td><td>${g.c === 'w' ? '○' : '●'} ${esc(g.opp || '?')}${g.vr ? ` <span class="muted">(${g.vr})</span>` : ''}</td><td>${g.res}</td><td>${g.acc == null ? '–' : g.acc.toFixed(0)}</td><td>${brilLinks(g)}</td><td><a href="${esc(link(g, 0))}" target="_blank">Review</a></td></tr>`), 'No games.')}`;
      }
      const tc = {}, col = { w: { g: 0, b: 0 }, b: { g: 0, b: 0 } }, ops = {};
      games.forEach((g) => { (tc[g.tc] ||= { g: 0, b: 0 }); tc[g.tc].g++; tc[g.tc].b += g.b.length; col[g.c].g++; col[g.c].b += g.b.length; if (g.b.length) ops[g.op || 'Unknown'] = (ops[g.op || 'Unknown'] || 0) + g.b.length; });
      const recent = games.filter((g) => g.b.length).sort((a, b) => b.e - a.e).slice(0, 12);
      return `${kpis}${tabs}
        <div class="muted" style="margin-bottom:4px">Click a ${GRANS[st.gran].toLowerCase()} to see all its games.</div>
        ${tbl([GRANS[st.gran], 'Games', '!!', '/100', '<span title="Win rate in all games / in games with a brilliant">Win %</span>', ''], periods.map((p) => `<tr><td><a href="#" data-p="${esc(p.k)}">${esc(periodLabel(p.k, st.gran))}</a></td><td>${p.games}</td><td><b>${p.bril}</b></td><td>${per100(p.bril, p.games)}</td><td>${pct(p.wins, p.games)}${p.withB ? ` / ${pct(p.winsB, p.withB)}` : ''}</td><td class="bar" style="width:28%"><i style="width:${(100 * p.bril) / max}%;background:#26c2a3"></i></td></tr>`))}
        ${total ? `<h4>By time control</h4>${tbl(null, Object.entries(tc).sort((a, b) => b[1].b - a[1].b).map(([k, v]) => `<tr><td>${esc(k)}</td><td>${v.g} games</td><td><b>${v.b}</b> !!</td><td>${per100(v.b, v.g)}/100</td></tr>`))}
        <h4>By colour</h4>${tbl(null, ['w', 'b'].map((c) => `<tr><td>${c === 'w' ? 'White' : 'Black'}</td><td>${col[c].g} games</td><td><b>${col[c].b}</b> !!</td><td>${per100(col[c].b, col[c].g)}/100</td></tr>`))}
        <h4>Openings with most brilliants</h4>${tbl(null, Object.entries(ops).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k, v]) => `<tr><td>${esc(k)}</td><td><b>${v}</b></td></tr>`))}
        <h4>Latest brilliants</h4>${tbl(null, recent.map((g) => `<tr><td>${fmtDate(g.e)}</td><td>vs ${esc(g.opp || '?')}</td><td>${brilLinks(g)}</td></tr>`))}` : ''}`;
    }

    function qualityTab(rows) {
      const total = agg(rows);
      const periods = {};
      rows.forEach((r) => (periods[periodKey(r.e, st.gran)] ||= []).push(r));
      const pagg = Object.keys(periods).sort().reverse().map((k) => [k, agg(periods[k])]);
      const line = (label, a) => `<tr><td>${esc(label)}</td><td>${a.games}</td><td>${a.games ? Math.round((100 * a.wins) / a.games) : '–'}</td><td>${a.accAvg == null ? '–' : a.accAvg.toFixed(1)}</td><td>${per(a, 'brilliant')}</td><td>${per(a, 'great')}</td><td>${per(a, 'inaccuracy')}</td><td>${per(a, 'mistake')}</td><td>${per(a, 'blunder')}</td><td>${per(a, 'miss')}</td></tr>`;
      const head = ['', 'G', 'W%', 'Acc', '!!', '!', '?!', '?', '??', '×'];
      const by = (fn) => { const o = {}; rows.forEach((r) => (o[fn(r)] ||= []).push(r)); return Object.entries(o).map(([k, v]) => [k, agg(v)]); };
      const phase = { o: { n: 0, err: 0, acc: 0, accN: 0 }, m: { n: 0, err: 0, acc: 0, accN: 0 }, e: { n: 0, err: 0, acc: 0, accN: 0 } };
      rows.forEach((r) => {
        myMoves(r).forEach((m) => { const p = phase[m.ph] || phase.m; p.n++; if (['mistake', 'blunder', 'miss'].includes(m.cls)) p.err++; });
        if (r.pacc) [['opening', 'o'], ['middlegame', 'm'], ['endgame', 'e']].forEach(([k, s2]) => { if (r.pacc[k] != null) { phase[s2].acc += r.pacc[k]; phase[s2].accN++; } });
      });
      const allMine = rows.flatMap((r) => myMoves(r).map((m) => Object.assign(m, { r })));
      const worst = allMine.filter((m) => m.cls === 'blunder').sort((a, b) => b.loss - a.loss).slice(0, 12);
      const byAcc = rows.filter((r) => r.acc != null).sort((a, b) => a.acc - b.acc);
      const press = { n: 0, err: 0 }, calm = { n: 0, err: 0 };
      allMine.forEach((m) => { const b = m.clk >= 0 && m.clk < 60 ? press : calm; if (m.clk >= 0) { b.n++; if (['mistake', 'blunder', 'miss'].includes(m.cls)) b.err++; } });
      const mvLink = (m) => `<a href="${esc(link(m.r, m.ply))}" target="_blank">${Math.floor(m.ply / 2) + 1}${m.ply % 2 ? '…' : '.'}${esc(m.san)}</a>`;
      const gLink = (r) => `<a href="${esc(link(r, 0))}" target="_blank">${fmtDate(r.e)} vs ${esc(r.opp)}</a>`;
      return `<div class="acc"><div><span>Reviewed games</span><strong>${total.games}</strong><span>${total.games ? Math.round((100 * total.wins) / total.games) : 0}% won</span></div>
          <div><span>Average accuracy</span><strong>${total.accAvg == null ? '–' : total.accAvg.toFixed(1)}</strong><span>${per(total, 'blunder')} blunders / game</span></div></div>
        <div class="tabs">${Object.entries(GRANS).map(([g, l]) => `<button data-g="${g}" class="${st.gran === g ? 'on' : ''}">${l}</button>`).join('')}</div>
        <div class="muted" style="margin-bottom:4px">Counts are per game (your moves only). Bar = average accuracy.</div>
        ${tbl(head.concat(['']), pagg.map(([k, a]) => line(periodLabel(k, st.gran), a).replace('</tr>', `<td class="bar" style="width:16%"><i style="width:${a.accAvg || 0}%"></i></td></tr>`)))}
        <h4>By time control</h4>${tbl(head, by((r) => r.tc).sort((a, b) => b[1].games - a[1].games).map(([k, a]) => line(k, a)))}
        <h4>By colour</h4>${tbl(head, by((r) => (r.c === 'w' ? 'White' : 'Black')).map(([k, a]) => line(k, a)))}
        <h4>By result</h4>${tbl(head, by((r) => ({ W: 'Won', D: 'Drawn', L: 'Lost' })[r.res]).map(([k, a]) => line(k, a)))}
        <h4>Openings where you blunder most (≥ 3 games)</h4>${tbl(head, by((r) => r.op || 'Unknown').filter(([, a]) => a.games >= 3).sort((a, b) => b[1].blunder / b[1].games - a[1].blunder / a[1].games).slice(0, 10).map(([k, a]) => line(k, a)))}
        <h4>By game phase</h4>${tbl(['', 'Moves', 'Mistakes+', 'per 100 moves', 'Avg acc'], [['Opening', 'o'], ['Middlegame', 'm'], ['Endgame', 'e']].map(([l, s2]) => `<tr><td>${l}</td><td>${phase[s2].n}</td><td>${phase[s2].err}</td><td>${phase[s2].n ? ((100 * phase[s2].err) / phase[s2].n).toFixed(1) : '–'}</td><td>${phase[s2].accN ? (phase[s2].acc / phase[s2].accN).toFixed(1) : '–'}</td></tr>`))}
        <h4>Time pressure (&lt; 1 min on your clock)</h4>${tbl(['', 'Moves', 'Mistakes+', 'per 100 moves'], [['Under 1 min', press], ['1 min or more', calm]].map(([l, b]) => `<tr><td>${l}</td><td>${b.n}</td><td>${b.err}</td><td>${b.n ? ((100 * b.err) / b.n).toFixed(1) : '–'}</td></tr>`))}
        <h4>Worst blunders</h4>${tbl(null, worst.map((m) => `<tr><td>${fmtDate(m.r.e)}</td><td>${mvLink(m)}</td><td>−${m.loss.toFixed(0)}%</td><td>best ${esc(m.best || '?')}</td></tr>`), '–')}
        <h4>Lowest accuracy</h4>${tbl(null, byAcc.slice(0, 6).map((r) => `<tr><td>${gLink(r)}</td><td>${r.res}</td><td>${r.acc.toFixed(1)}</td></tr>`), '–')}
        <h4>Highest accuracy</h4>${tbl(null, byAcc.slice(-6).reverse().map((r) => `<tr><td>${gLink(r)}</td><td>${r.res}</td><td>${r.acc.toFixed(1)}</td></tr>`), '–')}`;
    }

    function render(partial) {
      if (!document.body.contains(root)) return;
      const rows = filtered();
      const scroll = body.scrollTop;
      const tab = st.ptab || 'account';
      if (tab === 'account' && !hist.player && !hist.loading && !hist.err) loadAccount();
      body.innerHTML = `
        <div class="tabs">${[['account', 'Account'], ['brilliants', 'Brilliants'], ['quality', 'Quality'], ['settings', 'Settings']].map(([k, l]) => `<button data-pt="${k}" class="${tab === k ? 'on' : ''}">${l}</button>`).join('')}</div>
        ${tab === 'account' ? accountTab() : `
        <div class="row">
          <button class="btn" data-a="scan" ${st.running ? 'disabled' : ''}>${st.recs.length ? 'Scan new games' : 'Scan all games'}</button>
          <button class="btn sec" data-a="stop" ${st.running ? '' : 'disabled'}>Pause</button>
          <select data-s="batchMode" ${st.running ? 'disabled' : ''}><option value="fast" ${S.batchMode === 'fast' ? 'selected' : ''}>fast · d12</option><option value="full" ${S.batchMode === 'full' ? 'selected' : ''}>full · depth setting</option></select>
          <button class="btn sec" data-a="csv" ${rows.length ? '' : 'disabled'}>CSV</button>
        </div>
        <div class="status">${esc(st.status)}</div>
        ${tab !== 'settings' ? `<div class="row">
          <select data-f="tc">${['all', 'rapid', 'blitz', 'bullet', 'daily'].map((t) => `<option value="${t}" ${st.tc === t ? 'selected' : ''}>${t === 'all' ? 'All time controls' : t}</option>`).join('')}</select>
          <select data-f="color">${[['all', 'Both colours'], ['w', 'White'], ['b', 'Black']].map(([v, l]) => `<option value="${v}" ${st.color === v ? 'selected' : ''}>${l}</option>`).join('')}</select>
          <input data-f="from" type="date" value="${st.from}" title="from"><input data-f="to" type="date" value="${st.to}" title="to">
        </div>` : ''}
        ${tab === 'brilliants' && st.autoStatus ? `<div class="muted" style="margin-bottom:6px">${st.auto ? '⟳ ' : '✓ '}${esc(st.autoStatus)}</div>` : ''}
        ${tab === 'brilliants' ? brilliantsTab(rows) : tab === 'quality' ? qualityTab(rows) : settingsHtml(`<div class="row"><label><input type="checkbox" data-s="autoBril" ${S.autoBril ? 'checked' : ''}> When the panel is open, check my last</label> <input data-s="autoBrilN" type="number" min="1" max="200" value="${S.autoBrilN}" style="width:56px"> <label>games for brilliants (only sacrifices go to the engine)</label></div>
          <div class="row"><button class="btn sec" data-a="reclass" ${st.running ? 'disabled' : ''}>Re-classify with current thresholds (no engine)</button>
          <button class="btn sec" data-a="reset" ${st.running ? 'disabled' : ''}>Forget all results</button></div>`)}`}`;
      if (partial) body.scrollTop = scroll;
    }
    function toCsv() {
      const out = [['date', 'week', 'month', 'quarter', 'year', 'time_class', 'color', 'result', 'opponent', 'opening', 'game_accuracy', 'ply', 'move_no', 'san', 'class', 'win_pct_lost', 'clock_s', 'phase', 'best', 'link']];
      for (const r of filtered()) for (const m of myMoves(r)) {
        out.push([new Date(r.e * 1000).toISOString(), periodKey(r.e, 'week'), periodKey(r.e, 'month'), periodKey(r.e, 'quarter'), periodKey(r.e, 'year'), r.tc, r.c === 'w' ? 'white' : 'black', r.res, r.opp, r.op,
          r.acc == null ? '' : r.acc.toFixed(1), m.ply, Math.floor(m.ply / 2) + 1, m.san, m.cls || '', m.loss.toFixed(1), m.clk < 0 ? '' : m.clk, { o: 'opening', m: 'middlegame', e: 'endgame' }[m.ph], m.best || '', link(r, m.ply)]);
      }
      return out.map((row) => row.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(',')).join('\n');
    }
    root.addEventListener('click', async (e) => {
      const t = e.target.closest('[data-a],[data-g],[data-pt],[data-p]');
      if (!t) return;
      if (t.dataset.pt) { st.ptab = t.dataset.pt; render(); return; }
      if (t.dataset.g) { st.gran = t.dataset.g; st.period = null; render(true); return; }
      if (t.dataset.p !== undefined && !t.dataset.a) { e.preventDefault(); st.period = t.dataset.p; render(); body.scrollTop = 0; return; }
      const a = t.dataset.a;
      if (a === 'scan' && !st.running) scan();
      if (a === 'stop') { st.stop = true; setStatus('Pausing after the current games…'); }
      if (a === 'csv') download(`${user}-classified-moves.csv`, toCsv(), 'text/csv');
      if (a === 'reclass' && !st.running) reclassifyAll();
      if (a === 'back') { st.period = null; render(); return; }
      if (a === 'reset' && !st.running) { await idb.clear(`q:${ukey}:`); st.quick = new Map(); st.autoDone = false; await idb.clear(`b:${ukey}:`); st.recs = []; setStatus('Cleared.'); render(); }
    });
    root.addEventListener('change', (e) => {
      const f = e.target.dataset.f;
      if (f) { st[f] = e.target.type === 'checkbox' ? e.target.checked : e.target.value; render(true); }
    });
    bindSettings(root, async (k) => { if (['autoBril', 'autoBrilN', 'sacMin', 'brilLossCp', 'brilBeforeMax', 'brilAfterMin', 'thresholds'].includes(k)) { st.autoDone = false; st.quick = new Map([...st.quick].filter(([, q]) => q.thr === brilKey())); } if (k === 'batchMode' || k === 'depthPreset') { await loadRecs(); setStatus(`${st.recs.length} games reviewed in mode ${modeKey()}.`); } render(true); });
    await loadRecs();
    st.status = st.recs.length ? `${st.recs.length} games reviewed (${modeKey()}). Scan to add new ones.` : 'Reviews all your finished games locally. Fast mode: depth 12, MultiPV only on your moves.';
    render();
  }
})();
