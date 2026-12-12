// Node harness: analyse test games with real Stockfish 19 lite (same family as chess.com's free analysis engine),
// then run the pure classifier. Usage: node test/run.js [depth=16]
const fs = require('fs'), path = require('path');
const { Chess } = require('../lib/chess.js');
const FGR = require('../lib/core.js');
const book = FGR.loadBook(JSON.parse(fs.readFileSync(path.join(__dirname, '../lib/book.json'), 'utf8')));
const DEPTH = +(process.argv[2] || 16);
const CACHE = path.join(__dirname, 'cache'); fs.mkdirSync(CACHE, { recursive: true });

function makeEngine() {
  let listener = null;
  const cp = require('child_process').spawn(process.execPath, [require('stockfish').findEngine('lite-single')], { stdio: ['pipe', 'pipe', 'inherit'] });
  let buf = '';
  cp.stdout.on('data', (d) => { buf += d; let k; while ((k = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, k).trim(); buf = buf.slice(k + 1); if (listener) listener(l); } });
  const send = (c) => cp.stdin.write(c + '\n');
  let mpv = 0, q = Promise.resolve();
  send('uci'); send('setoption name Hash value 64');
  return {
    analyse(fen, depth, multipv) {
      const job = () => new Promise((res) => {
        const col = FGR.uciCollector();
        listener = (l) => { col.feed(l); if (l.startsWith('bestmove')) { listener = null; res(col.result()); } };
        if (mpv !== multipv) { send('setoption name MultiPV value ' + multipv); mpv = multipv; }
        send('position fen ' + fen); send('go depth ' + depth);
      });
      return (q = q.then(job));
    },
    newGame() { send('ucinewgame'); },
  };
}

async function analyseGame(engine, g) {
  const f = path.join(CACHE, `${g.uuid}-d${DEPTH}.json`);
  if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, 'utf8'));
  const { plies, terminal, fens } = FGR.buildPlies(Chess, g.sans);
  engine.newGame();
  const an = [];
  for (let i = 0; i < fens.length; i++) {
    if (i === fens.length - 1 && terminal) { an.push({ terminal }); continue; }
    an.push(await engine.analyse(fens[i], DEPTH, 3));
  }
  fs.writeFileSync(f, JSON.stringify(an));
  return an;
}

(async () => {
  const games = JSON.parse(fs.readFileSync(path.join(__dirname, 'games.json'), 'utf8')).map((g) => {
    const p = g.pgn ? FGR.parsePgn(g.pgn) : { sans: g.moves.split(/\s+/), clocks: [], headers: {} };
    return Object.assign(g, { sans: p.sans, clocks: p.clocks, headers: p.headers });
  });
  const engines = [makeEngine(), makeEngine()];
  const t0 = Date.now();
  let next = 0;
  const results = {};
  await Promise.all(engines.map(async (e) => {
    while (next < games.length) {
      const g = games[next++];
      const t = Date.now();
      results[g.uuid] = await analyseGame(e, g);
      console.error(`analysed ${g.uuid.slice(0, 8)} (${g.sans.length} plies) in ${((Date.now() - t) / 1000).toFixed(0)}s`);
    }
  }));
  console.error(`total ${((Date.now() - t0) / 1000).toFixed(0)}s`);

  let hits = 0, regN = 0;
  const report = [];
  for (const g of games) {
    const { plies } = FGR.buildPlies(Chess, g.sans);
    const an = results[g.uuid];
    const moves = FGR.classifyGame(Chess, { plies }, an, {}, book);
    const sum = FGR.summarize(moves, an, g.clocks, '600');
    const mine = moves.filter((m) => m.color === g.me);
    const bril = mine.filter((m) => m.cls === 'brilliant').map((m) => `${m.ply}:${m.san}`);
    const line = { game: g.uuid.slice(0, 8), me: g.me, acc: { w: +sum.acc.w.toFixed(1), b: +sum.acc.b.toFixed(1) }, myCounts: Object.fromEntries(Object.entries(sum.counts[g.me]).filter(([, v]) => v)), brilliants: bril };
    if (g.ply != null) {
      regN++;
      const m = moves[g.ply];
      const ok = m.cls === 'brilliant';
      if (ok) hits++;
      line.target = `${g.ply}:${m.san} → ${m.cls} (sac ${m.sac}, best ${m.bestCp}, after ${m.afterCp}, top ${m.isTop ? 'yes' : m.bestSan})`;
      line.ok = ok;
    }
    report.push(line);
    if (g.full) {
      console.log(`\n=== ${g.uuid.slice(0, 8)} (me=${g.me}) acc W ${sum.acc.w.toFixed(1)} / B ${sum.acc.b.toFixed(1)} phase ${JSON.stringify(sum.phaseAcc[g.me], (k, v) => (typeof v === 'number' ? +v.toFixed(1) : v))}`);
      for (const m of moves) console.log(`${String(m.ply).padStart(3)} ${m.color} ${m.san.padEnd(8)} ${String(m.cls).padEnd(10)} ${FGR.fmtCp(m.color === 'w' ? m.afterCp : -m.afterCp).padStart(7)} loss ${m.loss.toFixed(1).padStart(5)} ${m.clock != null ? 'clk ' + m.clock.toFixed(0) + ' spent ' + (m.spent != null ? m.spent.toFixed(1) : '-') : ''} ${m.timeFlag || ''} | ${m.reason}`);
    }
  }
  console.log('\n=== Regression (12 chess.com brilliants) ===');
  report.filter((r) => r.target).forEach((r) => console.log(`${r.ok ? 'HIT ' : 'MISS'} ${r.game} ${r.target}  | all my !!: ${r.brilliants.join(' ') || '-'}`));
  console.log(`\nRecovered ${hits}/${regN}`);
  console.log('\n=== Per-game summary (my moves) ===');
  report.forEach((r) => console.log(r.game, r.me, 'acc', JSON.stringify(r.acc), JSON.stringify(r.myCounts)));
  process.exit(0);
})();
