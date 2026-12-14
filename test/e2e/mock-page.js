// Renders a static stand-in for a chess.com analysis page (board, player bars, move list) for a test game.
// Used only for the browser tests and README screenshots: node test/e2e/mock-page.js <gameIndex> <ply> [flip]
const { Chess } = require('../../lib/chess.js');
const games = require('../games.json');

const [gi, plyArg, flipArg, upToArg] = process.argv.slice(2);
const g = games[+gi || 0];
const ply = +plyArg;
const flip = flipArg === 'flip';
const sans = process.env.SANS !== undefined ? process.env.SANS.split(/\s+/).filter(Boolean) : g.moves.split(/\s+/).slice(0, upToArg ? +upToArg : undefined);
const c = process.env.FEN ? new Chess(process.env.FEN) : new Chess();
let last = null;
for (let i = 0; i <= ply && i < sans.length; i++) last = c.move(sans[i], { sloppy: true });

const GLYPH = { k: '♚', q: '♛', r: '♜', b: '♝', n: '♞', p: '♟' };
const files = 'abcdefgh';
let squares = '';
for (let r = 0; r < 8; r++) {
  for (let f = 0; f < 8; f++) {
    const rank = flip ? r + 1 : 8 - r;
    const file = flip ? files[7 - f] : files[f];
    const sq = file + rank;
    const light = (files.indexOf(file) + rank) % 2 === 1;
    const hl = last && (sq === last.from || sq === last.to);
    const bg = hl ? (light ? '#f5f682' : '#b9ca43') : light ? '#ebecd0' : '#739552';
    const p = c.get(sq);
    const coordColor = light ? '#739552' : '#ebecd0';
    squares += `<div class="sq" data-sq="${files.indexOf(file) + 1}${rank}" style="background:${bg}">` +
      (f === 0 ? `<span class="rk" style="color:${coordColor}">${rank}</span>` : '') +
      (r === 7 ? `<span class="fl" style="color:${coordColor}">${file}</span>` : '') +
      (p ? `<span class="pc ${p.color} piece ${p.color}${p.type} square-${files.indexOf(file) + 1}${rank}">${GLYPH[p.type]}</span>` : '') + '</div>';
  }
}
let rows = '';
for (let i = 0; i < sans.length; i += 2) {
  const cell = (k) => (k < sans.length
    ? `<div class="node ${k % 2 ? 'black' : 'white'}-move" data-node="0-${k}"><span class="node-highlight-content${k === ply ? ' selected' : ''}">${sans[k]}</span></div>`
    : '<div></div>');
  rows += `<div class="main-line-row"><span class="num">${i / 2 + 1}.</span>${cell(i)}${cell(i + 1)}</div>`;
}
const me = 'dzahorodnij', opp = 'Opponent';
const white = g.me === 'w' ? me : opp, black = g.me === 'w' ? opp : me;
const bar = (name, rating) => `<div class="player"><div class="av">${name[0].toUpperCase()}</div><span class="user-username-component">${name}</span><span class="rt">(${rating})</span></div>`;
process.stdout.write(`<!doctype html><html><head><meta charset="utf-8"><title>Analysis</title><style>
body{margin:0;background:#302e2b;font:14px/1.4 "DejaVu Sans",system-ui,sans-serif;color:#fff}
.wrap{display:flex;gap:28px;padding:22px 34px 22px 46px;align-items:flex-start}
.col{display:flex;flex-direction:column;gap:8px}
.player{display:flex;align-items:center;gap:8px;height:34px;font-weight:600}
.player .av{width:30px;height:30px;border-radius:4px;background:#5d5a55;display:flex;align-items:center;justify-content:center;font-size:15px}
.player .rt{color:#a7a6a2;font-weight:400}
wc-chess-board{display:grid;grid-template-columns:repeat(8,70px);grid-template-rows:repeat(8,70px);width:560px;height:560px;border-radius:3px;overflow:hidden}
.sq{position:relative;display:flex;align-items:center;justify-content:center}
.rk{position:absolute;left:3px;top:1px;font-size:12px;font-weight:700}
.fl{position:absolute;right:4px;bottom:0;font-size:12px;font-weight:700}
.pc{font-size:60px;line-height:1;transform:translateY(-2px)}
.pc.w{color:#fafafa;-webkit-text-stroke:1.6px #3b3b3b;text-shadow:0 2px 2px rgba(0,0,0,.35)}
.pc.b{color:#3a3735;-webkit-text-stroke:1.2px #111;text-shadow:0 2px 2px rgba(0,0,0,.35)}
.side{width:300px;background:#262522;border-radius:8px;overflow:hidden}
.side h3{margin:0;padding:12px 14px;background:#21201d;font-size:15px}
wc-simple-move-list{display:block;max-height:560px;overflow:auto;padding:4px 0}
.main-line-row{display:grid;grid-template-columns:40px 1fr 1fr;padding:2px 10px;align-items:center}
.main-line-row:nth-child(even){background:#2a2926}
.num{color:#8b8987}
.node{display:flex;align-items:center;gap:2px;font-weight:600;color:#d0cfcd}
.node-highlight-content{padding:2px 5px;border-radius:3px}
.node-highlight-content.selected{background:#4b4847;color:#fff}
</style></head><body><div class="wrap">
<div class="col">${bar(flip ? white : black, 1190)}<wc-chess-board class="board${flip ? ' flipped' : ''}">${squares}</wc-chess-board>${bar(flip ? black : white, 1200)}</div>
<div class="side"><h3>Analysis</h3><wc-simple-move-list>${rows}</wc-simple-move-list></div>
</div></body></html>`);
