# Renders the README screenshots: loads the unpacked extension in Chromium, serves a mock analysis page
# and mocked public-API responses, lets the bundled engine review a test game, then captures two moves.
# Usage: python3 test/e2e/screenshots.py   (needs Playwright + Chromium; see README "Development")
import asyncio, json, os, re, subprocess, urllib.parse
from playwright.async_api import async_playwright

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
GAME_INDEX, GAME_ID = 0, '173625551308'
g = json.load(open(f'{ROOT}/test/games.json'))[GAME_INDEX]
sans = g['moves'].split()
body = ' '.join((f"{i // 2 + 1}. " if i % 2 == 0 else '') + s for i, s in enumerate(sans))
PGN = f'[White "dzahorodnij"]\n[Black "Opponent"]\n[Result "1-0"]\n[TimeControl "600"]\n\n{body} 1-0'
GAME = {"url": f"https://www.chess.com/game/live/{GAME_ID}", "pgn": PGN, "time_class": "rapid", "rules": "chess",
        "end_time": 1787868929, "uuid": g['uuid'], "eco": "https://www.chess.com/openings/Queens-Pawn-Opening",
        "white": {"username": "dzahorodnij", "rating": 1200, "result": "win"},
        "black": {"username": "Opponent", "rating": 1190, "result": "checkmated"}}

def page_html(url):
    q = urllib.parse.parse_qs(urllib.parse.urlparse(url).query)
    ply = q.get('move', ['0'])[0]
    return subprocess.check_output(['node', f'{ROOT}/test/e2e/mock-page.js', str(GAME_INDEX), ply], text=True)

async def main():
    async with async_playwright() as p:
        ctx = await p.chromium.launch_persistent_context('/tmp/fgr-shots', headless=True, channel='chromium',
            ignore_default_args=['--disable-extensions'], args=['--enable-unsafe-extension-debugging', '--remote-debugging-port=9336'],
            viewport={'width': 1400, 'height': 740}, device_scale_factor=2)
        cdp = await (await p.chromium.connect_over_cdp('http://127.0.0.1:9336')).new_browser_cdp_session()
        await cdp.send('Extensions.loadUnpacked', {'path': f'{ROOT}/extension'})

        async def api(route):
            data = {"archives": ["https://api.chess.com/pub/player/dzahorodnij/games/2026/08"]} if route.request.url.endswith('/archives') else {"games": [GAME]}
            await route.fulfill(status=200, content_type='application/json', body=json.dumps(data))
        await ctx.route('https://api.chess.com/**', api)
        await ctx.route(re.compile(r'https://www\.chess\.com/analysis/.*'), lambda r: r.fulfill(status=200, content_type='text/html', body=page_html(r.request.url)))

        page = ctx.pages[0]
        await page.add_init_script("localStorage.setItem('fgr:settings', JSON.stringify({me:'dzahorodnij',depthPreset:'normal',workers:2}));"
                                   "localStorage.setItem('fgr:pos', JSON.stringify({x:986,y:20}));")
        url = lambda ply: f'https://www.chess.com/analysis/game/live/{GAME_ID}?move={ply}&tab=analysis'
        await page.goto(url(0))
        for _ in range(300):
            st = await page.evaluate("(document.querySelector('#fgr .status')||{}).textContent||''")
            if st.startswith('Done') or 'cache' in st or 'Error' in st: break
            await asyncio.sleep(1)
        print('status:', st)
        os.makedirs(f'{ROOT}/docs/img', exist_ok=True)
        for ply, name in [(31, 'game-review'), (42, 'brilliant')]:
            await page.goto(url(ply))
            await page.wait_for_selector('#fgr .card .t', timeout=60000)
            await asyncio.sleep(1.5)
            await page.evaluate("document.querySelector('#fgr .body').scrollTop = 0")
            await page.screenshot(path=f'{ROOT}/docs/img/{name}.png')
            print('saved', name)
        await ctx.close()

asyncio.run(main())
