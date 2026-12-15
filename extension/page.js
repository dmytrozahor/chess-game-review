// Free Game Review — page helper (runs in the page's own JS world).
// Its only job: when the panel's "Play best move" button is pressed, make that move on chess.com's board.
// Fair play: it refuses on every page where a game can be in progress (play, puzzles, lessons, live games)
// and only acts on analysis boards and reviews of finished games.
(() => {
  'use strict';
  const allowed = () => {
    const p = location.pathname;
    if (/^\/(play|puzzles?|lessons?|live|daily|tournament|arena|variants)(\/|$)/.test(p)) return false;
    return /^\/analysis(\/|$)/.test(p) || /^\/game\/(live|daily|computer)\/\d+/.test(p);
  };
  const findBoard = () => document.querySelector('wc-chess-board') || document.querySelector('chess-board');
  const fenOf = (b) => { try { return b && b.game && b.game.getFEN ? b.game.getFEN() : null; } catch (e) { return null; } };
  const placement = (b) => [...b.querySelectorAll('.piece')].map((p) => p.className).sort().join('|');
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // 1) chess.com's own board API
  function viaApi(b, from, to, promo) {
    const g = b && b.game;
    if (!g || typeof g.move !== 'function') return false;
    const before = fenOf(b);
    const tries = [
      () => g.move({ from, to, promotion: promo || undefined, animate: true, userGenerated: true }),
      () => g.move({ from, to, promotion: promo || undefined }),
      () => g.move(from + to + (promo || '')),
    ];
    for (const t of tries) {
      try { t(); } catch (e) { continue; }
      const after = fenOf(b);
      if (after && after !== before) return true;
    }
    return false;
  }
  // 2) the same clicks a person makes: from-square, then to-square (works on flipped boards)
  function center(b, sq) {
    const r = b.getBoundingClientRect(), s = r.width / 8;
    const f = 'abcdefgh'.indexOf(sq[0]), rk = +sq[1];
    const flipped = b.classList.contains('flipped');
    const x = flipped ? 7 - f : f, y = flipped ? rk - 1 : 8 - rk;
    return [r.left + x * s + s / 2, r.top + y * s + s / 2];
  }
  function tap(target, x, y) {
    const o = { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, button: 0, buttons: 1, pointerId: 1, pointerType: 'mouse', isPrimary: true, view: window };
    const el = document.elementFromPoint(x, y) || target;
    el.dispatchEvent(new PointerEvent('pointerdown', o));
    el.dispatchEvent(new MouseEvent('mousedown', o));
    o.buttons = 0;
    el.dispatchEvent(new PointerEvent('pointerup', o));
    el.dispatchEvent(new MouseEvent('mouseup', o));
    el.dispatchEvent(new MouseEvent('click', o));
  }
  async function viaClicks(b, from, to, promo) {
    const before = placement(b);
    tap(b, ...center(b, from));
    await sleep(60);
    tap(b, ...center(b, to));
    await sleep(250);
    if (promo) {
      const piece = document.querySelector(`.promotion-window .promotion-piece.${b.classList.contains('flipped') ? 'b' : 'w'}${promo}, .promotion-piece[class*="${promo}"]`);
      if (piece) { piece.dispatchEvent(new MouseEvent('click', { bubbles: true })); await sleep(250); }
    }
    return placement(b) !== before;
  }

  window.addEventListener('message', async (e) => {
    if (e.source !== window || !e.data || !e.data.fgrPlay) return;
    const { id, uci } = e.data.fgrPlay;
    const reply = (ok, how, err) => window.postMessage({ fgrPlayed: { id, ok, how, err } }, location.origin);
    if (!allowed()) return reply(false, null, 'Only on analysis boards and reviews of finished games.');
    if (!/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(uci || '')) return reply(false, null, 'Bad move.');
    const b = findBoard();
    if (!b) return reply(false, null, 'Board not found.');
    const from = uci.slice(0, 2), to = uci.slice(2, 4), promo = uci[4] || null;
    try {
      if (viaApi(b, from, to, promo)) return reply(true, 'api');
      if (await viaClicks(b, from, to, promo)) return reply(true, 'clicks');
      reply(false, null, "chess.com's board did not accept the move.");
    } catch (err) { reply(false, null, String(err && err.message || err)); }
  });
})();
