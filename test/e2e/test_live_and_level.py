# Live analysis against bots (switch) + training level badges; and nothing on games against people.
import asyncio, json, os, re, subprocess
from playwright.async_api import async_playwright
ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
__file__ = f'{ROOT}/test/e2e/screenshots.py'
exec(open(__file__).read().split('async def main')[0])
g0 = json.load(open(f'{ROOT}/test/games.json'))[0]; SANS = g0['moves'].split()

def mock(ply, upto):
    return subprocess.check_output(['node', f'{ROOT}/test/e2e/mock-page.js', '0', str(ply), '', str(upto)], text=True).replace('>Opponent<', '>Martin<')

ADD_MOVES_JS = """(sans) => { const list = document.querySelector('wc-simple-move-list');
  const n = list.querySelectorAll('[data-node]').length;
  sans.forEach((s, k) => { const i = n + k; list.insertAdjacentHTML('beforeend', `<div class="main-line-row"><div class="node" data-node="0-${i}"><span class="node-highlight-content">${s}</span></div></div>`); }); }"""

async def main():
    async with async_playwright() as p:
        ctx = await p.chromium.launch_persistent_context('/tmp/fgr-live', headless=True, channel='chromium', ignore_default_args=['--disable-extensions'],
            args=['--enable-unsafe-extension-debugging', '--remote-debugging-port=9342'], viewport={'width': 1400, 'height': 740}, device_scale_factor=2)
        await (await (await p.chromium.connect_over_cdp('http://127.0.0.1:9342')).new_browser_cdp_session()).send('Extensions.loadUnpacked', {'path': f'{ROOT}/extension'})
        async def api(route):
            d = {"archives": ["https://api.chess.com/pub/player/dzahorodnij/games/2026/08"]} if route.request.url.endswith('/archives') else {"games": [GAME]}
            await route.fulfill(status=200, content_type='application/json', body=json.dumps(d))
        await ctx.route('https://api.chess.com/**', api)
        await ctx.route(re.compile(r'https://www\.chess\.com/play/.*'), lambda r: r.fulfill(status=200, content_type='text/html', body=mock(9, 10)))
        await ctx.route(re.compile(r'https://www\.chess\.com/analysis/.*'), lambda r: r.fulfill(status=200, content_type='text/html', body=page_html(r.request.url)))
        page = ctx.pages[0]
        LOGS = []; page.on('console', lambda m: LOGS.append(m.text))
        await page.add_init_script("localStorage.setItem('fgr:settings', JSON.stringify(Object.assign({me:'dzahorodnij',depthPreset:'quick',workers:2}, JSON.parse(localStorage.getItem('fgr:settings')||'{}'))));localStorage.setItem('fgr:collapsed','false');localStorage.setItem('fgr:pos', JSON.stringify({x:986,y:20}));")
        q = lambda js: page.evaluate(js)

        await page.goto('https://www.chess.com/play/online'); await asyncio.sleep(4)
        print('HUMAN game, switch off -> panel:', await q("!!document.getElementById('fgr')"), 'pill:', await q("!!document.getElementById('fgr-pill')"))
        await page.goto('https://www.chess.com/play/computer'); await asyncio.sleep(4)
        print('BOT page, switch off   -> panel:', await q("!!document.getElementById('fgr')"), 'pill:', await q("(document.getElementById('fgr-pill')||{}).innerText||''"))
        await page.click('#fgr-pill button')  # "Turn on"
        for _ in range(60):
            st = await q("(document.querySelector('#fgr .status')||{}).textContent||''")
            if st.startswith('Done'): break
            await asyncio.sleep(1)
        print('BOT live after 10 plies -> status:', st, '| badges:', await q("document.querySelectorAll('.fgr-badge').length"))
        await page.evaluate(ADD_MOVES_JS, SANS[10:12])
        for _ in range(60):
            await asyncio.sleep(1)
            if await q("document.querySelectorAll('.fgr-badge').length") >= 12 and (await q("(document.querySelector('#fgr .status')||{}).textContent||''")).startswith('Done'): break
        print('   logs:', [l[:160] for l in LOGS if 'fgr' in l][-4:])
        print('BOT live after 2 more moves -> badges:', await q("document.querySelectorAll('.fgr-badge').length"), '| card:', (await q("(document.querySelector('#fgr .card')||{}).innerText||''"))[:70].replace('\n', ' '))
        await page.goto('https://www.chess.com/play/online'); await asyncio.sleep(4)
        print('HUMAN game, switch ON  -> panel:', await q("!!document.getElementById('fgr')"), 'pill:', await q("!!document.getElementById('fgr-pill')"))

        # training level on a finished game
        await page.evaluate("(()=>{const s=JSON.parse(localStorage.getItem('fgr:settings'));s.level=1400;localStorage.setItem('fgr:settings',JSON.stringify(s))})()")
        await page.goto(f'https://www.chess.com/analysis/game/live/{GAME_ID}?move=26')
        for _ in range(300):
            t = await q("(document.querySelector('#fgr .body')||{}).innerText||''")
            if 'Your moves vs. level 1400' in t and 'sampling' not in t and 'Estimating' not in t and 'Plays like' in t: break
            await asyncio.sleep(1)
        print('   panel:', (await q("(document.querySelector('#fgr .body')||{}).innerText||'NONE'"))[:300].replace(chr(10),' | '), [l[:160] for l in LOGS if 'fgr' in l][-3:])
        print('LEVEL summary:', [l for l in t.split('\n') if 'level 1400' in l][:1])
        print('LEVEL card:', (await q("document.querySelector('#fgr .card').innerText"))[-230:].replace('\n', ' | '))
        print('LEVEL badges in move list: level', await q("document.querySelectorAll('.fgr-lv').length"), '| rating', await q("[...document.querySelectorAll('.fgr-rt')].map(b=>b.textContent).join(' ')"))
        await q("document.querySelector('#fgr .body').scrollTop = 0")
        await page.screenshot(path=f'{ROOT}/docs/img/level.png')
        await ctx.close()
asyncio.run(main())
