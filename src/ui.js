// ===== Userscript runtime: storage, network, engine, game-page overlay, profile batch =====
(function () {
  'use strict';
    const BOOK = FGR.loadBook(FGR_BOOK_RAW);
  const VERSION = '1.0.0';
  const log = (...a) => console.log('[fgr]', ...a);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const $ = (sel, root) => (root || document).querySelector(sel);

  // ---------------- settings ----------------
  const DEPTHS = { quick: 12, normal: 16, deep: 20 };
  const SDEF = Object.assign({}, FGR.DEFAULTS, {
    me: '', depthPreset: 'normal', workers: Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 2) - 1)),
    arrows: true, threat: true, evalBar: true, badges: true, jumpBoard: true, onlyMine: false,
    engineUrl: '', batchMode: 'fast', orientation: 'auto',
  });
  const lsGet = (k, d) => { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } };
  const lsSet = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { log('localStorage write failed', e); } };
  const S = Object.assign({}, SDEF, lsGet('fgr:settings', {}));
  const saveSettings = () => lsSet('fgr:settings', S);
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
  class Engine {
    constructor(tr) {
      this.tr = tr; this.mpv = 0; this.listener = null; this.q = Promise.resolve();
      tr.onLine((l) => { if (this.listener) this.listener(l); });
      tr.send('setoption name Hash value 32');
    }
    analyse(fen, d, multipv) {
      const job = () => new Promise((res) => {
        const col = FGR.uciCollector();
        this.listener = (l) => { col.feed(l); if (l.startsWith('bestmove')) { this.listener = null; res(col.result()); } };
        if (this.mpv !== multipv) { this.tr.send('setoption name MultiPV value ' + multipv); this.mpv = multipv; }
        this.tr.send('position fen ' + fen);
        this.tr.send('go depth ' + d);
      });
      return (this.q = this.q.then(job));
    }
    newGame() { this.tr.send('ucinewgame'); }
    stop() { this.tr.close(); }
  }
  let pool = [];
  async function getPool(n) {
    while (pool.length < n) pool.push(new Engine(await createTransport()));
    return pool.slice(0, n);
  }

  // Analyse all positions of a game; `existing` = partial array (resume). multipvAt(i) lets fast mode skip MultiPV.
  async function analysePositions(fens, terminal, d, existing, multipvAt, onPos, shouldStop) {
    const an = existing ? existing.slice() : new Array(fens.length).fill(null);
    const todo = [];
    for (let i = 0; i < fens.length; i++) {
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
        an[i] = { depth: r.depth, lines: r.lines.map((l) => ({ uci: l.uci, cp: l.cp, pv: l.pv.slice(0, 10) })) };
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
  #fgr.wide{width:470px}
  #fgr td,#fgr th{white-space:nowrap}
  #fgr td:first-child{white-space:normal;max-width:150px}
  #fgr th{font-size:11px;font-weight:600;opacity:.7;text-align:right;padding:3px 4px}
  #fgr th:first-child,#fgr td:first-child{text-align:left}
  #fgr td{padding:3px 4px;text-align:right;border-top:1px solid #33312e}
  #fgr h4{margin:12px 0 4px;font-size:12px;opacity:.85}
  #fgr a{color:#8fd3ff}
  #fgr select,#fgr input{background:#1f1e1c;color:#eee;border:1px solid #444;border-radius:5px;padding:4px}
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
  #fgr .bar i{display:block;height:8px;border-radius:4px;background:#81b64c}
  #fgr details{margin-top:8px;font-size:12px}
  #fgr .grid2{display:grid;grid-template-columns:1fr 80px;gap:4px 8px;align-items:center}
  #fgr .warn{color:#f7c045}
  .fgr-badge{display:inline-flex;align-items:center;justify-content:center;width:15px;height:15px;border-radius:50%;color:#fff;font:800 8.5px/1 system-ui,sans-serif;margin:0 3px;vertical-align:middle;flex:none;pointer-events:auto}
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
  function makePanel(title) {
    injectCss();
    const root = document.createElement('div');
    root.id = 'fgr';
    root.innerHTML = `<header><b>${esc(title)}</b><button class="x" data-a="min" title="Minimise">–</button><button class="x" data-a="close" title="Close">✕</button></header><div class="body"></div>`;
    document.body.appendChild(root);
    const pos = lsGet('fgr:pos', null);
    if (pos) { root.style.left = pos.x + 'px'; root.style.top = pos.y + 'px'; root.style.right = 'auto'; }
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
      <div class="row">Depth <select data-s="depthPreset">${Object.entries(DEPTHS).map(([k, v]) => `<option value="${k}" ${S.depthPreset === k ? 'selected' : ''}>${k} (${v})</option>`).join('')}</select>
        Engines in parallel <input data-s="workers" type="number" min="1" max="8" value="${S.workers}" style="width:52px"></div>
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
    if (/^\/(play|puzzles|puzzle|lessons|live)(\/|$)/.test(location.pathname)) return; // never during play / puzzles
    const gm = location.pathname.match(/^\/(analysis\/)?game\/(live|daily)\/(\d+)/);
    const mm = location.pathname.match(/^\/member\/([^/?#]+)\/?$/i);
    const fail = (e) => console.error('[fgr] startup failed', e && e.stack ? e.stack : e);
    if (gm) gamePage(gm[2], gm[3], !!gm[1], gen).catch(fail);
    else if (mm) profilePage(decodeURIComponent(mm[1]), gen).catch(fail);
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
  function pill(text, onRetry) {
    injectCss();
    let el = document.getElementById('fgr-pill');
    if (!text) { if (el) el.remove(); return; }
    if (!el) { el = document.createElement('div'); el.id = 'fgr-pill'; document.body.appendChild(el); }
    el.innerHTML = `<b>★ Free Game Review</b> <span>${esc(text)}</span>${onRetry ? ' <button>Retry now</button>' : ''}<button title="Hide">✕</button>`;
    const [retry, hide] = el.querySelectorAll('button').length === 2 ? el.querySelectorAll('button') : [null, el.querySelector('button')];
    if (retry) retry.onclick = onRetry;
    hide.onclick = () => el.remove();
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
  function currentPly(nodes) {
    if (nodes) {
      for (const [ply, el] of nodes) if (el.classList.contains('selected') || el.querySelector('.selected')) return ply;
    }
    const m = location.search.match(/[?&]move=(\d+)/);
    if (m) return +m[1];
    return nodes ? -1 : null;
  }

  gamePage.attempts = {};
  async function gamePage(kind, id, isAnalysis, myGen) {
    let overlay = null, bar = null;
    const fmtClock = (x) => `${Math.floor(x / 60)}:${String(Math.floor(x % 60)).padStart(2, '0')}`;
    // On /game/ pages stay invisible until the public archive confirms the game is finished.
    let root = isAnalysis ? makePanel('★ Free Game Review') : null;
    let body = root ? root.querySelector('.body') : null;
    if (body) body.innerHTML = '<div class="status">Checking that this game is finished…</div>';
    const st = {
      game: null, plies: null, fens: null, terminal: null, an: null, moves: null, summary: null, headers: {}, clocks: [],
      me: null, running: false, stop: false, done: 0, tab: 'review', cursor: null, boardPly: null, filter: S.onlyMine ? 'mine' : 'all', status: 'Checking that this game is finished…', error: null,
    };
    const key = () => `g:${kind}:${id}:d${depth()}`;
    const setStatus = (s) => { st.status = s; const el = body && body.querySelector('.status'); if (el) el.textContent = s; };

    // ---- 1. Fair-play gate + game data ----
    let g = null;
    try {
      const users = [...new Set([...pageUsernames(), S.me && S.me.toLowerCase()].filter(Boolean))];
      if (!users.length) { st.error = 'Set your chess.com username in Settings (or open a game where the player names are visible).'; }
      else g = await findFinishedGame(id, users, setStatus, 6);
      if (!g && !st.error) st.error = 'This game is not in the public archive of ' + users.join(' / ') + ' (last 6 months). Only finished games can be reviewed — the review stays off.';
      if (g && g.rules !== 'chess') { st.error = 'Only standard chess is supported (this game: ' + g.rules + ').'; g = null; }
      if (g && /\[SetUp "1"\]/.test(g.pgn)) { st.error = 'Games from a custom start position are not supported.'; g = null; }
    } catch (e) { st.error = 'Could not reach api.chess.com: ' + e.message; }
    if (g) {
      const p = FGR.parsePgn(g.pgn);
      if (!p.headers.Result || p.headers.Result === '*') { st.error = 'The PGN has no result — not reviewing.'; g = null; }
      else {
        st.game = g; st.headers = p.headers; st.clocks = p.clocks;
        const b = FGR.buildPlies(Chess, p.sans);
        Object.assign(st, b);
        const me = (S.me || '').toLowerCase();
        st.me = g.white.username.toLowerCase() === me ? 'w' : g.black.username.toLowerCase() === me ? 'b' : null;
        const cached = await idb.get(key());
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
        const attempt = (gamePage.attempts[id] = (gamePage.attempts[id] || 0) + 1);
        const retry = () => { pill(null); Object.keys(monthGames).forEach((k) => delete monthGames[k]); if (alive(myGen)) gamePage(kind, id, isAnalysis, myGen).catch((e) => console.error('[fgr]', e)); };
        if (pageShowsResult()) pill(attempt < 20 ? 'Waiting for chess.com to publish this game in the public archive…' : st.error, retry);
        if (attempt < 20) setTimeout(() => { if (alive(myGen)) retry(); }, attempt < 4 ? 15000 : 45000);
        return;
      }
      pill(null);
      root = makePanel('★ Free Game Review'); body = root.querySelector('.body');
    }
    root.querySelector('[data-a=close]').onclick = () => { st.stop = true; root.remove(); cleanupOverlay(); };
    bindEvents();
    render();
    if (st.game && st.done < st.fens.length) run();
    if (st.game) startTracking();

    function myColor() {
      if (st.me) return st.me;
      return boardFlipped(findBoard()) ? 'b' : 'w';
    }
    function reclassify() {
      st.moves = FGR.classifyGame(Chess, { plies: st.plies }, st.an, thresholds(), BOOK);
      st.summary = FGR.summarize(st.moves, st.an, st.clocks, st.headers.TimeControl);
    }
    async function run() {
      if (st.running) return;
      st.running = true; st.stop = false; render();
      const t0 = Date.now(); let lastSave = 0; let n0 = st.done;
      try {
        setStatus('Starting engine…');
        await analysePositions(st.fens, st.terminal, depth(), st.an, null, (i, an) => {
          st.an = an; st.done = an.filter(Boolean).length;
          const per = (Date.now() - t0) / Math.max(1, st.done - n0);
          setStatus(`Analysing ${st.done}/${st.fens.length} positions · depth ${depth()} · ~${Math.ceil((per * (st.fens.length - st.done)) / 1000)} s left`);
          if (Date.now() - lastSave > 1500) { lastSave = Date.now(); reclassify(); idb.set(key(), { an, ts: Date.now() }); render(true); }
        }, () => st.stop);
        reclassify();
        await idb.set(key(), { an: st.an, ts: Date.now() });
        setStatus(st.done === st.fens.length ? `Done · depth ${depth()} · ${engineSource}` : 'Paused.');
      } catch (e) { console.error('[fgr]', e); setStatus('Error: ' + e.message); }
      st.running = false; render();
    }

    // ---- navigation ----
    function nav(ply) {
      st.cursor = ply; render(true);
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
          ${st.done < st.fens.length ? `<button class="btn" data-a="run" ${st.running ? 'disabled' : ''}>${st.done ? 'Continue' : 'Analyse'}</button>
          <button class="btn sec" data-a="pause" ${st.running ? '' : 'disabled'}>Pause</button>` : ''}
          <select data-s="depthPreset" title="Engine depth">${Object.entries(DEPTHS).map(([k, v]) => `<option value="${k}" ${S.depthPreset === k ? 'selected' : ''}>${k} · d${v}</option>`).join('')}</select>
          <span style="flex:1"></span>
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
      if (ply == null || ply < 0 || !st.moves[ply]) return `<div class="card muted">Select a move on the board (or a key moment) to see its review.</div>`;
      const m = st.moves[ply];
      if (!m.cls) return `<div class="card muted">${m.moveNo}${m.color === 'w' ? '.' : '…'} ${esc(m.san)} — not analysed yet.</div>`;
      const meta = FGR.META[m.cls];
      const wpov = (cp) => FGR.fmtCp(m.color === 'w' ? cp : -cp);
      const alts = m.alts.map((a) => `<tr><td class="pv">${esc(a.san)}${a.uci === m.uci ? ' <span class="muted">(played)</span>' : ''}</td><td>${wpov(a.cp)}</td><td class="pv" style="text-align:left">${esc(a.pv.slice(1, 6).join(' '))}</td></tr>`).join('');
      const bad = ['inaccuracy', 'mistake', 'miss', 'blunder'].includes(m.cls);
      return `<div class="card">
        <div class="t">${icon(m.cls)}<span style="color:${meta.c}">${m.moveNo}${m.color === 'w' ? '.' : '…'} ${esc(m.san)} is ${VERDICT[m.cls]}</span></div>
        <div style="margin:4px 0">${esc(m.reason)}</div>
        <div class="muted">Eval ${wpov(m.bestCp)} → ${wpov(m.afterCp)} · Win% ${m.winBest.toFixed(0)} → ${m.winAfter.toFixed(0)}${m.loss > 0.05 ? ` (−${m.loss.toFixed(1)})` : ''} · depth ${m.depth || '?'}
          ${m.clock != null ? ` · clock ${fmtClock(m.clock)}${m.spent != null ? `, spent ${m.spent.toFixed(1)}s` : ''}` : ''}${m.timeFlag ? ` <b class="warn">${m.timeFlag === 'fast' ? 'fast move' : 'time trouble'}</b>` : ''}</div>
        ${!m.isTop && m.bestSan ? `<div style="margin-top:4px">${bad ? 'Best was' : 'Engine prefers'} <b>${esc(m.bestSan)}</b> <span class="pv muted">${esc(m.bestPv.join(' '))}</span></div>` : ''}
        ${m.reply && !m.isTop && bad ? `<div class="muted">Opponent's best reply now: <span class="pv">${esc(m.reply.san)}</span></div>` : ''}
        <table style="margin-top:4px"><tbody>${alts}</tbody></table>
        ${ply !== st.boardPly ? `<div style="margin-top:4px"><a href="#" data-goto="${ply}">Show this move on the board ↗</a></div>` : ''}
      </div>`;
    }
    function movesTab(ply) {
      let h = '<div class="mv">';
      for (let i = 0; i < st.moves.length; i += 2) {
        const w = st.moves[i], b = st.moves[i + 1];
        const cell = (m) => (m ? `<span data-ply="${m.ply}" class="${m.ply === ply ? 'cur' : ''}" title="${esc(m.reason || '')}">${icon(m.cls)}${esc(m.san)}</span>` : '<span></span>');
        h += `<span class="muted">${w.moveNo}.</span>${cell(w)}${cell(b)}`;
      }
      return h + '</div>';
    }
    function graphSvg(ply) {
      const n = st.fens.length, Wd = 366, H = 90;
      const pts = st.an.map((a, k) => { const e = FGR.evalOf(a); if (e == null) return null; const wp = k % 2 === 0 ? FGR.winPct(e) : 100 - FGR.winPct(e); return [(k / Math.max(1, n - 1)) * Wd, H - (wp / 100) * H]; });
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
    function paintBadges() {
      const nodes = moveNodes();
      if (!nodes || !st.moves) return;
      for (const [ply, el] of nodes) {
        const m = st.moves[ply];
        let b = el.querySelector(':scope > .fgr-badge');
        if (!S.badges || !m || !m.cls) { if (b) b.remove(); continue; }
        const meta = FGR.META[m.cls];
        if (!b) { b = document.createElement('span'); b.className = 'fgr-badge'; el.appendChild(b); }
        if (b.dataset.c !== m.cls) { b.dataset.c = m.cls; b.style.background = meta.c; b.textContent = meta.sym; b.title = `${meta.label} — ${m.reason}`; }
      }
    }

    // ---- board overlay: arrows, classification icon, eval bar ----
    function cleanupOverlay() { if (overlay) overlay.remove(); if (bar) bar.remove(); overlay = bar = null; }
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
        const e = FGR.evalOf(st.an[k]);
        const wcp = e == null ? null : k % 2 === 0 ? e : -e;
        const wp = wcp == null ? 50 : FGR.winPct(wcp);
        const i = bar.querySelector('i'), b = bar.querySelector('b');
        // The white block always measures White's Win% and grows from White's side of the board.
        i.style.height = wp + '%';
        if (flipped) { i.style.top = '0'; i.style.bottom = 'auto'; } else { i.style.top = 'auto'; i.style.bottom = '0'; }
        b.textContent = wcp == null ? '' : FGR.fmtCp(wcp).replace('+', '');
        // label sits at the leading side's end of the bar (like chess.com), dark text on white, light on dark
        const whiteEnd = wcp == null || wcp >= 0;
        const atBottom = whiteEnd !== flipped;
        b.style.top = atBottom ? 'auto' : '4px'; b.style.bottom = atBottom ? '4px' : 'auto';
        b.style.color = whiteEnd ? '#403d39' : '#f0f0f0';
      } else if (bar) { bar.remove(); bar = null; }
      // svg
      if (!overlay) { overlay = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); overlay.id = 'fgr-overlay'; overlay.setAttribute('viewBox', '0 0 800 800'); document.body.appendChild(overlay); }
      Object.assign(overlay.style, { left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px' });
      const m = ply != null && ply >= 0 ? st.moves[ply] : null;
      let svg = '';
      if (m && m.cls) {
        const meta = FGR.META[m.cls];
        if (S.arrows && m.bestUci && !m.isTop && m.cls !== 'book') svg += arrow(m.bestUci.slice(0, 2), m.bestUci.slice(2, 4), flipped, '#81b64c');
        if (S.threat && m.reply && ['inaccuracy', 'mistake', 'miss', 'blunder'].includes(m.cls)) svg += arrow(m.reply.uci.slice(0, 2), m.reply.uci.slice(2, 4), flipped, '#fa412d', true);
        const [x, y] = sqXY(m.uci.slice(2, 4), flipped);
        svg += `<circle cx="${x + 34}" cy="${y - 34}" r="19" fill="${meta.c}" stroke="#fff" stroke-width="3"/><text x="${x + 34}" y="${y - 27}" text-anchor="middle" font-size="${meta.sym.length > 1 ? 17 : 21}" font-weight="800" font-family="system-ui,sans-serif" fill="#fff">${esc(meta.sym)}</text>`;
      }
      overlay.innerHTML = svg;
    }

    function startTracking() {
      const iv = setInterval(() => tick(), 350);
      const tick = () => {
        if (!document.body.contains(root) || !alive(myGen)) { cleanupOverlay(); clearInterval(iv); st.stop = true; return; }
        const ply = currentPly(moveNodes());
        if (ply !== st.boardPly) { st.boardPly = ply; if (st.cursor === ply) st.cursor = null; if (st.cursor == null || !S.jumpBoard) st.cursor = null; render(true); }
        else { paintBadges(); paintOverlay(); }
      };
      window.addEventListener('resize', () => paintOverlay());
      window.addEventListener('scroll', () => paintOverlay(), true);
    }

    function bindEvents() {
    root.addEventListener('click', async (e) => {
      const t = e.target.closest('[data-a],[data-t],[data-ply],[data-goto]');
      if (!t) return;
      if (t.dataset.t) { st.tab = t.dataset.t; render(); return; }
      if (t.dataset.goto != null) { e.preventDefault(); S.jumpBoard = true; nav(+t.dataset.goto); return; }
      if (t.dataset.ply != null) { e.preventDefault(); nav(+t.dataset.ply); return; }
      const a = t.dataset.a;
      if (a === 'run') run();
      if (a === 'pause') { st.stop = true; setStatus('Pausing…'); }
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
    const st = { running: false, stop: false, status: '', gran: 'month', tc: 'all', color: 'all', from: '', to: '', recs: [], view: 'periods' };
    root.querySelector('[data-a=close]').onclick = () => { st.stop = true; root.remove(); };
    const setStatus = (s) => { st.status = s; const el = body.querySelector('.status'); if (el) el.textContent = s; log(s); };
    const recKey = (uuid) => `b:${ukey}:${uuid}`;
    const modeKey = () => `${S.batchMode}:${S.batchMode === 'fast' ? 12 : depth()}`;

    async function loadRecs() { st.recs = (await idb.all(`b:${ukey}:`)).filter((r) => r && r.mode === modeKey()); }

    const resultOf = (g, me) => {
      const r = (me === 'w' ? g.white : g.black).result;
      return r === 'win' ? 'W' : ['agreed', 'repetition', 'stalemate', 'insufficient', '50move', 'timevsinsufficient'].includes(r) ? 'D' : 'L';
    };
    function compact(g, me, p, moves, sum, an) {
      return {
        uuid: g.uuid, id: (g.url || '').split('/').pop(), live: /\/live\//.test(g.url || ''), e: g.end_time, tc: g.time_class, c: me, res: resultOf(g, me),
        op: (g.eco || '').split('/').pop().replace(/-/g, ' ').replace(/\s+\d+\..*$/, '').slice(0, 60), opp: (me === 'w' ? g.black : g.white).username,
        acc: sum.acc[me], oacc: sum.acc[me === 'w' ? 'b' : 'w'], pacc: sum.phaseAcc[me], mode: modeKey(), thr: thrKey(),
        cls: FGR.encodeClasses(moves), san: moves.map((m) => m.san).join(' '), loss: moves.map((m) => Math.round((m.loss || 0) * 10)),
        clk: moves.map((m) => (m.clock == null ? -1 : Math.round(m.clock))), ph: moves.map((m) => (m.phase || 'm')[0]).join(''),
        best: moves.map((m) => (m.color === me && ['inaccuracy', 'mistake', 'miss', 'blunder', 'brilliant'].includes(m.cls) ? m.bestSan || '' : '')),
        an: an.map((a) => (!a ? null : a.terminal ? { terminal: a.terminal } : { depth: a.depth, lines: a.lines.map((l) => ({ uci: l.uci, cp: l.cp, pv: l.pv.slice(0, 4) })) })),
        tch: p.headers.TimeControl || '',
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
          games = games.concat((await gamesOfMonth(months[i])).filter((g) => g.rules === 'chess' && g.pgn && !/\[SetUp "1"\]/.test(g.pgn) && !/\[Result "\*"\]/.test(g.pgn)));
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
              const b = FGR.buildPlies(Chess, p.sans);
              eng.newGame();
              const an = new Array(b.fens.length).fill(null);
              for (let i = 0; i < b.fens.length && !st.stop; i++) {
                if (i === b.fens.length - 1 && b.terminal) { an[i] = { terminal: b.terminal }; continue; }
                const mover = i % 2 === 0 ? 'w' : 'b';
                const r = await eng.analyse(b.fens[i], d, S.batchMode === 'fast' && mover !== me ? 1 : 3);
                an[i] = { depth: r.depth, lines: r.lines.map((l) => ({ uci: l.uci, cp: l.cp, pv: l.pv.slice(0, 6) })) };
              }
              if (st.stop) break;
              const moves = FGR.classifyGame(Chess, { plies: b.plies }, an, thr, BOOK);
              const sum = FGR.summarize(moves, an, p.clocks, p.headers.TimeControl);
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
        const b = FGR.buildPlies(Chess, rec.san.split(' '));
        const moves = FGR.classifyGame(Chess, { plies: b.plies }, rec.an, thr, BOOK);
        moves.forEach((m, i) => (m.clock = rec.clk[i] < 0 ? null : rec.clk[i]));
        const sum = FGR.summarize(moves, rec.an, rec.clk.map((x) => (x < 0 ? null : x)), rec.tch);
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
      for (let i = 0; i < cls.length; i++) if ((i % 2 === 0 ? 'w' : 'b') === r.c) out.push({ ply: i, cls: cls[i], san: sans[i], loss: r.loss[i] / 10, clk: r.clk[i], ph: r.ph[i], best: r.best[i] });
      return out;
    }
    function filtered() {
      const from = st.from ? Date.parse(st.from) / 1000 : -Infinity, to = st.to ? Date.parse(st.to) / 1000 + 86400 : Infinity;
      return st.recs.filter((r) => (st.tc === 'all' || r.tc === st.tc) && (st.color === 'all' || r.c === st.color) && r.e >= from && r.e < to);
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
    function render(partial) {
      if (!document.body.contains(root)) return;
      const rows = filtered();
      const scroll = body.scrollTop;
      const total = agg(rows);
      const periods = {};
      rows.forEach((r) => (periods[periodKey(r.e, st.gran)] ||= []).push(r));
      const pk = Object.keys(periods).sort().reverse();
      const pagg = pk.map((k) => [k, agg(periods[k])]);
      const maxAcc = 100;
      const table = (head, list) => `<table><thead><tr>${head.map((h) => `<th>${h}</th>`).join('')}</tr></thead><tbody>${list.join('') || `<tr><td colspan="${head.length}">No data yet — click Scan.</td></tr>`}</tbody></table>`;
      const line = (label, a) => `<tr><td>${esc(label)}</td><td>${a.games}</td><td>${a.games ? Math.round((100 * a.wins) / a.games) : '–'}</td><td>${a.accAvg == null ? '–' : a.accAvg.toFixed(1)}</td><td>${per(a, 'brilliant')}</td><td>${per(a, 'great')}</td><td>${per(a, 'inaccuracy')}</td><td>${per(a, 'mistake')}</td><td>${per(a, 'blunder')}</td><td>${per(a, 'miss')}</td></tr>`;
      const head = ['', 'G', 'W%', 'Acc', '!!', '!', '?!', '?', '??', '×'];
      const by = (fn) => { const o = {}; rows.forEach((r) => (o[fn(r)] ||= []).push(r)); return Object.entries(o).map(([k, v]) => [k, agg(v)]); };
      // phase breakdown
      const phase = { o: { n: 0, err: 0, acc: 0, accN: 0 }, m: { n: 0, err: 0, acc: 0, accN: 0 }, e: { n: 0, err: 0, acc: 0, accN: 0 } };
      rows.forEach((r) => {
        myMoves(r).forEach((m) => { const p = phase[m.ph] || phase.m; p.n++; if (['mistake', 'blunder', 'miss'].includes(m.cls)) p.err++; });
        if (r.pacc) [['opening', 'o'], ['middlegame', 'm'], ['endgame', 'e']].forEach(([k, s]) => { if (r.pacc[k] != null) { phase[s].acc += r.pacc[k]; phase[s].accN++; } });
      });
      const allMine = rows.flatMap((r) => myMoves(r).map((m) => Object.assign(m, { r })));
      const worst = allMine.filter((m) => m.cls === 'blunder').sort((a, b) => b.loss - a.loss).slice(0, 12);
      const brils = allMine.filter((m) => m.cls === 'brilliant').sort((a, b) => b.r.e - a.r.e).slice(0, 12);
      const byAcc = rows.filter((r) => r.acc != null).sort((a, b) => a.acc - b.acc);
      const press = { n: 0, err: 0 }, calm = { n: 0, err: 0 };
      allMine.forEach((m) => { const b = m.clk >= 0 && m.clk < 60 ? press : calm; if (m.clk >= 0) { b.n++; if (['mistake', 'blunder', 'miss'].includes(m.cls)) b.err++; } });
      const mvLink = (m) => `<a href="${esc(link(m.r, m.ply))}" target="_blank">${Math.floor(m.ply / 2) + 1}${m.ply % 2 ? '…' : '.'}${esc(m.san)}</a>`;
      const gLink = (r) => `<a href="${esc(link(r, 0))}" target="_blank">${new Date(r.e * 1000).toLocaleDateString()} vs ${esc(r.opp)}</a>`;
      body.innerHTML = `
        <div class="row">
          <button class="btn" data-a="scan" ${st.running ? 'disabled' : ''}>${st.recs.length ? 'Scan new games' : 'Scan all games'}</button>
          <button class="btn sec" data-a="stop" ${st.running ? '' : 'disabled'}>Pause</button>
          <select data-s="batchMode" ${st.running ? 'disabled' : ''}><option value="fast" ${S.batchMode === 'fast' ? 'selected' : ''}>fast (d12, my MultiPV)</option><option value="full" ${S.batchMode === 'full' ? 'selected' : ''}>full (depth setting)</option></select>
          <button class="btn sec" data-a="csv" ${rows.length ? '' : 'disabled'}>CSV</button>
        </div>
        <div class="status">${esc(st.status)}</div>
        <div class="row">
          <select data-f="tc">${['all', 'rapid', 'blitz', 'bullet', 'daily'].map((t) => `<option value="${t}" ${st.tc === t ? 'selected' : ''}>${t === 'all' ? 'All time controls' : t}</option>`).join('')}</select>
          <select data-f="color">${[['all', 'Both colours'], ['w', 'White'], ['b', 'Black']].map(([v, l]) => `<option value="${v}" ${st.color === v ? 'selected' : ''}>${l}</option>`).join('')}</select>
          <input data-f="from" type="date" value="${st.from}" title="from"><input data-f="to" type="date" value="${st.to}" title="to">
        </div>
        <div class="acc"><div><span>Games</span><strong>${total.games}</strong><span>${total.games ? Math.round((100 * total.wins) / total.games) : 0}% won</span></div>
          <div><span>Average accuracy</span><strong>${total.accAvg == null ? '–' : total.accAvg.toFixed(1)}</strong><span>${per(total, 'blunder')} blunders / game</span></div></div>
        <div class="tabs">${['week', 'month', 'quarter', 'year'].map((g) => `<button data-g="${g}" class="${st.gran === g ? 'on' : ''}">${g[0].toUpperCase() + g.slice(1)}</button>`).join('')}</div>
        <div class="muted" style="margin-bottom:4px">Counts are per game (my moves only). Bar = average accuracy.</div>
        ${table(head.concat(['']), pagg.map(([k, a]) => line(k, a).replace('</tr>', `<td class="bar" style="width:18%"><i style="width:${a.accAvg ? (100 * a.accAvg) / maxAcc : 0}%"></i></td></tr>`)))}
        <h4>By time control</h4>${table(head, by((r) => r.tc).sort((a, b) => b[1].games - a[1].games).map(([k, a]) => line(k, a)))}
        <h4>By colour</h4>${table(head, by((r) => (r.c === 'w' ? 'White' : 'Black')).map(([k, a]) => line(k, a)))}
        <h4>By result</h4>${table(head, by((r) => ({ W: 'Won', D: 'Drawn', L: 'Lost' })[r.res]).map(([k, a]) => line(k, a)))}
        <h4>Openings where you blunder most (≥ 3 games)</h4>${table(head, by((r) => r.op || 'Unknown').filter(([, a]) => a.games >= 3).sort((a, b) => b[1].blunder / b[1].games - a[1].blunder / a[1].games).slice(0, 10).map(([k, a]) => line(k, a)))}
        <h4>By game phase</h4>${table(['', 'Moves', 'Mistakes+', 'per 100 moves', 'Avg acc'], [['Opening', 'o'], ['Middlegame', 'm'], ['Endgame', 'e']].map(([l, s]) => `<tr><td>${l}</td><td>${phase[s].n}</td><td>${phase[s].err}</td><td>${phase[s].n ? ((100 * phase[s].err) / phase[s].n).toFixed(1) : '–'}</td><td>${phase[s].accN ? (phase[s].acc / phase[s].accN).toFixed(1) : '–'}</td></tr>`))}
        <h4>Time pressure (&lt; 1 min on your clock)</h4>${table(['', 'Moves', 'Mistakes+', 'per 100 moves'], [['Under 1 min', press], ['1 min or more', calm]].map(([l, b]) => `<tr><td>${l}</td><td>${b.n}</td><td>${b.err}</td><td>${b.n ? ((100 * b.err) / b.n).toFixed(1) : '–'}</td></tr>`))}
        <h4>Worst blunders</h4><table><tbody>${worst.map((m) => `<tr><td>${new Date(m.r.e * 1000).toLocaleDateString()}</td><td>${mvLink(m)}</td><td>−${m.loss.toFixed(0)}%</td><td>best ${esc(m.best || '?')}</td></tr>`).join('') || '<tr><td>–</td></tr>'}</tbody></table>
        <h4>Latest brilliants</h4><table><tbody>${brils.map((m) => `<tr><td>${new Date(m.r.e * 1000).toLocaleDateString()}</td><td>${esc(m.r.tc)}</td><td>${mvLink(m)}</td><td>${m.r.res}</td></tr>`).join('') || '<tr><td>–</td></tr>'}</tbody></table>
        <h4>Lowest accuracy</h4><table><tbody>${byAcc.slice(0, 6).map((r) => `<tr><td>${gLink(r)}</td><td>${r.res}</td><td>${r.acc.toFixed(1)}</td></tr>`).join('') || '<tr><td>–</td></tr>'}</tbody></table>
        <h4>Highest accuracy</h4><table><tbody>${byAcc.slice(-6).reverse().map((r) => `<tr><td>${gLink(r)}</td><td>${r.res}</td><td>${r.acc.toFixed(1)}</td></tr>`).join('') || '<tr><td>–</td></tr>'}</tbody></table>
        ${settingsHtml(`<div class="row"><button class="btn sec" data-a="reclass" ${st.running ? 'disabled' : ''}>Re-classify with current thresholds (no engine)</button>
          <button class="btn sec" data-a="reset" ${st.running ? 'disabled' : ''}>Forget all results</button></div>`)}`;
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
      const t = e.target.closest('[data-a],[data-g]');
      if (!t) return;
      if (t.dataset.g) { st.gran = t.dataset.g; render(true); return; }
      const a = t.dataset.a;
      if (a === 'scan' && !st.running) scan();
      if (a === 'stop') { st.stop = true; setStatus('Pausing after the current games…'); }
      if (a === 'csv') download(`${user}-classified-moves.csv`, toCsv(), 'text/csv');
      if (a === 'reclass' && !st.running) reclassifyAll();
      if (a === 'reset' && !st.running) { await idb.clear(`b:${ukey}:`); st.recs = []; setStatus('Cleared.'); render(); }
    });
    root.addEventListener('change', (e) => {
      const f = e.target.dataset.f;
      if (f) { st[f] = e.target.value; render(true); }
    });
    bindSettings(root, async (k) => { if (k === 'batchMode' || k === 'depthPreset') { await loadRecs(); setStatus(`${st.recs.length} games reviewed in mode ${modeKey()}.`); } render(true); });
    await loadRecs();
    st.status = st.recs.length ? `${st.recs.length} games reviewed (${modeKey()}). Scan to add new ones.` : 'Reviews all your finished games locally. Fast mode: depth 12, MultiPV only on your moves.';
    render();
  }
})();
