# "Play best" button: plays the engine's best move on the board (analysis only).
# 1) normal board, chess.com's board API (mocked as board.game)  2) flipped board, click fallback  3) bot game: no button
import asyncio, json, os, re, subprocess
from playwright.async_api import async_playwright
ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
__file__ = f'{ROOT}/test/e2e/screenshots.py'
exec(open(__file__).read().split('async def main')[0])

def html(url):
    q = urllib.parse.parse_qs(urllib.parse.urlparse(url).query)
    a = ['node', f'{ROOT}/test/e2e/mock-page.js', str(GAME_INDEX), q.get('move', ['0'])[0]] + (['flip'] if 'flip' in q else [])
    return subprocess.check_output(a, text=True)

MOVE = """window.__mv = ([from, to]) => {
  const b = document.querySelector('wc-chess-board');
  b.querySelectorAll('.square-' + to).forEach((e) => e.remove());
  const p = b.querySelector('.square-' + from); if (!p) return false;
  p.classList.replace('square-' + from, 'square-' + to);
  b.querySelector('[data-sq="' + to + '"]').appendChild(p);
  document.querySelectorAll('.node-highlight-content.selected').forEach((e) => e.classList.remove('selected'));
  window.__played = from + to; return true;
};
const sq = (s) => ('abcdefgh'.indexOf(s[0]) + 1) + s[1];"""
API = MOVE + """
let n = 0; const b = document.querySelector('wc-chess-board');
b.game = { getFEN: () => 'fen' + n, move: (m) => { if (typeof m !== 'object') throw new Error('x'); if (window.__mv([sq(m.from), sq(m.to)])) n++; } };"""
CLICKS = MOVE + """
let sel = null; const b = document.querySelector('wc-chess-board');
b.addEventListener('pointerdown', (e) => { const el = document.elementFromPoint(e.clientX, e.clientY).closest('[data-sq]'); if (!el) return;
  const s = el.dataset.sq; if (sel) { window.__mv([sel, s]); sel = null; } else sel = s; });"""

async def run_case(ctx, url, setup, label):
    page = await ctx.new_page()
    await page.goto(url)
    for _ in range(150):
        st = await page.evaluate("(document.querySelector('#fgr .status')||{}).textContent||''")
        if st.startswith('Done') or 'cache' in st: break
        await asyncio.sleep(1)
    await page.evaluate(setup)
    best = await page.evaluate("[...document.querySelectorAll('#fgr .card')].map(e=>e.innerText).join(' ')")
    btn = await page.query_selector('#fgr [data-a=play]')
    if not btn: print(label, 'NO BUTTON'); return page
    await btn.click()
    for _ in range(40):
        st = await page.evaluate("(document.querySelector('#fgr .status')||{}).textContent||''")
        if st.startswith('Played') or st.startswith('Could not'): break
        await asyncio.sleep(0.3)
    played = await page.evaluate('window.__played || null')
    print(label, '|', st, '| board move:', played)
    await asyncio.sleep(4)
    card = await page.evaluate("(document.querySelector('#fgr .card')||{}).innerText||''")
    print('   card after:', card[:120].replace('\n', ' | '))
    return page

async def main():
    async with async_playwright() as p:
        ctx = await p.chromium.launch_persistent_context('/tmp/fgr-play', headless=True, channel='chromium', ignore_default_args=['--disable-extensions'],
            args=['--enable-unsafe-extension-debugging', '--remote-debugging-port=9341'], viewport={'width': 1400, 'height': 740})
        await (await (await p.chromium.connect_over_cdp('http://127.0.0.1:9341')).new_browser_cdp_session()).send('Extensions.loadUnpacked', {'path': f'{ROOT}/extension'})
        async def api(route):
            d = {"archives": ["https://api.chess.com/pub/player/dzahorodnij/games/2026/08"]} if route.request.url.endswith('/archives') else {"games": [GAME]}
            await route.fulfill(status=200, content_type='application/json', body=json.dumps(d))
        await ctx.route('https://api.chess.com/**', api)
        await ctx.route(re.compile(r'https://www\.chess\.com/(analysis|play)/.*'), lambda r: r.fulfill(status=200, content_type='text/html', body=html(r.request.url)))
        await ctx.add_init_script("localStorage.setItem('fgr:settings', JSON.stringify({me:'dzahorodnij',depthPreset:'quick',workers:2,liveBots:true}));localStorage.setItem('fgr:collapsed','false');localStorage.setItem('fgr:pos', JSON.stringify({x:986,y:20}));")
        await run_case(ctx, f'https://www.chess.com/analysis/game/live/{GAME_ID}?move=30', API, 'API, white at bottom:')
        pg = await run_case(ctx, f'https://www.chess.com/analysis/game/live/{GAME_ID}?move=30&flip=1', CLICKS, 'clicks, flipped board:')
        await pg.screenshot(path='/tmp/play_flipped.png')
        page = await ctx.new_page(); await page.goto('https://www.chess.com/play/computer'); await asyncio.sleep(5)
        print('bot game: play button present =', bool(await page.query_selector('#fgr [data-a=play]')), '| panel =', bool(await page.query_selector('#fgr')))
        r = await page.evaluate("new Promise((res)=>{addEventListener('message',(e)=>e.data&&e.data.fgrPlayed&&res(e.data.fgrPlayed));postMessage({fgrPlay:{id:'x',uci:'e2e4'}},location.origin);setTimeout(()=>res('timeout'),2000)})")
        print('bot game: direct helper request ->', r)
        await ctx.close()
asyncio.run(main())
