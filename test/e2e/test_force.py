# "↻ Force" in the middle of an analysis: engines are restarted and the analysis finishes.
import asyncio, json, os, re, time
from playwright.async_api import async_playwright
ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
__file__ = f'{ROOT}/test/e2e/screenshots.py'
exec(open(__file__).read().split('async def main')[0])
async def main():
    async with async_playwright() as p:
        ctx = await p.chromium.launch_persistent_context('/tmp/fgr-force', headless=True, channel='chromium', ignore_default_args=['--disable-extensions'],
            args=['--enable-unsafe-extension-debugging', '--remote-debugging-port=9347'], viewport={'width': 1400, 'height': 740})
        await (await (await p.chromium.connect_over_cdp('http://127.0.0.1:9347')).new_browser_cdp_session()).send('Extensions.loadUnpacked', {'path': f'{ROOT}/extension'})
        async def api(route):
            d = {"archives": ["https://api.chess.com/pub/player/dzahorodnij/games/2026/08"]} if route.request.url.endswith('/archives') else {"games": [GAME]}
            await route.fulfill(status=200, content_type='application/json', body=json.dumps(d))
        await ctx.route('https://api.chess.com/**', api)
        await ctx.route(re.compile(r'https://www\.chess\.com/analysis/.*'), lambda r: r.fulfill(status=200, content_type='text/html', body=page_html(r.request.url)))
        page = ctx.pages[0]; L = []; page.on('console', lambda m: L.append(m.text))
        await page.add_init_script("localStorage.setItem('fgr:settings', JSON.stringify({me:'dzahorodnij',depthPreset:'quick',workers:2,moveRatings:false}));localStorage.setItem('fgr:collapsed','false');")
        q = lambda js: page.evaluate(js)
        st = lambda: q("(document.querySelector('#fgr .status')||{}).textContent||''")
        await page.goto(f'https://www.chess.com/analysis/game/live/{GAME_ID}?move=30')
        for _ in range(40):
            s0 = await st()
            if 'Analysing' in s0: break
            await asyncio.sleep(0.25)
        print('status seen:', s0, [l[:140] for l in L if 'fgr' in l][-3:])
        await asyncio.sleep(2)
        print('before force:', await st())
        await page.click('#fgr [data-a=force]'); t0 = time.time()
        print('right after :', await st())
        while time.time() - t0 < 120 and not (await st()).startswith('Done'): await asyncio.sleep(0.5)
        print(f'after force : {await st()} ({time.time() - t0:.0f}s) | badges {await q("document.querySelectorAll(\'.fgr-badge\').length")} | overlays {await q("document.querySelectorAll(\'#fgr-overlay\').length")}')
        print('logs:', [l[:120] for l in L if 'fgr' in l][-3:])
        await ctx.close()
asyncio.run(main())
