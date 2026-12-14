# Live analysis vs bot: latency per new move, and exactly one overlay (no stacking) after many moves + scrolling.
import asyncio, json, os, re, subprocess, time
from playwright.async_api import async_playwright
ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
SANS = json.load(open(f'{ROOT}/test/games.json'))[0]['moves'].split()
def mock(n): return subprocess.check_output(['node', f'{ROOT}/test/e2e/mock-page.js', '0', str(n - 1), '', str(n)], text=True)
ADD = """(san) => { const list = document.querySelector('wc-simple-move-list'); const n = list.querySelectorAll('[data-node]').length;
  list.querySelectorAll('.selected').forEach((e) => e.classList.remove('selected'));
  list.insertAdjacentHTML('beforeend', `<div class="main-line-row"><div class="node" data-node="0-${n}"><span class="node-highlight-content selected">${san}</span></div></div>`); }"""
async def main():
    async with async_playwright() as p:
        ctx = await p.chromium.launch_persistent_context('/tmp/fgr-speed', headless=True, channel='chromium', ignore_default_args=['--disable-extensions'],
            args=['--enable-unsafe-extension-debugging', '--remote-debugging-port=9345'], viewport={'width': 1400, 'height': 740})
        await (await (await p.chromium.connect_over_cdp('http://127.0.0.1:9345')).new_browser_cdp_session()).send('Extensions.loadUnpacked', {'path': f'{ROOT}/extension'})
        await ctx.route(re.compile(r'https://www\.chess\.com/play/.*'), lambda r: r.fulfill(status=200, content_type='text/html', body=mock(10)))
        page = ctx.pages[0]
        await page.add_init_script("localStorage.setItem('fgr:settings', JSON.stringify({me:'dzahorodnij',depthPreset:'normal',workers:2,liveBots:true}));localStorage.setItem('fgr:collapsed','false');")
        q = lambda js: page.evaluate(js)
        await page.goto('https://www.chess.com/play/computer')
        t0 = time.time()
        while time.time() - t0 < 90 and not (await q("(document.querySelector('#fgr .status')||{}).textContent||''")).startswith('Up to date'): await asyncio.sleep(0.2)
        print(f'first 10 moves labelled in {time.time() - t0:.1f}s')
        for k in range(10, 16):
            await page.evaluate(ADD, SANS[k]); t1 = time.time()
            while time.time() - t1 < 30 and await q(f"!document.querySelector('[data-node=\"0-{k}\"] .fgr-badge')"): await asyncio.sleep(0.1)
            lat = time.time() - t1
            for _ in range(5): await page.mouse.wheel(0, 50); await asyncio.sleep(0.05)
            print(f'move {k + 1} ({SANS[k]}): label after {lat:.1f}s')
        await asyncio.sleep(2)
        print('overlays:', await q("document.querySelectorAll('#fgr-overlay').length"), '| eval bars:', await q("document.querySelectorAll('#fgr-evalbar').length"),
              '| panels:', await q("document.querySelectorAll('#fgr').length"), '| arrows+icons drawn:', await q("(document.getElementById('fgr-overlay')||{innerHTML:''}).innerHTML.split('<').length - 1"))
        await ctx.close()
asyncio.run(main())
