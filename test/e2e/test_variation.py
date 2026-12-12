# Plays alternative moves on the mock board (the way chess.com's analysis board changes its piece classes)
# and checks that the extension analyses them as a variation.
import asyncio, json, os, re
from playwright.async_api import async_playwright
ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
__file__ = f'{ROOT}/test/e2e/screenshots.py'
exec(open(__file__).read().split('async def main')[0])

MOVE_JS = """([from, to]) => {
  const b = document.querySelector('wc-chess-board');
  b.querySelectorAll('.square-' + to).forEach((e) => e.remove());
  const p = b.querySelector('.square-' + from);
  p.classList.replace('square-' + from, 'square-' + to);
  b.querySelector('[data-sq="' + to + '"]').appendChild(p);
  b.querySelectorAll('.sq').forEach((q) => { const lt = (+q.dataset.sq[0] - 1 + +q.dataset.sq[1]) % 2 === 1; q.style.background = q.dataset.sq === from || q.dataset.sq === to ? (lt ? '#f5f682' : '#b9ca43') : (lt ? '#ebecd0' : '#739552'); });
  document.querySelectorAll('.node-highlight-content.selected').forEach((e) => e.classList.remove('selected'));
}"""
async def card(page, san):
    for _ in range(90):
        t = await page.evaluate("(document.querySelector('#fgr .card')||{}).innerText||''")
        if 'Your variation' in t and 'analysing' not in t and san in t: return t
        await asyncio.sleep(1)
    return t

async def main():
    async with async_playwright() as p:
        ctx = await p.chromium.launch_persistent_context('/tmp/fgr-var', headless=True, channel='chromium', ignore_default_args=['--disable-extensions'],
            args=['--enable-unsafe-extension-debugging', '--remote-debugging-port=9339'], viewport={'width': 1400, 'height': 740}, device_scale_factor=2)
        await (await (await p.chromium.connect_over_cdp('http://127.0.0.1:9339')).new_browser_cdp_session()).send('Extensions.loadUnpacked', {'path': f'{ROOT}/extension'})
        async def api(route):
            d = {"archives": ["https://api.chess.com/pub/player/dzahorodnij/games/2026/08"]} if route.request.url.endswith('/archives') else {"games": [GAME]}
            await route.fulfill(status=200, content_type='application/json', body=json.dumps(d))
        await ctx.route('https://api.chess.com/**', api)
        await ctx.route(re.compile(r'https://www\.chess\.com/analysis/.*'), lambda r: r.fulfill(status=200, content_type='text/html', body=page_html(r.request.url)))
        page = ctx.pages[0]
        page.on('console', lambda m: print('LOG', m.text[:160]) if 'variation' in m.text else None)
        await page.add_init_script("localStorage.setItem('fgr:settings', JSON.stringify({me:'dzahorodnij',depthPreset:'quick',workers:2}));localStorage.setItem('fgr:collapsed','false');localStorage.setItem('fgr:pos', JSON.stringify({x:986,y:20}));")
        await page.goto(f'https://www.chess.com/analysis/game/live/{GAME_ID}?move=30')
        for _ in range(120):
            st = await page.evaluate("(document.querySelector('#fgr .status')||{}).textContent||''")
            if st.startswith('Done') or 'cache' in st: break
            await asyncio.sleep(1)
        print('main card:', (await page.evaluate("document.querySelector('#fgr .card').innerText"))[:60].replace('\n', ' | '))
        # 16... Bxd6 instead of the game's 16... Bh6
        await page.evaluate(MOVE_JS, ['68', '46'])
        t = await card(page, 'Bxd6'); print('VAR 1:', t[:260].replace('\n', ' | '))
        # then a weak white reply: Qe6-e7?? (hangs the queen to Bxe7)
        await page.evaluate(MOVE_JS, ['56', '57']); await asyncio.sleep(2)
        t = await card(page, 'Qe7'); print('VAR 2:', t[:260].replace('\n', ' | '))
        await page.evaluate("document.querySelector('#fgr .body').scrollTop = 0")
        await page.screenshot(path=f'{ROOT}/docs/img/variation.png')
        # back to the game position: restore the page
        await page.goto(f'https://www.chess.com/analysis/game/live/{GAME_ID}?move=30'); await asyncio.sleep(3)
        print('back on game:', (await page.evaluate("document.querySelector('#fgr .card').innerText"))[:60].replace('\n', ' | '))
        await ctx.close()
asyncio.run(main())
