# Pause really stops all engine work (main analysis), Continue resumes; default engine count is half the cores.
import asyncio, json, os, re
from playwright.async_api import async_playwright
ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
__file__ = f'{ROOT}/test/e2e/screenshots.py'
exec(open(__file__).read().split('async def main')[0])
async def main():
    async with async_playwright() as p:
        ctx = await p.chromium.launch_persistent_context('/tmp/fgr-pause', headless=True, channel='chromium', ignore_default_args=['--disable-extensions'],
            args=['--enable-unsafe-extension-debugging', '--remote-debugging-port=9345'], viewport={'width': 1400, 'height': 900})
        await (await (await p.chromium.connect_over_cdp('http://127.0.0.1:9345')).new_browser_cdp_session()).send('Extensions.loadUnpacked', {'path': f'{ROOT}/extension'})
        async def api(route):
            d = {"archives": ["https://api.chess.com/pub/player/dzahorodnij/games/2026/08"]} if route.request.url.endswith('/archives') else {"games": [GAME]}
            await route.fulfill(status=200, content_type='application/json', body=json.dumps(d))
        await ctx.route('https://api.chess.com/**', api)
        await ctx.route(re.compile(r'https://www\.chess\.com/analysis/.*'), lambda r: r.fulfill(status=200, content_type='text/html', body=page_html(r.request.url)))
        page = ctx.pages[0]
        await page.add_init_script("localStorage.setItem('fgr:settings', JSON.stringify({me:'dzahorodnij',depthPreset:'deep',workers:6}));localStorage.setItem('fgr:collapsed','false');localStorage.setItem('fgr:pos', JSON.stringify({x:986,y:20}));")
        await page.goto(f'https://www.chess.com/analysis/game/live/{GAME_ID}?move=10')
        st = ''
        for _ in range(60):
            st = await page.evaluate("(document.querySelector('#fgr .status')||{}).textContent||''")
            if re.search(r'Analysing [1-9]', st): break
            await asyncio.sleep(1)
        print('settings workers ->', await page.evaluate("JSON.parse(localStorage.getItem('fgr:settings')).workers"), '| cores', await page.evaluate('navigator.hardwareConcurrency'))
        await page.click('#fgr [data-a=pause]')
        await asyncio.sleep(6)
        a = await page.evaluate("(document.querySelector('#fgr .status')||{}).textContent")
        await asyncio.sleep(8)
        b = await page.evaluate("(document.querySelector('#fgr .status')||{}).textContent")
        print('after pause:', a, '| 8 s later:', b)
        await page.click('#fgr [data-a=run]')
        await asyncio.sleep(8)
        print('after continue:', await page.evaluate("(document.querySelector('#fgr .status')||{}).textContent"))
        await ctx.close()
asyncio.run(main())
