# Bot game with live analysis: "Show best" draws a blue arrow for the best move in the current position; no "Play best" there.
import asyncio, json, os, re, subprocess, time
from playwright.async_api import async_playwright
ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
def mock(n): return subprocess.check_output(['node', f'{ROOT}/test/e2e/mock-page.js', '0', str(n - 1), '', str(n)], text=True)
async def main():
    async with async_playwright() as p:
        ctx = await p.chromium.launch_persistent_context('/tmp/fgr-hint', headless=True, channel='chromium', ignore_default_args=['--disable-extensions'],
            args=['--enable-unsafe-extension-debugging', '--remote-debugging-port=9347'], viewport={'width': 1400, 'height': 740})
        await (await (await p.chromium.connect_over_cdp('http://127.0.0.1:9347')).new_browser_cdp_session()).send('Extensions.loadUnpacked', {'path': f'{ROOT}/extension'})
        await ctx.route(re.compile(r'https://www\.chess\.com/play/.*'), lambda r: r.fulfill(status=200, content_type='text/html', body=mock(10)))
        page = ctx.pages[0]
        await page.add_init_script("localStorage.setItem('fgr:settings', JSON.stringify({me:'dzahorodnij',depthPreset:'normal',workers:2,liveBots:true}));localStorage.setItem('fgr:collapsed','false');")
        q = lambda js: page.evaluate(js)
        await page.goto('https://www.chess.com/play/computer')
        t0 = time.time()
        while time.time() - t0 < 90 and not (await q("(document.querySelector('#fgr .status')||{}).textContent||''")).startswith('Up to date'): await asyncio.sleep(0.3)
        print('buttons:', await q("[...document.querySelectorAll('#fgr .row .btn')].map(b=>b.textContent.trim())"))
        await page.click('#fgr [data-a=hint]')
        for _ in range(40):
            st = await q("(document.querySelector('#fgr .status')||{}).textContent||''")
            if st.startswith('Best move'): break
            await asyncio.sleep(0.3)
        print('status:', st, '| blue arrow drawn:', await q("(document.getElementById('fgr-overlay')||{innerHTML:''}).innerHTML.includes('#3c8ce7')"))
        await page.screenshot(path='/tmp/hint_bot.png')
        await ctx.close()
asyncio.run(main())
