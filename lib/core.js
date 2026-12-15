// ===== Free Game Review core: pure classifier (no DOM, no engine). Shared by the userscript and the Node tests. =====
// Needs a chess.js 0.10.x compatible `Chess` constructor passed in.
const FGR = (() => {
  const VAL = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 100 };
  const PIECE = { p: 'pawn', n: 'knight', b: 'bishop', r: 'rook', q: 'queen', k: 'king' };
  const CLASSES = ['brilliant', 'great', 'best', 'excellent', 'good', 'book', 'inaccuracy', 'mistake', 'miss', 'blunder'];
  const META = {
    brilliant: { c: '#26c2a3', sym: '!!', label: 'Brilliant', nag: 3 },
    great: { c: '#5c8bb0', sym: '!', label: 'Great', nag: 1 },
    best: { c: '#81b64c', sym: '★', label: 'Best' },
    excellent: { c: '#96bc4b', sym: '👍', label: 'Excellent' },
    good: { c: '#96af8b', sym: '✓', label: 'Good' },
    book: { c: '#a88865', sym: '📖', label: 'Book' },
    inaccuracy: { c: '#f7c045', sym: '?!', label: 'Inaccuracy', nag: 6 },
    mistake: { c: '#e58f2a', sym: '?', label: 'Mistake', nag: 2 },
    miss: { c: '#ff7769', sym: '×', label: 'Miss', nag: 2 },
    blunder: { c: '#fa412d', sym: '??', label: 'Blunder', nag: 4 },
  };
  const CODE = { brilliant: 'B', great: 'G', best: 'S', excellent: 'E', good: 'O', book: 'K', inaccuracy: 'I', mistake: 'M', miss: 'X', blunder: 'U' };
  const DECODE = Object.fromEntries(Object.entries(CODE).map(([k, v]) => [v, k]));

  const DEFAULTS = {
    excellent: 2, good: 5, inaccuracy: 10, mistake: 20, // Win% lost; above `mistake` = blunder
    greatGap: 10, // Win% gap between best and 2nd-best line for "only good move"
    missGain: 10, // Win% the best move would have kept after an opponent mistake
    sacMin: 1, brilLossCp: 40, brilBeforeMax: 800, brilAfterMin: -100, mateCp: 9000, // calibrated brilliant rule
    timeTrouble: 30, fastMove: 2, // seconds
  };

  // ---------- evaluation helpers ----------
  const winPct = (cp) => (cp >= 9000 ? 100 : cp <= -9000 ? 0 : 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * cp)) - 1));
  const moveAcc = (loss) => (loss <= 0 ? 100 : Math.max(0, Math.min(100, 103.1668 * Math.exp(-0.04354 * loss) - 3.1669)));
  const band = (w) => (w < 20 ? 0 : w < 40 ? 1 : w < 60 ? 2 : w < 80 ? 3 : 4);
  const fmtCp = (cp) => {
    if (cp == null) return '–';
    if (cp >= 10000 || cp <= -10000) return '#';
    if (cp >= 9000) return 'M' + (10000 - cp);
    if (cp <= -9000) return '-M' + (10000 + cp);
    return (cp > 0 ? '+' : '') + (cp / 100).toFixed(2);
  };
  // Score of a position for the side to move. an = {lines:[{cp}]} | {terminal:'mate'|'draw'}
  const evalOf = (an) => (!an ? null : an.terminal === 'mate' ? -10000 : an.terminal === 'draw' ? 0 : an.lines && an.lines.length ? an.lines[0].cp : null);

  // ---------- UCI output collector (engine-agnostic) ----------
  function uciCollector() {
    const byPv = {};
    return {
      feed(line) {
        if (!line.startsWith('info ') || line.includes(' bound ') || line.includes('lowerbound') || line.includes('upperbound')) return;
        const d = line.match(/ depth (\d+)/), s = line.match(/ score (cp|mate) (-?\d+)/), pv = line.match(/ pv (.+)$/);
        if (!d || !s || !pv) return;
        const k = +(line.match(/ multipv (\d+)/) || [0, 1])[1];
        const n = +s[2];
        const cp = s[1] === 'cp' ? n : n > 0 ? 10000 - n : -10000 - n;
        byPv[k] = { depth: +d[1], cp, mate: s[1] === 'mate' ? n : null, uci: pv[1].split(' ')[0], pv: pv[1].trim().split(' ') };
      },
      result() {
        const lines = Object.keys(byPv).map(Number).sort((a, b) => a - b).map((k) => byPv[k]);
        const top = lines.length ? lines[0].depth : 0;
        return { depth: top, lines: lines.filter((l, i) => i === 0 || l.depth >= top - 1) };
      },
    };
  }

  // ---------- PGN ----------
  function parsePgn(pgn) {
    const headers = {};
    pgn.replace(/^\s*\[(\w+)\s+"((?:[^"\\]|\\.)*)"\]\s*$/gm, (_, k, v) => { headers[k] = v; return ''; });
    let body = pgn.replace(/^\s*\[.*\]\s*$/gm, ' ');
    const sans = [], clocks = [];
    // drop variations
    let prev;
    do { prev = body; body = body.replace(/\([^()]*\)/g, ' '); } while (body !== prev);
    const re = /\{([^}]*)\}|(\d+\.(?:\.\.)?)|(1-0|0-1|1\/2-1\/2|\*)|(\$\d+)|([^\s{}]+)/g;
    let m;
    while ((m = re.exec(body))) {
      if (m[1] !== undefined) {
        const c = m[1].match(/\[%clk\s+(\d+):(\d+):(\d+(?:\.\d+)?)\]/);
        if (c && sans.length) clocks[sans.length - 1] = +c[1] * 3600 + +c[2] * 60 + +c[3];
      } else if (m[5]) {
        const t = m[5].replace(/[?!]+$/, '');
        if (t && !/^\d+\.+$/.test(t)) sans.push(t);
      }
    }
    for (let i = 0; i < sans.length; i++) if (clocks[i] === undefined) clocks[i] = null;
    return { headers, sans, clocks };
  }

  // ---------- board helpers (from v2, unchanged semantics) ----------
  const sqName = (i) => 'abcdefgh'[i % 8] + (8 - Math.floor(i / 8));
  const sqIdx = (s) => (8 - +s[1]) * 8 + 'abcdefgh'.indexOf(s[0]);
  function grid(chess) {
    const g = new Array(64).fill(null);
    chess.board().forEach((row, r) => row.forEach((p, c) => { if (p) g[r * 8 + c] = { t: p.type, c: p.color }; }));
    return g;
  }
  function attackers(g, t, color) {
    const out = [];
    const tr = Math.floor(t / 8), tc = t % 8;
    const at = (r, c) => (r >= 0 && r < 8 && c >= 0 && c < 8 ? g[r * 8 + c] : undefined);
    const pr = color === 'w' ? tr + 1 : tr - 1;
    for (const dc of [-1, 1]) { const p = at(pr, tc + dc); if (p && p.c === color && p.t === 'p') out.push(pr * 8 + tc + dc); }
    for (const [dr, dc] of [[1, 2], [2, 1], [-1, 2], [-2, 1], [1, -2], [2, -1], [-1, -2], [-2, -1]]) {
      const p = at(tr + dr, tc + dc); if (p && p.c === color && p.t === 'n') out.push((tr + dr) * 8 + tc + dc);
    }
    for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) {
      if (!dr && !dc) continue;
      const p = at(tr + dr, tc + dc); if (p && p.c === color && p.t === 'k') out.push((tr + dr) * 8 + tc + dc);
      const diag = dr && dc;
      for (let k = 1; k < 8; k++) {
        const r = tr + dr * k, c = tc + dc * k, q = at(r, c);
        if (q === undefined) break;
        if (q) { if (q.c === color && (q.t === 'q' || (diag ? q.t === 'b' : q.t === 'r'))) out.push(r * 8 + c); break; }
      }
    }
    return out;
  }
  // Static exchange: material `side` (the side to move in `chess`) wins by capturing on t (>= 0). First capture must be legal.
  // Memo for pure, repeated work (SAN conversion, exchange evaluation): live games reclassify the same moves often.
  const MEMO = new Map();
  function memo(k, f) { if (MEMO.has(k)) return MEMO.get(k); if (MEMO.size > 60000) MEMO.clear(); const v = f(); MEMO.set(k, v); return v; }
  function seeGain(chess, g, t, side, legal) {
    g = g.slice();
    const legalFrom = new Set((legal || chess.moves({ verbose: true })).filter((m) => m.to === sqName(t)).map((m) => sqIdx(m.from)));
    const gains = [];
    let cur = VAL[g[t].t], s = side, first = true;
    for (;;) {
      let atts = attackers(g, t, s);
      if (first) atts = atts.filter((a) => legalFrom.has(a));
      if (!atts.length) break;
      const a = atts.reduce((x, y) => (VAL[g[y].t] < VAL[g[x].t] ? y : x));
      const p = g[a];
      gains.push(cur); cur = VAL[p.t];
      g[t] = p; g[a] = null;
      s = s === 'w' ? 'b' : 'w'; first = false;
      if (p.t === 'k' && attackers(g, t, s).length) { gains.pop(); break; }
    }
    let v = 0;
    for (let i = gains.length - 1; i >= 0; i--) v = Math.max(0, gains[i] - v);
    return v;
  }
  // chessAfter: position after the move (opponent to move). Returns {sac, sq, piece}.
  function sacrifice(chessAfter, mover, capturedVal) {
    return memo('sac|' + chessAfter.fen() + '|' + mover + '|' + capturedVal, () => sacrifice0(chessAfter, mover, capturedVal));
  }
  function sacrifice0(chessAfter, mover, capturedVal) {
    const g = grid(chessAfter);
    let legal = null;
    const opp = mover === 'w' ? 'b' : 'w';
    let worst = 0, sq = null;
    for (let i = 0; i < 64; i++) {
      const p = g[i];
      if (p && p.c === mover && p.t !== 'k' && p.t !== 'p') {
        const v = seeGain(chessAfter, g, i, opp, legal || (legal = chessAfter.moves({ verbose: true })));
        if (v > worst) { worst = v; sq = i; }
      }
    }
    return { sac: worst - capturedVal, sq: sq == null ? null : sqName(sq), piece: sq == null ? null : g[sq].t };
  }
  function material(chess, color) {
    let s = 0;
    chess.board().forEach((r) => r.forEach((p) => { if (p && p.type !== 'k' && p.color === color) s += VAL[p.type]; }));
    return s;
  }
  const minorsMajors = (chess) => { let n = 0; chess.board().forEach((r) => r.forEach((p) => { if (p && 'nbrq'.includes(p.type)) n++; })); return n; };

  const uciOf = (m) => m.from + m.to + (m.promotion || '');
  function moveUci(chess, uci) { return chess.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] || undefined }); }
  function pvToSan(Chess, fen, pv, max) {
    const ucis = pv.slice(0, max || pv.length);
    return memo('san|' + fen + '|' + ucis.join(' '), () => {
      const c = new Chess(fen); const out = [];
      for (const u of ucis) { const m = moveUci(c, u); if (!m) break; out.push(m.san); }
      return out;
    }).slice();
  }
  // Material swing for `color` after playing `ucis` from fen.
  function materialSwing(Chess, fen, ucis, color) {
    const c = new Chess(fen); const opp = color === 'w' ? 'b' : 'w';
    const d0 = material(c, color) - material(c, opp);
    for (const u of ucis) if (!moveUci(c, u)) break;
    return material(c, color) - material(c, opp) - d0;
  }

  // ---------- game construction ----------
  function buildPlies(Chess, sans, startFen) {
    const c = startFen ? new Chess(startFen) : new Chess();
    const plies = [];
    for (let i = 0; i < sans.length; i++) {
      const fenBefore = c.fen();
      const legal = c.moves({ verbose: true });
      const m = c.move(sans[i], { sloppy: true });
      if (!m) throw new Error(`Illegal move ${sans[i]} at ply ${i}`);
      plies.push({
        ply: i, color: m.color, san: m.san, uci: uciOf(m), from: m.from, to: m.to, piece: m.piece,
        captured: m.captured || null, promotion: m.promotion || null, flags: m.flags,
        fenBefore, fenAfter: c.fen(), legalCount: legal.length, moveNo: +fenBefore.split(' ')[5] || Math.floor(i / 2) + 1,
      });
    }
    const terminal = c.in_checkmate() ? 'mate' : c.in_stalemate() || c.insufficient_material() ? 'draw' : null;
    return { plies, terminal, fens: [plies.length ? plies[0].fenBefore : c.fen(), ...plies.map((p) => p.fenAfter)] };
  }

  // ---------- opening book ----------
  const fnv = (s) => { let h = 0x811c9dc5; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; } return h.toString(36); };
  const bookKey = (fen) => fnv(fen.split(' ').slice(0, 3).join(' '));
  function loadBook(raw) {
    const set = new Set(raw.p.split(','));
    const names = {};
    raw.m.split(',').forEach((e) => { const [h, i] = e.split(':'); names[h] = raw.n[parseInt(i, 36)]; });
    return { has: (fen) => set.has(bookKey(fen)), name: (fen) => names[bookKey(fen)] || null };
  }

  // ---------- classification ----------
  // analyses[i]: analysis of position BEFORE ply i (i = 0..n). analyses[n] = final position.
  function classifyGame(Chess, game, analyses, opts, book) {
    const o = Object.assign({}, DEFAULTS, opts || {});
    const { plies } = game;
    const n = plies.length;
    const out = [];
    let inBook = !!book, opening = null;
    for (let i = 0; i < n; i++) {
      const p = plies[i];
      const aB = analyses[i], aA = analyses[i + 1];
      const r = { ply: i, color: p.color, san: p.san, uci: p.uci, moveNo: p.moveNo };
      out.push(r);
      if (!aB || !aA || evalOf(aB) == null || evalOf(aA) == null) { r.cls = null; continue; }
      const lines = aB.lines || [];
      const top = lines[0];
      const bestCp = evalOf(aB);
      const inLine = lines.find((l) => l.uci === p.uci);
      let afterCp = aA.terminal === 'mate' ? 10000 : -evalOf(aA);
      if (inLine && !(aA.terminal)) afterCp = inLine.cp; // same search as the alternatives → consistent loss
      const isTop = top && top.uci === p.uci;
      const winBest = winPct(bestCp), winAfter = winPct(afterCp);
      const loss = isTop ? 0 : Math.max(0, winBest - winAfter);
      Object.assign(r, {
        bestCp, afterCp, winBest, winAfter, loss, isTop, depth: aB.depth,
        bestUci: top ? top.uci : null,
        bestSan: top ? pvToSan(Chess, p.fenBefore, [top.uci])[0] : null,
        bestPv: top ? pvToSan(Chess, p.fenBefore, top.pv, 8) : [],
        alts: lines.slice(0, 3).map((l) => ({ san: pvToSan(Chess, p.fenBefore, [l.uci])[0], uci: l.uci, cp: l.cp, pv: pvToSan(Chess, p.fenBefore, l.pv, 6), uciPv: l.pv.slice(0, 6) })),
        reply: aA.lines && aA.lines[0] ? { uci: aA.lines[0].uci, san: pvToSan(Chess, p.fenAfter, [aA.lines[0].uci])[0], pv: aA.lines[0].pv } : null,
        acc: moveAcc(isTop ? 0 : Math.max(0, winBest - winAfter)),
      });
      // phase
      const cB = new Chess(p.fenBefore);
      const mm = minorsMajors(cB);
      // book
      if (inBook && book.has(p.fenAfter)) { r.book = true; opening = book.name(p.fenAfter) || opening; r.opening = opening; } else inBook = false;
      r.phase = r.book || (p.moveNo <= 12 && mm >= 12) ? 'opening' : mm <= 6 ? 'endgame' : 'middlegame';
      // brilliant (calibrated v2 rule)
      const cA = new Chess(p.fenAfter);
      const capVal = p.flags.includes('e') ? 1 : p.captured ? VAL[p.captured] : 0;
      const sac = !p.promotion && p.legalCount > 1 ? sacrifice(cA, p.color, capVal) : { sac: 0 };
      r.sac = sac.sac;
      const afterB = cA.in_checkmate() ? 10000 : afterCp;
      const brilliant = sac.sac >= o.sacMin && !p.promotion && p.legalCount > 1 &&
        ((bestCp >= o.mateCp && afterB >= o.mateCp) || ((isTop || bestCp - afterB <= o.brilLossCp) && bestCp <= o.brilBeforeMax && afterB >= o.brilAfterMin));
      // previous (opponent) move
      const prev = i > 0 ? out[i - 1] : null;
      const prevErr = prev && prev.cls && ['mistake', 'blunder', 'miss'].includes(prev.cls);
      // second line
      const second = lines[1];
      const winSecond = second ? winPct(second.cp) : null;
      const recapture = prev && plies[i - 1].captured && p.to === plies[i - 1].to;
      // "obvious" captures: taking an equal/bigger piece, or a piece that wins material by static exchange
      const cBefore = new Chess(p.fenBefore);
      const obviousCapture = !!p.captured && (VAL[p.captured] >= VAL[p.piece] || seeGain(cBefore, grid(cBefore), sqIdx(p.to), p.color) >= 1);
      const inCheck = cBefore.in_check();
      const outcome = (w) => (w >= 65 ? 2 : w >= 35 ? 1 : 0);
      const mates = cA.in_checkmate();
      const nearBest = isTop || loss <= o.excellent;
      const onlyMove = second != null && winSecond <= winBest - o.greatGap && outcome(winSecond) < outcome(winBest);
      const stateBefore = prev ? 100 - prev.winBest : 50; // mover's standing before the opponent's last move
      const turns = prevErr && second != null && winSecond <= winBest - o.greatGap && outcome(winAfter) > outcome(stateBefore) && outcome(winSecond) <= outcome(stateBefore);
      let cls;
      if (r.book) cls = 'book';
      else if (brilliant) cls = 'brilliant';
      else if (nearBest && !mates && !recapture && !obviousCapture && !inCheck && p.legalCount > 1 && (onlyMove || turns)) cls = 'great';
      else if (isTop || mates || p.legalCount === 1 || (lines.length && afterCp >= bestCp)) cls = 'best';
      else if (loss <= o.excellent) cls = 'excellent';
      else if (loss <= o.good) cls = 'good';
      else if (loss <= o.inaccuracy) cls = 'inaccuracy';
      else if (loss <= o.mistake) cls = prevErr && loss >= o.missGain ? 'miss' : 'mistake';
      else cls = 'blunder';
      r.cls = cls;
      r.forced = p.legalCount === 1;
      r.great = cls === 'great' ? (onlyMove ? 'only' : 'turn') : null;
      r.sacSq = sac.sq; r.sacPiece = sac.piece;
      r.reason = reason(Chess, p, r, prev, o, cA);
    }
    return out;
  }

  // ---------- one-line explanations ----------
  function reason(Chess, p, r, prev, o, cA) {
    const opp = p.color === 'w' ? 'b' : 'w';
    const name = (t) => PIECE[t] || 'piece';
    const matWord = (v) => (v >= 9 ? 'the queen' : v >= 5 ? 'a rook' : v >= 3 ? 'a piece' : v >= 2 ? 'two pawns' : 'a pawn');
    if (cA.in_checkmate()) return 'Checkmate.';
    if (r.cls === 'book') return 'Book move' + (r.opening ? ' · ' + r.opening : '') + '.';
    if (r.forced) return 'Only legal move.';
    if (r.cls === 'brilliant') return `Sacrifices the ${name(r.sacPiece)}${r.sacSq ? ' on ' + r.sacSq : ''} — and it works.`;
    if (r.cls === 'great') {
      if (r.great === 'turn') return `Punishes ${prev.san}: the only move that ${r.winAfter >= 60 ? 'converts it into an advantage' : 'gets back into the game'}.`;
      return r.winAfter >= 80 ? 'Only move that keeps the win.' : r.winAfter >= 60 ? 'Only move that keeps the advantage.' : r.winAfter >= 40 ? 'Only move that holds the balance.' : 'Only move that keeps you in the game.';
    }
    if (['best', 'excellent', 'good'].includes(r.cls)) {
      if (r.bestCp >= 9000 && r.afterCp >= 9000 && r.cls !== 'best') return `Still mating, but ${r.bestSan} was faster (mate in ${10000 - r.bestCp}).`;
      return r.cls === 'best' ? 'The engine\'s top choice.' : `Close to best; ${r.bestSan} was ${r.cls === 'good' ? 'stronger' : 'slightly better'}.`;
    }
    // bad moves
    if (r.bestCp >= 9000 && r.afterCp < 9000) return `Misses mate in ${10000 - r.bestCp} (${r.bestPv.slice(0, 3).join(' ')}…).`;
    if (r.afterCp <= -9000 && r.bestCp > -9000) return `Allows mate in ${10000 + r.afterCp}${r.reply ? ' starting with ' + r.reply.san : ''}.`;
    if (r.reply) {
      const rep = r.reply;
      // material the opponent wins along its best line vs. what we'd win along ours
      const top0 = r.alts[0];
      const bestSwing = top0 && top0.uciPv ? materialSwing(Chess, p.fenBefore, top0.uciPv.slice(0, 5), p.color) : 0;
      const playedSwing = materialSwing(Chess, p.fenBefore, [p.uci].concat(rep.pv.slice(0, 4)), p.color);
      const oppSwing = Math.max(0, bestSwing - playedSwing);
      const cR = new Chess(p.fenAfter);
      const rm = moveUci(cR, rep.uci);
      if (rm && rm.captured && oppSwing >= 2) {
        if (rm.to === p.to) return `Hangs the ${name(p.promotion || p.piece)} on ${p.to}${rep.san ? ' (' + rep.san + ')' : ''}.`;
        return `Allows ${rep.san}, winning ${matWord(oppSwing)}.`;
      }
      if (rm) {
        // fork check: piece that just moved attacks >= 2 valuable targets
        const g = grid(cR); const from = sqIdx(rm.to); const attacker = g[from];
        if (attacker) {
          let targets = 0;
          for (let i = 0; i < 64; i++) {
            const t = g[i];
            if (!t || t.c !== p.color) continue;
            if (attackers(g, i, opp).includes(from) && (t.t === 'k' || VAL[t.t] > VAL[attacker.t] || (VAL[t.t] >= 3 && !attackers(g, i, p.color).length))) targets++;
          }
          if (targets >= 2 && oppSwing >= 2) return `Allows a fork: ${rep.san}.`;
        }
        if (rm.san && rm.san.includes('+') && oppSwing >= 2) return `Allows ${rep.san}, winning ${matWord(oppSwing)}.`;
      }
      if (oppSwing >= 2) return `Loses ${matWord(oppSwing)} after ${rep.san}.`;
    }
    const top = r.alts[0];
    if (top) {
      const c = new Chess(p.fenBefore); const bm = moveUci(c, top.uci);
      const gain = materialSwing(Chess, p.fenBefore, (top.uciPv || []).slice(0, 5), p.color) - materialSwing(Chess, p.fenBefore, [p.uci].concat(r.reply ? r.reply.pv.slice(0, 4) : []), p.color);
      if (bm && bm.captured && gain >= 2 && r.loss >= o.inaccuracy) return `Misses ${top.san}, winning ${matWord(gain)}.`;
    }
    if (r.cls === 'miss') return `Fails to punish ${prev ? prev.san : 'the mistake'}; ${r.bestSan} was ${r.winBest >= 80 ? 'winning' : 'much stronger'}.`;
    const wp = (cp) => fmtCp(p.color === 'w' ? cp : -cp);
    return `Best was ${r.bestSan} (${wp(r.bestCp)}); this gives ${wp(r.afterCp)}.`;
  }

  // ---------- cheap brilliant check (Brilliant Counter method) ----------
  // Only moves that leave material en prise (static exchange, no engine) are sent to the engine:
  // typically 0-4 moves per game, 2 evaluations each. evaluate(fen) -> {cp (side to move), uci}.
  async function quickBrilliants(Chess, plies, color, evaluate, opts) {
    const o = Object.assign({}, DEFAULTS, opts || {});
    const out = [];
    let checked = 0;
    for (const p of plies) {
      if (p.color !== color || p.promotion || p.legalCount < 2) continue;
      const cA = new Chess(p.fenAfter);
      const capVal = p.flags.includes('e') ? 1 : p.captured ? VAL[p.captured] : 0;
      if (sacrifice(cA, p.color, capVal).sac < o.sacMin) continue;
      checked++;
      const pre = await evaluate(p.fenBefore);
      const best = pre.cp, isTop = pre.uci === p.uci;
      const after = cA.in_checkmate() ? 10000 : cA.in_stalemate() || cA.insufficient_material() ? 0 : -(await evaluate(p.fenAfter)).cp;
      if ((best >= o.mateCp && after >= o.mateCp) || ((isTop || best - after <= o.brilLossCp) && best <= o.brilBeforeMax && after >= o.brilAfterMin)) out.push([p.ply, p.san]);
    }
    return { brilliants: out, checked };
  }

  // ---------- accuracy (lichess method on our Win% losses) ----------
  function accuracy(moves, analyses, startTurn) {
    const n = moves.length;
    const off = startTurn === 'b' ? 1 : 0; // games from a set-up position can start with Black to move
    const wp = analyses.map((a, k) => { const e = evalOf(a); if (e == null) return null; return (k + off) % 2 === 0 ? winPct(e) : 100 - winPct(e); });
    const ws = Math.max(2, Math.min(8, Math.floor(n / 10)));
    const std = (xs) => { const v = xs.filter((x) => x != null); if (v.length < 2) return 0; const m = v.reduce((a, b) => a + b, 0) / v.length; return Math.sqrt(v.reduce((a, b) => a + (b - m) ** 2, 0) / v.length); };
    const windows = [];
    for (let k = 0; k < ws - 2; k++) windows.push(wp.slice(0, ws));
    for (let k = 0; k + ws <= wp.length; k++) windows.push(wp.slice(k, k + ws));
    const res = {};
    for (const color of ['w', 'b']) {
      const xs = [], ws2 = [];
      moves.forEach((m, i) => { if (m.color === color && m.cls) { xs.push(m.acc); ws2.push(Math.max(0.5, Math.min(12, std(windows[i] || [])))); } });
      if (!xs.length) { res[color] = null; continue; }
      const wmean = xs.reduce((a, x, i) => a + x * ws2[i], 0) / ws2.reduce((a, b) => a + b, 0);
      const hmean = xs.length / xs.reduce((a, x) => a + 1 / Math.max(1, x), 0);
      res[color] = (wmean + hmean) / 2;
    }
    return res;
  }
  function simpleAcc(xs) {
    if (!xs.length) return null;
    const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
    const h = xs.length / xs.reduce((a, x) => a + 1 / Math.max(1, x), 0);
    return (mean + h) / 2;
  }
  function summarize(moves, analyses, clocks, tcHeader, startTurn) {
    const acc = accuracy(moves, analyses, startTurn);
    const counts = { w: {}, b: {} };
    CLASSES.forEach((c) => { counts.w[c] = 0; counts.b[c] = 0; });
    const phase = { w: {}, b: {} };
    moves.forEach((m) => { if (m.cls) { counts[m.color][m.cls]++; (phase[m.color][m.phase] ||= []).push(m.acc); } });
    const phaseAcc = { w: {}, b: {} };
    for (const c of ['w', 'b']) for (const ph of ['opening', 'middlegame', 'endgame']) phaseAcc[c][ph] = phase[c][ph] ? simpleAcc(phase[c][ph]) : null;
    // time
    const inc = tcHeader && /\+(\d+)/.test(tcHeader) ? +tcHeader.match(/\+(\d+)/)[1] : 0;
    const base = tcHeader && /^(\d+)/.test(tcHeader) ? +tcHeader.match(/^(\d+)/)[1] : null;
    moves.forEach((m, i) => {
      const clk = clocks && clocks[i] != null ? clocks[i] : null;
      m.clock = clk;
      const prevClk = i >= 2 ? (clocks ? clocks[i - 2] : null) : base;
      m.spent = clk != null && prevClk != null ? Math.max(0, prevClk - clk + inc) : null;
      const bad = ['mistake', 'blunder', 'miss'].includes(m.cls);
      m.timeFlag = bad && clk != null && clk < DEFAULTS.timeTrouble ? 'time-trouble' : bad && m.spent != null && m.spent < DEFAULTS.fastMove ? 'fast' : null;
    });
    // key moments: biggest swings in the mover's Win%
    const swings = moves.filter((m) => m.cls).map((m) => ({ ply: m.ply, swing: m.loss })).sort((a, b) => b.swing - a.swing).filter((x) => x.swing >= 8).slice(0, 8);
    return { acc, counts, phaseAcc, keyMoments: swings.map((s) => s.ply).sort((a, b) => a - b) };
  }

  // ---------- export ----------
  function annotatedPgn(headers, moves) {
    const h = Object.entries(headers || {}).map(([k, v]) => `[${k} "${String(v).replace(/"/g, '\\"')}"]`).join('\n');
    let s = '';
    moves.forEach((m, i) => {
      if (m.color === 'w') s += `${m.moveNo}. `; else if (i === 0) s += `${m.moveNo}... `;
      s += m.san;
      const meta = META[m.cls];
      if (meta && meta.nag) s += ` $${meta.nag}`;
      if (m.cls) {
        const bits = [`${meta.label}`, `${fmtCp(m.color === 'w' ? m.afterCp : -m.afterCp)}`];
        if (!m.isTop && m.bestSan && !['book', 'brilliant', 'great', 'best'].includes(m.cls)) bits.push(`best ${m.bestSan} (${fmtCp(m.color === 'w' ? m.bestCp : -m.bestCp)})`);
        if (m.reason && !['best', 'book'].includes(m.cls)) bits.push(m.reason);
        s += ` { ${bits.join(' · ').replace(/[{}]/g, '')} }`;
        if (['inaccuracy', 'mistake', 'miss', 'blunder'].includes(m.cls) && m.bestPv.length) {
          s += ` (${m.color === 'w' ? m.moveNo + '.' : m.moveNo + '...'} ${m.bestPv.slice(0, 6).join(' ')})`;
        }
      }
      s += ' ';
    });
    return (h ? h + '\n\n' : '') + s.trim() + ' ' + ((headers && headers.Result) || '*') + '\n';
  }

  const encodeClasses = (moves) => moves.map((m) => (m.cls ? CODE[m.cls] : '.')).join('');
  const decodeClasses = (s) => [...s].map((ch) => DECODE[ch] || null);

  return {
    VAL, CLASSES, META, DEFAULTS, winPct, moveAcc, fmtCp, evalOf, uciCollector, parsePgn, buildPlies, pvToSan,
    sacrifice, seeGain, grid, quickBrilliants, loadBook, bookKey, classifyGame, accuracy, summarize, annotatedPgn, encodeClasses, decodeClasses,
  };
})();
if (typeof module !== 'undefined') module.exports = FGR;
