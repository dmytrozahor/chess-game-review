# Bot games (read from the page once a result is shown) and games from a set-up position (public archive).
import asyncio, json, os, re, subprocess
from playwright.async_api import async_playwright
ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
g = json.load(open(f'{ROOT}/test/games.json'))[0]; sans = g['moves'].split()

def mock(ply, upto=None):
    html = subprocess.check_output(['node', f'{ROOT}/test/e2e/mock-page.js', '0', str(ply), '', str(upto or '')], text=True)
    return html.replace('<span class="user-username-component">Opponent</span>', '<span class="user-username-component">Martin</span>')

# set-up position game: start after 16. d6 (Black to move), continue with the game's moves
fen = subprocess.check_output(['node', '-e', f'''const {{Chess}}=require("{ROOT}/lib/chess.js");const c=new Chess();for(const s of {json.dumps(sans[:31])})c.move(s,{{sloppy:true}});process.stdout.write(c.fen())'''], text=True)
rest = sans[31:]
body = '16... ' + ' '.join(((f"{17 + (i - 1) // 2}. " if i % 2 == 1 else '') + s) for i, s in enumerate(rest))
SETUP_PGN = f'[White "dzahorodnij"]\n[Black "Opponent"]\n[Result "1-0"]\n[SetUp "1"]\n[FEN "{fen}"]\n\n{body} 1-0'
SETUP = {"url": "https://www.chess.com/game/daily/555", "pgn": SETUP_PGN, "time_class": "daily", "rules": "chess", "end_time": 1797000000, "uuid": "setup-1", "eco": "",
         "white": {"username": "dzahorodnij", "rating": 1200, "result": "win"}, "black": {"username": "Opponent", "rating": 1190, "result": "resigned"}}

async def main():
    async with async_playwright() as p:
        ctx = await p.chromium.launch_persistent_context('/tmp/fgr-types', headless=True, channel='chromium', ignore_default_args=['--disable-extensions'],
            args=['--enable-unsafe-extension-debugging', '--remote-debugging-port=9340'], viewport={'width': 1400, 'height': 740})
        await (await (await p.chromium.connect_over_cdp('http://127.0.0.1:9340')).new_browser_cdp_session()).send('Extensions.loadUnpacked', {'path': f'{ROOT}/extension'})
        apicalls = []
        async def api(route):
            apicalls.append(route.request.url)
            d = {"archives": ["https://api.chess.com/pub/player/dzahorodnij/games/2026/12"]} if route.request.url.endswith('/archives') else {"games": [SETUP]}
            await route.fulfill(status=200, content_type='application/json', body=json.dumps(d))
        await ctx.route('https://api.chess.com/**', api)
        await ctx.route(re.compile(r'https://www\.chess\.com/game/computer/.*'), lambda r: r.fulfill(status=200, content_type='text/html', body=mock(19, 20)))
        await ctx.route(re.compile(r'https://www\.chess\.com/game/daily/.*'), lambda r: r.fulfill(status=200, content_type='text/html', body=mock(0)))
        page = ctx.pages[0]
        LOGS=[]; page.on('console', lambda m: LOGS.append(m.text))
        await page.add_init_script("localStorage.setItem('fgr:settings', JSON.stringify({me:'dzahorodnij',depthPreset:'quick',workers:2}));localStorage.setItem('fgr:collapsed','false');")
        status = "(document.querySelector('#fgr .status')||{}).textContent||''"

        # 1) bot game in progress: no result on the page -> nothing appears
        await page.goto('https://www.chess.com/game/computer/987654')
        await asyncio.sleep(8)
        print('BOT running  -> panel:', await page.evaluate("!!document.getElementById('fgr')"), '| api calls:', len(apicalls))
        # the game ends: the result appears under the move list
        await page.evaluate("document.querySelector('wc-simple-move-list').insertAdjacentHTML('afterend', '<div class=\"result\">0-1</div>')")
        for _ in range(90):
            st = await page.evaluate(status)
            if st.startswith('Done'): break
            await asyncio.sleep(1)
        print('BOT finished -> status:', st); print('   logs:', [l[:140] for l in LOGS if 'fgr' in l][-3:])
        print('   acc:', await page.evaluate("[...document.querySelectorAll('#fgr .acc div')].map(d=>d.innerText.replace(/\\n/g,' ')).join(' | ')"))
        print('   badges:', await page.evaluate("document.querySelectorAll('.fgr-badge').length"), 'of 20 moves played')

        # 2) daily game from a set-up position, Black to move first
        await page.goto('https://www.chess.com/game/daily/555')
        for _ in range(90):
            st = await page.evaluate(status)
            if st.startswith('Done') or 'Error' in st: break
            await asyncio.sleep(1)
        print('SETUP        -> status:', st)
        print('   first moves:', await page.evaluate("(()=>{document.querySelector('#fgr [data-t=moves]').click();return [...document.querySelectorAll('#fgr .mv span')].slice(0,7).map(s=>s.innerText.trim()).join(' ')})()"))
        print('   acc:', await page.evaluate("(()=>{document.querySelector('#fgr [data-t=review]').click();return [...document.querySelectorAll('#fgr .acc strong')].map(d=>d.innerText).join(' / ')})()"))
        await ctx.close()
asyncio.run(main())
